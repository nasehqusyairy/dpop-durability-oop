import { readFile, readdir, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalJson, ORACLE_OUTCOMES } from './config.mjs';
import { verifyLedgerText } from './ledger.mjs';

const REQUIRED = ['schemaVersion', 'experimentId', 'runId', 'trialId', 'status', 'oracle', 'factors', 'startedAt', 'finishedAt'];
const STATUS = new Set(['COMPLETED', 'SECURITY_VIOLATION', 'INVALID_TRIAL', 'INFRA_FAILURE', 'CLEANUP_FAILURE', 'INCOMPLETE', 'QUARANTINED', 'UNEXPECTED_OUTCOME']);
const SECRET_PATTERNS = [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, /-----BEGIN (EC|PRIVATE) KEY-----/, /"(?:accessToken|privateKey|rawJti|proof)"\s*:/i];
const CSV_HEADERS = ['experimentId', 'runId', 'trialId', 'status', 'oracle', 'durability', 'failureModel', 'replicaLagMode', 'ackToFaultMs', 'replayStateTtlMs', 'mitigation', 'redisAck', 'httpAck', 'actualAckToFaultMs', 'recoveryDurationMs', 'replayStatus', 'recoveredStatePresent', 'classificationReason', 'timingToleranceMs', 'timingDeviation', 'serviceDowntimeMs', 'acknowledgedReplayStateLost', 'replicationLagBytes', 'failoverPromotionReply', 'proofValidityMs', 'futureSkewSeconds', 'replayDelayMs', 'proofAgeAtRecoveryMs', 'proofAgeAtReplayMs', 'firstRequestLatencyNs', 'firstVerificationLatencyNs', 'firstRedisWriteLatencyNs', 'replayRequestLatencyNs', 'replayVerificationLatencyNs', 'restorationDurationMs', 'gateProbeCount', 'gateProbe503Count', 'freshControlLatencyNs'];

/**
 * Mengonversi array objek hasil trial menjadi tabel data berformat teks CSV dengan header standar.
 * @param {object[]} results Daftar objek hasil trial.
 * @returns {string} Konten teks CSV lengkap.
 */
function buildCsv(results) {
  const csvCell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [CSV_HEADERS.join(','), ...results.map((result) => {
    const values = {
      ...result,
      durability: result.factors?.durability,
      failureModel: result.factors?.failureModel,
      replicaLagMode: result.factors?.replicaLagMode,
      ackToFaultMs: result.factors?.ackToFaultMs,
      replayStateTtlMs: result.factors?.replayStateTtlMs,
      mitigation: result.factors?.mitigation,
      serviceDowntimeMs: result.serviceDowntimeMs,
      acknowledgedReplayStateLost: result.acknowledgedReplayStateLost,
      replicationLagBytes: result.replicationLagBytes,
      failoverPromotionReply: result.failoverEvidence?.promotionReply,
    };
    return CSV_HEADERS.map((key) => csvCell(values[key])).join(',');
  })].join('\n') + '\n';
}

/**
 * Mem-parsing string teks JSONL (JSON Lines) menjadi array objek JavaScript.
 * @param {string} text Konten teks JSONL.
 * @param {string} artifact Nama berkas untuk konteks pelaporan error.
 * @param {string[]} errors Array penampung pesan error validasi.
 * @returns {object[]} Array objek hasil parsing.
 */
function parseJsonl(text, artifact, errors) {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i]) { errors.push(`${artifact}: blank record at line ${i + 1}`); continue; }
    try { records.push(JSON.parse(lines[i])); }
    catch (error) { errors.push(`${artifact}: invalid JSON at line ${i + 1} (${error.message})`); }
  }
  return records;
}

/**
 * Mem-parsing string CSV secara manual dengan menangani tanda kutip ganda dan pemisah koma.
 * @param {string} text Konten teks CSV.
 * @returns {string[][]} Array baris data berupa array nilai string.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (quoted) throw new Error('unterminated quoted CSV cell');
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

/**
 * Mencari tepat satu event bertipe tertentu pada daftar event ledger untuk trial yang diberikan.
 * Menambahkan error jika ditemukan event ganda atau event wajib tidak ditemukan.
 * @param {object[]} events Daftar event ledger trial.
 * @param {string} eventType Tipe event yang dicari.
 * @param {string} trialId ID trial.
 * @param {string[]} errors Array penampung error.
 * @param {{required?: boolean}} [options={}]
 * @returns {object|undefined}
 */
function oneEvent(events, eventType, trialId, errors, { required = false } = {}) {
  const matches = events.filter((item) => item.eventType === eventType);
  if (matches.length > 1) errors.push(`${trialId}: duplicate ${eventType} ledger events`);
  if (required && matches.length === 0) errors.push(`${trialId}: missing ${eventType} ledger event`);
  return matches[0];
}

