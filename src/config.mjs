import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const DURABILITY_IDS = new Set(['D0', 'D1', 'D2', 'D3']);
export const FAILURE_MODELS = new Set(['F1', 'F2', 'F4']);
export const MITIGATIONS = new Set(['none', 'recovery_gate']);
export const ORACLE_OUTCOMES = new Set(['O1', 'O2', 'O3', 'O4', 'O5']);

/**
 * Menghasilkan representasi string JSON kanonikal yang deterministik:
 * Mengurutkan semua key objek secara leksikografis sehingga objek yang identik selalu menghasilkan string yang sama.
 * @param {any} value Nilai objek/array/primitif yang akan di-serialize.
 * @returns {string} String JSON kanonikal.
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Menghitung hash SHA-256 (heksadesimal) dari string masukan.
 * @param {string|Buffer} value Data masukan.
 * @returns {string} Hash SHA-256 64-karakter heksadesimal.
 */
export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Menghitung hash kanonikal dari konfigurasi eksperimen untuk deteksi modifikasi (tamper detection).
 * @param {object} config Objek konfigurasi eksperimen.
 * @returns {string} Hash SHA-256 dari canonicalJson(config).
 */
export function configHash(config) {
  return sha256(canonicalJson(config));
}

/**
 * Membaca berkas konfigurasi eksperimen dari disk, mem-parsing format JSON, dan menghitung hash kanonikalnya.
 * @param {string} path Jalur absolut atau relatif berkas konfigurasi.
 * @returns {Promise<{config: object, hash: string}>}
 */
