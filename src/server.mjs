import http from 'node:http';
import { verifyDpopProof } from './dpop.mjs';

/**
 * Mengirimkan respons HTTP berformat JSON dengan header Cache-Control: no-store dan panjang konten yang tepat.
 * @param {import('node:http').ServerResponse} response Objek respons HTTP.
 * @param {number} status Kode status HTTP (200, 401, 503, dll).
 * @param {object} body Objek body yang akan di-serialize ke JSON.
 * @param {Record<string, string>} [headers={}] Header tambahan.
 */
function reply(response, status, body, headers = {}) {
  const encoded = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': encoded.length, 'cache-control': 'no-store', ...headers });
  response.end(encoded);
}

/**
 * Membuat dan mengonfigurasi Resource Server HTTP lokal untuk pengujian DPoP:
 * - Menangani endpoint /health untuk memverifikasi koneksi Redis.
 * - Menangani endpoint POST /resource:
 *   1. Jika gerbang tertutup (!gateOpen), langsung mengembalikan 503 recovery_not_ready tanpa mengakses Redis.
 *   2. Memverifikasi keabsahan token DPoP dan bukti DPoP JWT (signature, masa berlaku, method, htu, binding jkt).
 *   3. Melakukan operasi atomik SET NX PX ke Redis untuk mendeteksi replay.
 *   4. Jika key sudah ada di Redis, mengembalikan 401 replay_detected.
 *   5. Jika key berhasil dimasukkan, mengembalikan 200 proof_accepted dengan header x-experiment-redis-ack: true.
 * @param {object} params Parameter konfigurasi resource server.
 * @returns {object} Pengontrol server: server, setGate(), gateOpen, listen(), close().
 */
export function createResourceServer({ redis, issuerPublicJwk, audience = 'dpop-resource', proofValiditySeconds = 60, futureSkewSeconds = 0, replayTtlMs = 65_000, gateInitiallyOpen = true }) {
  let gateOpen = gateInitiallyOpen;
  const server = http.createServer(async (request, response) => {
    const requestId = request.headers['x-experiment-request-id'];
    const url = new URL(request.url, `http://${request.headers.host ?? '127.0.0.1'}`);
    if (request.method === 'GET' && url.pathname === '/health') {
      try {
        const ping = await redis.ping();
        return reply(response, ping === 'PONG' ? 200 : 503, { ready: ping === 'PONG', gateOpen });
      } catch {
        return reply(response, 503, { ready: false, gateOpen });
      }
    }
    if (url.pathname !== '/resource') return reply(response, 404, { error: 'not_found' });
    if (!gateOpen) return reply(response, 503, { error: 'temporarily_unavailable', reason: 'recovery_not_ready' });

    const auth = request.headers.authorization ?? '';
    const match = /^DPoP ([^\s]+)$/.exec(auth);
    const proof = request.headers.dpop;
    if (!match || typeof proof !== 'string') return reply(response, 401, { error: 'invalid_dpop_proof', reason: 'missing_dpop_material' });
    let verified;
    const verificationStartedNs = process.hrtime.bigint();
    try {
      verified = verifyDpopProof({
        proof,
        accessToken: match[1],
        issuerPublicJwk,
        audience,
        method: request.method,
        htu: `http://127.0.0.1:${server.address().port}${url.pathname}`,
        proofValiditySeconds,
        futureSkewSeconds,
      });
      var verificationLatencyNs = (process.hrtime.bigint() - verificationStartedNs).toString();
    } catch (error) {
      const exposedReasons = new Set(['future_iat', 'proof_expired', 'htm_mismatch', 'htu_mismatch', 'ath_mismatch', 'key_binding_mismatch', 'access_token_expired']);
      return reply(response, 401, { error: 'invalid_dpop_proof', reason: exposedReasons.has(error.message) ? error.message : 'invalid_proof' });
    }
    if (request.method !== 'POST') return reply(response, 405, { error: 'method_not_allowed', reason: 'method_not_allowed' }, { allow: 'POST' });
    try {
      const redisWriteStartedNs = process.hrtime.bigint();
      const inserted = await redis.setNxPx(verified.replayKey, '1', replayTtlMs);
      const redisWriteLatencyNs = (process.hrtime.bigint() - redisWriteStartedNs).toString();
      if (inserted !== 'OK') return reply(response, 401, { error: 'invalid_dpop_proof', reason: 'replay_detected' });
      return reply(response, 200, { outcome: 'accepted', reason: 'proof_accepted' }, {
        'x-experiment-redis-ack': 'true',
        'x-experiment-replay-key-hash': verified.replayKey,
        'x-experiment-request-id': String(requestId ?? ''),
        'x-experiment-proof-i-at': String(verified.claims.iat),
        'x-experiment-verification-latency-ns': verificationLatencyNs,
        'x-experiment-redis-write-latency-ns': redisWriteLatencyNs,
      });
    } catch {
      return reply(response, 503, { error: 'temporarily_unavailable', reason: 'redis_unavailable' });
    }
  });
  return {
    server,
    setGate(open) { gateOpen = Boolean(open); },
    get gateOpen() { return gateOpen; },
    listen(port = 0) { return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    }); },
    close() { return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
