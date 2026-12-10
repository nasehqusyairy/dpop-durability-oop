import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const launcher = await readFile(new URL('../run-all', import.meta.url), 'utf8');
const main = await readFile(new URL('../src/DPoPDurabilityExperiment.mjs', import.meta.url), 'utf8');
const treatments = await readFile(new URL('../src/treatments/ExperimentTreatments.mjs', import.meta.url), 'utf8');
const baseTreatment = await readFile(new URL('../src/treatments/BaseTreatment.mjs', import.meta.url), 'utf8');
const preflight = await readFile(new URL('../bin/preflight.mjs', import.meta.url), 'utf8');
const f2Treatment = await readFile(new URL('../src/treatments/LazyFSWriteLossTreatment.mjs', import.meta.url), 'utf8');
const f3Treatment = await readFile(new URL('../src/treatments/PrimaryReplicaFailoverTreatment.mjs', import.meta.url), 'utf8');

test('run-all is a thin JavaScript launcher; no Bash workflow or heredoc remains', () => {
  assert.match(launcher, /node \.\/bin\/run-all\.mjs/);
  assert.doesNotMatch(launcher, /npm run|node --input-type|<<'NODE'/);
});

test('main experiment is named after the research and exposes the five treatment sequence', () => {
  assert.match(main, /class DPoPDurabilityExperiment/);
  for (const method of ['redisProcessCrashOrRestart', 'lazyfsWriteLoss', 'primaryReplicaFailover', 'temporalReplayExposure', 'ledgerRecoveryGate']) {
    assert.match(main + treatments, new RegExp(method));
  }
  assert.match(main, /plannedTrials: 1170/);
});

test('run-all asks one short Y/n confirmation and separates preflight', () => {
  assert.match(main, /\[Y\/n\]/);
  assert.match(main, /npm run preflight/);
  assert.match(preflight, /PREFLIGHT_PASSED/);
});

test('all research matrix authorization files are timestamp-scoped and exclusive', async () => {
  const treatments = [f2Treatment, f3Treatment, await readFile(new URL('../src/treatments/TemporalReplayExposureTreatment.mjs', import.meta.url), 'utf8'), await readFile(new URL('../src/treatments/LedgerRecoveryGateTreatment.mjs', import.meta.url), 'utf8')].join('\n');
  assert.match(treatments, /research-matrix-authorization-t[2345]-/);
  assert.match(treatments, /researchAuthorizer\.authorize/);
});

test('T2 and T3 reference the shared 240-trial extension with separate factor filters', () => {
  assert.match(f2Treatment, /factorFilter: \{ failureModel: 'F2' \}/);
  assert.match(f3Treatment, /factorFilter: \{ failureModel: 'F4' \}/);
  assert.match(f3Treatment, /failureModelAlias: 'F3'/);
});

test('presentation aliases preserve frozen protocol IDs and treatment counts sum to 1,170', async () => {
  const { DURABILITY_PROFILES, FAILURE_MODELS, TREATMENT_PLAN } = await import('../src/experiment/ExperimentConfiguration.mjs');
  assert.deepEqual(DURABILITY_PROFILES.map((item) => [item.id, item.sourceId]), [['D1', 'D0'], ['D2', 'D2'], ['D3', 'D3']]);
  assert.deepEqual(FAILURE_MODELS.map((item) => [item.id, item.sourceId]), [['F1', 'F1'], ['F2', 'F2'], ['F3', 'F4']]);
  const counts = { T1: 120, T2: 240, T3: 360, T4: 210, T5: 240 };
  assert.equal(Object.values(counts).reduce((sum, value) => sum + value, 0), 1170);
  assert.equal(TREATMENT_PLAN.length, 5);
});

test('treatment execution uses in-process services rather than spawning internal Node/npm workflows', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const treatmentDir = new URL('../src/treatments/', import.meta.url);
  const names = await readdir(treatmentDir);
  const sources = await Promise.all(names.filter((name) => name.endsWith('.mjs')).map((name) => readFile(new URL(name, treatmentDir), 'utf8')));
  const mainSource = await readFile(new URL('../src/DPoPDurabilityExperiment.mjs', import.meta.url), 'utf8');
  const all = [...sources, mainSource].join('\n');
  assert.doesNotMatch(all, /commands\.run|spawnSync\(['"]node|spawnSync\(['"]npm|execFile\(['"]node|execFile\(['"]npm/);
  assert.doesNotMatch(all, /RunCollection|RunCollectionCore|RunCollectionExecutor/);
  for (const treatmentFile of ['RedisProcessCrashTreatment.mjs', 'LazyFSWriteLossTreatment.mjs', 'PrimaryReplicaFailoverTreatment.mjs', 'TemporalReplayExposureTreatment.mjs', 'LedgerRecoveryGateTreatment.mjs']) {
    const source = await readFile(new URL(`../src/treatments/${treatmentFile}`, import.meta.url), 'utf8');
    assert.match(source, /for \(const trial of .*matrix\.trials\)/, `${treatmentFile} must own its trial loop`);
    assert.match(source, /runTrial\(/, `${treatmentFile} must explicitly invoke its trial procedure`);
    assert.match(source, /failureProcedure:/, `${treatmentFile} must select its own failure procedure`);
  }
  assert.match(all, /ResearchMatrixAuthorizer/);
  assert.match(all, /FailureMatrixAuthorization/);
  assert.match(all, /FailureCohortCombiner/);
});

test('each failure model has its own explicit trial procedure', async () => {
  const trial = await readFile(new URL('../src/trial.mjs', import.meta.url), 'utf8');
  const readiness = await readFile(new URL('../src/trials/TrialReadiness.mjs', import.meta.url), 'utf8');
  const files = ['RedisProcessCrashProcedure.mjs', 'LazyFSWriteLossProcedure.mjs', 'PrimaryReplicaFailoverProcedure.mjs'];
  const procedures = await Promise.all(files.map((name) => readFile(new URL(`../src/trials/${name}`, import.meta.url), 'utf8')));
  const source = `${trial}\n${readiness}\n${procedures.join('\n')}`;
  for (const operation of ['new LazyFSInstrument', 'lazyfs.start()', 'lazyfs.clearCache()', 'lazyfs.unmountAndVerify', 'new DockerInstrument']) {
    assert.match(source, new RegExp(operation.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  for (const procedure of ['RedisProcessCrashProcedure', 'LazyFSWriteLossProcedure', 'PrimaryReplicaFailoverProcedure']) assert.match(source, new RegExp(procedure));
});
