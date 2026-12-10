import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyReplayOutcome } from '../src/oracle.mjs';

test('O1 requires replay rejection and recovered state present', () => {
  assert.deepEqual(classifyReplayOutcome({ response: { status: 401, body: { reason: 'replay_detected' } }, recoveredStatePresent: true, proofAgeAtReplayMs: 500 }), { oracle: 'O1', status: 'COMPLETED', reason: 'exact_replay_rejected_with_state_present' });
});

test('O2 requires exact proof accepted after state loss while still valid', () => {
  assert.equal(classifyReplayOutcome({ response: { status: 200, body: { reason: 'proof_accepted' } }, recoveredStatePresent: false, proofAgeAtReplayMs: 1000 }).oracle, 'O2');
});

test('contradictory replay response/state is O5', () => {
  assert.equal(classifyReplayOutcome({ response: { status: 401, body: { reason: 'replay_detected' } }, recoveredStatePresent: false, proofAgeAtReplayMs: 1000 }).oracle, 'O5');
  assert.equal(classifyReplayOutcome({ response: { status: 200, body: { reason: 'proof_accepted' } }, recoveredStatePresent: true, proofAgeAtReplayMs: 1000 }).oracle, 'O5');
});

test('expired or invalid proof rejection is O3', () => {
  assert.equal(classifyReplayOutcome({ response: { status: 401, body: { reason: 'proof_expired' } }, recoveredStatePresent: false, proofAgeAtReplayMs: 61000 }).oracle, 'O3');
});

test('infrastructure response is O4 and unknown behavior O5', () => {
  assert.equal(classifyReplayOutcome({ response: { status: 503, body: { reason: 'redis_unavailable' } }, recoveredStatePresent: false, proofAgeAtReplayMs: 1000 }).oracle, 'O4');
  assert.equal(classifyReplayOutcome({ response: { status: 418, body: { reason: 'teapot' } }, recoveredStatePresent: false, proofAgeAtReplayMs: 1000 }).oracle, 'O5');
});
