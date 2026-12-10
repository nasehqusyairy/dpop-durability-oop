import path from 'node:path';
import { writeFile } from 'node:fs/promises';

/** Owns reverse-order infrastructure teardown and durable trial-result persistence. */
export class TrialCleanupProcedure {
  async execute(c) {
    if (c.resource) await c.resource.close().catch(() => {});
    let cleanupError = null;
    for (const [index, infra] of [...c.redisInfras].reverse().entries()) {
      try {
        if (infra.containerId) await infra.captureLogs(path.join(c.trialDir, `redis-container-${index}.log`));
        if (infra.containerId || infra.networkName) await infra.cleanup();
      } catch (error) { cleanupError ??= error; }
    }
    try {
      if (c.lazyfs) {
        const postconditions = await c.lazyfs.cleanup(c.trial.durability);
        await c.event('lazyfs_final_cleanup', postconditions);
        c.lazyfs = null;
      }
    } catch (error) { cleanupError ??= error; }
    try {
      if (cleanupError) throw cleanupError;
      c.cleanupStatus = 'VERIFIED_CONTAINER_NETWORK_AND_MOUNT_REMOVED';
    } catch (error) {
      c.cleanupStatus = 'CLEANUP_FAILURE';
      c.result = { ...c.result, status: 'CLEANUP_FAILURE', cleanupErrorCode: c.safeErrorCode(error) };
    }
    c.result = { ...c.result, cleanupStatus: c.cleanupStatus, finishedAt: c.wallNow() };
    await writeFile(path.join(c.trialDir, 'result.json'), `${JSON.stringify(c.result, null, 2)}\n`, { flag: 'wx', mode: 0o600 }).catch(() => {});
    await c.event('cleanup_completed', { cleanupStatus: c.cleanupStatus, lazyfsFaultPostconditions: c.lazyfsFaultPostconditions }).catch(() => {});
    await c.ledger.close().catch(() => {});
    return c.result;
  }
}
