import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/ledger.mjs';
import { canonicalJson, sha256 } from '../src/config.mjs';
import { exportRun, validateRunDataset } from '../src/dataset.mjs';

const FACTORS = { trialId: 'trial-000001', ackToFaultMs: 100, durability: 'D0', failureModel: 'F1', mitigation: 'none', replayStateTtlMs: 65_000, repetition: 1 };

function makeResult({ oracle = 'O1', status = 'COMPLETED', trialId = FACTORS.trialId } = {}) {
  const result = {
    schemaVersion: 1,
    experimentId: 'test-experiment',
    runId: 'run-test-000001',
    trialId,
    status,
    oracle,
    factors: { ...FACTORS, trialId },
    proofIdHash: 'proof-hash',
    redisAck: oracle !== 'O4',
    httpAck: oracle !== 'O4',
    preFaultStatePresent: oracle !== 'O4',
    recoveredStatePresent: oracle === 'O1',
    replayStatus: oracle === 'O1' ? 401 : oracle === 'O2' ? 200 : oracle === 'O5' ? 418 : null,
    replayReason: oracle === 'O1' ? 'replay_detected' : oracle === 'O2' ? 'proof_accepted' : oracle === 'O5' ? 'unexpected_response' : null,
    classificationReason: oracle === 'O5' ? 'unexpected_or_ambiguous_response:418:unexpected_response' : undefined,
    replayStatePttlMs: oracle === 'O1' ? 60_000 : -2,
    actualAckToFaultMs: oracle === 'O4' ? null : 100,
    faultCompletionMs: oracle === 'O4' ? null : 200,
    recoveryDurationMs: oracle === 'O4' ? null : 50,
    cleanupStatus: 'VERIFIED_CONTAINER_NETWORK_AND_MOUNT_REMOVED',
    startedAt: '2026-11-22T10:00:00.000Z',
    finishedAt: '2026-11-22T10:00:01.000Z',
    dataIntegrity: 'NOT_APPLICABLE_TO_REDIS_VOLATILE_STATE',
    smoke: true,
  };
  if (oracle === 'O4') delete result.proofIdHash;
  return result;
}

async function makeRun(t, { oracle = 'O1', status, trialId, includePartialAck = false } = {}) {
  const runDir = await mkdtemp(path.join(os.tmpdir(), 'dpop-dataset-'));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const result = makeResult({ oracle, status: status ?? (oracle === 'O4' ? 'INFRA_FAILURE' : 'COMPLETED'), trialId });
  if (oracle === 'O4' && includePartialAck) {
    result.proofIdHash = 'proof-hash';
    delete result.redisAck;
    delete result.httpAck;
    delete result.preFaultStatePresent;
  }
  const dirId = FACTORS.trialId;
  await mkdir(path.join(runDir, 'trials', dirId), { recursive: true });
  await writeFile(path.join(runDir, 'trials', dirId, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  const matrix = { plannedTrials: 1, matrixHash: 'fixture-matrix-hash', trials: [{ ...result.factors, trialId: dirId }] };
  const manifest = { runId: result.runId, experimentId: result.experimentId, plannedTrials: 1, matrixHash: matrix.matrixHash };
  await writeFile(path.join(runDir, 'matrix.json'), JSON.stringify(matrix));
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify(manifest));

  const ledger = await new Ledger(path.join(runDir, 'ledger.jsonl')).open();
  const common = { experimentId: result.experimentId, runId: result.runId, trialId: dirId, durability: 'D0', failureModel: 'F1', mitigation: 'none', targetDeltaMs: 100 };
  await ledger.append({ ...common, eventType: 'trial_initialized' });
  if (oracle === 'O4') {
    if (includePartialAck) {
      await ledger.append({ ...common, eventType: 'http_acceptance_ack', redisAck: true, httpAck: true, proofIdHash: 'proof-hash', status: 200, replayKey: 'dpop:replay:test' });
      await ledger.append({ ...common, eventType: 'pre_fault_state_inspection', keyPresent: true, pttlMs: 64_000 });
    }
    await ledger.append({ ...common, eventType: 'trial_infrastructure_failure', errorCode: 'injected_failure' });
  } else {
    await ledger.append({ ...common, eventType: 'http_acceptance_ack', redisAck: true, httpAck: true, proofIdHash: 'proof-hash', status: 200, replayKey: 'dpop:replay:test' });
    await ledger.append({ ...common, eventType: 'pre_fault_state_inspection', keyPresent: true, pttlMs: 64_000 });
    await ledger.append({ ...common, eventType: 'fault_requested', actualAckToFaultMs: 100, faultRequestedMonotonicNs: '1000000000' });
    await ledger.append({ ...common, eventType: 'fault_completed', faultCompletedMonotonicNs: '1200000000' });
    await ledger.append({ ...common, eventType: 'recovery_ready', recoveryDurationMs: 50 });
    await ledger.append({ ...common, eventType: 'recovered_state_inspection', keyPresent: oracle === 'O1', pttlMs: oracle === 'O1' ? 60_000 : -2 });
    await ledger.append({ ...common, eventType: 'replay_response', proofIdHash: 'proof-hash', oracle, responseStatus: result.replayStatus, responseReason: result.replayReason, classificationReason: result.classificationReason, replayStateBeforeReplay: result.recoveredStatePresent, pttlBeforeReplayMs: result.replayStatePttlMs });
    await ledger.append({ ...common, eventType: 'trial_classified', oracle, trialStatus: status ?? 'COMPLETED' });
  }
  await ledger.append({ ...common, eventType: 'cleanup_completed', cleanupStatus: result.cleanupStatus });
  await ledger.close();
  await exportRun(runDir);
  return { runDir, result };
}

async function refreshExports(runDir) {
  await rm(path.join(runDir, 'raw'), { recursive: true, force: true });
  await exportRun(runDir);
}

test('consistent result, ledger, JSONL, and CSV validate', async (t) => {
  const { runDir } = await makeRun(t);
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.classification, 'VALID');
  assert.equal(report.outcomeCounts.O1, 1);
});