/**
 * Memverifikasi konsistensi silang antara objek berkas result.json dengan rekaman event ledger.jsonl untuk trial tertentu.
 * Memeriksa faktor eksperimen, ACK HTTP/Redis, snapshot state sebelum dan sesudah kegagalan/restorasi, durasi latensi, serta hasil klasifikasi.
 * @param {object} result Data result.json trial.
 * @param {object[]} events Event ledger milik trial ini.
 * @param {string[]} errors Array penampung error.
 */
function checkLedgerConsistency(result, events, errors) {
  const trialId = result.trialId;
  for (const item of events) {
    if (item.experimentId !== undefined && item.experimentId !== result.experimentId) errors.push(`${trialId}: ledger experimentId disagrees with result`);
    if (item.runId !== undefined && item.runId !== result.runId) errors.push(`${trialId}: ledger runId disagrees with result`);
  }
  const initialized = oneEvent(events, 'trial_initialized', trialId, errors, { required: true });
  if (initialized) {
    const factors = result.factors ?? {};
    for (const [factor, ledgerField] of [['durability', 'durability'], ['failureModel', 'failureModel'], ['mitigation', 'mitigation'], ['ackToFaultMs', 'targetDeltaMs']]) {
      if (factors[factor] !== initialized[ledgerField]) errors.push(`${trialId}: result factor ${factor} disagrees with trial_initialized ledger`);
    }
  }

  const ack = oneEvent(events, 'http_acceptance_ack', trialId, errors);
  // An infrastructure failure can happen after ACK and pre-fault inspection but
  // before the normal result object is assembled. In that case the append-only
  // ledger is the authoritative evidence; absence of duplicated fields in an
  // O4 result is not a contradiction. If the result does contain a field, it
  // must still match the ledger exactly.
  const ledgerOnlyO4Evidence = result.oracle === 'O4'
    && ['INFRA_FAILURE', 'CLEANUP_FAILURE'].includes(result.status);
  if (ack) {
    for (const field of ['redisAck', 'httpAck']) {
      if (result[field] === undefined && !ledgerOnlyO4Evidence) errors.push(`${trialId}: result is missing ${field} recorded in http_acceptance_ack ledger`);
      else if (result[field] !== undefined && result[field] !== ack[field]) errors.push(`${trialId}: result ${field} disagrees with http_acceptance_ack ledger`);
    }
    if (result.proofIdHash !== ack.proofIdHash) errors.push(`${trialId}: proofIdHash disagrees with http_acceptance_ack ledger`);
    if (ack.httpAck === true && ack.status !== 200) errors.push(`${trialId}: acceptance ACK ledger has non-success HTTP status`);
  }

  const preFault = oneEvent(events, 'pre_fault_state_inspection', trialId, errors);
  if (preFault && result.preFaultStatePresent === undefined && !ledgerOnlyO4Evidence) errors.push(`${trialId}: result is missing preFaultStatePresent recorded in ledger`);
  else if (preFault && result.preFaultStatePresent !== undefined && result.preFaultStatePresent !== preFault.keyPresent) errors.push(`${trialId}: preFaultStatePresent disagrees with ledger`);
  // There are two distinct recovery snapshots in RQ3: immediately after Redis
  // restart (before restoration), and after ledger restoration. The result's
  // replay snapshot must be checked against the phase it explicitly records.
  const afterRestart = oneEvent(events, 'recovered_state_inspection', trialId, errors);
  if (afterRestart) {
    if (result.stateAfterRedisRestartPresent !== undefined && result.stateAfterRedisRestartPresent !== afterRestart.keyPresent) {
      errors.push(`${trialId}: stateAfterRedisRestartPresent disagrees with ledger`);
    }
    if (result.stateAfterRedisRestartPttlMs !== undefined && result.stateAfterRedisRestartPttlMs !== afterRestart.pttlMs) {
      errors.push(`${trialId}: stateAfterRedisRestartPttlMs disagrees with ledger`);
    }
  }

  const snapshotPhase = result.replayStateSnapshotPhase;
  const snapshotEventType = snapshotPhase === 'after_ledger_restoration'
    ? 'recovery_state_inspection_after_restore'
    : 'recovered_state_inspection';
  const recovered = oneEvent(events, snapshotEventType, trialId, errors, { required: snapshotPhase === 'after_ledger_restoration' });
  // The recovery inspection and the exact-replay snapshot are separate Redis
  // reads. PTTL naturally decreases between them, so compare each result field
  // with the ledger event captured at the same measurement point.
  const replayEvent = oneEvent(events, 'replay_response', trialId, errors);
  if (recovered && result.replayStateSnapshotPhase === 'after_ledger_restoration'
      && result.stateAfterRestorationPresent !== undefined
      && result.stateAfterRestorationPresent !== recovered.keyPresent) {
    errors.push(`${trialId}: stateAfterRestorationPresent disagrees with ledger`);
  }
  if (replayEvent && result.recoveredStatePresent !== replayEvent.replayStateBeforeReplay) {
    errors.push(`${trialId}: recoveredStatePresent disagrees with replay_response ledger`);
  }
  if (replayEvent && result.replayStatePttlMs !== replayEvent.pttlBeforeReplayMs) {
    errors.push(`${trialId}: replayStatePttlMs disagrees with replay_response ledger`);
  }

  if (snapshotPhase === 'after_ledger_restoration') {
    if (result.stateAfterRestorationPttlMs !== undefined && recovered && result.stateAfterRestorationPttlMs !== recovered.pttlMs) {
      errors.push(`${trialId}: stateAfterRestorationPttlMs disagrees with ledger`);
    }
  }

  const fault = oneEvent(events, 'fault_requested', trialId, errors);
  if (fault && result.actualAckToFaultMs !== undefined && result.actualAckToFaultMs !== fault.actualAckToFaultMs) {
    errors.push(`${trialId}: actualAckToFaultMs disagrees with fault_requested ledger`);
  }
  const faultDone = oneEvent(events, 'fault_completed', trialId, errors);
  if (fault && faultDone && result.faultCompletionMs !== undefined) {
    const start = fault.faultRequestedMonotonicNs;
    const end = faultDone.faultCompletedMonotonicNs;
    if (/^\d+$/.test(String(start)) && /^\d+$/.test(String(end))) {
      const expected = Number(BigInt(end) - BigInt(start)) / 1e6;
      if (!Number.isFinite(result.faultCompletionMs) || Math.abs(result.faultCompletionMs - expected) > 1e-6) errors.push(`${trialId}: faultCompletionMs disagrees with ledger timestamps`);
    } else errors.push(`${trialId}: invalid fault monotonic timestamps in ledger`);
  }
  const ready = oneEvent(events, 'recovery_ready', trialId, errors);
  if (ready && result.recoveryDurationMs !== undefined && result.recoveryDurationMs !== ready.recoveryDurationMs) {
    errors.push(`${trialId}: recoveryDurationMs disagrees with recovery_ready ledger`);
  }
  if (ready && result.serviceDowntimeMs !== undefined && result.serviceDowntimeMs !== ready.serviceDowntimeMs) {
    errors.push(`${trialId}: serviceDowntimeMs disagrees with recovery_ready ledger`);
  }
  if (result.factors?.failureModel === 'F4') {
    const successfulOrAdjudicable = result.oracle !== 'O4';
    const offsets = oneEvent(events, 'failover_replication_snapshot', trialId, errors, { required: successfulOrAdjudicable });
    const promoted = oneEvent(events, 'redis_failover_promoted', trialId, errors, { required: successfulOrAdjudicable });
    if (offsets && result.failoverEvidence) {
      if (canonicalJson(result.failoverEvidence.primaryAtFault) !== canonicalJson(offsets.primary)) errors.push(`${trialId}: primary failover offsets disagree with ledger`);
      if (canonicalJson(result.failoverEvidence.replicaAtFault) !== canonicalJson(offsets.replica)) errors.push(`${trialId}: replica failover offsets disagree with ledger`);
      const primaryOffset = Number(offsets.primary?.masterReplOffset);
      const replicaOffset = Number(offsets.replica?.slaveReplOffset);
      const expectedLag = Number.isFinite(primaryOffset) && Number.isFinite(replicaOffset) ? Math.max(0, primaryOffset - replicaOffset) : null;
      if (result.replicationLagBytes !== expectedLag) errors.push(`${trialId}: replicationLagBytes disagrees with recorded replication offsets`);
    } else if (offsets && !result.failoverEvidence && successfulOrAdjudicable) errors.push(`${trialId}: F4 result is missing failoverEvidence`);
    if (promoted && result.failoverEvidence && canonicalJson(result.failoverEvidence.promoted) !== canonicalJson(promoted.replication)) errors.push(`${trialId}: promoted replica evidence disagrees with ledger`);
    if (result.failoverEvidence && result.failoverEvidence.promotionReply !== 'OK') errors.push(`${trialId}: F4 promotion did not return OK`);
  }
  if (result.acknowledgedReplayStateLost !== undefined) {
    const pre = oneEvent(events, 'pre_fault_state_inspection', trialId, errors);
    const after = oneEvent(events, 'recovered_state_inspection', trialId, errors);
    if (pre && after) {
      const expectedLost = pre.keyPresent === true && after.keyPresent === false;
      if (result.acknowledgedReplayStateLost !== expectedLost) errors.push(`${trialId}: acknowledgedReplayStateLost disagrees with state snapshots`);
    }
  }

  const replay = oneEvent(events, 'replay_response', trialId, errors);
  if (replay) {
    for (const [field, ledgerField] of [['oracle', 'oracle'], ['replayStatus', 'responseStatus'], ['replayReason', 'responseReason'], ['proofIdHash', 'proofIdHash']]) {
      if (result[field] !== replay[ledgerField]) errors.push(`${trialId}: result ${field} disagrees with replay_response ledger`);
    }
  }
  const classified = oneEvent(events, 'trial_classified', trialId, errors);
  const cleanup = oneEvent(events, 'cleanup_completed', trialId, errors, { required: true });
  if (cleanup && result.cleanupStatus !== cleanup.cleanupStatus) errors.push(`${trialId}: cleanupStatus disagrees with cleanup_completed ledger`);
  const cleanupOverride = result.status === 'CLEANUP_FAILURE' && cleanup?.cleanupStatus === 'CLEANUP_FAILURE';
  if (classified && (result.oracle !== classified.oracle || (result.status !== classified.trialStatus && !cleanupOverride))) errors.push(`${trialId}: result classification disagrees with trial_classified ledger`);

  const hasAcceptedOutcome = ['O1', 'O2', 'O3', 'O5'].includes(result.oracle);
  if (hasAcceptedOutcome) {
    for (const eventType of ['http_acceptance_ack', 'fault_requested', 'fault_completed', 'recovery_ready', 'recovered_state_inspection', 'replay_response', 'trial_classified']) {
      oneEvent(events, eventType, trialId, errors, { required: true });
    }
  }
  if (result.oracle === 'O4' && result.status !== 'INFRA_FAILURE' && result.status !== 'CLEANUP_FAILURE') errors.push(`${trialId}: O4 must remain classified as an infrastructure or cleanup failure`);
  const expectedStatus = { O1: 'COMPLETED', O2: 'SECURITY_VIOLATION', O3: 'INVALID_TRIAL', O4: 'INFRA_FAILURE', O5: 'QUARANTINED' }[result.oracle];
  if (expectedStatus && result.status !== expectedStatus && result.status !== 'CLEANUP_FAILURE') errors.push(`${trialId}: ${result.oracle} outcome has inconsistent status ${result.status}`);
}

