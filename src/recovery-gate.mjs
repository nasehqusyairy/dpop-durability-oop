import { readFile } from 'node:fs/promises';
import { verifyLedgerText } from './ledger.mjs';

/**
 * Menghitung sisa waktu TTL replay dalam milidetik terhadap batas tenggat waktu kedaluwarsa absolut (Unix ms).
 * Mengembalikan 0 jika tenggat waktu sudah terlewat.
 * @param {string|number|bigint} expiresAtUnixMs Waktu absolut kedaluwarsa kunci replay.
 * @param {string|number|bigint} nowUnixMs Waktu saat ini (waktu server Redis).
 * @returns {number} Sisa waktu hidup dalam milidetik (0 jika sudah kedaluwarsa).
 */
export function remainingReplayTtlMs(expiresAtUnixMs, nowUnixMs) {
  let expires;
  let now;
  try {
    expires = BigInt(expiresAtUnixMs);
    now = BigInt(nowUnixMs);
  } catch {
    throw new Error('invalid_replay_expiration_deadline');
  }
  const remainingMs = expires - now;
  if (remainingMs <= 0n) return 0;
  return remainingMs > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(remainingMs);
}

/**
 * Mekanisme pemulihan state replay berbasis Ledger pada Recovery Gate (RQ3):
 * 1. Menjaga gerbang tetap tertutup (fail-closed) selama proses pemulihan.
 * 2. Memverifikasi integritas kriptografis berkas ledger.jsonl.
 * 3. Menemukan event http_acceptance_ack dan batas waktu TTL absolut dari event pre_fault_state_inspection.
 * 4. Memulihkan key ke Redis dengan batas waktu absolut (PXAT / PEXPIREAT) sehingga latensi jaringan tidak memperpanjang masa aktif.
 * 5. Memverifikasi kembali nilai dan TTL key di Redis sebelum membuka gerbang (fail-closed jika ada anomali).
 * 6. Mencatat event recovery_gate_opened ke ledger dan membuka gerbang resource server.
 * @param {object} params Parameter pemulihan dari ledger.
 * @returns {Promise<{restoredCount: number, expiredCount: number, ledgerTerminalHash: string}>}
 */
export async function restoreFromLedger({
  ledgerPath,
  redis,
  gate,
  currentTrialId,
  currentReplayKey,
  event,
  nowMs = () => redis.timeMs(),
}) {
  const startedMs = await nowMs();
  gate.setGate(false);
  const integrity = verifyLedgerText(await readFile(ledgerPath, 'utf8'));
  if (!integrity.valid) throw new Error('ledger_integrity_failure');

  const acknowledgements = integrity.events.filter((item) => item.eventType === 'http_acceptance_ack'
    && item.trialId === currentTrialId
    && item.httpAck === true
    && item.redisAck === true
    && typeof item.replayKey === 'string');
  const expirations = new Map();
  for (const item of integrity.events) {
    if (item.eventType !== 'pre_fault_state_inspection' || item.trialId !== currentTrialId || typeof item.replayKey !== 'string') continue;
    if (!item.keyPresent || !Number.isInteger(item.pttlMs) || item.pttlMs < 0 || !/^\d+$/.test(String(item.replayKeyExpiresAtUnixMs ?? ''))) {
      throw new Error('replay_expiration_metadata_missing_or_invalid');
    }
    const value = String(item.replayKeyExpiresAtUnixMs);
    const previous = expirations.get(item.replayKey);
    if (previous && previous !== value) throw new Error('conflicting_replay_expiration_deadlines');
    expirations.set(item.replayKey, value);
  }

  const keys = new Set();
  for (const record of acknowledgements) {
    if (!expirations.has(record.replayKey)) throw new Error('acknowledged_replay_key_expiration_missing');
    keys.add(record.replayKey);
  }
  if (!keys.has(currentReplayKey)) throw new Error('current_acknowledged_replay_key_missing');

  let restoredCount = 0;
  let expiredCount = 0;
  for (const key of keys) {
    const expiryNs = expirations.get(key);
    const remainingMs = remainingReplayTtlMs(expiryNs, await nowMs());
    if (remainingMs <= 0) {
      if (await redis.get(key) !== null) await redis.del(key);
      expiredCount += 1;
      continue;
    }

    const existing = await redis.get(key);
    if (existing !== null && existing !== '1') throw new Error('unexpected_replay_state_value');
    if (existing === null) {
      const inserted = await redis.setNxPxAt(key, '1', expiryNs);
      if (inserted !== 'OK') {
        if (await redis.get(key) !== '1') throw new Error('replay_state_restore_failed');
      }
    }

    // Use Redis absolute expiry so network latency cannot extend the ledger deadline.
    if (await redis.pexpireAt(key, expiryNs) !== 1) {
      if (await redis.get(key) === null) { expiredCount += 1; continue; }
      throw new Error('replay_state_expiration_clamp_failed');
    }
    const state = await redis.get(key);
    const actualExpiryMs = await redis.pexpireTime(key);
    if (state === null && actualExpiryMs === -2) { expiredCount += 1; continue; }
    if (state !== '1' || actualExpiryMs !== Number(expiryNs)) {
      throw new Error('replay_state_restore_verification_failed');
    }
    restoredCount += 1;
  }

  const restorationDurationMs = Number(await nowMs()) - Number(startedMs);
  await event('recovery_gate_opened', {
    restoredReplayKeyCount: restoredCount,
    expiredReplayKeyCount: expiredCount,
    ledgerTerminalHash: integrity.terminalHash,
    restorationDurationMs,
  });
  gate.setGate(true);
  return { restoredCount, expiredCount, ledgerTerminalHash: integrity.terminalHash };
}
