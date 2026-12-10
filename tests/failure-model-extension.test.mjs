import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, validateConfig, FAILURE_MODELS } from '../src/config.mjs';
import { buildMatrix, validateMatrix } from '../src/matrix.mjs';
import { DockerRedis } from '../src/docker-redis.mjs';
import { LAZYFS_COMMIT } from '../src/lazyfs.mjs';
import { FAILOVER_REDIS_COMMAND_TIMEOUT_MS, waitRedisRole } from '../src/trials/TrialReadiness.mjs';

test('extended failure matrix contains 240 D0/D2/D3 × F2/F4 trials', async () => {
  const { config } = await loadConfig(new URL('../configs/confirmatory/failure-model-extension-f2-f4.json', import.meta.url));
  const checked = validateConfig(config, { requireApproval: true });
  assert.equal(checked.valid, true, checked.errors.join('; '));
  assert.equal(config.lazyfs.commit, LAZYFS_COMMIT, 'extension config must pin the LazyFS source used by the runner');
  const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed });
  assert.equal(matrix.plannedTrials, 240);
  assert.equal(validateMatrix(matrix).valid, true);
  assert.deepEqual(FAILURE_MODELS, new Set(['F1', 'F2', 'F4']));
  assert.equal(matrix.trials.filter((trial) => trial.failureModel === 'F2').length, 120);
  assert.equal(matrix.trials.filter((trial) => trial.failureModel === 'F4').length, 120);
});

test('F4 smoke config is explicitly TESTING and limited to one disposable trial', async () => {
  const { config } = await loadConfig(new URL('../configs/f4-smoke.json', import.meta.url));
  const checked = validateConfig(config, { requireApproval: true });
  assert.equal(checked.valid, true, checked.errors.join('; '));
  assert.equal(buildMatrix(config).plannedTrials, 1);
  assert.equal(config.redisFailover.status, 'TESTING');
});

test('Redis replica config adds only the validated replicaof directive', () => {
  const redis = new DockerRedis({
    experimentId: 'dpop-test', trialId: 'trial-000001', runId: 'run-20261130t000000-abcdef', rootDir: '/tmp/dpop-test',
    containerSuffix: 'replica', networkNameOverride: 'dpop-net-test', replicaOf: { host: 'dpop-primary', port: 6379 },
    durability: 'D2', treatment: { status: 'APPROVED', save: [], appendonly: 'yes', appendfsync: 'everysec' },
  });
  const config = redis.renderConfig();
  assert.match(config, /^replicaof dpop-primary 6379$/m);
  assert.match(config, /^appendfsync everysec$/m);
  assert.equal(redis.ownsNetwork, false);
});


test('F4 promotion uses a bounded 10-second Redis command timeout', () => {
  assert.equal(FAILOVER_REDIS_COMMAND_TIMEOUT_MS, 10_000);
});

test('F4 promotion verification waits for Redis to report master role', async () => {
  const replies = [
    '# Replication\r\nrole:slave\r\nmaster_link_status:down\r\n',
    '# Replication\r\nrole:master\r\nconnected_slaves:0\r\n',
  ];
  const fakeRedis = { info: async () => replies.shift() };
  const role = await waitRedisRole(fakeRedis, 'master', 500);
  assert.equal(role.role, 'master');
});

test('F4 promotion verification fails if Redis never reaches master role', async () => {
  const fakeRedis = { info: async () => '# Replication\r\nrole:slave\r\n' };
  await assert.rejects(() => waitRedisRole(fakeRedis, 'master', 150), /did not become master/);
});
