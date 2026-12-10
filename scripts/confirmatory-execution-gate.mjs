#!/usr/bin/env node

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, appendFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { loadConfig, validateConfig } from '../src/config.mjs';
import { buildMatrix, validateMatrix } from '../src/matrix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTHORIZATION_PHRASE = 'AUTHORIZE 120 CONFIRMATORY TRIALS';

const ARTIFACTS = {
  config: 'configs/confirmatory/primary-rq1-rq2-frozen.json',
  freeze: 'records/protocol-freeze/primary-freeze-record.json',
  matrixJson: 'matrices/confirmatory/primary-rq1-rq2-frozen-matrix.json',
  matrixCsv: 'matrices/confirmatory/primary-rq1-rq2-frozen-matrix.csv',
  statisticalPlan: 'records/protocol-freeze/primary-statistical-plan-at-freeze.md',
  protocol: 'records/protocol-freeze/primary-protocol-candidate-at-freeze.md',
};

const sha = (value) => createHash('sha256').update(value).digest('hex');
const fileSha = async (relativePath) =>
  sha(await readFile(path.join(ROOT, relativePath)));
const humanSize = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

function cmd(command, args, timeout = 15000) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
  });

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error?.message,
  };
}

function pass(checks, name, detail) {
  checks.push({ name, status: 'PASS', detail });
}

function fail(checks, name, detail) {
  checks.push({ name, status: 'FAIL', detail });
}

