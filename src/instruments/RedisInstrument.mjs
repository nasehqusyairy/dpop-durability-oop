import { RedisClient } from '../redis-client.mjs';

/** RESP client used by trial execution and recovery instrumentation. */
export class RedisInstrument extends RedisClient {}
