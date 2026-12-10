/** F1 procedure: stop the Redis process; recovery later restarts the same Redis container. */
export class RedisProcessCrashProcedure {
  failureModel = 'F1';
  async execute(c) {
    c.faultResult = await c.redisInfra.killForF1();
    c.faultCompletedNs = process.hrtime.bigint();
    await c.event('fault_completed', {
      faultModel: 'F1', faultCompletedMonotonicNs: c.faultCompletedNs.toString(),
      redisExitCode: c.faultResult.exitCode, redisFinishedAt: c.faultResult.finishedAt,
    });
    return c;
  }
}
