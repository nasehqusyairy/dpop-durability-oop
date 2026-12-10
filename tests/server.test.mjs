import test from 'node:test';
import assert from 'node:assert/strict';
import { generateP256KeyPair, jwkThumbprint, issueAccessToken, createDpopProof } from '../src/dpop.mjs';
import { createResourceServer } from '../src/server.mjs';

class MemoryRedis {
  constructor() { this.values = new Map(); this.setCalls = 0; }
  async ping() { return 'PONG'; }
  async setNxPx(key, value, ttl) {
    this.setCalls += 1;
    if (this.values.has(key)) return null;
    this.values.set(key, { value, ttl });
    return 'OK';
  }
}

test('resource server atomically accepts once and rejects exact proof replay', async (t) => {
  const redis = new MemoryRedis();
  const issuer = generateP256KeyPair();
  const holder = generateP256KeyPair();
  const now = Math.floor(Date.now() / 1000);
  const token = issueAccessToken({ issuerPrivateJwk: issuer.privateJwk, subject: 'test', audience: 'dpop-resource', confirmationJkt: jwkThumbprint(holder.publicJwk), nowSeconds: now });
  const resource = createResourceServer({ redis, issuerPublicJwk: issuer.publicJwk });
  const address = await resource.listen();
  t.after(() => resource.close());
  const target = `http://127.0.0.1:${address.port}/resource`;
  const proof = createDpopProof({ proofPrivateJwk: holder.privateJwk, proofPublicJwk: holder.publicJwk, accessToken: token, method: 'POST', htu: target, jti: 'abcdefghijklmnop', nowSeconds: now });
  const send = () => fetch(target, { method: 'POST', headers: { authorization: `DPoP ${token}`, dpop: proof } });
  const first = await send();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-experiment-redis-ack'), 'true');
  assert.match(first.headers.get('x-experiment-verification-latency-ns') ?? '', /^\d+$/);
  assert.match(first.headers.get('x-experiment-redis-write-latency-ns') ?? '', /^\d+$/);
  const second = await send();
  assert.equal(second.status, 401);
  assert.equal((await second.json()).reason, 'replay_detected');
  assert.equal(redis.setCalls, 2);
  assert.equal(redis.values.size, 1);
});

test('closed recovery gate rejects requests before replay-store access', async (t) => {
  const redis = new MemoryRedis();
  const issuer = generateP256KeyPair();
  const resource = createResourceServer({ redis, issuerPublicJwk: issuer.publicJwk, gateInitiallyOpen: false });
  const address = await resource.listen();
  t.after(() => resource.close());
  const response = await fetch(`http://127.0.0.1:${address.port}/resource`, { method: 'POST' });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).reason, 'recovery_not_ready');
  assert.equal(redis.setCalls, 0);
});

test('wrong HTTP method is rejected before replay insertion', async (t) => {
  const redis = new MemoryRedis();
  const issuer = generateP256KeyPair();
  const holder = generateP256KeyPair();
  const now = Math.floor(Date.now() / 1000);
  const token = issueAccessToken({ issuerPrivateJwk: issuer.privateJwk, subject: 'test', audience: 'dpop-resource', confirmationJkt: jwkThumbprint(holder.publicJwk), nowSeconds: now });
  const resource = createResourceServer({ redis, issuerPublicJwk: issuer.publicJwk });
  const address = await resource.listen();
  t.after(() => resource.close());
  const target = `http://127.0.0.1:${address.port}/resource`;
  const proof = createDpopProof({ proofPrivateJwk: holder.privateJwk, proofPublicJwk: holder.publicJwk, accessToken: token, method: 'POST', htu: target, jti: 'abcdefghijklmnop', nowSeconds: now });
  const response = await fetch(target, { method: 'GET', headers: { authorization: `DPoP ${token}`, dpop: proof } });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).reason, 'htm_mismatch');
  assert.equal(redis.setCalls, 0);
});
