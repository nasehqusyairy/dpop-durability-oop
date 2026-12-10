import { BaseTreatment } from './BaseTreatment.mjs';
import { loadTreatmentMatrix } from '../experiment/TreatmentMatrix.mjs';
import { runTrial } from '../trial.mjs';
import { RedisProcessCrashProcedure } from '../trials/RedisProcessCrashProcedure.mjs';

/** T4 owns deterministic protocol controls and the 210-trial temporal replay exposure cohort. */
export class TemporalReplayExposureTreatment extends BaseTreatment {
  async execute({ configPath, durabilityProfiles, protocolMatrix }) {
    this.step('T4 — Temporal replay exposure');

    // 1. Execute deterministic protocol controls against the production DPoP verifier.
    const protocolOutput = `analysis/outputs/rq2-protocol-${this.stamp}`;
    const protocolResult = await protocolMatrix.execute(protocolOutput);

    // 2. Authorize and validate the exact 210-trial temporal exposure matrix.
    const authorizationPath = `results/research-matrix-authorization-t4-temporal-replay-${this.stamp}.json`;
    await this.researchAuthorizer.authorize(configPath, authorizationPath);
    const prepared = await loadTreatmentMatrix(this.root, configPath, 'research-matrix', authorizationPath);
    if (prepared.matrix.plannedTrials !== 210) throw new Error(`T4 requires exactly 210 trials; got ${prepared.matrix.plannedTrials}`);

    // 3. T4's own temporal trial loop; each trial retains its configured proof age,
    // replay delay, validity window, skew and exact-replay protocol controls.
    const temporalRun = await this.runWorkspace.create({ ...prepared, profile: 'research-matrix' });
    const results = [];
    for (const trial of temporalRun.matrix.trials) {
      results.push(await runTrial({ config: prepared.config, trial, runId: temporalRun.runId, rootDir: this.root, failureProcedure: new RedisProcessCrashProcedure(), smoke: false }));
    }
    const completed = await this.runWorkspace.finish(temporalRun, results, prepared.config);
    if (!completed.datasetValidation.valid) throw new Error('T4 temporal dataset validation failed');

    // 4. Publish the temporal run and deterministic control provenance separately.
    const datasets = [{ runId: temporalRun.runId, profile: 'research-matrix', expectedTrials: 210 }];
    const record = await this.writeTreatmentRecord('T4', datasets, {
      durabilityProfiles: durabilityProfiles.map((item) => item.id), protocolMatrix: protocolResult,
    });
    return Object.assign(this.result('T4', datasets, record), completed);
  }
}
