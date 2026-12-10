import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { buildMatrix } from '../src/matrix.mjs';
const [configPath, outputPath] = process.argv.slice(2);
if (!configPath || !outputPath) throw new Error('Usage: node bin/authorize-research-matrix.mjs CONFIG AUTHORIZATION');
const { config, hash } = await loadConfig(path.resolve(configPath));
const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed });
const target = path.resolve(outputPath);
await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
const authorization = {
  authorizationStatus: 'EXECUTION_AUTHORIZED', executionAuthorized: true,
  profile: 'research-matrix', experimentId: config.experimentId,
  configHash: hash, matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials,
  authorizedAtUtc: new Date().toISOString(),
  authorizationBasis: 'User approved the complete run-all workflow in the single Y/n confirmation.',
};
await writeFile(target, `${JSON.stringify(authorization, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
console.log(`Authorized ${matrix.plannedTrials} trials: ${target}`);
