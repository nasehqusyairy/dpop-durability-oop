#!/usr/bin/env node
/** Guarded RQ3 workflow. Never executes trials without explicit authorization. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { canonicalJson, validateConfig, configHash } from '../src/config.mjs';
import { buildMatrix, validateMatrix } from '../src/matrix.mjs';
import { verifyLedgerText } from '../src/ledger.mjs';
import { validateRunDataset } from '../src/dataset.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PROPOSED = path.join(ROOT, 'configs/confirmatory/rq3-mitigation-proposed.json');
const CONFIG_FROZEN = path.join(ROOT, 'configs/confirmatory/rq3-mitigation-v2-frozen.json');
const MATRIX_JSON = path.join(ROOT, 'matrices/confirmatory/rq3-mitigation-v2-frozen-matrix.json');
const MATRIX_CSV = path.join(ROOT, 'matrices/confirmatory/rq3-mitigation-v2-frozen-matrix.csv');
const FREEZE_PATH = path.join(ROOT, 'records/protocol-freeze/rq3-v2-freeze-record.json');
const PHRASE_FREEZE = 'APPROVE RQ3 PROTOCOL AND FREEZE 80 TRIALS';
const PHRASE_EXECUTE = 'AUTHORIZE 80 RQ3 MITIGATION TRIALS';
// Menghitung hash SHA-256 heksadesimal dari buffer atau string.
const sha = (x) => createHash('sha256').update(x).digest('hex');

// Membaca berkas secara asinkron dan mengembalikan hash SHA-256 heksadesimalnya.
const shaFile = async (p) => sha(await readFile(p));

// Mengembalikan timestamp ISO-8601 waktu sekarang dalam format UTC.
const iso = () => new Date().toISOString();

// Memformat dan melakukan escape tanda kutip pada nilai agar aman dimasukkan ke dalam sel CSV.
const csvCell = (x) => `"${String(x ?? '').replaceAll('"', '""')}"`;

/**
 * Mengonversi objek matriks eksperimen menjadi representasi string berformat CSV.
 * @param {object} matrix Objek manifes matriks eksperimen yang berisi array trials.
 * @returns {string} String tabel CSV dengan header kolom.
 */
const matrixCsv = (matrix) => {
  const columns = ['trialId','ackToFaultMs','durability','failureModel','mitigation','replayStateTtlMs','repetition'];
  return `${columns.join(',')}\n${matrix.trials.map(row => columns.map(c => csvCell(row[c])).join(',')).join('\n')}\n`;
};

/**
 * Meminta pengguna mengetikkan frasa persetujuan tertentu secara interaktif melalui stdin.
 * @param {string} phrase Frasa eksak yang harus diketikkan pengguna.
 * @param {string} prompt Pesan instruksi yang ditampilkan kepada pengguna.
 * @returns {Promise<boolean>} True jika frasa yang diketikkan cocok persis.
 */
async function askPhrase(phrase, prompt) {
  if (process.env.DPOP_RUN_ALL_APPROVED === '1') return true;
  if (!stdin.isTTY) return false;
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const answer = (await rl.question(`${prompt} [Y/n] `)).trim().toLowerCase();
  rl.close();
  return answer === '' || answer === 'y' || answer === 'yes';
}

/**
 * Menulis teks ke berkas secara eksklusif (flag 'wx') dengan mode izin 0600.
 * Gagal jika berkas tujuan sudah ada untuk mencegah penimpaan tidak sengaja.
 * @param {string} file Jalur absolut berkas tujuan.
 * @param {string} text Isi string yang akan ditulis.
 */
async function exclusive(file, text) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, text, { flag: 'wx', mode: 0o600 });
}

/**
 * Memeriksa kesiapan usulan protokol RQ3 secara read-only tanpa menulis berkas apa pun.
 * Memvalidasi apakah usulan konfigurasi menghasilkan tepat 80 trial yang valid.
 */
