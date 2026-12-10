#!/usr/bin/env node
import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { buildMatrix, validateMatrix } from '../src/matrix.mjs';
import { validateRunDataset } from '../src/dataset.mjs';
import { LAZYFS_COMMIT } from '../src/lazyfs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'configs/confirmatory/failure-model-extension-f2-f4.json');
const PHRASE = 'AUTHORIZE 240 F2 F4 FAILURE-MODEL TRIALS';

async function findSmoke(experimentId, failureModel, expectedConfigHash, expectedLazyfsCommit = null) {
  const entries = await readdir(path.join(ROOT, 'results'), { withFileTypes: true });
  const matches = [];
  for (const entry of entries.filter((item) => item.isDirectory() && item.name.startsWith('run-'))) {
    const runDir = path.join(ROOT, 'results', entry.name);
    try {
      const manifest = JSON.parse(await readFile(path.join(runDir, 'manifest.json'), 'utf8'));
      const matrix = JSON.parse(await readFile(path.join(runDir, 'matrix.json'), 'utf8'));
      const validation = await validateRunDataset(runDir);
      const runConfig = JSON.parse(await readFile(path.join(runDir, 'config.json'), 'utf8'));
      const lazyfsCommitMatches = expectedLazyfsCommit === null
        ? true
        : runConfig.lazyfs?.commit === expectedLazyfsCommit;
      const runStartedAt = Date.parse(manifest.startedAt ?? '');
      if (manifest.experimentId === experimentId
        && Number.isFinite(runStartedAt)
        && manifest.profile === 'smoke'
        && manifest.purpose === 'integration-smoke'
        && manifest.status === 'COMPLETE'
        && manifest.configHash === expectedConfigHash
        && lazyfsCommitMatches
        && validation.valid
        && matrix.plannedTrials === 1
        && matrix.trials.every((trial) => trial.failureModel === failureModel)) {
        matches.push({ runId: entry.name, startedAt: manifest.startedAt, configHash: manifest.configHash });
      }
    } catch { /* incomplete/nonmatching smoke is not evidence */ }
  }
  matches.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return matches.at(-1) ?? null;
}

async function main() {
  const mode = process.argv[2] ?? 'check';
  if (!['check', 'authorize'].includes(mode)) throw new Error('Usage: node scripts/failure-matrix-gate.mjs check|authorize [results/AUTHORIZATION.json]');
  const loaded = await loadConfig(CONFIG);
  const configCheck = validateConfig(loaded.config, { requireApproval: true });
  const matrix = buildMatrix(loaded.config, { seed: loaded.config.matrix.randomizationSeed });
  const matrixCheck = validateMatrix(matrix);
  const f2SmokeConfig = await loadConfig(path.join(ROOT, 'configs/f2-smoke.json'));
  const f4SmokeConfig = await loadConfig(path.join(ROOT, 'configs/f4-smoke.json'));
  const lazyfsPinValid = loaded.config.lazyfs?.commit === LAZYFS_COMMIT;
  const f2Smoke = await findSmoke(
    'dpop-redis-durability',
    'F2',
    f2SmokeConfig.hash,
    LAZYFS_COMMIT,
  );
  const f4Smoke = await findSmoke(
    'dpop-redis-durability-f4-smoke',
    'F4',
    f4SmokeConfig.hash,
  );
  if (!lazyfsPinValid) configCheck.errors.push(`F2 extension config LazyFS commit must match runner pin ${LAZYFS_COMMIT}`);
  const report = {
    configValid: configCheck.valid,
    configErrors: configCheck.errors,
    matrixValid: matrixCheck.valid,
    lazyfsPinValid,
    lazyfsCommit: loaded.config.lazyfs?.commit ?? null,
    runnerLazyfsCommit: LAZYFS_COMMIT,
    plannedTrials: matrix.plannedTrials,
    f2IntegrationSmoke: f2Smoke,
    f4IntegrationSmoke: f4Smoke,
    ready: configCheck.valid && matrixCheck.valid && lazyfsPinValid && matrix.plannedTrials === 240 && Boolean(f2Smoke) && Boolean(f4Smoke),
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.ready) process.exit(2);
  if (mode === 'check') return;
  if (process.env.DPOP_RUN_ALL_APPROVED !== '1') {
    if (!process.stdin.isTTY) throw new Error('Interactive terminal required; no authorization created');
    const answer = process.stdin.isTTY
      ? await new Promise((resolve) => {
          process.stdout.write('\nExecute the 240-trial F2/F4 failure-model extension? [Y/n] ');
          process.stdin.setEncoding('utf8');
          process.stdin.once('data', (line) => { process.stdin.pause(); resolve(line.trim().toLowerCase()); });
        })
      : '';
    if (answer !== '' && answer !== 'y' && answer !== 'yes') throw new Error('Cancelled; no authorization created');
  }
  const auth = {
    schemaVersion: 1,
    authorizationStatus: 'EXECUTION_AUTHORIZED',
    executionAuthorized: true,
    authorizedAtUtc: new Date().toISOString(),
    authorizationPhrase: PHRASE,
    profile: 'failure-matrix',
    experimentId: loaded.config.experimentId,
    configHash: loaded.hash,
    matrixHash: matrix.matrixHash,
    plannedTrials: matrix.plannedTrials,
    preflightEvidence: { f2RunId: f2Smoke.runId, f4RunId: f4Smoke.runId },
    authorizedBy: 'interactive user confirmation',
    scope: 'F2 LazyFS unsynced-write-loss proxy and F4 Redis primary/replica failover; no F1/F2/F4 pooling without stratification',
  };
  const outputArg = process.argv[3] ?? `results/failure-matrix-execution-authorization-${Date.now()}.json`;
  const target = path.resolve(ROOT, outputArg);
  const resultsRoot = path.resolve(ROOT, 'results');
  if (!target.startsWith(`${resultsRoot}${path.sep}`)) throw new Error('Authorization output must stay inside results/');
  await writeFile(target, `${JSON.stringify(auth, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Authorization recorded: ${target}`);
}

main().catch((error) => { console.error(`[FAILURE-MATRIX GATE] ${error.message}`); process.exit(1); });