export async function audit({ includeTestSuite = true } = {}) {
  const checks = [];
  const warnings = [];
  const configPath = path.join(ROOT, ARTIFACTS.config);
  const freezePath = path.join(ROOT, ARTIFACTS.freeze);
  const cfg = await loadConfig(configPath);
  const freeze = JSON.parse(await readFile(freezePath, 'utf8'));

  const configValidation = validateConfig(cfg.config, { requireApproval: true });
  if (configValidation.valid) {
    pass(checks, 'config validation', 'approved frozen config validates');
  } else {
    fail(checks, 'config validation', configValidation.errors.join('; '));
  }

  const matrix = buildMatrix(cfg.config, {
    seed: cfg.config.matrix.randomizationSeed,
  });
  const matrixValidation = validateMatrix(matrix);

  if (matrixValidation.valid && matrix.plannedTrials === 120) {
    pass(checks, 'matrix generation', '120 trials; generated matrix valid');
  } else {
    const detail = matrixValidation.errors?.join('; ') || 'expected 120';
    fail(checks, 'matrix generation', `planned=${matrix.plannedTrials}; ${detail}`);
  }

  if (
    matrix.matrixHash === freeze.matrixHash
    && matrix.configHash === freeze.configHash
  ) {
    pass(checks, 'matrix/config hashes', 'regenerated hashes match freeze record');
  } else {
    fail(checks, 'matrix/config hashes', 'hash mismatch with freeze record');
  }

  const frozenArtifacts = {
    configFileSha256: ARTIFACTS.config,
    matrixFileSha256: ARTIFACTS.matrixJson,
    matrixCsvSha256: ARTIFACTS.matrixCsv,
    statisticalPlanSha256: ARTIFACTS.statisticalPlan,
    protocolCandidateSha256: ARTIFACTS.protocol,
  };

  for (const [hashName, relativePath] of Object.entries(frozenArtifacts)) {
    const actualHash = await fileSha(relativePath);
    if (actualHash === freeze.hashes[hashName]) {
      pass(checks, `artifact ${hashName}`, `${relativePath} hash matches`);
    } else {
      fail(checks, `artifact ${hashName}`, `${relativePath} hash mismatch`);
    }
  }

  if (
    freeze.executionAuthorized === false
    && freeze.freezeStatus === 'PROTOCOL_CONFIG_MATRIX_FROZEN'
  ) {
    pass(
      checks,
      'freeze state',
      'protocol/config/matrix frozen; execution not previously authorized',
    );
  } else {
    fail(checks, 'freeze state', 'unexpected freeze status or authorization state');
  }

  const docker = cmd('docker', ['version', '--format', '{{.Server.Version}}']);
  if (docker.status === 0) {
    pass(checks, 'Docker daemon', docker.stdout.trim());
  } else {
    fail(checks, 'Docker daemon', docker.stderr || docker.error || 'Docker unavailable');
  }

  const redisImage = cfg.config.redis.image;
  const image = cmd(
    'docker',
    ['image', 'inspect', redisImage, '--format', '{{.Id}}'],
  );
  if (image.status === 0) {
    pass(checks, 'pinned Redis image', image.stdout.trim());
  } else {
    fail(
      checks,
      'pinned Redis image',
      'image unavailable locally; gate will not pull automatically',
    );
  }

  const containers = cmd('docker', ['ps', '--format', '{{.Names}}']);
  if (containers.status === 0) {
    const names = containers.stdout.trim().split('\n').filter(Boolean);
    const activeTrials = names.filter((name) => /^dpop-|^trial-/.test(name));

    if (activeTrials.length === 0) {
      pass(checks, 'active experiment containers', 'none detected');
    } else {
      fail(
        checks,
        'active experiment containers',
        `potential conflicts: ${activeTrials.join(', ')}`,
      );
    }

    const protectedContainers = names.filter(
      (name) => name === 'mse-redis' || name.startsWith('supabase'),
    );
    if (protectedContainers.length > 0) {
      warnings.push(
        `Protected/shared containers detected and will not be stopped: ${protectedContainers.join(', ')}`,
      );
    }
  } else {
    fail(
      checks,
      'Docker container inspection',
      containers.stderr || containers.error || 'unable to inspect',
    );
  }

  const freeMemory = os.freemem();
  const totalMemory = os.totalmem();
  if (freeMemory >= 3 * 1024 ** 3) {
    pass(
      checks,
      'available RAM',
      `${humanSize(freeMemory)} available of ${humanSize(totalMemory)}`,
    );
  } else {
    fail(
      checks,
      'available RAM',
      `${humanSize(freeMemory)} available; minimum gate threshold 3 GiB`,
    );
  }

  const disk = cmd('df', ['-Pk', ROOT]);
  if (disk.status === 0) {
    const lines = disk.stdout.trim().split('\n');
    const columns = lines.at(-1).trim().split(/\s+/);
    const freeBytes = Number(columns[3]) * 1024;

    if (freeBytes >= 20 * 1024 ** 3) {
      pass(checks, 'available disk', `${humanSize(freeBytes)} available; minimum 20 GiB`);
    } else {
      fail(checks, 'available disk', `${humanSize(freeBytes)} available; minimum 20 GiB`);
    }
  } else {
    fail(checks, 'available disk', disk.stderr || disk.error);
  }

  const node = process.version;
  if (Number(node.slice(1).split('.')[0]) >= 22) {
    pass(checks, 'Node.js', node);
  } else {
    fail(checks, 'Node.js', `requires >=22; got ${node}`);
  }

  if (includeTestSuite) {
    const npmTest = cmd('npm', ['test'], 120000);
    if (npmTest.status === 0) pass(checks, 'test suite', 'npm test passed');
    else fail(checks, 'test suite', `npm test failed: ${npmTest.stderr.slice(-1000)}`);
  }

  return {
    checks,
    warnings,
    configHash: cfg.hash,
    matrixHash: matrix.matrixHash,
    plannedTrials: matrix.plannedTrials,
    trialIds: matrix.trials.map((trial) => trial.trialId),
    freeze,
    config: cfg.config,
  };
}

