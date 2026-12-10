import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadConfig, validateConfig } from '../config.mjs';
import { buildMatrix, validateMatrix } from '../matrix.mjs';

/** Loads and validates a treatment matrix and its exact authorization; no trial execution occurs here. */
export async function loadTreatmentMatrix(root, configPath, profile, authorizationPath) {
  const absoluteConfigPath = path.resolve(root, configPath);
  const { config, hash } = await loadConfig(absoluteConfigPath);
  const configCheck = validateConfig(config, { requireApproval: true });
  if (!configCheck.valid) throw new Error(`Configuration blocked: ${configCheck.errors.join('; ')}`);
  const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed ?? 'dpop-smoke-default' });
  const matrixCheck = validateMatrix(matrix);
  if (!matrixCheck.valid) throw new Error(`Matrix invalid: ${matrixCheck.errors.join('; ')}`);
  if (profile === 'pilot' && config.purpose !== 'pilot') throw new Error('Pilot profile requires purpose=pilot');
  if (profile === 'rq3' && config.purpose !== 'rq3-mitigation') throw new Error('RQ3 profile requires purpose=rq3-mitigation');
  if (profile === 'failure-matrix' && config.purpose !== 'failure-model-extension') throw new Error('Failure matrix requires purpose=failure-model-extension');
  if (profile === 'failure-matrix' && config.lazyfs?.commit !== (await import('../lazyfs.mjs')).LAZYFS_COMMIT) throw new Error('F2/F4 matrix LazyFS pin differs from implementation');
  if (profile === 'research-matrix' && config.purpose === 'pilot') throw new Error('Pilot config cannot be used as a research matrix');
  if (authorizationPath) {
    const authorization = JSON.parse(await readFile(path.resolve(root, authorizationPath), 'utf8'));
    if (authorization.authorizationStatus !== 'EXECUTION_AUTHORIZED' || authorization.executionAuthorized !== true
      || (authorization.profile && authorization.profile !== profile) || authorization.experimentId !== config.experimentId
      || authorization.configHash !== hash || authorization.matrixHash !== matrix.matrixHash
      || authorization.plannedTrials !== matrix.plannedTrials || !authorization.authorizedAtUtc) {
      throw new Error(`${profile} authorization does not match the exact config and matrix`);
    }
  }
  return { config, configHash: hash, configPath: absoluteConfigPath, matrix };
}