/**
 * Memvalidasi integritas dataset suatu run secara menyeluruh:
 * - Memeriksa keberadaan dan format berkas result.json pada setiap direktori trial.
 * - Memverifikasi tidak adanya kebocoran secret (kunci privat, token JWT mentah).
 * - Memverifikasi konsistensi kriptografis rantai hash ledger.jsonl.
 * - Memastikan kesesuaian antara matriks terencana (matrix.json), manifes run, dan hasil observasi.
 * - Memverifikasi kecocokan data proyeksi raw (trials.jsonl, events.jsonl, dataset.csv) dengan sumber kanonikal.
 * - Memeriksa riwayat versi snapshot ekspor immutable.
 * @param {string} runDir Jalur absolut direktori run.
 * @returns {Promise<object>} Laporan validasi struktural dataset (status VALID, INCOMPLETE, atau INVALID).
 */
export async function validateRunDataset(runDir) {
  const errors = [];
  let hasMissingPlannedTrial = false;
  const trialsDir = path.join(runDir, 'trials');
  let entries = [];
  try { entries = await readdir(trialsDir, { withFileTypes: true }); }
  catch (error) { errors.push(`trials directory unavailable: ${error.message}`); }
  const trialDirs = entries.filter((item) => item.isDirectory()).map((item) => item.name).sort();
  const records = [];
  for (const trialId of trialDirs) {
    const resultPath = path.join(trialsDir, trialId, 'result.json');
    try {
      const result = JSON.parse(await readFile(resultPath, 'utf8'));
      records.push(result);
      for (const field of REQUIRED) if (!(field in result)) errors.push(`${trialId}: missing ${field}`);
      if (!STATUS.has(result.status)) errors.push(`${trialId}: invalid status ${result.status}`);
      if (!ORACLE_OUTCOMES.has(result.oracle)) errors.push(`${trialId}: invalid oracle ${result.oracle}`);
      if (result.trialId !== trialId) errors.push(`${trialId}: trial ID does not match directory`);
      if (result.startedAt && result.finishedAt) {
        const started = Date.parse(result.startedAt);
        const finished = Date.parse(result.finishedAt);
        if (!Number.isFinite(started) || !Number.isFinite(finished)) errors.push(`${trialId}: invalid timestamp format`);
        else if (finished < started) errors.push(`${trialId}: invalid timestamp order`);
      }
      for (const pattern of SECRET_PATTERNS) if (pattern.test(JSON.stringify(result))) errors.push(`${trialId}: possible secret material in result`);
    } catch (error) { errors.push(`${trialId}: missing/invalid result (${error.message})`); }
  }

  const ids = new Set();
  const combos = new Set();
  for (const result of records) {
    if (ids.has(result.trialId)) errors.push(`duplicate trial ID ${result.trialId}`);
    ids.add(result.trialId);
    const combo = JSON.stringify(result.factors);
    if (combos.has(combo)) errors.push(`duplicate factor combination ${combo}`);
    combos.add(combo);
    if (['O1', 'O2', 'O3'].includes(result.oracle)) {
      for (const field of ['redisAck', 'httpAck', 'actualAckToFaultMs', 'recoveryDurationMs', 'replayStatus']) {
        if (result[field] === undefined || result[field] === null) errors.push(`${result.trialId}: missing required evidence ${field}`);
      }
    }
  }

  let ledger = { valid: false, errors: ['ledger.jsonl missing'], events: [] };
  let ledgerText = '';
  try {
    ledgerText = await readFile(path.join(runDir, 'ledger.jsonl'), 'utf8');
    ledger = verifyLedgerText(ledgerText);
  } catch (error) { errors.push(`ledger unavailable: ${error.message}`); }
  if (!ledger.valid) errors.push(...ledger.errors.map((error) => `ledger: ${error}`));

  const recordIds = new Set(records.map((item) => item.trialId));
  const ledgerTrialIds = new Set(ledger.events.map((item) => item.trialId).filter(Boolean));
  for (const id of ledgerTrialIds) if (!recordIds.has(id)) errors.push(`ledger has unexpected trial ${id} without result.json`);
  for (const result of records) checkLedgerConsistency(result, ledger.events.filter((item) => item.trialId === result.trialId), errors);

  let matrix;
  let manifest;
  try { matrix = JSON.parse(await readFile(path.join(runDir, 'matrix.json'), 'utf8')); }
  catch (error) { errors.push(`matrix.json unavailable or invalid (${error.message})`); }
  try { manifest = JSON.parse(await readFile(path.join(runDir, 'manifest.json'), 'utf8')); }
  catch (error) { errors.push(`manifest.json unavailable or invalid (${error.message})`); }
  if (manifest) {
    for (const result of records) {
      if (result.runId !== manifest.runId) errors.push(`${result.trialId}: runId disagrees with manifest`);
      if (result.experimentId !== manifest.experimentId) errors.push(`${result.trialId}: experimentId disagrees with manifest`);
    }
  }
  if (matrix) {
    if (!Array.isArray(matrix.trials)) errors.push('matrix.json has no trials array');
    if (manifest && matrix.matrixHash !== manifest.matrixHash) errors.push('matrix hash disagrees with manifest');
    if (manifest && matrix.plannedTrials !== manifest.plannedTrials) errors.push('planned trial count disagrees with manifest');
    const planned = new Map();
    for (const item of Array.isArray(matrix.trials) ? matrix.trials : []) {
      if (planned.has(item.trialId)) errors.push(`matrix has duplicate trial ID ${item.trialId}`);
      planned.set(item.trialId, item);
    }
    const reruns = new Map(ledger.events.filter((item) => item.eventType === 'resume_rerun_created' && item.trialId).map((item) => [item.trialId, item.rerunOf]));
    for (const [trialId] of planned) {
      if (!recordIds.has(trialId)) {
        errors.push(`planned trial ${trialId} has no result record`);
        hasMissingPlannedTrial = true;
      }
    }
    for (const result of records) {
      let expected = planned.get(result.trialId);
      let isRerun = false;
      if (!expected && reruns.has(result.trialId)) {
        expected = planned.get(reruns.get(result.trialId));
        isRerun = true;
        if (!expected) errors.push(`${result.trialId}: resume references unknown planned trial ${reruns.get(result.trialId)}`);
        if (result.factors?.rerunOf !== reruns.get(result.trialId)) errors.push(`${result.trialId}: rerunOf disagrees with resume ledger`);
      }
      if (!expected) {
        errors.push(`${result.trialId}: unexpected trial record absent from matrix and resume ledger`);
        continue;
      }
      for (const key of Object.keys(expected)) {
        if (isRerun && key === 'trialId') continue;
        if (result.factors?.[key] !== expected[key]) errors.push(`${result.trialId}: factor ${key} disagrees with planned matrix`);
      }
    }
  }

  let rawTrialsText;
  try { rawTrialsText = await readFile(path.join(runDir, 'raw', 'trials.jsonl'), 'utf8'); }
  catch (error) { errors.push(`raw/trials.jsonl unavailable: ${error.message}`); rawTrialsText = ''; }
  const rawTrials = parseJsonl(rawTrialsText, 'raw/trials.jsonl', errors);
  const rawIds = new Set();
  for (const result of rawTrials) {
    if (rawIds.has(result.trialId)) errors.push(`raw/trials.jsonl: duplicate trial ID ${result.trialId}`);
    rawIds.add(result.trialId);
  }
  for (const result of records) {
    const exported = rawTrials.find((item) => item.trialId === result.trialId);
    if (!exported) errors.push(`${result.trialId}: missing from raw/trials.jsonl`);
    else if (canonicalJson(exported) !== canonicalJson(result)) errors.push(`${result.trialId}: raw JSONL record disagrees with result.json`);
  }
  for (const result of rawTrials) if (!recordIds.has(result.trialId)) errors.push(`raw/trials.jsonl has unexpected trial ${result.trialId}`);

  try {
    const rawEvents = await readFile(path.join(runDir, 'raw', 'events.jsonl'), 'utf8');
    if (rawEvents !== ledgerText) errors.push('raw/events.jsonl disagrees with canonical ledger.jsonl');
  } catch (error) { errors.push(`raw/events.jsonl unavailable: ${error.message}`); }

  try {
    const csvText = await readFile(path.join(runDir, 'raw', 'dataset.csv'), 'utf8');
    const rows = parseCsv(csvText);
    if (!rows.length || canonicalJson(rows[0]) !== canonicalJson(CSV_HEADERS)) errors.push('raw/dataset.csv has unexpected headers');
    else {
      const csvIds = new Set();
      const trialIdIndex = CSV_HEADERS.indexOf('trialId');
      for (const row of rows.slice(1)) {
        if (row.length !== CSV_HEADERS.length) errors.push('raw/dataset.csv has a row with an invalid column count');
        const id = row[trialIdIndex];
        if (csvIds.has(id)) errors.push(`raw/dataset.csv: duplicate trial ID ${id}`);
        csvIds.add(id);
      }
    }
    if (csvText !== buildCsv(records)) errors.push('raw/dataset.csv disagrees with canonical result records/JSONL values');
  } catch (error) { errors.push(`raw/dataset.csv unavailable or invalid (${error.message})`); }

  await validateExportHistory(runDir, errors);

  const counts = { O1: 0, O2: 0, O3: 0, O4: 0, O5: 0 };
  for (const result of records) if (Object.hasOwn(counts, result.oracle)) counts[result.oracle] += 1;
  const infrastructureFailures = records.filter((item) => item.oracle === 'O4' || item.status === 'INFRA_FAILURE' || item.status === 'CLEANUP_FAILURE').length;
  const classified = errors.length === 0 ? 'VALID' : records.length === 0 || hasMissingPlannedTrial ? 'INCOMPLETE' : 'INVALID';
  return {
    schemaVersion: 1,
    classification: classified,
    valid: classified === 'VALID',
    structuralValidityOnly: true,
    researchConclusion: 'NOT_ASSESSED_BY_STRUCTURAL_VALIDATION',
    trialCount: records.length,
    eventCount: ledger.events.length,
    outcomeCounts: counts,
    infrastructureFailureCount: infrastructureFailures,
    errors,
  };
}

