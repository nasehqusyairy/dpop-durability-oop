/**
 * Menunggu secara asinkron hingga waktu monotonic (process.hrtime.bigint) mencapai deadline tertentu.
 * Menggunakan jeda sleep kecil bertahap untuk menjaga presisi penundaan ACK-to-fault interval.
 * @param {bigint} deadlineNs Waktu batas monotonic dalam satuan nanodetik.
 */
export const sleepUntil = async (deadlineNs) => {
  while (true) {
    const remaining = deadlineNs - process.hrtime.bigint();
    if (remaining <= 0n) return;
    const ms = Number(remaining / 1_000_000n);
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(ms, 1), 20)));
  }
};

/**
 * Mengirimkan permintaan HTTP POST dengan menyertakan header DPoP proof dan Access Token ke Resource Server.
 * @param {object} params Parameter permintaan.
 * @param {{port: number}} params.address Alamat server sumber daya lokal.
 * @param {string} params.token Access token yang terikat dengan thumbprint kunci DPoP.
 * @param {string} params.proof DPoP proof JWT.
 * @param {string} params.requestId ID unik pelacakan permintaan eksperimen.
 * @returns {Promise<object>} Status respons HTTP, body JSON, header ACK Redis, dan latensi waktu nanodetik.
 */
export async function requestProof({ address, token, proof, requestId }) {
  const startedNs = process.hrtime.bigint();
  const response = await fetch(`http://127.0.0.1:${address.port}/resource`, {
    method: 'POST',
    headers: { authorization: `DPoP ${token}`, dpop: proof, 'x-experiment-request-id': requestId },
    signal: AbortSignal.timeout(5_000),
  });
  const body = await response.json();
  return {
    status: response.status,
    body,
    redisAck: response.headers.get('x-experiment-redis-ack') === 'true',
    replayKeyHash: response.headers.get('x-experiment-replay-key-hash'),
    proofIat: Number(response.headers.get('x-experiment-proof-i-at')) || null,
    verificationLatencyNs: response.headers.get('x-experiment-verification-latency-ns'),
    redisWriteLatencyNs: response.headers.get('x-experiment-redis-write-latency-ns'),
    responseNs: process.hrtime.bigint().toString(),
    latencyNs: (process.hrtime.bigint() - startedNs).toString(),
  };
}

/**
 * Menginspeksi status penyimpanan state pencegahan replay di instance Redis.
 * Memeriksa apakah nilai key adalah '1' dan memiliki sisa waktu hidup (pttl) positif.
 * @param {object} redis Klien RedisClient.
 * @param {string} replayKey Kunci Redis (dpop:replay:...).
 * @returns {Promise<{keyPresent: boolean, valuePresent: boolean, value: string|null, pttlMs: number}>}
 */
export async function inspectReplayState(redis, replayKey) {
  const value = await redis.get(replayKey);
  const pttlMs = await redis.pttl(replayKey);
  return {
    keyPresent: value === '1' && Number.isFinite(pttlMs) && pttlMs > 0,
    valuePresent: value !== null,
    value,
    pttlMs,
  };
}

/**
 * Memvalidasi bukti pemulihan dari ledger (recovery gate):
 * Memastikan bahwa jika 1 key dipulihkan, key tersebut benar-benar ada di Redis dengan TTL positif.
 * @param {object} restoration Hasil pemulihan dari ledger.
 * @param {object} snapshot Snapshot state Redis setelah pemulihan.
 * @returns {{valid: boolean, reason: string|null}}
 */
export function validateRestorationEvidence(restoration, snapshot) {
  if (restoration?.restoredCount === 1) {
    if (snapshot?.keyPresent !== true || snapshot?.value !== '1' || !Number.isFinite(snapshot?.pttlMs) || snapshot.pttlMs <= 0) {
      return { valid: false, reason: 'restored_count_without_present_key_and_positive_ttl' };
    }
  }
  if (restoration?.restoredCount > 1) {
    return { valid: false, reason: 'unexpected_restored_count_for_single_trial_key' };
  }
  return { valid: true, reason: null };
}

/**
 * Memeriksa kesesuaian parameter konfigurasi Redis yang aktif di container terhadap perlakuan durabilitas yang diharapkan.
 * @param {object} settings Pengaturan Redis aktual dari CONFIG GET.
 * @param {object} treatment Spesifikasi perlakuan durabilitas dari konfigurasi (save, appendonly, appendfsync, dll).
 * @param {string} durability Kode durabilitas (D0, D1, D2, D3).
 * @returns {string|null} Pesan error ketidakcocokan jika ada, atau null jika cocok.
 */
export function validateRedisTreatmentConfig(settings, treatment, durability) {
  const expectedSave = (treatment.save ?? []).join(' ');
  if (settings.save !== expectedSave || settings.appendonly !== treatment.appendonly || settings.dir !== '/data') {
    return `effective_redis_config_mismatch:${durability}`;
  }
  if (treatment.appendfsync && settings.appendfsync !== treatment.appendfsync) return `effective_appendfsync_mismatch:${durability}`;
  for (const key of ['no-appendfsync-on-rewrite', 'auto-aof-rewrite-percentage', 'auto-aof-rewrite-min-size', 'aof-use-rdb-preamble']) {
    if (treatment[key] !== undefined) {
      const expected = key === 'auto-aof-rewrite-min-size' ? normalizeRedisSize(treatment[key]) : String(treatment[key]);
      const actual = key === 'auto-aof-rewrite-min-size' ? normalizeRedisSize(settings[key]) : settings[key];
      if (actual !== expected) return `effective_${key}_mismatch:${durability}`;
    }
  }
  return null;
}