test('PTTL is compared at the exact-replay measurement point, not the earlier recovery inspection', async (t) => {
  const { runDir, result } = await makeRun(t);
  result.replayStatePttlMs = 59_998;
  await writeFile(path.join(runDir, 'trials', FACTORS.trialId, 'result.json'), JSON.stringify(result));

  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  const events = (await readFile(ledgerPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const recoveryInspection = events.find((event) => event.eventType === 'recovered_state_inspection');
  recoveryInspection.pttlMs = 59_999;
  const replayResponse = events.find((event) => event.eventType === 'replay_response');
  replayResponse.pttlBeforeReplayMs = 59_998;
  let previous = '0'.repeat(64);
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    event.eventId = i + 1;
    delete event.eventHash;
    event.previousEventHash = previous;
    event.eventHash = sha256(canonicalJson(event));
    previous = event.eventHash;
  }
  const ledgerText = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(ledgerPath, ledgerText);
  await writeFile(path.join(runDir, 'raw', 'events.jsonl'), ledgerText);
  await refreshExports(runDir);

  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.classification, 'VALID');
});

test('result trial ID mismatch is detected', async (t) => {
  const { runDir, result } = await makeRun(t);
  result.trialId = 'trial-other';
  await writeFile(path.join(runDir, 'trials', FACTORS.trialId, 'result.json'), JSON.stringify(result));
  await refreshExports(runDir);
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /trial ID does not match directory/);
});

test('outcome and classification mismatch is detected', async (t) => {
  const { runDir, result } = await makeRun(t);
  result.status = 'INFRA_FAILURE';
  await writeFile(path.join(runDir, 'trials', FACTORS.trialId, 'result.json'), JSON.stringify(result));
  await refreshExports(runDir);
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /classification disagrees|inconsistent status/);
});

test('missing JSONL record is detected', async (t) => {
  const { runDir } = await makeRun(t);
  await writeFile(path.join(runDir, 'raw', 'trials.jsonl'), '');
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /missing from raw\/trials.jsonl/);
});

test('duplicate JSONL record is detected', async (t) => {
  const { runDir } = await makeRun(t);
  const file = path.join(runDir, 'raw', 'trials.jsonl');
  const content = await readFile(file, 'utf8');
  await writeFile(file, content + content);
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /duplicate trial ID/);
});

test('CSV and JSONL export mismatch is detected', async (t) => {
  const { runDir } = await makeRun(t);
  const file = path.join(runDir, 'raw', 'dataset.csv');
  const csv = await readFile(file, 'utf8');
  await writeFile(file, csv.replace('"COMPLETED"', '"SECURITY_VIOLATION"'));
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /dataset\.csv disagrees/);
});

