import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectReplayState, validateRestorationEvidence } from '../src/trials/TrialReadiness.mjs';
import { classifyReplayOutcome } from '../src/oracle.mjs';

test('RQ3 recovery measurement distinguishes post-restart absence from post-restoration presence', async () => {
  let value = null;
  let pttl = -2;
  const redis = {
    async get() { return value; },
    async pttl() { return pttl; },
  };

  const afterRestart = await inspectReplayState(redis, 'replay-key');
  assert.equal(afterRestart.keyPresent, false);
  assert.equal(afterRestart.pttlMs, -2);

  // Simulate the ledger-backed restore operation having restored the key.
  value = '1';
  pttl = 64_000;
  const afterRestoration = await inspectReplayState(redis, 'replay-key');
  assert.equal(afterRestoration.keyPresent, true);
  assert.equal(afterRestoration.pttlMs, 64_000);

  // The classifier's evidence must use the post-restoration snapshot.
  assert.notEqual(afterRestart.keyPresent, afterRestoration.keyPresent);
  const replayRejected = { status: 401, body: { reason: 'replay_detected' } };
  assert.equal(classifyReplayOutcome({ response: replayRejected, recoveredStatePresent: afterRestart.keyPresent }).oracle, 'O5');
  assert.equal(classifyReplayOutcome({ response: replayRejected, recoveredStatePresent: afterRestoration.keyPresent }).oracle, 'O1');
});

test('state snapshot is absent when the value exists but TTL is expired/invalid', async () => {
  const redis = { async get() { return '1'; }, async pttl() { return -2; } };
  const snapshot = await inspectReplayState(redis, 'replay-key');
  assert.equal(snapshot.valuePresent, true);
  assert.equal(snapshot.keyPresent, false);
});

test('restoredCount=1 requires Redis key evidence and positive TTL', () => {
  assert.deepEqual(validateRestorationEvidence({ restoredCount: 1 }, { keyPresent: true, value: '1', pttlMs: 1234 }), { valid: true, reason: null });
  assert.deepEqual(validateRestorationEvidence({ restoredCount: 1 }, { keyPresent: false, value: null, pttlMs: -2 }), { valid: false, reason: 'restored_count_without_present_key_and_positive_ttl' });
  assert.deepEqual(validateRestorationEvidence({ restoredCount: 1 }, { keyPresent: true, value: '1', pttlMs: 0 }), { valid: false, reason: 'restored_count_without_present_key_and_positive_ttl' });
  assert.deepEqual(validateRestorationEvidence({ restoredCount: 2 }, { keyPresent: true, value: '1', pttlMs: 1234 }), { valid: false, reason: 'unexpected_restored_count_for_single_trial_key' });
});