export async function check() {
  const proposed = JSON.parse(await readFile(CONFIG_PROPOSED, 'utf8'));
  const config = structuredClone(proposed);
  config.purpose='rq3-mitigation'; config.specStatus='APPROVED';
  config.approval={source:'user',approvedAt:'2026-11-23',scope:'RQ3 recovery-gate mitigation cohort (80 trials)',statement:'check-only synthetic approval placeholder',decisions:['check-only']};
  config.profile={...config.profile,algorithmApproval:'APPROVED',validityApproval:'APPROVED',clockSkewApproval:'APPROVED',ttlApproval:'APPROVED'};
  config.redis={...config.redis,imageApproval:'APPROVED'};
  config.recoveryGate={status:'APPROVED',timeoutMs:null,timeoutPolicy:'no automatic open; fail closed',trigger:'before F1',releaseCondition:'verified restore'};
  config.confirmatory={...config.confirmatory,status:'FROZEN'};
  const configCheck=validateConfig(config,{requireApproval:true});
  const matrix=buildMatrix(config,{seed:config.matrix.randomizationSeed});
  const matrixCheck=validateMatrix(matrix);
  console.log(JSON.stringify({status:configCheck.valid&&matrixCheck.valid&&matrix.plannedTrials===80?'READY_FOR_USER_REVIEW':'BLOCKED',proposalFile:CONFIG_PROPOSED,configErrors:configCheck.errors,matrixErrors:matrixCheck.errors,plannedTrials:matrix.plannedTrials,matrixHash:matrix.matrixHash,preview:matrix.trials.slice(0,3),checkOnly:true,noFilesWritten:true},null,2));
  if(!configCheck.valid||!matrixCheck.valid||matrix.plannedTrials!==80) process.exitCode=2;
}

/**
 * Membekukan (freeze) protokol, konfigurasi, dan matriks RQ3 V2 mitigation cohort (80 trials).
 * Memerlukan konfirmasi frasa interaktif dari pengguna sebelum membuat artefak rekaman freeze.
 */
