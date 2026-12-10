import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { loadConfig } from '../config.mjs';
import { buildMatrix } from '../matrix.mjs';

/** Creates profile-specific authorization directly; no Node subprocess is involved. */
export class ResearchMatrixAuthorizer {
  constructor(root) { this.root = root; }

  async authorize(configRelativePath, outputRelativePath) {
    const configPath = path.resolve(this.root, configRelativePath);
    const { config, hash } = await loadConfig(configPath);
    const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed });
    const target = path.resolve(this.root, outputRelativePath);
    const resultsRoot = path.resolve(this.root, 'results');
    if (!target.startsWith(`${resultsRoot}${path.sep}`)) throw new Error('Authorization output must stay inside results/');
    const authorization = {
      authorizationStatus: 'EXECUTION_AUTHORIZED', executionAuthorized: true,
      profile: 'research-matrix', experimentId: config.experimentId,
      configHash: hash, matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials,
      authorizedAtUtc: new Date().toISOString(),
      authorizationBasis: 'User approved the complete run-all workflow in the single Y/n confirmation.',
    };
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, `${JSON.stringify(authorization, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { path: target, authorization, matrix };
  }
}