test('valid but inconsistent ledger payload is detected', async (t) => {
  const { runDir } = await makeRun(t);
  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  const events = (await readFile(ledgerPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const ack = events.find((item) => item.eventType === 'http_acceptance_ack');
  ack.redisAck = false;
  let previous = '0'.repeat(64);
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    event.eventId = i + 1;
    delete event.eventHash;
    event.previousEventHash = previous;
    event.eventHash = sha256(canonicalJson(event));
    previous = event.eventHash;
  }
  const ledgerText = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(ledgerPath, ledgerText);
  await writeFile(path.join(runDir, 'raw', 'events.jsonl'), ledgerText);
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /redisAck disagrees/);
});

test('O4 infrastructure result remains retained and is not called research success', async (t) => {
  const { runDir } = await makeRun(t, { oracle: 'O4' });
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.outcomeCounts.O4, 1);
  assert.equal(report.infrastructureFailureCount, 1);
  assert.equal(report.researchConclusion, 'NOT_ASSESSED_BY_STRUCTURAL_VALIDATION');
});

test('O4 may rely on ACK and pre-fault evidence preserved in the ledger when the result path aborted', async (t) => {
  const { runDir } = await makeRun(t, { oracle: 'O4', includePartialAck: true });
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.outcomeCounts.O4, 1);
  assert.equal(report.infrastructureFailureCount, 1);
  assert.equal(report.researchConclusion, 'NOT_ASSESSED_BY_STRUCTURAL_VALIDATION');
});

test('hash-chain corruption remains invalid', async (t) => {
  const { runDir } = await makeRun(t);
  const file = path.join(runDir, 'ledger.jsonl');
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace('trial_initialized', 'trial_corrupted'));
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /hash mismatch/);
});

test('planned trial missing from result artifacts is detected as incomplete', async (t) => {
  const { runDir, result } = await makeRun(t);
  const expected = { ...result.factors, trialId: 'trial-000002' };
  const matrix = { plannedTrials: 2, matrixHash: 'matrix-hash', trials: [result.factors, expected] };
  const manifest = { runId: result.runId, experimentId: result.experimentId, plannedTrials: 2, matrixHash: matrix.matrixHash };
  await writeFile(path.join(runDir, 'matrix.json'), JSON.stringify(matrix));
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify(manifest));
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.equal(report.classification, 'INCOMPLETE');
  assert.match(report.errors.join(' '), /planned trial trial-000002 has no result record/);
});

test('unplanned result record is detected', async (t) => {
  const { runDir, result } = await makeRun(t);
  const matrix = { plannedTrials: 1, matrixHash: 'matrix-hash', trials: [result.factors] };
  const manifest = { runId: result.runId, experimentId: result.experimentId, plannedTrials: 1, matrixHash: matrix.matrixHash };
  await writeFile(path.join(runDir, 'matrix.json'), JSON.stringify(matrix));
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify(manifest));
  const unexpected = makeResult({ trialId: 'trial-000002' });
  await mkdir(path.join(runDir, 'trials', unexpected.trialId));
  await writeFile(path.join(runDir, 'trials', unexpected.trialId, 'result.json'), JSON.stringify(unexpected));
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, false);
  assert.match(report.errors.join(' '), /unexpected trial record absent from matrix/);
});