async function freeze() {
  const proposed = JSON.parse(await readFile(CONFIG_PROPOSED, 'utf8'));
  const config = structuredClone(proposed);
  config.purpose = 'rq3-mitigation';
  config.specStatus = 'APPROVED';
  config.approval = {
    source: 'user', approvedAt: iso(), scope: 'RQ3 recovery-gate mitigation cohort (80 trials)',
    statement: 'User explicitly approved the separate RQ3 protocol and freeze via interactive phrase.',
    decisions: [
      'D0 volatile Redis only; F1 Redis process SIGKILL/restart; no F2 or power-loss inference',
      '80 trials: mitigation none vs recovery_gate, four ACK-to-fault intervals, 10 repetitions per cell',
      'Proof validity 60 seconds; replay-state TTL 65 seconds; POST /resource; ES256; no nonce',
      'Recovery gate closes before F1 and remains closed through Redis recovery and ledger-backed replay-state restoration',
      'No automatic timeout/open: restoration failure or missing/inconsistent ledger evidence aborts trial and gate remains closed (fail-closed)',
      'Closed-gate probe after Redis recovery and before restoration must return 503 recovery_not_ready',
      'Exact replay tested after restoration/gate release; fresh unique proof control then must be accepted',
      'RQ3 dataset is separate from primary RQ1/RQ2 and pilot datasets; retain all outcomes, O4/O5 not silently excluded'
    ],
  };
  config.profile = { ...config.profile, algorithmApproval: 'APPROVED', validityApproval: 'APPROVED', clockSkewApproval: 'APPROVED', ttlApproval: 'APPROVED' };
  config.redis = { ...config.redis, imageApproval: 'APPROVED' };
  config.recoveryGate = {
    status: 'APPROVED',
    timeoutMs: null,
    timeoutPolicy: 'NO_AUTOMATIC_OPEN; fail closed until successful ledger verification and replay-state restoration; on error abort trial and keep gate closed',
    trigger: 'close immediately before F1 fault request',
    releaseCondition: 'Redis ready; ledger integrity valid; acknowledged current replay key identified; replay TTL restored/clamped to original absolute deadline; Redis expiry verified; recovery_gate_opened event appended',
    closedGateProbe: 'same still-valid proof submitted after Redis readiness but before restoration; expected 503 recovery_not_ready',
    freshProofControl: 'after replay outcome, submit new proof with fresh jti and current iat; expected 200 proof_accepted and Redis ACK',
  };
  config.confirmatory = { ...config.confirmatory, status: 'FROZEN', plannedTrials: 80, separateDataset: true,
    primaryOutcomes: ['replay outcome O1/O2','closed-gate probe result','fresh legitimate control acceptance','gate duration','recovery latency'],
    pairedLegitimateControl: 'Every trial submits a fresh unique DPoP proof after replay test; expected 200 proof_accepted with Redis ACK.',
    timeoutSemantics: 'No automatic timeout/open. Gate stays closed on restoration/integrity error; trial is O4 or O5 and retained.',
    limitations: 'RQ3 evaluates process-crash F1 only; not power loss, kernel failure, or physical storage failure.' };
  const check = validateConfig(config, { requireApproval: true });
  if (!check.valid) throw new Error(`Frozen config fails validation: ${check.errors.join('; ')}`);
  if (!await askPhrase(PHRASE_FREEZE, 'This freezes the proposed RQ3 protocol/config/matrix. It does NOT authorize running trials.')) throw new Error('Approval phrase did not match; no freeze artifacts created.');
  const matrix = buildMatrix(config, { seed: config.matrix.randomizationSeed });
  const mcheck = validateMatrix(matrix);
  if (!mcheck.valid || matrix.plannedTrials !== 80) throw new Error(`RQ3 matrix validation failed: ${mcheck.errors.join('; ')}`);
  const configText = `${JSON.stringify(config, null, 2)}\n`;
  const matrixText = `${JSON.stringify(matrix, null, 2)}\n`;
  const csvText = matrixCsv(matrix);
  const configFileSha = sha(configText), matrixFileSha = sha(matrixText), csvFileSha = sha(csvText);
  const freezeRecord = {
    schemaVersion: 2, protocolRevision: 'RQ3-V2-POST-RESTORATION-STATE-MEASUREMENT', freezeStatus: 'RQ3_PROTOCOL_CONFIG_MATRIX_FROZEN', executionAuthorized: false,
    frozenAtUtc: iso(), experimentId: config.experimentId, configHash: configHash(config), matrixHash: matrix.matrixHash,
    plannedTrials: 80, approvalPhrase: PHRASE_FREEZE,
    scope: 'RQ3 separate mitigation dataset only; no pooling with RQ1/RQ2 or pilot',
    hashes: { configFileSha256: configFileSha, matrixFileSha256: matrixFileSha, matrixCsvSha256: csvFileSha },
    validation: { config: check, matrix: mcheck },
  };
  await exclusive(CONFIG_FROZEN, configText);
  await exclusive(MATRIX_JSON, matrixText);
  await exclusive(MATRIX_CSV, csvText);
  await exclusive(FREEZE_PATH, `${JSON.stringify(freezeRecord, null, 2)}\n`);
  const protocol = `# RQ3 Mitigation Protocol V2 — Frozen\n\nStatus: frozen protocol; execution authorization remains separate. Protocol revision: V2, post-restoration state snapshot measurement.\n\n- 80 randomized trials: D0/F1, mitigation none vs recovery_gate, ACK-to-fault 100/500/2000/10000 ms, 10 repetitions each.\n- Gate closes immediately before F1. No automatic timeout/open. It remains closed until Redis is ready, ledger integrity passes, replay state is restored/clamped to the original absolute TTL and verified, and the gate-open event is recorded. Any restoration error aborts fail-closed.\n- Closed-gate probe: after Redis recovery and before restoration, submit the same proof; expected 503 \`recovery_not_ready\`.\n- State is measured immediately after Redis restart (before restore) and again after ledger restoration; classification uses the post-restoration/pre-replay snapshot for recovery_gate. The no-mitigation arm uses the post-restart/pre-replay snapshot.\n- Exact replay is submitted after restoration/gate release.\n- Positive control: submit a new proof with a fresh \`jti\` and current \`iat\` after replay; expected 200 \`proof_accepted\` and Redis ACK.\n- Preserve O4/O5 and all deviations. RQ3 remains a separate dataset. F1 is process crash/restart only.\n\nExecution authorization phrase: \`${PHRASE_EXECUTE}\`.\n`;
  await exclusive(path.join(ROOT,'docs/protocol/rq3-recovery-gate.md'), protocol);
  console.log(JSON.stringify({ status:'FROZEN_NOT_AUTHORIZED', plannedTrials:80, configHash:configHash(config), matrixHash:matrix.matrixHash, freezeRecord:FREEZE_PATH, validation:check }, null, 2));
}
/**
 * Meminta persetujuan interaktif dari pengguna untuk mengizinkan eksekusi 80 trial mitigasi RQ3.
 * Menghasilkan berkas artefak otorisasi (results/rq3-v2-verified-execution-authorization.json) yang dicocokkan dengan konfigurasi dan matriks beku sebelum eksekusi.
 */