function printAudit(auditResult) {
  const passed = auditResult.checks.filter((check) => check.status === 'PASS').length;
  const failed = auditResult.checks.filter((check) => check.status === 'FAIL').length;

  console.log(JSON.stringify({
    mode: 'CONFIRMATORY EXECUTION GATE',
    checks: auditResult.checks,
    warnings: auditResult.warnings,
    summary: {
      passed,
      failed,
      configHash: auditResult.configHash,
      matrixHash: auditResult.matrixHash,
      plannedTrials: auditResult.plannedTrials,
      uniqueTrialIds: new Set(auditResult.trialIds).size,
    },
  }, null, 2));
}

async function main() {
  const mode = process.argv[2] || 'help';
  if (!['dry-run', 'execute', 'help'].includes(mode)) {
    console.error('Usage: node scripts/confirmatory-execution-gate.mjs dry-run|execute');
    process.exit(2);
  }

  if (mode === 'help') {
    console.log(
      'dry-run: audit frozen artifacts and local environment without running trials\n'
      + 'execute: repeat audit and request explicit authorization; run-all owns trial execution, '
      + 'and validate dataset',
    );
    return;
  }

  const auditResult = await audit();
  printAudit(auditResult);

  if (auditResult.checks.some((check) => check.status === 'FAIL')) {
    console.error('GATE FAILED. No trials will be run.');
    process.exit(2);
  }

  if (mode === 'dry-run') {
    console.log('DRY-RUN PASSED. No trials run and no execution authorization created.');
    return;
  }

  if (process.env.DPOP_RUN_ALL_APPROVED !== '1') {
    if (!stdin.isTTY) { console.error('Interactive terminal required; no execution authorization created.'); process.exit(1); }
    const rl = readline.createInterface({ input: stdin, output: stdout });
    const answer = (await rl.question('\nExecute the frozen 120-trial primary cohort? [Y/n] ')).trim().toLowerCase();
    rl.close();
    if (answer !== '' && answer !== 'y' && answer !== 'yes') {
      console.error('Cancelled. No trials run.');
      process.exit(1);
    }
  }

  const authorization = {
    schemaVersion: 1,
    authorizationStatus: 'EXECUTION_AUTHORIZED',
    executionAuthorized: true,
    authorizedAtUtc: new Date().toISOString(),
    authorizationPhrase: AUTHORIZATION_PHRASE,
    experimentId: auditResult.config.experimentId,
    plannedTrials: auditResult.plannedTrials,
    configHash: auditResult.configHash,
    matrixHash: auditResult.matrixHash,
    configFileSha256: auditResult.freeze.hashes.configFileSha256,
    matrixFileSha256: auditResult.freeze.hashes.matrixFileSha256,
    freezeRecordSha256: await fileSha(ARTIFACTS.freeze),
    authorizedBy: 'interactive user confirmation',
    scope: 'RQ1/RQ2 confirmatory 120-trial F1 collection only',
  };

  const resultsDir = path.join(ROOT, 'results');
  await mkdir(resultsDir, { recursive: true, mode: 0o700 });

  const authorizationStamp =
    process.env.RUN_ALL_STAMP
    || new Date().toISOString().replace(/[-:.]/g, '');
  const authorizationPath = path.join(
    resultsDir,
    `confirmatory-execution-authorization-${authorizationStamp}.json`,
  );

  try {
    await writeFile(
      authorizationPath,
      `${JSON.stringify(authorization, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
  } catch {
    console.error(
      `Authorization artifact already exists: ${authorizationPath}. Reconcile it; refusing overwrite.`,
    );
    process.exit(3);
  }

  await appendFile(
    path.join(resultsDir, 'confirmatory-execution-audit.jsonl'),
    `${JSON.stringify({ event: 'execution_authorized', ...authorization })}\n`,
    { mode: 0o600 },
  );

  console.log(`Authorization recorded: ${path.relative(ROOT, authorizationPath)}`);
  console.log('No trials were started by this gate command. The run-all workflow delegates the primary cohort to RedisProcessCrashTreatment.execute().');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`gate error: ${error.message}`);
    process.exit(1);
  });
}
