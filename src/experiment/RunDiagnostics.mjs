import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig, validateConfig, configHash } from '../config.mjs';
import { buildMatrix, validateMatrix } from '../matrix.mjs';
import { Ledger, verifyLedgerText } from '../ledger.mjs';
import { exportRun, validateRunDataset } from '../dataset.mjs';
import { runTrial } from '../trial.mjs';
import { RedisProcessCrashProcedure } from '../trials/RedisProcessCrashProcedure.mjs';
import { LazyFSWriteLossProcedure } from '../trials/LazyFSWriteLossProcedure.mjs';
import { PrimaryReplicaFailoverProcedure } from '../trials/PrimaryReplicaFailoverProcedure.mjs';
import { LAZYFS_COMMIT } from '../lazyfs.mjs';
import { planResume, deriveRunStatus, terminalStatusesForExperiment } from '../resume.mjs';

const execFile = promisify(execFileCb);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CONFIG = path.join(ROOT, 'configs', 'smoke.json');
const DEFAULT_MATRIX = path.join(ROOT, 'configs', 'primary-matrix.template.json');

/**
 * Menampilkan petunjuk penggunaan baris perintah (CLI usage) eksperimen ke stdout.
 */
function usage() {
  process.stdout.write(`Experiment diagnostics\n\nCommands:\n  validate [--config FILE]\n  matrix [--config FILE] [--out FILE]\n  status [--run RUN_ID]\n  resume --run RUN_ID\n  export --run RUN_ID\n  validate-dataset --run RUN_ID\n\nTrial execution is owned by the treatment classes in run-all, not by a generic CLI executor.\n`);
}

/**
 * Mem-parsing argumen baris perintah (CLI argv) menjadi pasangan subperintah dan objek opsi.
 * @param {string[]} argv Array token baris perintah.
 * @returns {{command: string, options: Record<string, string|boolean>}}
 */
