import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { execFile as execFileCb } from 'node:child_process';
import { access, mkdir, writeFile, readdir, lstat, open, readFile, stat, symlink, unlink } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';

const execFile = promisify(execFileCb);
const EXPECTED_COMMIT = 'b85ac4ba2a182e083e248a3af6a86b1045f4fbb0';

/** A normal LazyFS shutdown must exit with code 0 and without a terminating signal. */
export function isCleanLazyfsExit(exit) {
  return Boolean(exit && exit.error == null && exit.code === 0 && exit.signal === null);
}

/** util-linux mountpoint -q exits with 32 when the target is not a mount point. */
export function isMountpointAbsentExitCode(code) {
  return code === 32;
}

function hasExited(exit) {
  return Boolean(exit && (exit.code !== null && exit.code !== undefined || exit.signal));
}

/** Resolve the pinned LazyFS checkout without assuming a particular Linux username. */
export function resolveLazyfsPaths({ home = homedir(), env = process.env } = {}) {
  const source = path.resolve(env.LAZYFS_SOURCE || path.join(home, '.local', 'src', 'lazyfs-dpop-clean-shutdown'));
  return { source, binary: path.join(source, 'lazyfs', 'build', 'lazyfs') };
}

/** Build the exact LazyFS invocation; allow_root is required for the root-owned Docker daemon bind-mount check. */
export function buildLazyfsMountArgs({ mountDir, configFile, backingDir }) {
  return [
    mountDir,
    '--config-path', configFile,
    '-o', 'modules=subdir',
    '-o', `subdir=${backingDir}`,
    '-o', 'allow_root',
    '-f', '-s',
  ];
}

async function assertExecutable(file, label) {
  try {
    const metadata = await stat(file);
    if (!metadata.isFile()) throw new Error(`${label} is not a regular file: ${file}`);
    await access(file, fsConstants.X_OK);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') {
      throw new Error(`${label} is missing or not executable: ${file}. Build the pinned LazyFS checkout or set LAZYFS_SOURCE to its root directory.`, { cause: error });
    }
    throw error;
  }
}

async function assertLazyfsHostPrerequisites(source, binary) {
  const sourceMetadata = await stat(source).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'EACCES') {
      throw new Error(`Pinned LazyFS source directory is unavailable: ${source}. Set LAZYFS_SOURCE to the checkout root.`, { cause: error });
    }
    throw error;
  });
  if (!sourceMetadata.isDirectory()) throw new Error(`LazyFS source path is not a directory: ${source}`);
  await assertExecutable(binary, 'LazyFS binary');
  await execFile('git', ['-C', source, 'rev-parse', '--show-toplevel']);
  await execFile('fusermount3', ['-V']);
  await execFile('mountpoint', ['--version']);
  await access('/dev/fuse', fsConstants.R_OK | fsConstants.W_OK).catch((error) => {
    throw new Error(`/dev/fuse is not accessible to the experiment user (${error.code ?? error.message}). Check the host FUSE device permissions.`, { cause: error });
  });
}

// Menghasilkan string ter-escape format TOML.
function tomlString(value) { return JSON.stringify(value); }

/**
 * Pengontrol FUSE file-system LazyFS untuk pengujian model kegagalan F2 (lost-write / unsynced page-cache loss).
 */
export class LazyfsController {
  /**
   * Menginisialisasi parameter direktori backing, titik mount FUSE, dan named FIFO fault injection.
   */
  constructor({ rootDir, trialId, role = 'fault', source = resolveLazyfsPaths().source, binary = resolveLazyfsPaths().binary }) {
    this.rootDir = rootDir;
    this.source = path.resolve(source);
    this.binary = path.resolve(binary);
    this.trialId = trialId;
    this.role = role;
    this.baseDir = path.join(rootDir, 'trials', trialId, 'lazyfs');
    this.backingDir = path.join(this.baseDir, 'backing');
    this.mountDir = path.join(this.baseDir, 'mnt');
    this.infraDir = path.join(rootDir, 'trials', trialId, 'infrastructure');
    this.faultFifo = path.join(this.infraDir, `lazyfs-${role}.faults.fifo`);
    this.completedFifo = path.join(this.infraDir, `lazyfs-${role}.completed.fifo`);
    this.configFile = path.join(this.infraDir, `lazyfs-${role}.toml`);
    // LazyFS versions whose --config-path parser searches for '-o' anywhere
    // in the next argument misclassify paths beneath directories such as
    // 'dpop-durability-oop'. Pass a short /tmp symlink without that substring;
    // retain the canonical TOML under the trial evidence directory.
    this.configAlias = path.join(tmpdir(), `lazyfs-config-${process.pid}-${trialId}-${role}.toml`);
    this.logFile = path.join(rootDir, 'trials', trialId, `lazyfs-${role}.log`);
    this.child = null;
    this.reader = null;
    this.mounted = false;
    this.completedBuffer = '';
    this.completionWaiter = null;
    this.exitInfo = null;
  }

