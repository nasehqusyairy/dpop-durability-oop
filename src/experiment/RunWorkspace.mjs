import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { Ledger } from '../ledger.mjs';
import { exportRun, validateRunDataset } from '../dataset.mjs';
import { deriveRunStatus, terminalStatusesForExperiment } from '../resume.mjs';

const execFile = promisify(execFileCallback);
const makeRunId = () => `run-${new Date().toISOString().replaceAll(/[-:.]/g, '').replace('Z', '')}-${randomBytes(3).toString('hex')}`.toLowerCase();
async function exclusive(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

/** Owns only filesystem lifecycle; it never schedules or executes trials. */
export class RunWorkspace {
  constructor(root) { this.root = root; }

  async create({ config, configHash, configPath, profile, matrix }) {
    const runId = makeRunId();
    await mkdir(path.join(this.root, 'results'), { recursive: true, mode: 0o700 });
    const directory = path.join(this.root, 'results', runId);
    await mkdir(directory, { recursive: false, mode: 0o700 });
    let dockerVersion = 'unavailable';
    try { dockerVersion = (await execFile('docker', ['--version'], { timeout: 5_000 })).stdout.trim(); } catch { /* retained as unavailable in host provenance */ }
    const manifest = {
      schemaVersion: 1, experimentId: config.experimentId, runId, title: config.title,
      configHash, configPath, matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials,
      profile, purpose: config.purpose ?? 'research', protocolVersion: config.pilot?.protocolVersion ?? null,
      datasetSeparation: profile === 'pilot' ? 'PILOT_ONLY_NOT_FOR_CONFIRMATORY_POOLING'
        : profile === 'rq3' ? 'RQ3_MITIGATION_SEPARATE_DATASET_NOT_POOLED_WITH_RQ1_RQ2'
          : profile === 'failure-matrix' ? 'F2_F4_FAILURE_STRATA_TO_BE_COMBINED_WITH_FROZEN_F1_PRIMARY_ONLY_BY_EXPLICIT_ANALYSIS_SCRIPT' : null,
      redis: config.redis,
      environment: { node: process.version, docker: dockerVersion, platform: `${os.platform()}-${os.arch()}`, kernel: os.release(), cpus: os.cpus().length, totalMemoryBytes: os.totalmem() },
      startedAt: new Date().toISOString(), status: 'RUNNING',
    };
    await exclusive(path.join(directory, 'manifest.json'), manifest);
    await exclusive(path.join(directory, 'config.json'), config);
    await exclusive(path.join(directory, 'matrix.json'), matrix);
    const ledger = await new Ledger(path.join(directory, 'ledger.jsonl')).open();
    await ledger.append({ experimentId: config.experimentId, runId, eventType: 'experiment_initialized', configHash, matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials });
    await ledger.append({ experimentId: config.experimentId, runId, eventType: 'matrix_initialized', matrixHash: matrix.matrixHash, plannedTrials: matrix.plannedTrials, randomizationSeed: matrix.randomizationSeed });
    await ledger.close();
    return { runId, directory, manifest, matrix };
  }

  async finish(run, results, config) {
    run.manifest.finishedAt = new Date().toISOString();
    run.manifest.status = deriveRunStatus(run.matrix, results, { terminalStatuses: terminalStatusesForExperiment(config.experimentId) });
    await writeFile(path.join(run.directory, 'manifest.json'), `${JSON.stringify(run.manifest, null, 2)}\n`, { flag: 'w', mode: 0o600 });
    const exported = await exportRun(run.directory);
    const datasetValidation = await validateRunDataset(run.directory);
    await exclusive(path.join(run.directory, 'validation', 'dataset-validation.json'), datasetValidation);
    return { runId: run.runId, status: run.manifest.status, plannedTrials: run.matrix.plannedTrials, exported, datasetValidation, directory: run.directory };
  }
}
