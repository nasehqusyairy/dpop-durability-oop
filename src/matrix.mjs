import { createHash } from 'node:crypto';
import { canonicalJson, configHash } from './config.mjs';

/**
 * Menghasilkan semua kombinasi produk Kartesius dari faktor-faktor eksperimen yang didefinisikan dalam konfigurasi,
 * diulang sebanyak jumlah repetisi yang ditentukan.
 * @param {object} config Konfigurasi eksperimen yang memuat spesifikasi matriks.
 * @returns {object[]} Array objek baris kombinasi faktor eksperimen.
 */
export function matrixCombinations(config) {
  const { factors, repetitions } = config.matrix;
  const names = Object.keys(factors).sort();
  const combinations = [];
  function visit(index, row) {
    if (index === names.length) {
      for (let repetition = 1; repetition <= repetitions; repetition += 1) {
        combinations.push({ ...row, repetition });
      }
      return;
    }
    const name = names[index];
    for (const value of factors[name]) visit(index + 1, { ...row, [name]: value });
  }
  visit(0, {});
  return combinations;
}

/**
 * Membangun matriks eksperimen lengkap yang diacak secara deterministik:
 * Menggunakan algoritma Fisher-Yates shuffle yang ditenagai oleh counter hash SHA-256 dan seed tertentu,
 * sehingga urutan acak trial bersifat reproducible (dapat direproduksi persis) di berbagai platform.
 * Menghasilkan trialId berurutan (trial-000001 dst) dan menghitung matrixHash kanonikal.
 * @param {object} config Konfigurasi eksperimen.
 * @param {{seed?: string}} [options={}] Seed pengacakan deterministik.
 * @returns {object} Manifes matriks eksperimen lengkap beserta array trials dan matrixHash.
 */
export function buildMatrix(config, { seed = 'dpop-experiment-default' } = {}) {
  const rows = matrixCombinations(config);
  const signatures = new Set();
  for (const row of rows) {
    const signature = canonicalJson(row);
    if (signatures.has(signature)) throw new Error(`Duplicate matrix combination: ${signature}`);
    signatures.add(signature);
  }
  // Seeded Fisher-Yates using SHA-256 counter output; deterministic across Node versions.
  let counter = 0;
  let pool = Buffer.alloc(0);
  function randomUint32() {
    if (pool.length < 4) {
      pool = Buffer.concat([pool, createHash('sha256').update(`${seed}:${counter++}`).digest()]);
    }
    const value = pool.readUInt32BE(0);
    pool = pool.subarray(4);
    return value;
  }
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const j = randomUint32() % (i + 1);
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  const trials = rows.map((factors, index) => ({
    trialId: `trial-${String(index + 1).padStart(6, '0')}`,
    ...factors,
  }));
  const manifest = {
    experimentId: config.experimentId,
    title: config.title,
    matrixSpec: config.matrix,
    plannedTrials: trials.length,
    randomizationSeed: seed,
    configHash: configHash(config),
    trials,
  };
  manifest.matrixHash = createHash('sha256').update(canonicalJson(manifest)).digest('hex');
  return manifest;
}

/**
 * Memvalidasi integritas manifes matriks:
 * Memeriksa format trialId, memastikan tidak ada duplikasi ID trial maupun duplikasi kombinasi faktor,
 * serta memastikan jumlah baris trial sama persis dengan nilai plannedTrials.
 * @param {object} manifest Manifes matriks yang divalidasi.
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateMatrix(manifest) {
  const errors = [];
  const ids = new Set();
  const combinations = new Set();
  for (const trial of manifest.trials ?? []) {
    if (!/^trial-\d{6}$/.test(trial.trialId ?? '')) errors.push(`invalid trial ID: ${trial.trialId}`);
    if (ids.has(trial.trialId)) errors.push(`duplicate trial ID: ${trial.trialId}`);
    ids.add(trial.trialId);
    const { trialId, ...combination } = trial;
    const key = canonicalJson(combination);
    if (combinations.has(key)) errors.push(`duplicate trial combination: ${key}`);
    combinations.add(key);
  }
  if (manifest.plannedTrials !== manifest.trials?.length) errors.push('plannedTrials does not match generated trial count');
  return { valid: errors.length === 0, errors };
}
