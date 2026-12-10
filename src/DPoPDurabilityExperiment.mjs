import path from 'node:path';
import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { RunWorkspace } from './experiment/RunWorkspace.mjs';
import { ResearchMatrixAuthorizer } from './experiment/ResearchMatrixAuthorizer.mjs';
import { FailureMatrixAuthorization } from './experiment/FailureMatrixAuthorization.mjs';
import { FailureCohortCombiner } from './experiment/FailureCohortCombiner.mjs';
import { RQ2ProtocolMatrix } from './experiment/RQ2ProtocolMatrix.mjs';
import { RQ3WorkflowService } from './experiment/RQ3WorkflowService.mjs';
import { DURABILITY_PROFILES, FAILURE_MODELS, TREATMENT_CONFIGS } from './experiment/ExperimentConfiguration.mjs';
import { ExperimentTreatments } from './treatments/ExperimentTreatments.mjs';
import { validateRunDataset } from './dataset.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const makeStamp = () => new Date().toISOString().replaceAll(/[-:.]/g, '').replace('Z', 'Z');

/** Main research protocol: this class presents the experiment in diagram order. */
export class DPoPDurabilityExperiment {
  constructor({ root = ROOT } = {}) {
    this.root = root;
    this.stamp = process.env.RUN_ALL_STAMP || makeStamp();
    this.startedAtMs = Date.now();
    this.runWorkspace = new RunWorkspace(root);
    this.researchAuthorizer = new ResearchMatrixAuthorizer(root);
    this.failureMatrixAuthorization = new FailureMatrixAuthorization(root);
    this.protocolMatrix = new RQ2ProtocolMatrix(root);
    this.rq3Workflow = new RQ3WorkflowService();
    this.cohortCombiner = new FailureCohortCombiner(root);
    this.durabilityProfiles = DURABILITY_PROFILES;
    this.failureModels = FAILURE_MODELS;
  }

  async acquireLock() {
    const results = path.join(this.root, 'results');
    await mkdir(results, { recursive: true, mode: 0o700 });
    const lockPath = path.join(results, '.run-all.lock');
    try { this.lockHandle = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previousPid = Number((await readFile(lockPath, 'utf8').catch(() => '')).trim());
      let alive = false;
      if (Number.isInteger(previousPid) && previousPid > 0) { try { process.kill(previousPid, 0); alive = true; } catch (probe) { alive = probe.code === 'EPERM'; } }
      if (alive) throw new Error(`Another run-all process is active (PID ${previousPid}).`);
      await unlink(lockPath);
      this.lockHandle = await open(lockPath, 'wx', 0o600);
    }
    await this.lockHandle.writeFile(`${process.pid}\n`);
  }

  async releaseLock() {
    await this.lockHandle?.close();
    await unlink(path.join(this.root, 'results/.run-all.lock')).catch(() => {});
  }

  async ensurePreflight() {
    const directory = path.join(this.root, 'results', 'preflight');
    const { readdir } = await import('node:fs/promises');
    const files = (await readdir(directory).catch(() => [])).filter((name) => name.startsWith('preflight-') && name.endsWith('.json')).sort();
    if (!files.length) throw new Error('Preflight has not been run. Execute `npm run preflight` first.');
    const latestPath = path.join(directory, files.at(-1));
    const latest = JSON.parse(await readFile(latestPath, 'utf8'));
    const ageMs = Date.now() - Date.parse(latest.completedAtUtc ?? '');
    if (!Number.isFinite(ageMs) || ageMs > 24 * 60 * 60 * 1000) throw new Error('Preflight evidence is older than 24 hours. Run `npm run preflight` again.');
    if (latest.status !== 'PREFLIGHT_PASSED') throw new Error('Latest preflight report is not marked PREFLIGHT_PASSED.');
    const required = ['dpop-redis-durability', 'dpop-redis-durability-f4-smoke', 'dpop-redis-durability-f4-lag-smoke', 'dpop-rq2-temporal-smoke', 'dpop-rq3-gate-probe-smoke'];
    for (const id of required) { const runId = latest.smokeRuns?.[id]; if (!runId) throw new Error(`Preflight report is missing smoke evidence: ${id}`); const validation = await validateRunDataset(path.join(this.root, 'results', runId));
      if (!validation.valid) throw new Error(`Preflight smoke dataset invalid: ${runId}`); }
    console.log(`Preflight evidence: ${files.at(-1)}`);
  }

