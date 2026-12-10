import { open, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256 } from './config.mjs';

/**
 * Kelas pengelola berkas bukti audit terdesentralisasi (append-only ledger) berbasis rantai hash SHA-256 (hash-chain).
 * Setiap event memiliki ID berurutan, timestamp monotonic, timestamp jam dinding, serta previousEventHash.
 */
export class Ledger {
  /**
   * Menginisialisasi instans Ledger dengan jalur berkas target.
   * @param {string} filePath Jalur berkas ledger.jsonl.
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.handle = null;
    this.sequence = 0;
    this.previousHash = '0'.repeat(64);
  }

  /**
   * Membuka berkas ledger: jika berkas sudah ada, memverifikasi integritas rantai hashnya terlebih dahulu;
   * jika belum ada, membuat berkas baru dengan hak akses aman 0600.
   * @param {{create?: boolean}} [options={}]
   * @returns {Promise<Ledger>}
   */
  async open({ create = true } = {}) {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      const existing = await readFile(this.filePath, 'utf8');
      const checked = verifyLedgerText(existing);
      if (!checked.valid) throw new Error(`Ledger integrity failure: ${checked.errors.join('; ')}`);
      this.sequence = checked.events.length;
      this.previousHash = checked.events.at(-1)?.eventHash ?? '0'.repeat(64);
      this.handle = await open(this.filePath, 'a', 0o600);
    } catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      this.handle = await open(this.filePath, 'wx', 0o600);
      await this.handle.sync();
    }
    return this;
  }

  /**
   * Menambahkan rekaman event baru ke ujung berkas ledger secara sinkron (fsync) dengan rantai hash SHA-256.
   * Menjamin bukti tidak hilang jika terjadi crash pada sistem host.
   * @param {object} event Objek data event.
   * @param {{sync?: boolean}} [options={}]
   * @returns {Promise<object>} Objek event yang telah ditandatangani hash.
   */
  async append(event, { sync = true } = {}) {
    if (!this.handle) throw new Error('Ledger is not open');
    const record = {
      ...event,
      eventId: ++this.sequence,
      wallTimestamp: event.wallTimestamp ?? new Date().toISOString(),
      monotonicTimestampNs: event.monotonicTimestampNs ?? process.hrtime.bigint().toString(),
      previousEventHash: this.previousHash,
    };
    const unsigned = canonicalJson(record);
    record.eventHash = sha256(unsigned);
    const line = `${canonicalJson(record)}\n`;
    try {
      await this.handle.writeFile(line);
      if (sync) await this.handle.sync();
    } catch (error) {
      this.sequence -= 1;
      throw new Error(`Ledger append/sync failed; trial must stop: ${error.message}`, { cause: error });
    }
    this.previousHash = record.eventHash;
    return record;
  }

  /**
   * Melakukan flush sync dan menutup file handle berkas ledger secara aman.
   */
  async close() {
    if (!this.handle) return;
    await this.handle.sync();
    await this.handle.close();
    this.handle = null;
  }
}

/**
 * Memvalidasi integritas matematis teks ledger.jsonl baris demi baris:
 * - Memeriksa format JSON tiap baris.
 * - Memeriksa kontiguitas urutan eventId (1, 2, 3, ...).
 * - Memeriksa bahwa previousEventHash baris n cocok dengan eventHash baris n-1.
 * - Menghitung ulang eventHash dan memverifikasi kecocokannya dengan payload.
 * @param {string} text Seluruh isi teks berkas ledger.jsonl.
 * @returns {{valid: boolean, errors: string[], events: object[], terminalHash: string}}
 */
export function verifyLedgerText(text) {
  const events = [];
  const errors = [];
  let previous = '0'.repeat(64);
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (let i = 0; i < lines.length; i += 1) {
    let event;
    try { event = JSON.parse(lines[i]); } catch (error) {
      errors.push(`line ${i + 1}: invalid JSON (${error.message})`);
      continue;
    }
    const hash = event.eventHash;
    const unsigned = { ...event };
    delete unsigned.eventHash;
    if (event.eventId !== i + 1) errors.push(`line ${i + 1}: non-contiguous eventId`);
    if (event.previousEventHash !== previous) errors.push(`line ${i + 1}: previous hash mismatch`);
    if (hash !== sha256(canonicalJson(unsigned))) errors.push(`line ${i + 1}: event hash mismatch`);
    previous = hash ?? previous;
    events.push(event);
  }
  return { valid: errors.length === 0, errors, events, terminalHash: previous };
}