  /**
   * Menyiapkan konfigurasi, FIFO, dan menjalankan proses daemon LazyFS FUSE mount.
   * @returns {Promise<object>} Metadata mount LazyFS.
   */
  async start() {
    await assertLazyfsHostPrerequisites(this.source, this.binary);
    const commit = (await execFile('git', ['-C', this.source, 'rev-parse', 'HEAD'])).stdout.trim();
    const changes = (await execFile('git', ['-C', this.source, 'status', '--porcelain=v1'])).stdout.trim();
    if (commit !== EXPECTED_COMMIT || changes) throw new Error(`Pinned LazyFS checkout identity/cleanliness check failed (expected ${EXPECTED_COMMIT}, got ${commit || 'unknown'}; working tree ${changes ? 'dirty' : 'clean'})`);
    await mkdir(this.backingDir, { recursive: true, mode: 0o700 });
    await mkdir(this.mountDir, { recursive: true, mode: 0o700 });
    await mkdir(this.infraDir, { recursive: true, mode: 0o700 });
    await execFile('mkfifo', ['-m', '600', this.faultFifo]);
    await execFile('mkfifo', ['-m', '600', this.completedFifo]);
    const config = [
      '[faults]',
      `fifo_path = ${tomlString(this.faultFifo)}`,
      `fifo_path_completed = ${tomlString(this.completedFifo)}`,
      '',
      '[cache]',
      'apply_eviction = false',
      '',
      '[cache.simple]',
      'custom_size = "4mb"',
      'blocks_per_page = 1',
      '',
      '[filesystem]',
      'log_all_operations = true',
      `logfile = ${tomlString(this.logFile)}`,
      '',
    ].join('\n');
    await writeFile(this.configFile, config, { flag: 'wx', mode: 0o600 });
    await symlink(this.configFile, this.configAlias);

    this.reader = spawn('cat', [this.completedFifo], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.reader.stdout.setEncoding('utf8');
    this.reader.stdout.on('data', (chunk) => this.onCompletionData(chunk));
    this.readerExit = new Promise((resolve) => this.reader.once('exit', (code, signal) => resolve({ code, signal })));
    const stdout = createWriteStream(path.join(this.infraDir, `lazyfs-${this.role}.stdout.log`), { flags: 'wx', mode: 0o600 });
    const stderr = createWriteStream(path.join(this.infraDir, `lazyfs-${this.role}.stderr.log`), { flags: 'wx', mode: 0o600 });
    this.stderrLog = path.join(this.infraDir, `lazyfs-${this.role}.stderr.log`);
    this.child = spawn(this.binary, buildLazyfsMountArgs({
      mountDir: this.mountDir,
      configFile: this.configAlias,
      backingDir: this.backingDir,
    }), { cwd: path.join(this.source, 'lazyfs'), stdio: ['ignore', 'pipe', 'pipe'] });
    this.child.stdout.pipe(stdout);
    this.child.stderr.pipe(stderr);
    this.childExit = new Promise((resolve) => {
      this.child.once('error', (error) => {
        this.exitInfo = { code: null, signal: null, pid: this.child.pid ?? null, error: error.message };
        resolve(this.exitInfo);
      });
      this.child.once('exit', (code, signal) => {
        this.exitInfo = { code, signal, pid: this.child.pid };
        resolve(this.exitInfo);
      });
    });
    try {
      await this.waitMounted(10_000);
      this.mounted = true;
    } catch (error) {
      await unlink(this.configAlias).catch(() => {});
      this.mounted = !(await this.isMountAbsent());
      const stderr = await readFile(this.stderrLog, 'utf8').catch(() => '');
      const detail = stderr.trim() ? `\nLazyFS stderr:\n${stderr.trim().slice(-6000)}` : '';
      throw new Error(`${error.message}${detail}`, { cause: error });
    }
    // LazyFS has parsed the TOML by the time the FUSE mount is visible.
    await unlink(this.configAlias).catch(() => {});
    return { source: this.source, binary: this.binary, commit, mountDir: this.mountDir, backingDir: this.backingDir, configFile: this.configFile, faultFifo: this.faultFifo, completedFifo: this.completedFifo, pid: this.child.pid, cache: { schema: 'simple', size: '4mb', eviction: false } };
  }

  /**
   * Menangani data pesan konfirmasi penyelesaian perintah dari FIFO completed LazyFS.
   * @param {string} chunk Potongan data string dari FIFO.
   */
  onCompletionData(chunk) {
    this.completedBuffer += chunk;
    const lines = this.completedBuffer.split('\n');
    this.completedBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (this.completionWaiter && line.trim() === this.completionWaiter.expected) {
        const waiter = this.completionWaiter;
        this.completionWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve(line.trim());
      }
    }
  }