test('resume-style export creates immutable snapshots and refreshes the current projection', async (t) => {
  const { runDir, result } = await makeRun(t);
  const exportsDir = path.join(runDir, 'raw', 'exports');
  const index1 = JSON.parse(await readFile(path.join(exportsDir, 'index.json'), 'utf8'));
  assert.equal(index1.latestExportVersion, 1);
  const firstSnapshot = path.join(exportsDir, 'export-000001', 'trials.jsonl');
  const originalSnapshot = await readFile(firstSnapshot, 'utf8');

  const rerun = makeResult({ oracle: 'O2', status: 'SECURITY_VIOLATION', trialId: 'trial-000002' });
  rerun.factors = { ...rerun.factors, trialId: rerun.trialId, rerunOf: result.trialId };
  await mkdir(path.join(runDir, 'trials', rerun.trialId));
  await writeFile(path.join(runDir, 'trials', rerun.trialId, 'result.json'), `${JSON.stringify(rerun, null, 2)}\n`);

  const updated = await exportRun(runDir);
  assert.equal(updated.exportVersion, 2);
  assert.equal(updated.trialRows, 2);
  assert.equal(await readFile(firstSnapshot, 'utf8'), originalSnapshot);
  assert.equal((await readFile(path.join(runDir, 'raw', 'trials.jsonl'), 'utf8')).trim().split('\n').length, 2);
  const index2 = JSON.parse(await readFile(path.join(exportsDir, 'index.json'), 'utf8'));
  assert.equal(index2.latestExportVersion, 2);

  const repeated = await exportRun(runDir);
  assert.equal(repeated.exportVersion, 2);
  assert.equal(repeated.unchanged, true);
  assert.equal((await readdir(exportsDir)).filter((name) => name.startsWith('export-')).length, 2);
});

test('export refuses to overwrite a tampered current projection', async (t) => {
  const { runDir } = await makeRun(t);
  const file = path.join(runDir, 'raw', 'trials.jsonl');
  const text = await readFile(file, 'utf8');
  await writeFile(file, `${text}tampered\n`);
  await assert.rejects(exportRun(runDir), /disagrees with latest immutable snapshot/);
});

test('classification and CSV exports remain stable for O2 security violations', async (t) => {
  const { runDir } = await makeRun(t, { oracle: 'O2', status: 'SECURITY_VIOLATION' });
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.outcomeCounts.O2, 1);
  assert.equal(report.infrastructureFailureCount, 0);
});

test('O5 unexpected outcomes are retained and validated as quarantined', async (t) => {
  const { runDir } = await makeRun(t, { oracle: 'O5', status: 'QUARANTINED' });
  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.outcomeCounts.O5, 1);
});

test('RQ3 replay snapshot validates against post-restoration ledger evidence', async (t) => {
  const { runDir, result } = await makeRun(t);
  result.factors.mitigation = 'recovery_gate';
  const matrixPath = path.join(runDir, 'matrix.json');
  const matrix = JSON.parse(await readFile(matrixPath, 'utf8'));
  matrix.trials[0].mitigation = 'recovery_gate';
  await writeFile(matrixPath, JSON.stringify(matrix));
  result.replayStateSnapshotPhase = 'after_ledger_restoration';
  result.stateAfterRedisRestartPresent = false;
  result.stateAfterRedisRestartPttlMs = -2;
  result.stateAfterRestorationPresent = true;
  result.stateAfterRestorationPttlMs = 60_000;
  result.recoveredStatePresent = true;
  result.replayStatePttlMs = 60_000;
  result.recoveryGateProbe = { status: 503, reason: 'recovery_not_ready', passed: true };
  await writeFile(path.join(runDir, 'trials', FACTORS.trialId, 'result.json'), JSON.stringify(result));

  const ledgerPath = path.join(runDir, 'ledger.jsonl');
  const events = (await readFile(ledgerPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  for (const event of events) event.mitigation = 'recovery_gate';
  const postRestart = events.find((event) => event.eventType === 'recovered_state_inspection');
  postRestart.keyPresent = false;
  postRestart.pttlMs = -2;
  const replayIndex = events.findIndex((event) => event.eventType === 'replay_response');
  events.splice(replayIndex, 0,
    { eventType: 'recovery_gate_closed_probe', trialId: FACTORS.trialId, passed: true, responseStatus: 503, responseReason: 'recovery_not_ready' },
    { eventType: 'recovery_state_inspection_after_restore', trialId: FACTORS.trialId, keyPresent: true, valuePresent: true, pttlMs: 60_000, restoredCount: 1 },
  );
  let previous = '0'.repeat(64);
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    event.eventId = i + 1;
    delete event.eventHash;
    event.previousEventHash = previous;
    event.eventHash = sha256(canonicalJson(event));
    previous = event.eventHash;
  }
  const ledgerText = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  await writeFile(ledgerPath, ledgerText);
  await writeFile(path.join(runDir, 'raw', 'events.jsonl'), ledgerText);
  await refreshExports(runDir);

  const report = await validateRunDataset(runDir);
  assert.equal(report.valid, true, report.errors.join('; '));
  assert.equal(report.classification, 'VALID');
});