export async function loadConfig(path) {
  const raw = await readFile(path, 'utf8');
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON config at ${path}: ${error.message}`);
  }
  return { config, hash: configHash(config) };
}

/**
 * Memvalidasi kepatuhan spesifikasi konfigurasi eksperimen:
 * - Skema versi 1, experimentId aman, dan status spesifikasi APPROVED.
 * - Profil DPoP: ES256, masa berlaku 60 detik, clock skew 0, replay TTL 65 detik, POST /resource.
 * - Redis: pinned image digest 7.4.12 yang telah ditinjau dan mode port loopback.
 * - Matriks: kombinasi faktor durabilitas (D0-D3), model kegagalan (F1-F2-F4), interval ACK-to-fault, dan repetisi.
 * @param {object} config Objek konfigurasi yang divalidasi.
 * @param {{requireApproval?: boolean}} [options={}] Opsi kewajiban persetujuan.
 * @returns {{valid: boolean, errors: string[], warnings: string[]}}
 */
export function validateConfig(config, { requireApproval = false } = {}) {
  const errors = [];
  const warnings = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { valid: false, errors: ['Configuration must be a JSON object'], warnings };
  }
  if (config.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(config.experimentId ?? '')) errors.push('experimentId must be 3-64 safe characters');
  if (config.specStatus !== 'APPROVED') errors.push('specStatus must be APPROVED before execution');
  if (config.approval?.source !== 'user' || !config.approval?.approvedAt) errors.push('approval source and approvedAt are required');

  const profile = config.profile;
  const integrationSmoke = config.purpose === 'integration-smoke';
  if (!profile || typeof profile !== 'object') errors.push('profile is required');
  else {
    if (profile.algorithm !== 'ES256') errors.push('profile.algorithm must be ES256');
    if (profile.proofValidityMs !== 60_000) errors.push('profile.proofValidityMs must be 60000');
    if (profile.futureSkewSeconds !== 0) errors.push('profile.futureSkewSeconds must be 0');
    if (profile.replayTtlMs !== 65_000) errors.push('profile.replayTtlMs must be 65000');
    if (profile.replayTtlMs < profile.proofValidityMs + (profile.ttlMarginMs ?? 0)) errors.push('replay TTL must cover proof validity plus configured margin');
    if (profile.ttlMarginMs !== 5_000) errors.push('profile.ttlMarginMs must be 5000');
    if (profile.nonce !== false) errors.push('profile.nonce must be false for baseline');
    if (profile.method !== 'POST' || profile.path !== '/resource') errors.push('profile resource route must be POST /resource');
    if (profile.algorithmApproval !== 'APPROVED' || profile.validityApproval !== 'APPROVED' || profile.clockSkewApproval !== 'APPROVED' || profile.ttlApproval !== 'APPROVED') {
      errors.push('all DPoP and TTL decisions must be explicitly approved in the config');
    }
  }

  const redis = config.redis;
  if (!redis || typeof redis !== 'object') errors.push('redis is required');
  else {
    if (redis.image !== 'redis@sha256:7b1753b4c5ad8458906c272a8132b8c15f5557b000379eb115fb239706a384b7') errors.push('redis.image must use the reviewed immutable Redis 7.4.12 digest');
    if (redis.version !== '7.4.12') errors.push('redis.version must be 7.4.12');
    if (redis.imageApproval !== 'APPROVED') errors.push('Redis image pin must be explicitly approved');
    if (redis.networkMode !== 'loopback-published-port') errors.push('redis.networkMode must be loopback-published-port');
  }

  const matrix = config.matrix;
  const factorNames = ['durability', 'failureModel', 'ackToFaultMs', 'replayStateTtlMs', 'mitigation'];
  if (!matrix || typeof matrix !== 'object') errors.push('matrix is required');
  else {
    if (!Number.isInteger(matrix.repetitions) || matrix.repetitions < 1) errors.push('matrix.repetitions must be a positive integer');
    if (!matrix.factors || typeof matrix.factors !== 'object') errors.push('matrix.factors is required');
    else {
      for (const name of factorNames) {
        const values = matrix.factors[name];
        if (!Array.isArray(values) || values.length === 0) errors.push(`matrix.factors.${name} must be a non-empty array`);
        else if (new Set(values.map(canonicalJson)).size !== values.length) errors.push(`matrix.factors.${name} contains duplicate values`);
      }
      for (const id of matrix.factors.durability ?? []) if (!DURABILITY_IDS.has(id)) errors.push(`unsupported durability treatment: ${id}`);
      for (const id of matrix.factors.failureModel ?? []) if (!FAILURE_MODELS.has(id)) errors.push(`unsupported failure model: ${id}`);
      for (const id of matrix.factors.mitigation ?? []) if (!MITIGATIONS.has(id)) errors.push(`unsupported mitigation: ${id}`);
      for (const ms of matrix.factors.ackToFaultMs ?? []) if (!Number.isFinite(ms) || ms <= 0) errors.push(`invalid ACK-to-fault interval: ${ms}`);
      for (const ttl of matrix.factors.replayStateTtlMs ?? []) {
        if (!Number.isInteger(ttl) || ttl < (profile?.proofValidityMs ?? 0)) errors.push(`replay TTL ${ttl} must be an integer at least as long as proof validity`);
        if (profile?.replayTtlMs && ttl !== profile.replayTtlMs) errors.push(`matrix TTL ${ttl} does not match approved profile TTL ${profile.replayTtlMs}`);
      }
      for (const ms of matrix.factors.proofValidityMs ?? []) {
        if (!Number.isInteger(ms) || ms < 1000 || ms > (profile?.proofValidityMs ?? 60000)) errors.push(`per-trial proofValidityMs ${ms} must be an integer from 1000 through the approved profile lifetime`);
      }
      for (const ms of matrix.factors.replayDelayMs ?? []) {
        if (!Number.isFinite(ms) || ms < 0 || ms > 120000) errors.push(`replayDelayMs ${ms} must be between 0 and 120000 ms`);
      }
      for (const count of matrix.factors.gateProbeCount ?? []) {
        if (!Number.isInteger(count) || count < 1 || count > 100) errors.push(`gateProbeCount ${count} must be an integer from 1 through 100`);
      }
      for (const mode of matrix.factors.replicaLagMode ?? []) {
        if (!['none', 'disconnect_before_ack'].includes(mode)) errors.push(`unsupported replicaLagMode: ${mode}`);
        if (mode !== 'none' && !(matrix.factors.failureModel ?? []).includes('F4')) errors.push('replicaLagMode injection is only valid for F4 trials');
      }
    }
  }

  if (matrix?.factors?.failureModel?.includes('F2') && config.lazyfs?.status !== 'APPROVED' && !(integrationSmoke && config.lazyfs?.status === 'TESTING')) {
    errors.push('F2 trials require lazyfs.status APPROVED after isolated integration validation');
  }
  if (matrix?.factors?.failureModel?.includes('F4') && config.redisFailover?.status !== 'APPROVED' && !(integrationSmoke && config.redisFailover?.status === 'TESTING')) {
    errors.push('F4 trials require redisFailover.status APPROVED after isolated replication/failover validation');
  }
  const treatmentAllowed = (value) => value?.status === 'APPROVED' || (integrationSmoke && value?.status === 'TESTING');
  if (matrix?.factors?.durability?.includes('D1') && !treatmentAllowed(config.redisTreatments?.D1)) errors.push('D1 RDB settings are unresolved');
  if (matrix?.factors?.durability?.includes('D2') && !treatmentAllowed(config.redisTreatments?.D2)) errors.push('D2 AOF everysec settings are unresolved');
  if (matrix?.factors?.durability?.includes('D3') && !treatmentAllowed(config.redisTreatments?.D3)) errors.push('D3 AOF always settings are unresolved');
  if (matrix?.factors?.mitigation?.includes('recovery_gate') && config.recoveryGate?.status !== 'APPROVED') errors.push('recovery-gate RQ3 trial design is unresolved');
  if (config.purpose === 'pilot') {
    const pilot = config.pilot;
    if (!pilot || typeof pilot !== 'object') errors.push('pilot metadata is required');
    else {
      if (pilot.protocolVersion !== 'Pilot Protocol v1') errors.push('pilot.protocolVersion must be Pilot Protocol v1');
      if (pilot.status !== 'APPROVED') errors.push('pilot protocol must be APPROVED before execution');
      if (pilot.separateDataset !== true) errors.push('pilot.separateDataset must be true');
      if (pilot.maxTrials !== 36) errors.push('pilot.maxTrials must be exactly 36');
      if (pilot.timingToleranceMs !== 10) errors.push('pilot.timingToleranceMs must be exactly 10 ms');
      if (pilot.classificationPolicy !== 'O1-O4 operational; O5 quarantine/manual-review for unexpected, ambiguous, or inconsistent outcomes') errors.push('pilot.classificationPolicy must document operational O5 quarantine policy');
    }
    const expected = {
      durability: ['D0', 'D2', 'D3'],
      failureModel: ['F1'],
      ackToFaultMs: [100, 500, 2000, 10000],
      replayStateTtlMs: [65000],
      mitigation: ['none'],
    };
    for (const [name, values] of Object.entries(expected)) {
      if (canonicalJson(matrix?.factors?.[name]) !== canonicalJson(values)) errors.push(`pilot matrix factor ${name} must be exactly ${canonicalJson(values)}`);
    }
    if (matrix?.repetitions !== 3) errors.push('pilot matrix repetitions must be exactly 3');
    if (matrix && Object.values(matrix.factors ?? {}).reduce((n, values) => n * (Array.isArray(values) ? values.length : 0), matrix.repetitions ?? 0) !== 36) errors.push('pilot matrix must resolve to exactly 36 trials');
    if (config.specStatus !== 'APPROVED') errors.push('pilot protocol specStatus must be APPROVED');
    if (config.approval?.scope !== 'Pilot Protocol v1 (36 trials)') errors.push('pilot approval scope must be Pilot Protocol v1 (36 trials)');
    if (!treatmentAllowed(config.redisTreatments?.D2)) errors.push('pilot D2 treatment must be APPROVED');
    if (!treatmentAllowed(config.redisTreatments?.D3)) errors.push('pilot D3 treatment must be APPROVED');
    const expectedAof = {
      D2: { appendonly: 'yes', appendfsync: 'everysec', 'no-appendfsync-on-rewrite': 'no', 'auto-aof-rewrite-percentage': 100, 'auto-aof-rewrite-min-size': '64mb', 'aof-use-rdb-preamble': 'yes', save: [] },
      D3: { appendonly: 'yes', appendfsync: 'always', 'no-appendfsync-on-rewrite': 'no', 'auto-aof-rewrite-percentage': 100, 'auto-aof-rewrite-min-size': '64mb', 'aof-use-rdb-preamble': 'yes', save: [] },
    };
    for (const [id, settings] of Object.entries(expectedAof)) {
      const actual = config.redisTreatments?.[id] ?? {};
      for (const [key, value] of Object.entries(settings)) if (canonicalJson(actual[key]) !== canonicalJson(value)) errors.push(`pilot ${id} setting ${key} must be ${canonicalJson(value)}`);
    }
  }

  if (requireApproval && errors.length > 0) warnings.push('Execution is blocked until every required decision and integration gate is approved');

  return { valid: errors.length === 0, errors, warnings };
}
