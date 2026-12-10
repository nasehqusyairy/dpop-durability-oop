/**
 * Mengklasifikasikan hasil pengujian replay (Oracle Classification) ke dalam salah satu kategori O1 hingga O5:
 * - O1 (COMPLETED): Replay ditolak dengan benar (401 replay_detected) dan state pencegahan replay ada di Redis.
 * - O2 (SECURITY_VIOLATION): Replay diterima (200 proof_accepted) padahal bukti masih dalam masa berlaku dan state replay hilang akibat crash/fault.
 * - O3 (INVALID_TRIAL): Replay ditolak bukan karena replay detection, melainkan bukti/token sudah kedaluwarsa.
 * - O4 (INFRA_FAILURE): Terjadi kegagalan infrastruktur (503 redis_unavailable atau recovery_not_ready).
 * - O5 (QUARANTINED): Hasil ambigu, inkonsisten, atau tidak terduga yang harus dikarantina untuk peninjauan manual.
 * @param {object} params Parameter observasi replay.
 * @param {object} params.response Respons HTTP yang teramati dari pengiriman replay.
 * @param {boolean} params.recoveredStatePresent Apakah state replay ditemukan di Redis sebelum replay dikirim.
 * @param {number} params.proofAgeAtReplayMs Umur bukti DPoP saat replay dikirim (dalam milidetik).
 * @param {number} [params.proofValidityMs=60000] Batas masa berlaku bukti (default 60 detik).
 * @returns {{oracle: 'O1'|'O2'|'O3'|'O4'|'O5', status: string, reason: string}}
 */
export function classifyReplayOutcome({ response, recoveredStatePresent, proofAgeAtReplayMs, proofValidityMs = 60_000 }) {
  const status = Number(response?.status);
  const reason = response?.body?.reason ?? null;
  const replayState = Boolean(recoveredStatePresent);

  if (status === 200 && reason === 'proof_accepted') {
    if (!replayState && Number.isFinite(proofAgeAtReplayMs) && proofAgeAtReplayMs >= 0 && proofAgeAtReplayMs < proofValidityMs) {
      return { oracle: 'O2', status: 'SECURITY_VIOLATION', reason: 'still_valid_exact_proof_accepted_after_state_loss' };
    }
    return { oracle: 'O5', status: 'QUARANTINED', reason: replayState ? 'proof_accepted_while_replay_state_present' : 'proof_accepted_outside_validity_window_or_age_unknown' };
  }

  if (status === 401 && reason === 'replay_detected') {
    if (replayState) return { oracle: 'O1', status: 'COMPLETED', reason: 'exact_replay_rejected_with_state_present' };
    return { oracle: 'O5', status: 'QUARANTINED', reason: 'replay_rejected_but_state_reported_absent' };
  }

  if (status === 401 && ['proof_expired', 'access_token_expired'].includes(reason)) {
    return { oracle: 'O3', status: 'INVALID_TRIAL', reason: `proof_rejected_for_non_replay_reason:${reason}` };
  }

  if (status === 503 && ['redis_unavailable', 'recovery_not_ready', 'temporarily_unavailable'].includes(reason)) {
    return { oracle: 'O4', status: 'INFRA_FAILURE', reason: `service_unavailable:${reason}` };
  }

  return { oracle: 'O5', status: 'QUARANTINED', reason: `unexpected_or_ambiguous_response:${status}:${reason ?? 'no_reason'}` };
}