  /**
   * Menunggu hingga titik mount direktori FUSE terkonfirmasi aktif melalui perintah 'mountpoint'.
   * @param {number} timeoutMs Batas waktu dalam milidetik.
   */
  async waitMounted(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exitInfo || this.child.exitCode !== null || this.child.signalCode) throw new Error(`LazyFS exited before mount: ${JSON.stringify(this.exitInfo)}`);
      try {
        await execFile('mountpoint', ['-q', this.mountDir]);
        return;
      } catch (error) {
        if (!isMountpointAbsentExitCode(error.code)) {
          throw new Error(`Could not verify LazyFS mount readiness: ${error.message}`, { cause: error });
        }
        // Exit 32 means the mount has not appeared yet; keep polling.
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('LazyFS mount readiness timed out');
  }

  /**
   * Menginjeksikan kegagalan F2 dengan mengirim perintah 'lazyfs::clear-cache' ke FIFO fault.
   * Menghapus seluruh halaman memori cache yang belum di-fsync ke disk backing.
   * @param {number} [timeoutMs=10000] Batas waktu tunggu.
   * @returns {Promise<string>}
   */
  async clearCache(timeoutMs = 10_000) {
    if (!this.mounted || !this.child || this.child.exitCode !== null) throw new Error('LazyFS is not mounted and running');
    const completed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.completionWaiter?.timer === timer) this.completionWaiter = null;
        reject(new Error('LazyFS clear-cache completion timed out'));
      }, timeoutMs);
      this.completionWaiter = { expected: 'finished::clear-cache', resolve, reject, timer };
    });
    const fifo = await open(this.faultFifo, 'w');
    try { await fifo.writeFile('lazyfs::clear-cache\n'); } finally { await fifo.close(); }
    return completed;
  }

  /**
   * Melakukan unmount LazyFS (fusermount3 -u) dan memverifikasi post-kondisi file di disk backing sesuai treatment durabilitas.
   * @param {string} durability Kode durabilitas.
   * @returns {Promise<object>} Status postkondisi LazyFS.
   */
  async waitForChildExit(timeoutMs, description) {
    if (!this.child) return null;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const exit = await Promise.race([this.childExit, timeout]);
    clearTimeout(timer);
    if (!exit) throw new Error(`LazyFS process did not exit ${description} within ${timeoutMs} ms`);
    return exit;
  }

  async stopReader() {
    if (!this.reader || this.reader.exitCode !== null || this.reader.signalCode !== null) return;
    this.reader.kill('SIGTERM');
    const readerExit = await Promise.race([
      this.readerExit,
      new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    if (!readerExit) {
      this.reader.kill('SIGKILL');
      const forcedExit = await Promise.race([
        this.readerExit,
        new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]);
      if (!forcedExit) throw new Error('LazyFS completion FIFO reader could not be stopped');
    }
  }

  async unmountAndVerify(durability) {
    if (this.mounted) {
      await execFile('fusermount3', ['-u', this.mountDir]);
      this.mounted = false;
    }

    const exit = await this.waitForChildExit(5_000, 'after unmount');
    await this.stopReader();
    const mountAbsent = await this.isMountAbsent();
    const processGone = !this.child || isCleanLazyfsExit(exit);
    const inventory = await inventoryTree(this.backingDir);
    const unexpected = inventory.filter((entry) => !isAllowedRedisPath(entry.path, durability));
    const backingMatches = durability === 'D0' ? inventory.length === 0 : true;
    const noUnexpectedFiles = unexpected.length === 0;

    if (!mountAbsent || !processGone || !backingMatches || !noUnexpectedFiles) {
      throw new Error(`LazyFS postconditions failed: ${JSON.stringify({
        mountAbsent,
        processGone,
        processExitedCleanly: !this.child || isCleanLazyfsExit(exit),
        backingMatches,
        noUnexpectedFiles,
        unexpected,
        inventory,
        exit,
      })}`);
    }

    return {
      mountAbsent,
      processGone,
      processExitedCleanly: !this.child || isCleanLazyfsExit(exit),
      backingMatches,
      noUnexpectedFiles,
      inventory,
      lazyfsExit: exit,
      shellStatus: exit?.signal === 'SIGABRT' ? 134 : exit?.code ?? null,
    };
  }

  /**
   * Memeriksa apakah direktori mount saat ini sudah tidak berstatus mountpoint.
   * @returns {Promise<boolean>}
   */
  async isMountAbsent() {
    // A missing mount directory cannot be mounted; distinguish it from permission
    // or mountpoint-command failures before asking util-linux to inspect it.
    try {
      await stat(this.mountDir);
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw new Error(`Could not inspect LazyFS mount path: ${error.message}`, { cause: error });
    }

    try {
      await execFile('mountpoint', ['-q', this.mountDir]);
      return false;
    } catch (error) {
      // util-linux mountpoint -q returns 32 when an existing path is not a mount point.
      if (isMountpointAbsentExitCode(error.code)) return true;
      throw new Error(`Could not verify LazyFS mount state: ${error.message}`, { cause: error });
    }
  }

  /**
   * Emergency cleanup is distinct from a successful graceful unmount. A process
   * terminated by SIGTERM/SIGKILL can be gone, but must never be reported as a
   * clean LazyFS shutdown.
   */
  async cleanup(durability) {
    if (this.mounted) return this.unmountAndVerify(durability);

    let terminationRequested = false;
    let forcedKill = false;
    let exit = this.exitInfo;

    if (this.child?.pid && !hasExited(exit) && this.child.exitCode === null && this.child.signalCode === null) {
      terminationRequested = true;
      this.child.kill('SIGTERM');
      exit = await Promise.race([
        this.childExit,
        new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]);
      if (!exit) {
        forcedKill = true;
        this.child.kill('SIGKILL');
        exit = await Promise.race([
          this.childExit,
          new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
        ]);
      }
    }

    await this.stopReader();
    const mountAbsent = await this.isMountAbsent();
    const processGone = !this.child?.pid || hasExited(exit);
    const processExitedCleanly = !this.child?.pid || isCleanLazyfsExit(exit);
    const abnormalPriorExit = Boolean(this.child?.pid && !terminationRequested && !processExitedCleanly);

    if (!mountAbsent || !processGone || abnormalPriorExit) {
      throw new Error(`LazyFS emergency cleanup postconditions failed: ${JSON.stringify({
        mountAbsent,
        processGone,
        processExitedCleanly,
        terminationRequested,
        forcedKill,
        lazyfsExit: exit,
      })}`);
    }

    return {
      mountAbsent,
      processGone,
      processExitedCleanly,
      terminationRequested,
      forcedKill,
      lazyfsExit: exit,
    };
  }
}

/**
 * Menjelajahi pohon direktori secara rekursif dan menginventarisasi berkas beserta ukuran dan hash SHA-256 miliknya.
 * @param {string} root Direktori dasar.
 * @param {string} [prefix=''] Prefix jalur relatif.
 * @returns {Promise<object[]>} Daftar entri berkas dan direktori.
 */
async function inventoryTree(root, prefix = '') {
  const result = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.posix.join(prefix, entry.name);
    const full = path.join(root, entry.name);
    const metadata = await lstat(full);
    if (metadata.isSymbolicLink()) {
      result.push({ path: relative, type: 'symlink' });
    } else if (metadata.isDirectory()) {
      result.push({ path: relative, type: 'directory' });
      result.push(...await inventoryTree(full, relative));
    } else if (metadata.isFile()) {
      result.push({ path: relative, type: 'file', size: metadata.size, sha256: await hashFile(full) });
    } else {
      result.push({ path: relative, type: 'other' });
    }
  }
  return result;
}