  async confirm() {
    if (!stdin.isTTY) throw new Error('Interactive terminal required for the single Y/n execution approval.');
    const rl = readline.createInterface({ input: stdin, output: stdout });
    const answer = (await rl.question('\nRun the complete experiment workflow (1,170 planned trials)? [Y/n] ')).trim().toLowerCase();
    rl.close();
    return answer === '' || answer === 'y' || answer === 'yes';
  }

  async main() {
    await this.acquireLock();
    try {
      await this.ensurePreflight();
      if (!await this.confirm()) { console.log('Cancelled. No experiment trials were started.'); return 0; }
      process.env.RUN_ALL_STAMP = this.stamp;
      process.env.DPOP_RUN_ALL_APPROVED = '1';

      const treatment = new ExperimentTreatments({
        root: this.root, runWorkspace: this.runWorkspace,
        researchAuthorizer: this.researchAuthorizer,
        failureMatrixAuthorization: this.failureMatrixAuthorization,
        rq3Workflow: this.rq3Workflow,
        stamp: this.stamp, startedAtMs: this.startedAtMs,
      });
      const config = TREATMENT_CONFIGS;
      const parameters = { repetitions: 10, primaryAckToFaultMs: [100, 500, 2000, 10000], f2RefinementAckToFaultMs: [750, 1000, 1250, 1500] };

      // T1 — Redis process crash/restart.
      const treatment1 = await treatment.redisProcessCrashOrRestart({ configPath: config.primary, durabilityProfiles: this.durabilityProfiles, failureModels: this.failureModels });
      await treatment1.validate();

      // T2 executes the shared frozen F2/F4 matrix, its F2 refinement, and retains the F4 source for T3.
      const treatment2 = await treatment.lazyfsWriteLoss({ extensionConfigPath: config.failureExtension, configPath: config.f2Refinement, durabilityProfiles: this.durabilityProfiles, parameters });
      await treatment2.validate();

      // T3 reuses the already validated F4 stratum; the frozen shared matrix is not executed twice.
      const treatment3 = await treatment.primaryReplicaFailover({ extensionRun: treatment2.sharedExtensionRun, configPath: config.f3ReplicaLag, durabilityProfiles: this.durabilityProfiles, parameters });
      await treatment3.validate();

      // T4 — temporal replay exposure and deterministic protocol controls.
      const treatment4 = await treatment.temporalReplayExposure({ configPath: config.temporal, durabilityProfiles: this.durabilityProfiles, protocolMatrix: this.protocolMatrix });
      await treatment4.validate();

      // T5 — ledger-backed recovery gate and factorial cohort.
      const treatment5 = await treatment.ledgerRecoveryGate({ mitigationConfigPath: config.rq3Mitigation, factorialConfigPath: config.rq3Factorial, primaryRunId: treatment1.runId, durabilityProfiles: this.durabilityProfiles });
      await treatment5.validate();

      const combinedOutput = `analysis/outputs/failure-model-comparison-${this.stamp}`;
      const combined = await this.cohortCombiner.combine(treatment1.runId, treatment2.sharedExtensionRun.runId, combinedOutput);
      const summary = {
        schemaVersion: 1, workflow: 'DPoPDurabilityExperiment', stamp: this.stamp,
        plannedTrials: 1170, completedAtUtc: new Date().toISOString(), combinedFailureDataset: combinedOutput,
        combinedFailureTrialCount: combined.trialCount,
        treatments: [treatment1, treatment2, treatment3, treatment4, treatment5].map((item) => item.toJSON()),
        note: 'D1/F3 are presentation aliases for frozen source identifiers D0/F4; source configs and historical run records remain unchanged for provenance integrity.',
      };
      const summaryPath = path.join(this.root, 'results', `experiment-summary-${this.stamp}.json`);
      await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      console.log('\nEXPERIMENT WORKFLOW COMPLETED');
      console.log(`Summary: ${path.relative(this.root, summaryPath)}`);
      return 0;
    } finally {
      delete process.env.DPOP_RUN_ALL_APPROVED;
      await this.releaseLock();
    }
  }
}
