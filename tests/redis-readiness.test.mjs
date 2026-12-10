import test from 'node:test';
import assert from 'node:assert/strict';
import { waitRedis, validateRedisTreatmentConfig } from '../src/trials/TrialReadiness.mjs';

const d2 = {
  appendonly: 'yes', appendfsync: 'everysec', save: [],
  'no-appendfsync-on-rewrite': 'no', 'auto-aof-rewrite-percentage': 100,
  'auto-aof-rewrite-min-size': '64mb', 'aof-use-rdb-preamble': 'yes',
};
const d3 = { ...d2, appendfsync: 'always' };
const settings = (treatment, minSize = '67108864') => ({
  save: '', appendonly: 'yes', appendfsync: treatment.appendfsync, dir: '/data',
  'no-appendfsync-on-rewrite': 'no', 'auto-aof-rewrite-percentage': '100',
  'auto-aof-rewrite-min-size': minSize, 'aof-use-rdb-preamble': 'yes',
});

test('D2 readiness accepts canonical byte value for 64mb', () => {
  assert.equal(validateRedisTreatmentConfig(settings(d2), d2, 'D2'), null);
});

test('D3 readiness accepts configured treatment', () => {
  assert.equal(validateRedisTreatmentConfig(settings(d3), d3, 'D3'), null);
});

test('readiness detects an actual AOF minimum-size mismatch', () => {
  assert.equal(validateRedisTreatmentConfig(settings(d2, '33554432'), d2, 'D2'), 'effective_auto-aof-rewrite-min-size_mismatch:D2');
});

test('readiness detects a missing setting instead of silently accepting it', () => {
  const incomplete = settings(d2);
  delete incomplete['aof-use-rdb-preamble'];
  assert.equal(validateRedisTreatmentConfig(incomplete, d2, 'D2'), 'effective_aof-use-rdb-preamble_mismatch:D2');
});

test('waitRedis requests every setting it validates', async () => {
  const requested = [];
  const mockRedis = {
    async ping() { return 'PONG'; },
    async info() { return 'redis_version:7.4.0\r\n'; },
    async configGet(...keys) {
      requested.push(...keys);
      const cfg = settings(d2);
      return keys.flatMap((key) => [key, cfg[key]]);
    },
  };
  const result = await waitRedis(mockRedis, '7.4.0', 'D2', d2, 100);
  assert.equal(result.version, '7.4.0');
  assert.ok(requested.includes('auto-aof-rewrite-min-size'));
  assert.ok(requested.includes('aof-use-rdb-preamble'));
});