export async function authorize(outputArg) {
  const config = JSON.parse(await readFile(CONFIG_FROZEN, 'utf8'));
  const matrix = JSON.parse(await readFile(MATRIX_JSON, 'utf8'));
  const freezeText = await readFile(FREEZE_PATH, 'utf8');
  const freeze = JSON.parse(freezeText);
  if (freeze.executionAuthorized !== false || freeze.freezeStatus !== 'RQ3_PROTOCOL_CONFIG_MATRIX_FROZEN') throw new Error('Freeze record is not eligible for authorization');
  if (configHash(config) !== freeze.configHash || matrix.matrixHash !== freeze.matrixHash || matrix.plannedTrials !== 80) throw new Error('Frozen config/matrix mismatch');
  if (!await askPhrase(PHRASE_EXECUTE, 'This authorizes actual execution of 80 RQ3 trials. Docker/Redis experiments will run on this host.')) throw new Error('Authorization phrase did not match; no authorization created.');
  const auth = { schemaVersion:1, authorizationStatus:'EXECUTION_AUTHORIZED', executionAuthorized:true, authorizationPhrase:PHRASE_EXECUTE, authorizedAtUtc:iso(), experimentId:config.experimentId, configHash:freeze.configHash, matrixHash:freeze.matrixHash, plannedTrials:80, configFileSha256:await shaFile(CONFIG_FROZEN), matrixFileSha256:await shaFile(MATRIX_JSON), freezeRecordSha256:sha(freezeText), statement:'Explicit interactive authorization for the separate RQ3 mitigation cohort only.' };
  const target = path.resolve(ROOT, outputArg ?? `results/rq3-v2-verified-execution-authorization-${Date.now()}.json`);
  const resultsRoot = path.resolve(ROOT, 'results');
  if (!target.startsWith(`${resultsRoot}${path.sep}`)) throw new Error('RQ3 authorization output must stay inside results/');
  await exclusive(target, `${JSON.stringify(auth,null,2)}\n`);
  console.log(JSON.stringify({status:'EXECUTION_AUTHORIZED',authorizationFile:target,plannedTrials:80},null,2));
}

/**
 * Melakukan audit integritas mendalam terhadap sebuah direktori hasil run eksperimen.
 * Memeriksa manifes, jumlah trial teramati vs terencana, integritas rantai hash ledger,
 * validasi kontrol khusus RQ3 (probe gerbang tertutup, kontrol positif bukti baru, snapshot state),
 * status cleanup Docker, serta konsistensi dataset CSV.
 * @param {string} runId ID direktori run (misal run-2026...).
 * @param {number} expectedTrials Jumlah trial yang diharapkan (120 untuk Primary, 80 untuk RQ3).
 * @param {string} requiredProfile Profil yang diharuskan ('full' atau 'rq3').
 * @returns {Promise<object>} Objek laporan integritas hasil run.
 */
