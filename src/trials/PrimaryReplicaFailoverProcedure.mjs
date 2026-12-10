/** F4 procedure: snapshot replication offsets, fault the primary, promote and verify the replica. */
export class PrimaryReplicaFailoverProcedure {
  failureModel = 'F4';
  async prepareFault(c) {
    if (c.trial.replicaLagMode !== 'disconnect_before_ack') return;
    const reattached = await c.replicaRedis.command('REPLICAOF', c.redisInfra.name, '6379');
    if (reattached !== 'OK') throw new Error(`Replica reattach failed: ${reattached}`);
    await c.event('replica_lag_injection_ended', {
      mode: c.trial.replicaLagMode, command: `REPLICAOF ${c.redisInfra.name} 6379`,
      note: 'Replication reconnect requested immediately before primary fault; measured offset gap determines whether lag was actually present.',
    });
  }

  async execute(c) {
    const primaryReplication = c.replicationOffset(await c.redis.info('replication'));
    const replicaReplication = c.replicationOffset(await c.replicaRedis.info('replication'));
    await c.event('failover_replication_snapshot', { primary: primaryReplication, replica: replicaReplication });
    c.faultResult = await c.redisInfra.killForF1();
    c.faultCompletedNs = process.hrtime.bigint();
    await c.event('fault_completed', {
      faultModel: 'F4', failedRole: 'primary', redisExitCode: c.faultResult.exitCode,
      redisFinishedAt: c.faultResult.finishedAt, faultCompletedMonotonicNs: c.faultCompletedNs.toString(),
    });
    c.restartRequestedNs = process.hrtime.bigint();
    c.executionStage = 'failover_promotion';
    await c.event('redis_failover_promotion_requested', {
      promotionMonotonicNs: c.restartRequestedNs.toString(), promotedRole: 'replica', commandTimeoutMs: c.failoverCommandTimeoutMs,
    });
    const promotion = await c.replicaRedis.command('REPLICAOF', 'NO', 'ONE');
    await c.event('redis_failover_promotion_response', { promotionReply: promotion });
    if (promotion !== 'OK') throw new Error(`Replica promotion failed: ${promotion}`);
    const promotedRole = await c.waitRedisRole(c.replicaRedis, 'master', c.failoverCommandTimeoutMs);
    await c.waitRedis(c.replicaRedis, c.config.redis.version, c.trial.durability, c.treatment);
    const promotedReplication = c.replicationOffset(await c.replicaRedis.info('replication'));
    if (promotedReplication.role !== 'master') throw new Error(`Redis promotion role verification failed: expected master, got ${promotedReplication.role ?? 'unknown'}`);
    c.failoverEvidence = {
      primaryAtFault: primaryReplication, replicaAtFault: replicaReplication,
      promoted: promotedReplication, promotionReply: promotion, promotedRoleVerified: promotedRole.role === 'master',
    };
    c.redis.port = c.replicaInfra.port;
    c.serverRedis.port = c.replicaInfra.port;
    await c.event('redis_failover_promoted', { promotedPort: c.replicaInfra.port, replication: promotedReplication });
    return c;
  }
}
