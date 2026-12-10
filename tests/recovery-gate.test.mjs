import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/ledger.mjs';
import { remainingReplayTtlMs, restoreFromLedger } from '../src/recovery-gate.mjs';

const TRIAL = 'trial-000001';
const KEY = 'dpop:replay:test-key';

class MockRedis {
  constructor(initial = null) { this.value = initial; this.expiry = initial ? 165_000 : -2; this.setCalls = []; this.expireCalls = []; this.delCalls = []; this.failExpire = false; }
  async get() { return this.value; }
  async setNxPxAt(key, value, expiry) { this.setCalls.push({ key, value, expiry }); if (this.value !== null) return null; this.value = value; this.expiry = Number(expiry); return 'OK'; }
  async pexpireAt(key, expiry) { this.expireCalls.push({ key, expiry }); if (this.failExpire) throw new Error('injected pexpire failure'); if (this.value === null) return 0; this.expiry = Number(expiry); return 1; }
  async pexpireTime() { return this.value === null ? -2 : this.expiry; }
  async del() { this.delCalls.push(KEY); const existed = this.value !== null; this.value = null; this.expiry = -2; return existed ? 1 : 0; }
}

async function makeLedger(t, expiryMs) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dpop-recovery-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const ledger = await new Ledger(ledgerPath).open();
  await ledger.append({ trialId: TRIAL, eventType: 'http_acceptance_ack', httpAck: true, redisAck: true, replayKey: KEY });
  await ledger.append({
    trialId: TRIAL,
    eventType: 'pre_fault_state_inspection',
    replayKey: KEY,
    keyPresent: true,
    pttlMs: 65_000,
    replayKeyExpiresAtUnixMs: String(expiryMs),
  });
  await ledger.close();
  return ledgerPath;
}

async function restore(t, { nowMs, expiryMs, redis = new MockRedis() }) {
  const ledgerPath = await makeLedger(t, expiryMs);
  const gate = { open: true, setGate(value) { this.open = value; } };
  const events = [];
  const result = await restoreFromLedger({
    ledgerPath,
    redis,
    gate,
    currentTrialId: TRIAL,
    currentReplayKey: KEY,
    nowMs: async () => nowMs,
    event: async (eventType, detail) => events.push({ eventType, ...detail }),
  });
  return { gate, redis, events, result };
}

test('recovery restore uses only the remaining TTL well before original expiry', async (t) => {
  const value = await restore(t, { expiryMs: 100_000, nowMs: 40_000 });
  assert.equal(value.redis.setCalls[0].expiry, '100000');
  assert.notEqual(value.redis.setCalls[0].expiry - 40_000, 65_000);
  assert.equal(value.redis.expiry, 100_000);
  assert.equal(value.gate.open, true);
});

test('recovery restore preserves the short remaining TTL near expiry', async (t) => {
  const value = await restore(t, { expiryMs: 100_000, nowMs: 99_500 });
  assert.equal(value.redis.setCalls[0].expiry - 99_500, 500);
  assert.equal(value.redis.expiry, 100_000);
});

test('key at its expiration deadline is not restored', async (t) => {
  const value = await restore(t, { expiryMs: 100_000, nowMs: 100_000 });
  assert.equal(value.redis.setCalls.length, 0);
  assert.equal(value.redis.value, null);
  assert.equal(value.result.expiredCount, 1);
});

test('key after its expiration deadline is not restored', async (t) => {
  const value = await restore(t, { expiryMs: 100_000, nowMs: 100_001 });
  assert.equal(value.redis.setCalls.length, 0);
  assert.equal(value.redis.value, null);
  assert.equal(value.gate.open, true);
});

test('stale recovered state is removed after its ledger deadline', async (t) => {
  const redis = new MockRedis('1');
  const value = await restore(t, { expiryMs: 100_000, nowMs: 100_000, redis });
  assert.equal(redis.setCalls.length, 0);
  assert.equal(redis.delCalls.length, 1);
  assert.equal(redis.value, null);
  assert.equal(value.result.expiredCount, 1);
});

test('existing recovered key is clamped to its original remaining lifetime', async (t) => {
  const value = await restore(t, { expiryMs: 100_000, nowMs: 99_000, redis: new MockRedis('1') });
  assert.equal(value.redis.setCalls.length, 0);
  assert.equal(value.redis.expireCalls[0].expiry, '100000');
  assert.equal(value.redis.expiry, 100_000);
});

test('restoration failure leaves the recovery gate closed', async (t) => {
  const redis = new MockRedis();
  redis.failExpire = true;
  const ledgerPath = await makeLedger(t, 100_000);
  const gate = { open: true, setGate(value) { this.open = value; } };
  const events = [];
  await assert.rejects(restoreFromLedger({
    ledgerPath,
    redis,
    gate,
    currentTrialId: TRIAL,
    currentReplayKey: KEY,
    nowMs: async () => 50_000,
    event: async (...args) => events.push(args),
  }), /injected pexpire failure/);
  assert.equal(gate.open, false);
  assert.equal(events.some(([type]) => type === 'recovery_gate_opened'), false);
});

test('remaining TTL treats zero and negative lifetime as expired', () => {
  assert.equal(remainingReplayTtlMs(2_000, 1_000), 1_000);
  assert.equal(remainingReplayTtlMs(1_000, 1_000), 0);
  assert.equal(remainingReplayTtlMs(999, 1_000), 0);
});
