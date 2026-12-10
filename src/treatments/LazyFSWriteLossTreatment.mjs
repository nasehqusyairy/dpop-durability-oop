import path from 'node:path';
import { BaseTreatment } from './BaseTreatment.mjs';
import { loadTreatmentMatrix } from '../experiment/TreatmentMatrix.mjs';
import { runTrial } from '../trial.mjs';
import { LazyFSWriteLossProcedure } from '../trials/LazyFSWriteLossProcedure.mjs';
import { PrimaryReplicaFailoverProcedure } from '../trials/PrimaryReplicaFailoverProcedure.mjs';

/** T2 owns the shared F2/F4 extension run and the additional F2 timing refinement. */
export class LazyFSWriteLossTreatment extends BaseTreatment {
  async execute({ extensionConfigPath, configPath, durabilityProfiles, parameters }) {
    this.step('T2 — LazyFS unsynced-write-loss proxy');

    // 1. Authorize the frozen shared extension; authorization also checks F2/F4 smoke evidence.
    const extensionAuthorization = `results/failure-matrix-execution-authorization-${this.stamp}.json`;
    await this.failureMatrixAuthorization.authorize({ configRelativePath: extensionConfigPath, outputRelativePath: extensionAuthorization });
    const extensionPrepared = await loadTreatmentMatrix(this.root, extensionConfigPath, 'failure-matrix', extensionAuthorization);
    if (extensionPrepared.matrix.plannedTrials !== 240) throw new Error('The shared F2/F4 extension must contain exactly 240 trials');

    // 2. Create the shared run and execute each F2/F4 trial exactly once.
    const extensionRun = await this.runWorkspace.create({ ...extensionPrepared, profile: 'failure-matrix' });
    const extensionResults = [];
    const extensionProcedures = { F2: new LazyFSWriteLossProcedure(), F4: new PrimaryReplicaFailoverProcedure() };
    for (const trial of extensionRun.matrix.trials) {
      const failureProcedure = extensionProcedures[trial.failureModel];
      if (!failureProcedure) throw new Error(`T2 shared extension contains unsupported failure model ${trial.failureModel}`);
      extensionResults.push(await runTrial({ config: extensionPrepared.config, trial, runId: extensionRun.runId, rootDir: this.root, failureProcedure, smoke: false }));
    }
    const extensionCompleted = await this.runWorkspace.finish(extensionRun, extensionResults, extensionPrepared.config);
    if (!extensionCompleted.datasetValidation.valid) throw new Error('Shared F2/F4 extension dataset validation failed');

    // 3. Authorize the independent 120-trial F2 ACK-to-fault refinement.
    const refinementAuthorization = `results/research-matrix-authorization-t2-f2-refinement-${this.stamp}.json`;
    await this.researchAuthorizer.authorize(configPath, refinementAuthorization);
    const refinementPrepared = await loadTreatmentMatrix(this.root, configPath, 'research-matrix', refinementAuthorization);
    if (refinementPrepared.matrix.plannedTrials !== 120) throw new Error('T2 F2 refinement must contain exactly 120 trials');

    // 4. T2's own refinement trial loop. F2 trial lifecycle explicitly mounts LazyFS,
    // clears its cache at the fault point, verifies unmount, and creates the recovery mount.
    const refinementRun = await this.runWorkspace.create({ ...refinementPrepared, profile: 'research-matrix' });
    const refinementResults = [];
    for (const trial of refinementRun.matrix.trials) {
      if (trial.failureModel !== 'F2') throw new Error(`T2 refinement contains non-F2 trial ${trial.trialId}`);
      refinementResults.push(await runTrial({ config: refinementPrepared.config, trial, runId: refinementRun.runId, rootDir: this.root, failureProcedure: new LazyFSWriteLossProcedure(), smoke: false }));
    }
    const refinementCompleted = await this.runWorkspace.finish(refinementRun, refinementResults, refinementPrepared.config);
    if (!refinementCompleted.datasetValidation.valid) throw new Error('T2 refinement dataset validation failed');

    // 5. Publish only the F2 extension stratum plus the independent F2 refinement cohort.
    const datasets = [
      { runId: extensionRun.runId, profile: 'failure-matrix', factorFilter: { failureModel: 'F2' }, expectedTrials: 120 },
      { runId: refinementRun.runId, profile: 'research-matrix', expectedTrials: 120 },
    ];
    const record = await this.writeTreatmentRecord('T2', datasets, {
      failureModelAlias: 'F2', durabilityProfiles: durabilityProfiles.map((item) => item.id),
      parameters, totalExpectedTrials: 240,
    });
    const result = this.result('T2', datasets, record, { totalExpectedTrials: 240 });
    result.sharedExtensionRun = extensionRun;
    return result;
  }
}