function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === 'json') { options.json = true; continue; }
    const value = rest[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate option --${key}`);
    options[key] = value;
  }
  return { command, options };
}

/**
 * Menentukan jalur absolut berkas konfigurasi, mengembalikan jalur default bila opsi tidak diisi.
 * @param {string|undefined} option Jalur konfigurasi dari opsi CLI.
 * @param {string} command Nama subperintah CLI yang dipanggil.
 * @returns {string} Jalur absolut berkas konfigurasi.
 */
function resolveConfig(option, command) {
  if (option) return path.resolve(option);
  return command === 'matrix' ? DEFAULT_MATRIX : DEFAULT_CONFIG;
}

/**
 * Menghasilkan pengidentifikasi unik (run ID) berdasarkan stempel waktu ISO (UTC) dan 3 bita acak.
 * @returns {string} Contoh: run-20261124t142200-a1b2c3
 */
function runId() {
  return `run-${new Date().toISOString().replaceAll(/[-:.]/g, '').replace('Z', '')}-${randomBytes(3).toString('hex')}`.toLowerCase();
}

/**
 * Mengembalikan jalur absolut direktori penyimpanan hasil untuk ID run tertentu,
 * sekaligus memvalidasi pola format nama ID agar tidak keluar dari direktori results.
 * @param {string} id ID run eksperimen.
 * @returns {string} Jalur absolut direktori run.
 */
function runDirFor(id) {
  if (!/^run-[a-z0-9-]{10,50}$/.test(id)) throw new Error('Invalid run ID');
  const dir = path.resolve(ROOT, 'results', id);
  if (!dir.startsWith(`${path.resolve(ROOT, 'results')}${path.sep}`)) throw new Error('Run path escapes results root');
  return dir;
}

/**
 * Menulis berkas secara eksklusif (gagal jika sudah ada) dengan hak akses privat 0600.
 * @param {string} file Jalur absolut berkas.
 * @param {string} content Konten teks yang ditulis.
 */
async function writeExclusive(file, content) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, content, { flag: 'wx', mode: 0o600 });
}

/**
 * Mengumpulkan versi perangkat lunak dan spesifikasi lingkungan host (Node, platform, kernel, CPU, memori, Docker).
 * @returns {Promise<object>} Informasi lingkungan eksekusi.
 */
async function versions() {
  const result = { node: process.version, platform: `${os.platform()}-${os.arch()}`, kernel: os.release(), cpus: os.cpus().length, totalMemoryBytes: os.totalmem() };
  try { result.docker = (await execFile('docker', ['--version'], { timeout: 5_000 })).stdout.trim(); } catch { result.docker = 'unavailable'; }
  return result;
}

/**
 * Subperintah 'validate': Memuat konfigurasi dan memverifikasi kelayakan serta status persetujuannya.
 * @param {string} configPath Jalur berkas konfigurasi.
 * @returns {Promise<number>} Kode status keluar (0 jika valid, 2 jika diblokir).
 */
export async function commandValidate(configPath) {
  const loaded = await loadConfig(configPath);
  const result = validateConfig(loaded.config, { requireApproval: true });
  const response = { status: result.valid ? 'VALID' : 'BLOCKED', configPath, configHash: loaded.hash, errors: result.errors, warnings: result.warnings };
  process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
  return result.valid ? 0 : 2;
}

/**
 * Subperintah 'matrix': Membangun matriks kombinasi faktor eksperimen dan memvalidasinya.
 * @param {string} configPath Jalur konfigurasi.
 * @param {string|undefined} outPath Jalur opsional untuk menyimpan matriks JSON.
 * @returns {Promise<number>} Kode status keluar.
 */
export async function commandMatrix(configPath, outPath) {
  const loaded = await loadConfig(configPath);
  const generated = buildMatrix(loaded.config, { seed: loaded.config.matrix.randomizationSeed ?? 'dpop-primary-default' });
  const matrixCheck = validateMatrix(generated);
  const configCheck = validateConfig(loaded.config);
  const output = { ...generated, validation: { matrix: matrixCheck, configStatus: configCheck.valid ? 'VALID' : 'BLOCKED', configErrors: configCheck.errors } };
  if (!matrixCheck.valid) throw new Error(matrixCheck.errors.join('; '));
  const json = `${JSON.stringify(output, null, 2)}\n`;
  if (outPath) {
    const target = path.resolve(outPath);
    if (!target.startsWith(`${ROOT}${path.sep}`)) throw new Error('Matrix output must stay inside the experiment workspace');
    await writeExclusive(target, json);
    process.stdout.write(`${JSON.stringify({ status: output.validation.configStatus, plannedTrials: generated.plannedTrials, configErrors: configCheck.errors, output: target }, null, 2)}\n`);
  } else process.stdout.write(json);
  return configCheck.valid ? 0 : 2;
}




//#region READ RUN MANIFEST
/**
 * Membaca data manifes dan berkas-berkas result.json dari seluruh subdirektori trial di suatu direktori run.
 * @param {string} id ID run eksperimen.
 * @returns {Promise<{dir: string, manifest: object, results: object[]}>}
 */
async function readRun(id) {
  const dir = runDirFor(id);
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  const entries = await readdir(path.join(dir, 'trials'), { withFileTypes: true }).catch(() => []);
  const results = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    try { results.push(JSON.parse(await readFile(path.join(dir, 'trials', entry.name, 'result.json'), 'utf8'))); }
    catch { results.push({ trialId: entry.name, status: 'INCOMPLETE', oracle: 'O4' }); }
  }
  return { dir, manifest, results };
}
//#endregion

/**
 * Subperintah 'status': Menampilkan ringkasan status eksekusi run (seluruh run atau ID spesifik).
 * @param {string|undefined} id ID run spesifik atau undefined untuk semua run.
 * @returns {Promise<number>} Kode status keluar.
 */
export async function commandStatus(id) {
  if (!id) {
    const entries = await readdir(path.join(ROOT, 'results'), { withFileTypes: true }).catch(() => []);
    const runs = [];
    for (const entry of entries.filter((item) => item.isDirectory())) {
      try {
        const { manifest, results } = await readRun(entry.name);
        runs.push(summarize(manifest, results));
      } catch { /* non-run directory is ignored and preserved */ }
    }
    process.stdout.write(`${JSON.stringify({ runs }, null, 2)}\n`);
    return 0;
  }
  const { manifest, results } = await readRun(id);
  process.stdout.write(`${JSON.stringify(summarize(manifest, results), null, 2)}\n`);
  return 0;
}

/**
 * Menghitung ringkasan statistik hasil trial dalam sebuah run (trial selesai, gagal, tidak valid, pelanggaran keamanan O2, kegagalan infra O4).
 * @param {object} manifest Manifes run.
 * @param {object[]} results Daftar hasil trial.
 * @returns {object} Objek ringkasan metrik eksekusi.
 */
function summarize(manifest, results) {
  const terminalStatuses = terminalStatusesForExperiment(manifest.experimentId);
  const resolved = results.filter((item) => terminalStatuses.has(item.status)).length;
  const completed = results.filter((item) => item.status === 'COMPLETED').length;
  const failed = results.filter((item) => ['INFRA_FAILURE', 'CLEANUP_FAILURE'].includes(item.status)).length;
  const invalid = results.filter((item) => ['INVALID_TRIAL', 'INCOMPLETE', 'QUARANTINED'].includes(item.status)).length;
  const securityViolations = results.filter((item) => item.oracle === 'O2').length;
  const infrastructureFailures = results.filter((item) => item.oracle === 'O4').length;
  return {
    runId: manifest.runId,
    status: manifest.status,
    plannedTrials: manifest.plannedTrials,
    observedTrials: results.length,
    resolvedTrials: resolved,
    completedTrials: completed,
    failedTrials: failed,
    invalidTrials: invalid,
    securityViolations,
    infrastructureFailures,
    remainingTrials: Math.max(0, manifest.plannedTrials - resolved),
    currentExecutionState: manifest.status,
  };
}

/**
 * Subperintah 'resume': Melanjutkan eksekusi eksperimen yang terhenti atau belum lengkap secara aman.
 * Menghindari pengulangan trial yang sudah berhasil (terminal) dan mempertahankan audit ledger.
 * @param {string} id ID run yang akan dilanjutkan.
 * @returns {Promise<number>} Kode keluar (0 jika berhasil resume, selain 0 jika diblokir/gagal).
 */
export async function commandResume(id) {
  const { dir, manifest, results } = await readRun(id);
  const ledgerText = await readFile(path.join(dir, 'ledger.jsonl'), 'utf8');
  const integrity = verifyLedgerText(ledgerText);
  if (!integrity.valid) {
    process.stdout.write(`${JSON.stringify({ status: 'QUARANTINED', runId: id, reason: 'ledger_integrity_failure', errors: integrity.errors }, null, 2)}\n`);
    return 3;
  }
  if (manifest.profile === 'pilot' || manifest.profile === 'full') {
    process.stdout.write(`${JSON.stringify({ status: 'BLOCKED', runId: id, reason: 'full_collection_prohibited_in_phase_1_1' }, null, 2)}\n`);
    return 4;
  }

  const cfg = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  const check = validateConfig(cfg, { requireApproval: true });
  if (!check.valid) throw new Error(`Cannot resume: ${check.errors.join('; ')}`);
  const originalMatrix = JSON.parse(await readFile(path.join(dir, 'matrix.json'), 'utf8'));
  const terminalStatuses = terminalStatusesForExperiment(cfg.experimentId);
  const currentStatus = deriveRunStatus(originalMatrix, results, { terminalStatuses });
  const resumePlan = planResume(originalMatrix, results, { existingTrialIds: integrity.events.map((item) => item.trialId).filter(Boolean), terminalStatuses });
  if (resumePlan.reruns.length === 0) {
    if (currentStatus === 'COMPLETE' && manifest.status !== 'COMPLETE') {
      // Reconcile a stale manifest when all planned trials are already resolved
      // under the protocol-aware outcome policy. No trial is rerun or rewritten.
      const preflightDataset = await validateRunDataset(dir);
      if (!preflightDataset.valid) {
        process.stdout.write(`${JSON.stringify({ status: 'DATASET_INVALID', runId: id, rerunRequired: false, datasetValidation: preflightDataset.classification }, null, 2)}\n`);
        return 3;
      }
      const reconciliationLedger = await new Ledger(path.join(dir, 'ledger.jsonl')).open();
      await reconciliationLedger.append({
        experimentId: cfg.experimentId,
        runId: id,
        eventType: 'run_status_reconciled',
        previousStatus: manifest.status,
        reconciledStatus: 'COMPLETE',
        reason: 'all_planned_trials_have_protocol_terminal_outcomes',
        resolvedTrialCount: originalMatrix.trials.length,
      });
      await reconciliationLedger.close();
      manifest.status = 'COMPLETE';
      manifest.finishedAt ??= new Date().toISOString();
      await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      const exported = await exportRun(dir);
      const datasetCheck = await validateRunDataset(dir);
      const validationDir = path.join(dir, 'validation');
      await mkdir(validationDir, { recursive: true, mode: 0o700 });
      const validationPath = path.join(validationDir, `dataset-validation-reconcile-${Date.now()}.json`);
      await writeExclusive(validationPath, `${JSON.stringify(datasetCheck, null, 2)}\n`);
      const status = datasetCheck.valid ? 'RECONCILED_COMPLETE' : 'DATASET_INVALID';
      process.stdout.write(`${JSON.stringify({ status, runId: id, manifestStatus: manifest.status, rerunRequired: false, previousTrialsPreserved: true, exported, datasetValidation: datasetCheck.classification, validationPath }, null, 2)}\n`);
      return datasetCheck.valid ? 0 : 3;
    }
    process.stdout.write(`${JSON.stringify({ status: currentStatus === 'COMPLETE' ? 'ALREADY_COMPLETE' : 'NO_PENDING_TRIALS', runId: id, rerunRequired: false }, null, 2)}\n`);
    return currentStatus === 'COMPLETE' ? 0 : 3;
  }

  for (const trial of resumePlan.reruns) {
    const running = await execFile('docker', ['ps', '-q', '--filter', `label=dpop.experiment=${cfg.experimentId}`, '--filter', `label=dpop.trial=${trial.trialId}`], { timeout: 5_000 }).then((result) => result.stdout.trim()).catch(() => 'unknown');
    if (running) {
      process.stdout.write(`${JSON.stringify({ status: 'QUARANTINED', runId: id, reason: 'owned_or_ambiguous_infrastructure_remains', trialId: trial.trialId, containerIds: running.split(/\s+/) }, null, 2)}\n`);
      return 3;
    }
  }

  const ledger = await new Ledger(path.join(dir, 'ledger.jsonl')).open();
  for (const trial of resumePlan.reruns) {
    if (!resumePlan.initialTrialIds.has(trial.trialId)) {
      await ledger.append({ experimentId: cfg.experimentId, runId: id, trialId: trial.trialId, eventType: 'resume_rerun_created', rerunOf: trial.rerunOf });
    }
  }
  await ledger.close();

  const procedures = { F1: new RedisProcessCrashProcedure(), F2: new LazyFSWriteLossProcedure(), F4: new PrimaryReplicaFailoverProcedure() };
  const rerunResults = [];
  for (const trial of resumePlan.reruns) {
    const failureProcedure = procedures[trial.failureModel];
    if (!failureProcedure) throw new Error(`No resume procedure for failure model ${trial.failureModel}`);
    rerunResults.push(await runTrial({ config: cfg, trial, runId: id, rootDir: ROOT, failureProcedure, smoke: manifest.profile === 'smoke' }));
  }

  const { manifest: latestManifest, results: latestResults } = await readRun(id);
  latestManifest.status = deriveRunStatus(originalMatrix, latestResults, { terminalStatuses });
  latestManifest.finishedAt = new Date().toISOString();
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(latestManifest, null, 2)}\n`, { mode: 0o600 });

  const exported = await exportRun(dir);
  const datasetCheck = await validateRunDataset(dir);
  const validationDir = path.join(dir, 'validation');
  await mkdir(validationDir, { recursive: true, mode: 0o700 });
  const validationPath = path.join(validationDir, `dataset-validation-resume-${Date.now()}.json`);
  await writeExclusive(validationPath, `${JSON.stringify(datasetCheck, null, 2)}\n`);
  const resumeArtifact = { reruns: resumePlan.reruns, rerunResults, previousTrialsPreserved: true, exported, datasetValidation: datasetCheck.classification, validationPath };
  await writeExclusive(path.join(dir, `resume-${Date.now()}.json`), `${JSON.stringify(resumeArtifact, null, 2)}\n`);

  const finalStatus = latestManifest.status === 'COMPLETE' && datasetCheck.valid ? 'RESUMED' : datasetCheck.valid ? 'INCOMPLETE' : 'DATASET_INVALID';
  process.stdout.write(`${JSON.stringify({ status: finalStatus, runId: id, manifestStatus: latestManifest.status, rerunResults, exported, datasetValidation: datasetCheck.classification, validationPath }, null, 2)}\n`);
  return finalStatus === 'RESUMED' ? 0 : 3;
}