/**
 * Menormalisasi representasi string ukuran kapasitas Redis (misal: '64mb', '1gb') menjadi bita numerik dalam format string.
 * @param {string|number} value Nilai ukuran dari konfigurasi Redis.
 * @returns {string} Ukuran dalam satuan bita.
 */
function normalizeRedisSize(value) {
  const text = String(value ?? '').trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(b|kb|k|mb|m|gb|g|tb|t)?$/.exec(text);
  if (!match) return text;
  const factors = { b: 1, kb: 1024, k: 1024, mb: 1024 ** 2, m: 1024 ** 2, gb: 1024 ** 3, g: 1024 ** 3, tb: 1024 ** 4, t: 1024 ** 4 };
  return String(Number(match[1]) * (factors[match[2]] ?? 1));
}

/**
 * Menunggu secara aktif (polling) hingga instance Redis siap menerima perintah (PONG),
 * memvalidasi versi server Redis sesuai pin (7.4.12), dan memverifikasi pengaturan treatment durabilitas.
 * @param {object} redis Klien RedisClient.
 * @param {string} expectedVersion Versi Redis yang diharapkan.
 * @param {string} durability Kode durabilitas.
 * @param {object} treatment Objek perlakuan durabilitas.
 * @param {number} [timeoutMs=10000] Batas waktu polling.
 * @returns {Promise<{version: string, info: string, settings: object}>}
 */
export async function waitRedis(redis, expectedVersion, durability, treatment, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await redis.ping() === 'PONG') {
        const info = await redis.info('server');
        const match = /^redis_version:([^\r\n]+)/m.exec(info);
        if (match?.[1] !== expectedVersion) throw new Error(`Redis version mismatch: expected ${expectedVersion}, got ${match?.[1] ?? 'unknown'}`);
        const config = await redis.configGet('save', 'appendonly', 'appendfsync', 'dir', 'auto-aof-rewrite-percentage', 'no-appendfsync-on-rewrite', 'auto-aof-rewrite-min-size', 'aof-use-rdb-preamble');
        const settings = {};
        for (let i = 0; i < config.length; i += 2) {
          const value = config[i + 1];
          settings[config[i]] = Array.isArray(value) ? value.map((item) => Array.isArray(item) ? item.join(' ') : item).join(' ') : value;
        }
        const mismatch = validateRedisTreatmentConfig(settings, treatment, durability);
        if (mismatch) throw new Error(mismatch);
        return { version: match[1], info, settings };
      }
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Redis readiness timed out${lastError ? `: ${lastError.message}` : ''}`);
}

/** Wait until a Redis replica is linked and has completed initial synchronization. */
export const FAILOVER_REDIS_COMMAND_TIMEOUT_MS = 10_000;

/** Wait until INFO replication reports the expected Redis role. */
export async function waitRedisRole(redis, expectedRole, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastRole = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const info = await redis.info('replication');
      const fields = Object.fromEntries(info.split('\r\n').filter((line) => line && !line.startsWith('#') && line.includes(':')).map((line) => {
        const at = line.indexOf(':'); return [line.slice(0, at), line.slice(at + 1)];
      }));
      lastRole = fields.role ?? null;
      if (lastRole === expectedRole) return fields;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Redis role did not become ${expectedRole} within ${timeoutMs} ms (lastRole=${lastRole ?? 'unknown'}${lastError ? `; lastError=${lastError.message}` : ''})`);
}

export async function waitReplicaReady(replica, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const info = await replica.info('replication');
      const fields = Object.fromEntries(info.split('\r\n').filter((line) => line && !line.startsWith('#') && line.includes(':')).map((line) => {
        const at = line.indexOf(':'); return [line.slice(0, at), line.slice(at + 1)];
      }));
      last = fields;
      if (fields.role === 'slave' && fields.master_link_status === 'up' && fields.master_sync_in_progress === '0') return fields;
    } catch { /* retry while replica starts */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Redis replica did not become synchronized: ${JSON.stringify(last)}`);
}

export function replicationOffset(infoText) {
  const fields = Object.fromEntries(infoText.split('\r\n').filter((line) => line && !line.startsWith('#') && line.includes(':')).map((line) => {
    const at = line.indexOf(':'); return [line.slice(0, at), line.slice(at + 1)];
  }));
  return {
    role: fields.role ?? null,
    masterReplOffset: Number(fields.master_repl_offset ?? NaN),
    slaveReplOffset: Number(fields.slave_repl_offset ?? fields.replica_repl_offset ?? NaN),
    masterLinkStatus: fields.master_link_status ?? null,
    masterSyncInProgress: fields.master_sync_in_progress ?? null,
  };
}