/**
 * Menghitung hash SHA-256 heksadesimal dari berkas di disk.
 * @param {string} file Jalur absolut berkas.
 * @returns {Promise<string>}
 */
async function hashFile(file) {
  const { readFile } = await import('node:fs/promises');
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/**
 * Memeriksa apakah berkas yang tertinggal di backing directory LazyFS diizinkan sesuai model durabilitas target.
 * @param {string} relative Jalur relatif berkas.
 * @param {string} durability Kode durabilitas.
 * @returns {boolean}
 */
export function isAllowedRedisPath(relative, durability) {
  // Redis 7.4 names multipart AOF files as appendonly.aof.<seq>.<base|incr>.<rdb|aof>.
  // Keep this allowlist deliberately narrow: only the expected D2/D3 AOF artifacts survive.
  if (relative.startsWith('appendonlydir/')) return ['D2', 'D3'].includes(durability) && /^appendonlydir\/(?:appendonly\.aof\.[0-9]+\.(?:base\.rdb|incr\.aof)|appendonly\.aof\.manifest)$/.test(relative);
  if (relative === 'appendonlydir') return ['D2', 'D3'].includes(durability);
  if (relative === 'dump.rdb') return durability === 'D1';
  if (/^temp-[A-Za-z0-9._-]+$/.test(relative)) return ['D1', 'D2', 'D3'].includes(durability);
  return false;
}

export { EXPECTED_COMMIT as LAZYFS_COMMIT };
