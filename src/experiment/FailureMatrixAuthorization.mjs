import path from 'node:path';
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { loadConfig, validateConfig } from '../config.mjs';
import { buildMatrix, validateMatrix } from '../matrix.mjs';
import { validateRunDataset } from '../dataset.mjs';
import { LAZYFS_COMMIT } from '../lazyfs.mjs';

/** Readiness and authorization for the frozen F2/F4 extension matrix. */
export class FailureMatrixAuthorization {
  constructor(root) { this.root = root; }

  async findSmoke(experimentId, failureModel, expectedConfigHash, expectedLazyfsCommit = null) {
    const resultsRoot = path.join(this.root, 'results');
    const entries = await readdir(resultsRoot, { withFileTypes: true });
    const matches = [];
    for (const entry of entries.filter((item) => item.isDirectory() && item.name.startsWith('run-'))) {
      const runDir = path.join(resultsRoot, entry.name);
      try {
        const manifest = JSON.parse(await readFile(path.join(runDir, 'manifest.json'), 'utf8'));
        const matrix = JSON.parse(await readFile(path.join(runDir, 'matrix.json'), 'utf8'));
        const validation = await validateRunDataset(runDir);
        const runConfig = JSON.parse(await readFile(path.join(runDir, 'config.json'), 'utf8'));
        const pinMatches = expectedLazyfsCommit === null || runConfig.lazyfs?.commit === expectedLazyfsCommit;
        if (manifest.experimentId === experimentId && manifest.profile === 'smoke'
          && manifest.purpose === 'integration-smoke' && manifest.status === 'COMPLETE'
          && manifest.configHash === expectedConfigHash && pinMatches && validation.valid
          && matrix.plannedTrials === 1 && matrix.trials.every((trial) => trial.failureModel === failureModel)) {
          matches.push({ runId: entry.name, startedAt: manifest.startedAt, configHash: manifest.configHash });
        }
      } catch { /* incomplete or nonmatching smoke is not evidence */ }
    }
    matches.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    return matches.at(-1) ?? null;
  }

  async authorize({ configRelativePath, outputRelativePath }) {
    const loaded = await loadConfig(path.resolve(this.root, configRelativePath));
    const configCheck = validateConfig(loaded.config, { requireApproval: true });
    const matrix = buildMatrix(loaded.config, { seed: loaded.config.matrix.randomizationSeed });
    const matrixCheck = validateMatrix(matrix);
    const f2Config = await loadConfig(path.join(this.root, 'configs/f2-smoke.json'));
    const f4Config = await loadConfig(path.join(this.root, 'configs/f4-smoke.json'));
    const f2Smoke = await this.findSmoke('dpop-redis-durability', 'F2', f2Config.hash, LAZYFS_COMMIT);
    const f4Smoke = await this.findSmoke('dpop-redis-durability-f4-smoke', 'F4', f4Config.hash);
    const pinValid = loaded.config.lazyfs?.commit === LAZYFS_COMMIT;
    const errors = [...configCheck.errors, ...matrixCheck.errors];
    if (!pinValid) errors.push(`F2 extension LazyFS commit must match ${LAZYFS_COMMIT}`);
    if (!f2Smoke) errors.push('A current valid F2 integration smoke is required');
    if (!f4Smoke) errors.push('A current valid F4 integration smoke is required');
    if (matrix.plannedTrials !== 240) errors.push(`Expected 240 extension trials; got ${matrix.plannedTrials}`);
    if (errors.length) throw new Error(`Failure-matrix gate blocked: ${errors.join('; ')}`);

    const target = path.resolve(this.root, outputRelativePath);
    const resultsRoot = path.resolve(this.root, 'results');
    if (!target.startsWith(`${resultsRoot}${path.sep}`)) throw new Error('Authorization output must stay inside results/');
    const authorization = {
      schemaVersion: 1, authorizationStatus: 'EXECUTION_AUTHORIZED', executionAuthorized: true,
      authorizedAtUtc: new Date().toISOString(), authorizationPhrase: 'AUTHORIZE 240 F2 F4 FAILURE-MODEL TRIALS',
      profile: 'failure-matrix', experimentId: loaded.config.experimentId,
      configHash: loaded.hash, matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials,
      preflightEvidence: { f2RunId: f2Smoke.runId, f4RunId: f4Smoke.runId },
      authorizedBy: 'interactive user confirmation',
      scope: 'F2 LazyFS unsynced-write-loss proxy and F4 Redis primary/replica failover; retain separate strata.',
    };
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, `${JSON.stringify(authorization, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { path: target, authorization, matrix };
  }
}