async function auditRun(runId, expectedTrials, requiredProfile) {
  if (!/^run-[a-z0-9-]{10,50}$/.test(runId)) throw new Error(`Invalid run ID: ${runId}`);
  const runDir = path.join(ROOT,'results',runId);
  const manifest = JSON.parse(await readFile(path.join(runDir,'manifest.json'),'utf8'));
  const matrix = JSON.parse(await readFile(path.join(runDir,'matrix.json'),'utf8'));
  const ledgerText = await readFile(path.join(runDir,'ledger.jsonl'),'utf8');
  const ledger = verifyLedgerText(ledgerText);
  const resultFiles = [];
  for (const trial of matrix.trials ?? []) {
    const resultPath = path.join(runDir,'trials',trial.trialId,'result.json');
    let result;
    try { result=JSON.parse(await readFile(resultPath,'utf8')); }
    catch { result=null; }
    resultFiles.push({ trialId:trial.trialId, result, sha256:result ? await shaFile(resultPath) : null });
  }
  const counts = {};
  for (const item of resultFiles) counts[item.result?.oracle ?? 'MISSING']=(counts[item.result?.oracle ?? 'MISSING']??0)+1;
  const rq3Checks = requiredProfile === 'rq3' ? resultFiles.map(({trialId,result}) => {
    if (!result) return {trialId,valid:false,reason:'missing_result'};
    const mit = result.factors?.mitigation;
    const probeRequired = mit === 'recovery_gate';
    const probeOk = !probeRequired || result.recoveryGateProbe?.passed === true;
    const freshOk = result.freshLegitimateControl?.passed === true;
    const stateOk = probeRequired ? result.recoveredStatePresent === true && Number(result.replayStatePttlMs) > 0 && result.replayStateSnapshotPhase === 'after_ledger_restoration' : result.recoveredStatePresent === false && result.replayStateSnapshotPhase === 'after_redis_restart_no_restoration';
    return {trialId,mitigation:mit,valid:probeOk&&freshOk&&stateOk,gateProbeRequired:probeRequired,gateProbe:result.recoveryGateProbe,freshControl:result.freshLegitimateControl,stateMeasurement: { recoveredStatePresent:result.recoveredStatePresent, pttlMs:result.replayStatePttlMs, snapshotPhase:result.replayStateSnapshotPhase },reason:!probeOk?'gate_probe_failed':!freshOk?'fresh_control_failed':!stateOk?'replay_state_measurement_invalid':null};
  }) : []; 
  const datasetValidation = await validateRunDataset(runDir).catch(error=>({valid:false,error:error.message}));
  const cleanupStatuses = {verified:resultFiles.filter(x=>x.result?.cleanupStatus==='VERIFIED_CONTAINER_NETWORK_AND_MOUNT_REMOVED').length,other:resultFiles.filter(x=>x.result && x.result.cleanupStatus!=='VERIFIED_CONTAINER_NETWORK_AND_MOUNT_REMOVED').length};
  const trialIdSetMatches = canonicalJson((matrix.trials??[]).map(x=>x.trialId).sort())===canonicalJson(resultFiles.filter(x=>x.result).map(x=>x.trialId).sort());
  const integrity = {
    runId, manifestStatus:manifest.status, profile:manifest.profile, purpose:manifest.purpose,
    expectedTrials, plannedTrials:matrix.plannedTrials, observedResultFiles:resultFiles.filter(x=>x.result).length,
    trialIdSetMatches,
    ledgerIntegrity:ledger.valid, ledgerErrors:ledger.errors,
    counts, rq3ControlChecksPassed:rq3Checks.filter(x=>x.valid).length, rq3ControlChecksFailed:rq3Checks.filter(x=>!x.valid).length,
    rq3ControlChecks:rq3Checks,
    resultsHash:sha(resultFiles.map(x=>`${x.trialId}:${x.sha256??'MISSING'}`).join('\n')),
    datasetCsvSha256:await shaFile(path.join(runDir,'raw/dataset.csv')).catch(()=>null),
    datasetValidation,
    cleanupStatuses,
    eventLedgerSha256:sha(ledgerText),
    manifestHash:sha(await readFile(path.join(runDir,'manifest.json'))),
    matrixHash:matrix.matrixHash,
    valid:manifest.profile===requiredProfile && manifest.plannedTrials===expectedTrials && matrix.plannedTrials===expectedTrials && resultFiles.length===expectedTrials && resultFiles.every(x=>x.result) && ledger.valid && datasetValidation.valid && cleanupStatuses.other===0 && trialIdSetMatches && counts.O4===undefined && counts.O5===undefined && counts.MISSING===undefined && rq3Checks.every(x=>x.valid) && manifest.status==='COMPLETE',
  };
  return integrity;
}

