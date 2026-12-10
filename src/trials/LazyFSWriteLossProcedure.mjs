import path from 'node:path';
import { DockerInstrument } from '../instruments/DockerInstrument.mjs';
import { LazyFSInstrument } from '../instruments/LazyFSInstrument.mjs';

/** F2 procedure: clear unsynced LazyFS cache, stop Redis, verify unmount, then recreate recovery mount/Redis. */
export class LazyFSWriteLossProcedure {
  failureModel = 'F2';
  async execute(c) {
    const completion = await c.lazyfs.clearCache();
    const cacheClearedNs = process.hrtime.bigint();
    await c.event('lazyfs_cache_cleared', { command: 'lazyfs::clear-cache', completion, cacheClearedMonotonicNs: cacheClearedNs.toString() });
    c.faultResult = await c.redisInfra.killForF1();
    c.faultCompletedNs = process.hrtime.bigint();
    await c.event('fault_completed', {
      faultModel: 'F2', command: 'lazyfs::clear-cache+redis-stop', completion,
      redisExitCode: c.faultResult.exitCode, redisFinishedAt: c.faultResult.finishedAt,
      faultCompletedMonotonicNs: c.faultCompletedNs.toString(),
    });
    await c.event('redis_stopped_after_lazyfs_fault', { redisExitCode: c.faultResult.exitCode, redisFinishedAt: c.faultResult.finishedAt });
    await c.redisInfra.captureLogs(path.join(c.trialDir, 'redis-initial-container.log'));
    await c.redisInfra.cleanup();
    c.lazyfsFaultPostconditions = await c.lazyfs.unmountAndVerify(c.trial.durability);
    await c.event('lazyfs_shutdown_postconditions', c.lazyfsFaultPostconditions);
    c.lazyfs = null;

    c.restartRequestedNs = process.hrtime.bigint();
    await c.event('redis_restart_requested', { restartMonotonicNs: c.restartRequestedNs.toString(), recoveryMode: 'fresh_lazyfs_mount_and_redis_container' });
    const recoveryLazyfs = new LazyFSInstrument({ rootDir: c.runDir, trialId: c.trial.trialId, role: 'recovery' });
    const recoveryMount = await recoveryLazyfs.start();
    c.lazyfs = recoveryLazyfs;
    await c.event('lazyfs_recovery_mount_ready', { lazyfs: recoveryMount });
    c.redisInfra = new DockerInstrument({
      experimentId: c.config.experimentId, trialId: c.trial.trialId, runId: c.runId,
      rootDir: c.runDir, dataDirOverride: recoveryMount.mountDir, containerSuffix: 'recovery',
      durability: c.trial.durability, image: c.config.redis.image, treatment: c.treatment,
      allowTestingTreatment: c.config.purpose === 'integration-smoke',
    });
    c.redisInfras.push(c.redisInfra);
    const recoveredIdentity = await c.redisInfra.start();
    await c.event('redis_recreated_for_recovery', { infrastructure: recoveredIdentity });
    c.redis.port = recoveredIdentity.port;
    c.serverRedis.port = recoveredIdentity.port;
    return c;
  }
}
