import { BaseTreatment } from './BaseTreatment.mjs';
import { loadTreatmentMatrix } from '../experiment/TreatmentMatrix.mjs';
import { runTrial } from '../trial.mjs';
import { PrimaryReplicaFailoverProcedure } from '../trials/PrimaryReplicaFailoverProcedure.mjs';

/** T3 owns the controlled replica-lag cohort and projects F4 from T2's shared source run. */
export class PrimaryReplicaFailoverTreatment extends BaseTreatment {
  async execute({ extensionRun, configPath, durabilityProfiles, parameters }) {
    this.step('T3 — Redis primary/replica failover');

    // 1. Validate that the shared immutable extension run is available for F4 selection.
    if (!extensionRun?.runId) throw new Error('T3 requires T2 shared F2/F4 extension run');
    const extensionStratum = { runId: extensionRun.runId, profile: 'failure-matrix', factorFilter: { failureModel: 'F4' }, expectedTrials: 120 };

    // 2. Authorize and reconstruct the separate controlled replica-lag matrix.
    const authorizationPath = `results/research-matrix-authorization-t3-f3-replica-lag-${this.stamp}.json`;
    await this.researchAuthorizer.authorize(configPath, authorizationPath);
    const prepared = await loadTreatmentMatrix(this.root, configPath, 'research-matrix', authorizationPath);
    if (prepared.matrix.plannedTrials !== 240 || !prepared.matrix.trials.every((trial) => trial.failureModel === 'F4')) {
      throw new Error('T3 controlled replica-lag matrix must contain exactly 240 F4 trials');
    }

    // 3. T3 creates its own run and executes every controlled lag trial.
    const controlledLagRun = await this.runWorkspace.create({ ...prepared, profile: 'research-matrix' });
    const results = [];
    for (const trial of controlledLagRun.matrix.trials) {
      results.push(await runTrial({ config: prepared.config, trial, runId: controlledLagRun.runId, rootDir: this.root, failureProcedure: new PrimaryReplicaFailoverProcedure(), smoke: false }));
    }
    const completed = await this.runWorkspace.finish(controlledLagRun, results, prepared.config);
    if (!completed.datasetValidation.valid) throw new Error('T3 controlled replica-lag dataset validation failed');

    // 4. Preserve the F4 source stratum and controlled-lag cohort as distinct provenance inputs.
    const controlledLagStratum = { runId: controlledLagRun.runId, profile: 'research-matrix', expectedTrials: 240 };
    const datasets = [extensionStratum, controlledLagStratum];
    const record = await this.writeTreatmentRecord('T3', datasets, {
      failureModelAlias: 'F3', sourceFailureModel: 'F4',
      durabilityProfiles: durabilityProfiles.map((item) => item.id), parameters, totalExpectedTrials: 360,
    });
    return this.result('T3', datasets, record, { totalExpectedTrials: 360, failureModelAlias: 'F3' });
  }
}