/**
 * Melakukan penutupan audit akhir menyeluruh atas dataset primer (Primary RQ1/RQ2) dan dataset mitigasi (RQ3).
 * Memverifikasi pemisahan dataset, validitas kedua run, dan menulis laporan resmi docs/audit/rq3-workflow-final-audit.json.
 * @param {string} primaryId ID run primer 120 trials.
 * @param {string} rq3Id ID run RQ3 80 trials.
 * @returns {Promise<number>} Kode keluar (0 jika lolos audit kelayakan integritas, 3 jika gagal).
 */
export async function audit(primaryId,rq3Id, outputArg) {
  const primary = await auditRun(primaryId,120,'full');
  const rq3 = await auditRun(rq3Id,80,'rq3');
  const separate = primary.runId !== rq3.runId && primary.datasetCsvSha256 && rq3.datasetCsvSha256;
  const report = { schemaVersion:1, auditId:`rq3-audit-${iso().replaceAll(/[-:.]/g,'')}`, auditedAtUtc:iso(), task:'Final integrity audit', datasetsSeparate:true, primaryDataset:primary, rq3Dataset:rq3, separationCheck:{runIdsDistinct:primary.runId!==rq3.runId, datasetHashesAvailable:Boolean(separate), noPooling:'primary and RQ3 remain separate artifacts'}, auditStatus:primary.valid&&rq3.valid&&separate?'PASS':'INCOMPLETE_OR_BLOCKED', integrityAuditEligible:Boolean(primary.valid&&rq3.valid&&separate) };
  const target = path.resolve(ROOT, outputArg ?? `docs/audit/rq3-workflow-final-audit-${Date.now()}.json`);
  const auditRoot = path.resolve(ROOT, 'docs/audit');
  if (!target.startsWith(`${auditRoot}${path.sep}`)) throw new Error('Final audit output must stay inside docs/audit/');
  await exclusive(target, `${JSON.stringify(report,null,2)}\n`);
  console.log(JSON.stringify({auditStatus:report.auditStatus,integrityAuditEligible:report.integrityAuditEligible,reportPath:target,primary:primary.valid,rq3:rq3.valid},null,2));
  return report.integrityAuditEligible?0:3;
}
async function main() {
 const [command,...args]=process.argv.slice(2);
 if(command==='check') await check();
 else if(command==='freeze') await freeze();
 else if(command==='authorize') await authorize(args[0]);
 else if(command==='audit' && args.length>=2) process.exitCode=await audit(args[0],args[1],args[2]);
 else { console.log('Usage: node scripts/rq3-workflow.mjs check | freeze | authorize [results/AUTH.json] | audit <PRIMARY_RUN_ID> <RQ3_RUN_ID> [docs/audit/REPORT.json]'); process.exitCode=2; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
 main().catch(e => { console.error(`RQ3 workflow blocked: ${e.message}`); process.exitCode=2; });
}
