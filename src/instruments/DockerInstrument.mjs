import { DockerRedis } from '../docker-redis.mjs';

/** Owns one isolated Redis container/network lifecycle for one trial. */
export class DockerInstrument extends DockerRedis {}
