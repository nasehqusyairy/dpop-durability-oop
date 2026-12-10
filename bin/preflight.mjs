#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { LAZYFS_COMMIT, resolveLazyfsPaths } from '../src/lazyfs.mjs';
import { RunWorkspace } from '../src/experiment/RunWorkspace.mjs';
import { loadTreatmentMatrix } from '../src/experiment/TreatmentMatrix.mjs';
import { runTrial } from '../src/trial.mjs';
import { RedisProcessCrashProcedure } from '../src/trials/RedisProcessCrashProcedure.mjs';
import { LazyFSWriteLossProcedure } from '../src/trials/LazyFSWriteLossProcedure.mjs';
import { PrimaryReplicaFailoverProcedure } from '../src/trials/PrimaryReplicaFailoverProcedure.mjs';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { audit as auditPrimary } from '../scripts/confirmatory-execution-gate.mjs';
import { check as checkRq3 } from '../scripts/rq3-workflow.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = new Date().toISOString().replaceAll(/[-:.]/g, '');
const start = Date.now();
const run = (command, args = []) => {
  const result = spawnSync(command, args, { cwd: ROOT, env: process.env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status})`);
};

async function main() {
  console.log('DPoP experiment preflight — checks and disposable smoke trials only');
  run('node', ['--version']); run('npm', ['--version']); run('docker', ['version']);
  const { source, binary } = resolveLazyfsPaths();
  const git = (args) => spawnSync('git', ['-C', source, ...args], { cwd: ROOT, encoding: 'utf8' });
  const commit = git(['rev-parse', 'HEAD']);
  if (commit.status !== 0 || commit.stdout.trim() !== LAZYFS_COMMIT) throw new Error(`LazyFS commit mismatch; expected ${LAZYFS_COMMIT}`);
  const dirty = git(['status', '--porcelain=v1']);
  if (dirty.status !== 0 || dirty.stdout.trim()) throw new Error('LazyFS working tree must be clean');
  if (!os.platform().startsWith('linux')) throw new Error('LazyFS preflight requires Linux');
  run('test', ['-x', binary]); run('fusermount3', ['-V']); run('mountpoint', ['--version']); run('test', ['-r', '/dev/fuse']); run('test', ['-w', '/dev/fuse']);
  const fuseConf = await readFile('/etc/fuse.conf', 'utf8');
  if (!fuseConf.split('\n').some((line) => line.trim() === 'user_allow_other')) throw new Error('/etc/fuse.conf must enable user_allow_other');
  run('docker', ['image', 'inspect', 'redis@sha256:7b1753b4c5ad8458906c272a8132b8c15f5557b000379eb115fb239706a384b7']);
  const ps = spawnSync('docker', ['ps', '--format', '{{.Names}}'], { cwd: ROOT, encoding: 'utf8' });
  if (ps.status !== 0) throw new Error('Unable to inspect Docker containers');
  const active = ps.stdout.split('\n').filter((name) => /^(dpop-|trial-)/.test(name));
  if (active.length) throw new Error(`Active experiment containers detected: ${active.join(', ')}`);

  run('bash', ['scripts/environment-audit.sh']);
  run('npm', ['test']);
  const primaryAudit = await auditPrimary({ includeTestSuite: false });
  const primaryFailures = primaryAudit.checks.filter((item) => item.status === 'FAIL');
  if (primaryFailures.length) throw new Error(`Primary frozen-protocol gate failed: ${primaryFailures.map((item) => `${item.name}: ${item.detail}`).join('; ')}`);
  const extensionConfig = await loadConfig(path.join(ROOT, 'configs/confirmatory/failure-model-extension-f2-f4.json'));
  const extensionValidation = validateConfig(extensionConfig.config, { requireApproval: true });
  if (!extensionValidation.valid) throw new Error(`F2/F4 extension config blocked: ${extensionValidation.errors.join('; ')}`);
  await checkRq3();
  if (process.exitCode && process.exitCode !== 0) throw new Error('RQ3 readiness check failed');
  process.exitCode = 0;

  const smokes = [
    ['configs/f2-smoke.json', 'dpop-redis-durability'],
    ['configs/f4-smoke.json', 'dpop-redis-durability-f4-smoke'],
    ['configs/f4-lag-smoke.json', 'dpop-redis-durability-f4-lag-smoke'],
    ['configs/rq2-temporal-smoke.json', 'dpop-rq2-temporal-smoke'],
    ['configs/rq3-gate-probe-smoke.json', 'dpop-rq3-gate-probe-smoke'],
  ];
  const smokeRuns = {};
  const runWorkspace = new RunWorkspace(ROOT);
  for (const [config, experimentId] of smokes) {
    console.log(`\nDisposable smoke: ${experimentId}`);
    const prepared = await loadTreatmentMatrix(ROOT, config, 'smoke');
    if (prepared.matrix.plannedTrials !== 1) throw new Error(`${experimentId}: smoke config must contain one trial`);
    const smokeRun = await runWorkspace.create({ ...prepared, profile: 'smoke' });
    const smokeProcedures = { F1: new RedisProcessCrashProcedure(), F2: new LazyFSWriteLossProcedure(), F4: new PrimaryReplicaFailoverProcedure() };
    const smokeResults = [];
    for (const trial of smokeRun.matrix.trials) smokeResults.push(await runTrial({ config: prepared.config, trial, runId: smokeRun.runId, rootDir: ROOT, failureProcedure: smokeProcedures[trial.failureModel], smoke: true }));
    const smokeCompleted = await runWorkspace.finish(smokeRun, smokeResults, prepared.config);
    const runId = smokeRun.runId;
    if (smokeCompleted.status !== 'COMPLETE') {
      throw new Error(`${experimentId}: smoke trial did not complete (run ${runId}, status ${smokeCompleted.status}); inspect results/${runId}/manifest.json and raw/trials.jsonl`);
    }
    if (!smokeCompleted.datasetValidation.valid) throw new Error(`${experimentId}: smoke dataset validation failed`);
    smokeRuns[experimentId] = runId;
    if (experimentId === 'dpop-redis-durability-f4-lag-smoke') {
      const rows = (await readFile(path.join(ROOT, 'results', runId, 'raw/trials.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      if (!(Number.isFinite(rows[0]?.replicationLagBytes) && rows[0].replicationLagBytes > 0)) throw new Error('F4 lag smoke did not measure a nonzero replication offset gap');
    }
    if (experimentId === 'dpop-rq3-gate-probe-smoke') {
      const rows = (await readFile(path.join(ROOT, 'results', runId, 'raw/trials.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      if (rows[0]?.gateProbeCount !== 5 || rows[0]?.gateProbe503Count !== 5) throw new Error('RQ3 smoke did not pass all five closed-gate probes');
    }
  }
  const report = { schemaVersion: 1, status: 'PREFLIGHT_PASSED', stamp, startedAtUtc: new Date(start).toISOString(), completedAtUtc: new Date().toISOString(), lazyfs: { source, commit: LAZYFS_COMMIT }, smokeRuns, checks: ['host environment', 'unit/integration tests', 'frozen primary gate dry-run', 'F2/F4 config validation', 'RQ3 readiness', 'five disposable smoke datasets validated'] };
  await mkdir(path.join(ROOT, 'results', 'preflight'), { recursive: true, mode: 0o700 });
  const target = path.join(ROOT, 'results', 'preflight', `preflight-${stamp}.json`);
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`\nPREFLIGHT PASSED: ${path.relative(ROOT, target)}`);
}

main().catch((error) => { console.error(`\n[PREFLIGHT BLOCKED] ${error.message}`); process.exitCode = 1; });
