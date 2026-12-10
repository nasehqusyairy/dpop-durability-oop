import { RedisProcessCrashTreatment } from './RedisProcessCrashTreatment.mjs';
import { LazyFSWriteLossTreatment } from './LazyFSWriteLossTreatment.mjs';
import { PrimaryReplicaFailoverTreatment } from './PrimaryReplicaFailoverTreatment.mjs';
import { TemporalReplayExposureTreatment } from './TemporalReplayExposureTreatment.mjs';
import { LedgerRecoveryGateTreatment } from './LedgerRecoveryGateTreatment.mjs';

/** Facade whose method names follow the experiment design diagram. */
export class ExperimentTreatments {
  constructor(dependencies) {
    this.redisCrash = new RedisProcessCrashTreatment(dependencies);
    this.lazyfsWriteLossTreatment = new LazyFSWriteLossTreatment(dependencies);
    this.primaryReplicaFailoverTreatment = new PrimaryReplicaFailoverTreatment(dependencies);
    this.temporalReplay = new TemporalReplayExposureTreatment(dependencies);
    this.ledgerRecoveryGateTreatment = new LedgerRecoveryGateTreatment(dependencies);
  }

  redisProcessCrashOrRestart(parameters) { return this.redisCrash.execute(parameters); }
  lazyfsWriteLoss(parameters) { return this.lazyfsWriteLossTreatment.execute(parameters); }
  primaryReplicaFailover(parameters) { return this.primaryReplicaFailoverTreatment.execute(parameters); }
  temporalReplayExposure(parameters) { return this.temporalReplay.execute(parameters); }
  ledgerRecoveryGate(parameters) { return this.ledgerRecoveryGateTreatment.execute(parameters); }

}
