import test from 'node:test';
import assert from 'node:assert/strict';
import { planResume, deriveRunStatus, terminalStatusesForExperiment } from '../src/resume.mjs';

const matrix = {
  plannedTrials: 2,
  trials: [
    { trialId: 'trial-000001', durability: 'D0', failureModel: 'F1', ackToFaultMs: 100, repetition: 1 },
    { trialId: 'trial-000002', durability: 'D2', failureModel: 'F1', ackToFaultMs: 500, repetition: 1 },
  { trialId: 'trial-000003', durability: 'D3', failureModel: 'F1', ackToFaultMs: 1000, repetition: 1 },
  { trialId: 'trial-000004', durability: 'D0', failureModel: 'F1', ackToFaultMs: 2000, repetition: 1 },
],
};

function result(trialId, status, rerunOf = null) {
  return { trialId, status, factors: rerunOf ? { trialId, rerunOf } : { trialId } };
}

test('resume plan retries only the latest incomplete attempt and uses IDs beyond matrix IDs', () => {
  const results = [
    result('trial-000001', 'INFRA_FAILURE'),
    result('trial-000005', 'INFRA_FAILURE', 'trial-000001'),
    result('trial-000002', 'COMPLETED'),
    result('trial-000003', 'SECURITY_VIOLATION'),
  ];
  const plan = planResume(matrix, results);
  assert.deepEqual(plan.reruns.map((trial) => trial.trialId), ['trial-000006', 'trial-000004']);
  assert.equal(plan.reruns[0].rerunOf, 'trial-000001');
  assert.equal(plan.reruns[1].rerunOf, undefined);
  assert.deepEqual([...plan.initialTrialIds], ['trial-000004']);
});

test('resume plan does not retry a base trial whose latest rerun is terminal', () => {
  const results = [
    result('trial-000001', 'INFRA_FAILURE'),
    result('trial-000005', 'COMPLETED', 'trial-000001'),
    result('trial-000002', 'COMPLETED'),
    result('trial-000003', 'SECURITY_VIOLATION'),
    result('trial-000004', 'COMPLETED'),
  ];
  const plan = planResume(matrix, results);
  assert.deepEqual(plan.reruns, []);
  assert.equal(deriveRunStatus(matrix, results), 'COMPLETE');
});

test('resume plan retries the newest incomplete attempt of repeated reruns', () => {
  const results = [
    result('trial-000001', 'INFRA_FAILURE'),
    result('trial-000005', 'INFRA_FAILURE', 'trial-000001'),
    result('trial-000006', 'CLEANUP_FAILURE', 'trial-000001'),
  ];
  const plan = planResume(matrix, results);
  assert.equal(plan.reruns[0].trialId, 'trial-000007');
  assert.equal(plan.reruns[0].rerunOf, 'trial-000001');
});

test('resume plan includes planned trials that have no result directory', () => {
  const results = [result('trial-000001', 'COMPLETED')];
  const plan = planResume(matrix, results);
  assert.deepEqual(plan.reruns.map((trial) => trial.trialId), ['trial-000002', 'trial-000003', 'trial-000004']);
  assert.deepEqual([...plan.initialTrialIds], ['trial-000002', 'trial-000003', 'trial-000004']);
});


test('resume plan accounts for trial IDs already reserved in the ledger', () => {
  const results = [result('trial-000001', 'INFRA_FAILURE')];
  const plan = planResume(matrix, results, { existingTrialIds: ['trial-000009'] });
  assert.equal(plan.reruns[0].trialId, 'trial-000010');
});

test('run status is incomplete until each planned base has a terminal latest attempt', () => {
  const results = [
    result('trial-000001', 'INFRA_FAILURE'),
    result('trial-000005', 'COMPLETED', 'trial-000001'),
    result('trial-000002', 'COMPLETED'),
  ];
  assert.equal(deriveRunStatus(matrix, results), 'INCOMPLETE');
  results.push(result('trial-000003', 'SECURITY_VIOLATION'));
  results.push(result('trial-000004', 'COMPLETED'));
  assert.equal(deriveRunStatus(matrix, results), 'COMPLETE');
});


test('RQ2 temporal O3/INVALID_TRIAL is a resolved planned outcome, not a rerun candidate', () => {
  const rq2Terminal = terminalStatusesForExperiment('dpop-rq2-temporal-replay-exposure');
  const results = [
    result('trial-000001', 'SECURITY_VIOLATION'),
    result('trial-000002', 'INVALID_TRIAL'),
    result('trial-000003', 'INVALID_TRIAL'),
    result('trial-000004', 'SECURITY_VIOLATION'),
  ];
  const plan = planResume(matrix, results, { terminalStatuses: rq2Terminal });
  assert.deepEqual(plan.reruns, []);
  assert.equal(deriveRunStatus(matrix, results, { terminalStatuses: rq2Terminal }), 'COMPLETE');
});

test('INVALID_TRIAL remains non-terminal outside the RQ2 temporal protocol', () => {
  const otherProtocolStatuses = terminalStatusesForExperiment('dpop-redis-durability');
  const results = [
    result('trial-000001', 'COMPLETED'),
    result('trial-000002', 'INVALID_TRIAL'),
    result('trial-000003', 'SECURITY_VIOLATION'),
    result('trial-000004', 'COMPLETED'),
  ];
  const plan = planResume(matrix, results, { terminalStatuses: otherProtocolStatuses });
  assert.deepEqual(plan.reruns.map((trial) => trial.trialId), ['trial-000005']);
  assert.equal(deriveRunStatus(matrix, results, { terminalStatuses: otherProtocolStatuses }), 'INCOMPLETE');
});