// Berkas-berkas proyeksi dataset agregat utama.
const EXPORT_FILES = ['trials.jsonl', 'events.jsonl', 'dataset.csv'];

/**
 * Menghitung hash SHA-256 (heksadesimal) dari konten berkas ekspor.
 * @param {string|Buffer} content Konten data.
 * @returns {string} Nilai hash SHA-256.
 */
function exportHash(content) {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Memformat nomor versi ekspor menjadi nama direktori snapshot (contoh: export-000001).
 * @param {number} version Nomor versi.
 * @returns {string} Nama direktori versi.
 */
function exportVersionName(version) {
  return `export-${String(version).padStart(6, '0')}`;
}

/**
 * Membaca berkas-berkas proyeksi saat ini dari direktori raw/ (trials.jsonl, events.jsonl, dataset.csv).
 * @param {string} rawDir Jalur direktori raw.
 * @returns {Promise<Record<string, string|null>>}
 */
async function readProjection(rawDir) {
  const projection = {};
  for (const name of EXPORT_FILES) {
    try { projection[name] = await readFile(path.join(rawDir, name), 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      projection[name] = null;
    }
  }
  return projection;
}

/**
 * Memeriksa apakah proyeksi yang ada saat ini sama persis dengan konten baru.
 * @param {Record<string, string|null>} projection Proyeksi saat ini.
 * @param {Record<string, string>} contents Konten baru yang akan diekspor.
 * @returns {boolean}
 */
function projectionMatches(projection, contents) {
  return EXPORT_FILES.every((name) => projection[name] === contents[name]);
}

/**
 * Menulis snapshot ekspor versi baru yang bersifat immutable ke direktori raw/exports/export-XXXXXX/.
 * Menghitung hash SHA-256 setiap berkas dan membuat manifes snapshot.
 * @param {string} exportsDir Jalur direktori exports.
 * @param {number} version Nomor versi ekspor.
 * @param {Record<string, string>} contents Isi berkas-berkas ekspor.
 * @param {object[]} results Daftar hasil trial.
 * @param {string} ledger Konten teks ledger.
 * @returns {Promise<object>} Objek manifes snapshot yang berhasil ditulis.
 */
async function writeImmutableSnapshot(exportsDir, version, contents, results, ledger) {
  const snapshotDir = path.join(exportsDir, exportVersionName(version));
  const temporaryDir = path.join(exportsDir, `.tmp-${exportVersionName(version)}-${process.pid}-${Date.now()}`);
  await mkdir(temporaryDir, { recursive: false, mode: 0o700 });
  try {
    const hashes = {};
    for (const name of EXPORT_FILES) {
      await writeFile(path.join(temporaryDir, name), contents[name], { flag: 'wx', mode: 0o600 });
      hashes[name] = exportHash(contents[name]);
    }
    const manifest = {
      schemaVersion: 1,
      exportVersion: version,
      createdAt: new Date().toISOString(),
      trialCount: results.length,
      eventCount: ledger.trim() ? ledger.trim().split('\n').length : 0,
      hashes,
    };
    await writeFile(path.join(temporaryDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporaryDir, snapshotDir);
    return manifest;
  } catch (error) {
    await rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Mengganti berkas proyeksi di direktori raw/ secara atomik dengan menulis ke berkas sementara terlebih dahulu.
 * @param {string} rawDir Jalur direktori raw.
 * @param {string} name Nama berkas target.
 * @param {string} content Konten baru.
 */
async function replaceProjectionFile(rawDir, name, content) {
  const temporary = path.join(rawDir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path.join(rawDir, name));
}

/**
 * Menulis atau memperbarui berkas index.json di direktori raw/exports/ yang menunjuk ke snapshot terbaru.
 * @param {string} exportsDir Direktori exports.
 * @param {object} latestManifest Manifes snapshot versi terbaru.
 * @returns {Promise<object>} Objek indeks yang diperbarui.
 */
async function writeExportIndex(exportsDir, latestManifest) {
  const index = {
    schemaVersion: 1,
    latestExportVersion: latestManifest.exportVersion,
    latestExportDirectory: exportVersionName(latestManifest.exportVersion),
    latestHashes: latestManifest.hashes,
    updatedAt: new Date().toISOString(),
  };
  const temporary = path.join(exportsDir, `.index.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path.join(exportsDir, 'index.json'));
  return index;
}

/**
 * Mengekspor hasil seluruh trial dan ledger dari sebuah run ke direktori raw/ (trials.jsonl, events.jsonl, dataset.csv),
 * serta membuat versi snapshot berurutan yang immutable di raw/exports/export-XXXXXX/.
 * @param {string} runDir Jalur absolut direktori run.
 * @returns {Promise<{trialRows: number, eventBytes: number, outputDir: string, exportVersion: number, unchanged: boolean}>}
 */
export async function exportRun(runDir) {
  const rawDir = path.join(runDir, 'raw');
  const exportsDir = path.join(rawDir, 'exports');
  await mkdir(rawDir, { recursive: true, mode: 0o700 });
  await mkdir(exportsDir, { recursive: true, mode: 0o700 });

  const entries = await readdir(path.join(runDir, 'trials'), { withFileTypes: true });
  const results = [];
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    try { results.push(JSON.parse(await readFile(path.join(runDir, 'trials', entry.name, 'result.json'), 'utf8'))); }
    catch { /* incomplete trial preserved; validator reports it */ }
  }
  const ledger = await readFile(path.join(runDir, 'ledger.jsonl'), 'utf8');
  const contents = {
    'trials.jsonl': results.map((result) => JSON.stringify(result)).join('\n') + (results.length ? '\n' : ''),
    'events.jsonl': ledger,
    'dataset.csv': buildCsv(results),
  };

  let index = null;
  try { index = JSON.parse(await readFile(path.join(exportsDir, 'index.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  let latestManifest = null;
  let nextVersion = 1;
  if (index) {
    const latestDir = path.join(exportsDir, index.latestExportDirectory);
    latestManifest = JSON.parse(await readFile(path.join(latestDir, 'manifest.json'), 'utf8'));
    const latestContents = {};
    for (const name of EXPORT_FILES) latestContents[name] = await readFile(path.join(latestDir, name), 'utf8');
    const current = await readProjection(rawDir);
    if (!projectionMatches(current, latestContents)) throw new Error('Current raw export projection disagrees with latest immutable snapshot; refusing silent repair');
    if (!projectionMatches(latestContents, contents)) {
      nextVersion = latestManifest.exportVersion + 1;
    } else {
      return { trialRows: results.length, eventBytes: Buffer.byteLength(ledger), outputDir: rawDir, exportVersion: latestManifest.exportVersion, unchanged: true };
    }
  } else {
    // Legacy runs have only raw/*.  Preserve those exact bytes as snapshot 1 before any update.
    const legacy = await readProjection(rawDir);
    const hasLegacy = EXPORT_FILES.some((name) => legacy[name] !== null);
    if (hasLegacy) {
      const legacyContents = Object.fromEntries(EXPORT_FILES.map((name) => [name, legacy[name] ?? '']));
      latestManifest = await writeImmutableSnapshot(exportsDir, 1, legacyContents, [], legacyContents['events.jsonl']);
      if (projectionMatches(legacy, contents)) {
        await writeExportIndex(exportsDir, latestManifest);
        return { trialRows: results.length, eventBytes: Buffer.byteLength(ledger), outputDir: rawDir, exportVersion: 1, unchanged: true };
      }
      nextVersion = 2;
    }
  }

  const newManifest = await writeImmutableSnapshot(exportsDir, nextVersion, contents, results, ledger);
  for (const name of EXPORT_FILES) await replaceProjectionFile(rawDir, name, contents[name]);
  await writeExportIndex(exportsDir, newManifest);
  return { trialRows: results.length, eventBytes: Buffer.byteLength(ledger), outputDir: rawDir, exportVersion: nextVersion, unchanged: false };
}

/**
 * Memvalidasi integritas riwayat seluruh snapshot ekspor immutable di raw/exports/:
 * Memeriksa kesesuaian indeks dengan snapshot terbaru dan memverifikasi hash SHA-256 setiap snapshot.
 * @param {string} runDir Jalur direktori run.
 * @param {string[]} [errors=[]] Array penampung error.
 * @returns {Promise<object>} Status validitas riwayat ekspor.
 */
export async function validateExportHistory(runDir, errors = []) {
  const rawDir = path.join(runDir, 'raw');
  const exportsDir = path.join(rawDir, 'exports');
  let index;
  try { index = JSON.parse(await readFile(path.join(exportsDir, 'index.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { versioned: false };
    errors.push(`raw export index unavailable or invalid (${error.message})`);
    return { versioned: true, valid: false };
  }

  if (index.schemaVersion !== 1 || !Number.isInteger(index.latestExportVersion) || index.latestExportDirectory !== exportVersionName(index.latestExportVersion)) {
    errors.push('raw export index has invalid schema or latest snapshot path');
    return { versioned: true, valid: false };
  }

  let latestContents;
  let latestManifest;
  try {
    const latestDir = path.join(exportsDir, index.latestExportDirectory);
    latestManifest = JSON.parse(await readFile(path.join(latestDir, 'manifest.json'), 'utf8'));
    latestContents = {};
    for (const name of EXPORT_FILES) latestContents[name] = await readFile(path.join(latestDir, name), 'utf8');
  } catch (error) {
    errors.push(`latest immutable export snapshot unavailable (${error.message})`);
    return { versioned: true, valid: false };
  }

  if (latestManifest.exportVersion !== index.latestExportVersion) errors.push('raw export index and latest snapshot version disagree');
  for (const name of EXPORT_FILES) {
    const expectedHash = latestManifest.hashes?.[name];
    if (expectedHash !== exportHash(latestContents[name])) errors.push(`immutable export snapshot hash mismatch: ${name}`);
    if (index.latestHashes?.[name] !== expectedHash) errors.push(`raw export index hash disagrees with snapshot: ${name}`);
    try {
      const current = await readFile(path.join(rawDir, name), 'utf8');
      if (current !== latestContents[name]) errors.push(`current raw projection disagrees with latest immutable snapshot: ${name}`);
    } catch (error) { errors.push(`current raw projection unavailable (${name}): ${error.message}`); }
  }

  const versions = (await readdir(exportsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^export-\d{6}$/.test(entry.name)).map((entry) => entry.name).sort();
  for (const versionName of versions) {
    const snapshotDir = path.join(exportsDir, versionName);
    try {
      const manifest = JSON.parse(await readFile(path.join(snapshotDir, 'manifest.json'), 'utf8'));
      for (const name of EXPORT_FILES) {
        const content = await readFile(path.join(snapshotDir, name), 'utf8');
        if (manifest.hashes?.[name] !== exportHash(content)) errors.push(`immutable export snapshot hash mismatch: ${versionName}/${name}`);
      }
    } catch (error) { errors.push(`immutable export snapshot invalid: ${versionName} (${error.message})`); }
  }
  if (!versions.includes(index.latestExportDirectory)) errors.push('latest export index points to a missing snapshot');
  return { versioned: true, latestExportVersion: index.latestExportVersion, snapshotCount: versions.length };
}
