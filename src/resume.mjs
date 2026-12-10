// Status-status terminal yang dianggap selesai definitif (tidak perlu di-rerun).
const TERMINAL_TRIAL_STATUSES = new Set(['COMPLETED', 'SECURITY_VIOLATION']);
const RQ2_TEMPORAL_EXPERIMENT_ID = 'dpop-rq2-temporal-replay-exposure';

/**
 * Status terminal yang sah bergantung pada protokol eksperimen.
 * O3/INVALID_TRIAL adalah outcome yang memang direncanakan pada cohort RQ2 temporal
 * (proof kedaluwarsa), tetapi tetap non-terminal pada cohort lain agar anomali
 * proof expiry tidak diam-diam dianggap sebagai trial yang terselesaikan.
 */
export function terminalStatusesForExperiment(experimentId) {
  return experimentId === RQ2_TEMPORAL_EXPERIMENT_ID
    ? new Set([...TERMINAL_TRIAL_STATUSES, 'INVALID_TRIAL'])
    : TERMINAL_TRIAL_STATUSES;
}

/**
 * Mengekstrak nilai bilangan ordinal dari string ID trial (misal 'trial-000042' -> 42).
 * @param {string} trialId String ID trial.
 * @returns {number} Bilangan integer ordinal (-1 jika tidak cocok).
 */
function trialOrdinal(trialId) {
  const match = /^trial-(\d{6})$/.exec(trialId ?? '');
  return match ? Number(match[1]) : -1;
}

/**
 * Mengambil ID trial dasar/asal: jika hasil merupakan percobaan ulang (rerun),
 * mengembalikan nilai faktor rerunOf, selain itu mengembalikan trialId itu sendiri.
 * @param {object} result Objek hasil trial.
 * @returns {string} ID trial dasar.
 */
function baseTrialId(result) {
  return result?.factors?.rerunOf ?? result?.trialId;
}

/**
 * Mengidentifikasi percobaan paling mutakhir dari sekumpulan percobaan trial yang sama.
 * @param {object[]} candidates Daftar percobaan trial.
 * @returns {object|undefined} Percobaan paling akhir.
 */
function latestAttempt(candidates) {
  return [...candidates].sort((a, b) => {
    const ordinalDifference = trialOrdinal(a.trialId) - trialOrdinal(b.trialId);
    if (ordinalDifference !== 0) return ordinalDifference;
    return String(a.finishedAt ?? '').localeCompare(String(b.finishedAt ?? ''));
  }).at(-1);
}

/**
 * Menyusun rencana kelanjutan (resume plan) untuk run eksperimen yang terhenti di tengah jalan:
 * Memeriksa setiap trial pada matriks asli. Jika belum ada percobaan atau percobaan terakhir berstatus
 * gagal (non-terminal seperti INFRA_FAILURE atau CLEANUP_FAILURE), maka trial dimasukkan ke daftar reruns
 * dengan ID baru di atas nomor ordinal tertinggi yang ada, tanpa menimpa data percobaan lama.
 * @param {object} originalMatrix Matriks eksperimen asli.
 * @param {object[]} results Daftar hasil percobaan yang telah terekam sejauh ini.
 * @param {{existingTrialIds?: string[]}} [options={}] ID trial yang sudah terdaftar di ledger.
 * @returns {{reruns: object[], initialTrialIds: Set<string>, resolved: Map<string, object>, nextOrdinal: number}}
 */
export function planResume(originalMatrix, results, { existingTrialIds = [], terminalStatuses = TERMINAL_TRIAL_STATUSES } = {}) {
  if (!Array.isArray(originalMatrix?.trials)) throw new Error('Resume requires a matrix with trials');
  const plannedById = new Map(originalMatrix.trials.map((trial) => [trial.trialId, trial]));
  if (plannedById.size !== originalMatrix.trials.length) throw new Error('Resume matrix contains duplicate trial IDs');

  const attemptsByBase = new Map();
  for (const result of results) {
    const base = baseTrialId(result);
    if (!plannedById.has(base)) continue;
    const list = attemptsByBase.get(base) ?? [];
    list.push(result);
    attemptsByBase.set(base, list);
  }

  let nextOrdinal = Math.max(0, ...results.map((item) => trialOrdinal(item.trialId)), ...originalMatrix.trials.map((item) => trialOrdinal(item.trialId)), ...existingTrialIds.map(trialOrdinal)) + 1;
  const reruns = [];
  const initialTrialIds = new Set();
  const resolved = new Map();

  for (const planned of originalMatrix.trials) {
    const attempts = attemptsByBase.get(planned.trialId) ?? [];
    const latest = latestAttempt(attempts);
    if (latest && terminalStatuses.has(latest.status)) {
      resolved.set(planned.trialId, latest);
      continue;
    }

    if (!latest) {
      // A planned trial that never created a trial directory can use its original ID.
      reruns.push({ ...planned });
      initialTrialIds.add(planned.trialId);
      continue;
    }

    const rerunTrial = {
      ...planned,
      trialId: `trial-${String(nextOrdinal++).padStart(6, '0')}`,
      rerunOf: planned.trialId,
    };
    reruns.push(rerunTrial);
  }

  return { reruns, initialTrialIds, resolved, nextOrdinal };
}

/**
 * Menghitung status akhir dari run eksperimen berdasarkan matriks dan kumpulan hasil trial:
 * Mengembalikan 'COMPLETE' jika setiap trial terencana telah mencapai status terminal (status terminal yang diizinkan oleh protokol eksperimen),
 * sebaliknya mengembalikan 'INCOMPLETE'.
 * @param {object} originalMatrix Matriks eksperimen asli.
 * @param {object[]} results Daftar seluruh hasil trial yang terekam.
 * @returns {'COMPLETE'|'INCOMPLETE'}
 */
export function deriveRunStatus(originalMatrix, results, { terminalStatuses = TERMINAL_TRIAL_STATUSES } = {}) {
  const plannedIds = new Set(originalMatrix.trials.map((trial) => trial.trialId));
  const latestByBase = new Map();
  for (const result of results) {
    const base = baseTrialId(result);
    if (!plannedIds.has(base)) continue;
    const existing = latestByBase.get(base);
    if (!existing || trialOrdinal(result.trialId) > trialOrdinal(existing.trialId)) latestByBase.set(base, result);
  }
  const allResolved = originalMatrix.trials.every((trial) => terminalStatuses.has(latestByBase.get(trial.trialId)?.status));
  return allResolved ? 'COMPLETE' : 'INCOMPLETE';
}

export { TERMINAL_TRIAL_STATUSES, RQ2_TEMPORAL_EXPERIMENT_ID };
