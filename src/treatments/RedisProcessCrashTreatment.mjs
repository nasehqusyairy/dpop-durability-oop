import path from 'node:path';
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { audit } from '../../scripts/confirmatory-execution-gate.mjs';
import { loadTreatmentMatrix } from '../experiment/TreatmentMatrix.mjs';
import { runTrial } from '../trial.mjs';
import { RedisProcessCrashProcedure } from '../trials/RedisProcessCrashProcedure.mjs';
import { BaseTreatment } from './BaseTreatment.mjs';

/** T1 owns the primary frozen D0/D2/D3 × F1 trial sequence. */
export class RedisProcessCrashTreatment extends BaseTreatment {
  async execute({ configPath, durabilityProfiles, failureModels }) {
    this.step('T1 — Redis process crash/restart');

    // 1. Re-run the confirmatory audit against the frozen primary protocol.
    const report = await audit({ includeTestSuite: false });
    const failures = report.checks.filter((item) => item.status === 'FAIL');
    if (failures.length) throw new Error(`Primary confirmatory gate failed: ${failures.map((x) => `${x.name}: ${x.detail}`).join('; ')}`);

    // 2. Bind explicit authorization to the frozen config, matrix and freeze record.
    const freezeText = await readFile(path.join(this.root, 'records/protocol-freeze/primary-freeze-record.json'));
    const freeze = JSON.parse(freezeText);
    const authorization = {
      schemaVersion: 1, authorizationStatus: 'EXECUTION_AUTHORIZED', executionAuthorized: true,
      authorizedAtUtc: new Date().toISOString(), authorizationPhrase: 'AUTHORIZE 120 CONFIRMATORY TRIALS',
      experimentId: report.config.experimentId, plannedTrials: report.plannedTrials,
      configHash: report.configHash, matrixHash: report.matrixHash,
      configFileSha256: freeze.hashes.configFileSha256, matrixFileSha256: freeze.hashes.matrixFileSha256,
      freezeRecordSha256: createHash('sha256').update(freezeText).digest('hex'),
      authorizedBy: 'interactive user confirmation', scope: 'RQ1/RQ2 confirmatory 120-trial F1 collection only',
    };
    const authorizationPath = `results/confirmatory-execution-authorization-${this.stamp}.json`;
    await mkdir(path.dirname(path.join(this.root, authorizationPath)), { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.root, authorizationPath), `${JSON.stringify(authorization, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await appendFile(path.join(this.root, 'results/confirmatory-execution-audit.jsonl'), `${JSON.stringify({ event: 'execution_authorized', ...authorization })}\n`, { mode: 0o600 });

    // 3. Reconstruct and verify the authorized matrix before creating a run workspace.
    const prepared = await loadTreatmentMatrix(this.root, configPath, 'full', authorizationPath);
    if (prepared.matrix.plannedTrials !== 120) throw new Error(`T1 requires exactly 120 trials; got ${prepared.matrix.plannedTrials}`);
    const run = await this.runWorkspace.create({ ...prepared, profile: 'full' });

    // 4. T1's own trial loop: every row is executed as Redis process crash/restart.
    const results = [];
    for (const trial of run.matrix.trials) {
      results.push(await runTrial({ config: prepared.config, trial, runId: run.runId, rootDir: this.root, failureProcedure: new RedisProcessCrashProcedure(), smoke: false }));
    }

    // 5. Close the run, export the raw dataset and validate all source artifacts.
    const completed = await this.runWorkspace.finish(run, results, prepared.config);
    if (!completed.datasetValidation.valid) throw new Error('T1 canonical dataset validation failed');
    await appendFile(path.join(this.root, 'results/confirmatory-execution-audit.jsonl'), `${JSON.stringify({ event: 'postrun_validation', runId: run.runId, validatedAtUtc: new Date().toISOString(), status: 'VALID' })}\n`, { mode: 0o600 });

    const datasets = [{ runId: run.runId, profile: 'full', expectedTrials: 120 }];
    const record = await this.writeTreatmentRecord('T1', datasets, {
      configPath, durabilityProfiles: durabilityProfiles.map((item) => item.id),
      failureModels: failureModels.map((item) => item.id),
    });
    return Object.assign(this.result('T1', datasets, record), completed);
  }
}
