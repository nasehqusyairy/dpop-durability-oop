import { BaseTreatment } from './BaseTreatment.mjs';
import { loadTreatmentMatrix } from '../experiment/TreatmentMatrix.mjs';
import { runTrial } from '../trial.mjs';
import { RedisProcessCrashProcedure } from '../trials/RedisProcessCrashProcedure.mjs';

/** T5 owns the ledger recovery mitigation cohort and the separate factorial cohort. */
export class LedgerRecoveryGateTreatment extends BaseTreatment {
  async execute({ mitigationConfigPath, factorialConfigPath, primaryRunId, durabilityProfiles }) {
    this.step('T5 — Ledger-backed recovery gate');

    // 1. Authorize the frozen 80-trial RQ3 mitigation protocol.
    const mitigationAuthorizationPath = `results/rq3-v2-verified-execution-authorization-${this.stamp}.json`;
    await this.rq3Workflow.authorize(mitigationAuthorizationPath);
    const mitigationPrepared = await loadTreatmentMatrix(this.root, mitigationConfigPath, 'rq3', mitigationAuthorizationPath);
    if (mitigationPrepared.matrix.plannedTrials !== 80) throw new Error('T5 mitigation cohort must contain exactly 80 trials');

    // 2. T5 owns and executes every mitigation trial, including ledger restoration and gate verification.
    const mitigationRun = await this.runWorkspace.create({ ...mitigationPrepared, profile: 'rq3' });
    const mitigationResults = [];
    for (const trial of mitigationRun.matrix.trials) {
      mitigationResults.push(await runTrial({ config: mitigationPrepared.config, trial, runId: mitigationRun.runId, rootDir: this.root, failureProcedure: new RedisProcessCrashProcedure(), smoke: false }));
    }
    const mitigationCompleted = await this.runWorkspace.finish(mitigationRun, mitigationResults, mitigationPrepared.config);
    if (!mitigationCompleted.datasetValidation.valid) throw new Error('T5 RQ3 mitigation dataset validation failed');

    // 3. Authorize the independent 160-trial D1/D3 factorial matrix.
    const factorialAuthorizationPath = `results/research-matrix-authorization-t5-rq3-factorial-${this.stamp}.json`;
    await this.researchAuthorizer.authorize(factorialConfigPath, factorialAuthorizationPath);
    const factorialPrepared = await loadTreatmentMatrix(this.root, factorialConfigPath, 'research-matrix', factorialAuthorizationPath);
    if (factorialPrepared.matrix.plannedTrials !== 160) throw new Error('T5 factorial cohort must contain exactly 160 trials');

    // 4. T5's own factorial trial loop; no other treatment owns these executions.
    const factorialRun = await this.runWorkspace.create({ ...factorialPrepared, profile: 'research-matrix' });
    const factorialResults = [];
    for (const trial of factorialRun.matrix.trials) {
      factorialResults.push(await runTrial({ config: factorialPrepared.config, trial, runId: factorialRun.runId, rootDir: this.root, failureProcedure: new RedisProcessCrashProcedure(), smoke: false }));
    }
    const factorialCompleted = await this.runWorkspace.finish(factorialRun, factorialResults, factorialPrepared.config);
    if (!factorialCompleted.datasetValidation.valid) throw new Error('T5 factorial dataset validation failed');

    // 5. Audit primary versus mitigation evidence without pooling the RQ3 cohort into RQ1/RQ2.
    const auditPath = `docs/audit/rq3-workflow-final-audit-${this.stamp}.json`;
    const auditStatus = await this.rq3Workflow.audit(primaryRunId, mitigationRun.runId, auditPath);
    if (auditStatus !== 0) throw new Error(`RQ3 final integrity audit failed with status ${auditStatus}`);

    // 6. Publish both T5 cohorts as separate source datasets under one treatment index.
    const datasets = [
      { runId: mitigationRun.runId, profile: 'rq3', expectedTrials: 80 },
      { runId: factorialRun.runId, profile: 'research-matrix', expectedTrials: 160 },
    ];
    const record = await this.writeTreatmentRecord('T5', datasets, {
      audit: auditPath, durabilityProfiles: durabilityProfiles.map((item) => item.id), totalExpectedTrials: 240,
    });
    return this.result('T5', datasets, record, { audit: auditPath, totalExpectedTrials: 240 });
  }
}