/**
 * Subperintah 'export': Memproyeksikan artefak trial menjadi representasi dataset agregat (raw JSONL & CSV).
 * @param {string} id ID run yang akan diekspor.
 * @returns {Promise<number>} Kode status keluar (0 jika sukses).
 */
export async function commandExport(id) {
  const { dir } = await readRun(id);
  const exported = await exportRun(dir);
  process.stdout.write(`${JSON.stringify({ status: 'EXPORTED', runId: id, ...exported }, null, 2)}\n`);
  return 0;
}

/**
 * Subperintah 'validate-dataset': Menjalankan validasi kepatuhan struktural menyeluruh pada dataset sebuah run.
 * Memeriksa kecocokan manifes, matriks, ledger, JSONL, dan dataset CSV.
 * @param {string} id ID run yang divalidasi.
 * @returns {Promise<number>} Kode keluar (0 jika valid, 3 jika cacat/tidak lengkap).
 */
export async function commandValidateDataset(id) {
  const { dir } = await readRun(id);
  const report = await validateRunDataset(dir);
  const target = path.join(dir, 'validation', `dataset-validation-${Date.now()}.json`);
  await writeExclusive(target, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ...report, reportPath: target }, null, 2)}\n`);
  return report.valid ? 0 : 3;
}

/**
 * Titik masuk CLI utama berkas experiment-diagnostics.
 * Mendistribusikan eksekusi ke subperintah yang diminta oleh pengguna.
 */
export async function runCli(argv = process.argv.slice(2)) {
  const { command, options } = parseArgs(argv);
  if (command === 'help' || command === '--help' || command === '-h') { usage(); return 0; }
  if (command === 'validate') return commandValidate(resolveConfig(options.config, command));
  if (command === 'matrix') return commandMatrix(resolveConfig(options.config, command), options.out);
  if (command === 'status') return commandStatus(options.run);
  if (command === 'resume') {
    if (!options.run) throw new Error('resume requires --run RUN_ID');
    return commandResume(options.run);
  }
  if (command === 'export') {
    if (!options.run) throw new Error('export requires --run RUN_ID');
    return commandExport(options.run);
  }
  if (command === 'validate-dataset') {
    if (!options.run) throw new Error('validate-dataset requires --run RUN_ID');
    return commandValidateDataset(options.run);
  }
  usage();
  throw new Error(`Unknown command: ${command}`);
}

