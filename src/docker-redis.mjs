import { promisify } from 'node:util';
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const execFile = promisify(execFileCb);
const DIGEST_IMAGE = 'redis@sha256:7b1753b4c5ad8458906c272a8132b8c15f5557b000379eb115fb239706a384b7';
const BLOCKED_NAMES = new Set(['mse-redis']);

/**
 * Menjalankan perintah Docker CLI dengan batas waktu (timeout) 20 detik dan batas buffer 4 MiB.
 * @param {string[]} args Argumen baris perintah Docker.
 * @param {object} [options={}] Opsi tambahan child_process.
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
async function docker(args, options = {}) {
  return execFile('docker', args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, ...options });
}

/**
 * Memvalidasi apakah string nama kontainer atau jaringan aman dan tidak menggunakan nama terproteksi.
 * @param {string} value Nama identitas yang diperiksa.
 * @returns {string} Nilai nama yang sudah divalidasi.
 */
function safeName(value) {
  if (!/^[a-z0-9][a-z0-9_.-]{2,50}$/.test(value)) throw new Error(`Unsafe Docker identity: ${value}`);
  if (BLOCKED_NAMES.has(value)) throw new Error(`Refusing protected Docker name: ${value}`);
  return value;
}

/**
 * Mengambil metadata kontainer Docker secara asinkron melalui 'docker inspect'.
 * @param {string} id ID atau nama kontainer.
 * @returns {Promise<object>} Objek inspeksi kontainer.
 */
async function inspectContainer(id) {
  const { stdout } = await docker(['inspect', id]);
  return JSON.parse(stdout)[0];
}

/**
 * Mengambil metadata jaringan Docker jika ada; mengembalikan null bila jaringan belum atau tidak ditemukan.
 * @param {string} name Nama jaringan Docker.
 * @returns {Promise<object|null>}
 */
async function inspectNetworkMaybe(name) {
  try {
    const { stdout } = await docker(['network', 'inspect', name]);
    return JSON.parse(stdout)[0] ?? null;
  } catch (error) {
    if (String(error.stderr ?? '').toLowerCase().includes('network') && String(error.stderr ?? '').toLowerCase().includes('not found')) return null;
    throw error;
  }
}

/**
 * Memeriksa apakah kontainer dengan ID tertentu masih ada di Docker daemon.
 * @param {string} id ID kontainer.
 * @returns {Promise<boolean>}
 */
async function containerExists(id) {
  try { return (await docker(['inspect', id])).stdout.trim() !== '[]'; }
  catch (error) {
    if (String(error.stderr ?? '').toLowerCase().includes('no such object')) return false;
    throw error;
  }
}

/**
 * Memverifikasi kepemilikan kontainer secara ketat sebelum melakukan manipulasi apa pun.
 * Memastikan label experiment, trial, role=redis, digest image, dan mount direktori data cocok persis.
 * @param {string} id ID kontainer.
 * @param {object} expected Kriteria kepemilikan yang diharapkan.
 * @returns {Promise<object>} Objek inspeksi kontainer yang valid.
 */
async function assertOwnedContainer(id, expected) {
  const value = await inspectContainer(id);
  const name = value.Name.replace(/^\//, '');
  if (name !== expected.name || value.Config.Labels?.['dpop.experiment'] !== expected.experimentId || value.Config.Labels?.['dpop.trial'] !== expected.trialId || value.Config.Labels?.['dpop.role'] !== 'redis') {
    throw new Error(`Refusing to operate on container without exact experiment ownership: ${id}`);
  }
  if (value.Config.Image !== expected.image) throw new Error(`Container image mismatch: ${value.Config.Image}`);
  const mounts = value.Mounts ?? [];
  if (!mounts.some((mount) => mount.Type === 'bind' && path.resolve(mount.Source) === path.resolve(expected.dataDir) && mount.Destination === '/data')) {
    throw new Error('Container data mount does not match this trial directory');
  }
  if (!mounts.some((mount) => mount.Type === 'bind' && path.resolve(mount.Source) === path.resolve(expected.configFile) && mount.Destination === '/run/redis.conf' && mount.RW === false)) {
    throw new Error('Container config mount does not match the read-only trial config');
  }
  if (mounts.some((mount) => mount.Type === 'volume')) throw new Error('Named volumes are prohibited for experiment containers');
  return value;
}

/**
 * Kelas pengendali siklus hidup kontainer Docker Redis terisolasi untuk satu trial eksperimen.
 */
export class DockerRedis {
  /**
   * Menginisialisasi parameter kontainer, direktori konfigurasi, dan data mount Redis.
   */
  constructor({ experimentId, trialId, runId, rootDir, dataDirOverride, containerSuffix = 'initial', durability = 'D0', image = DIGEST_IMAGE, treatment = { status: 'APPROVED', save: [], appendonly: 'no' }, allowTestingTreatment = false, networkNameOverride = null, replicaOf = null }) {
    this.experimentId = experimentId;
    this.trialId = trialId;
    this.runId = runId;
    this.rootDir = rootDir;
    this.durability = durability;
    this.image = image;
    this.treatment = treatment;
    this.allowTestingTreatment = allowTestingTreatment;
    const identityStem = `dpop-${runId.slice(-12)}-${trialId}-${containerSuffix}`.toLowerCase();
    this.name = safeName(identityStem);
    this.networkName = networkNameOverride ? safeName(networkNameOverride) : safeName(identityStem.replace(/^dpop-/, 'dpop-net-'));
    this.dataDir = dataDirOverride ?? path.join(rootDir, 'trials', trialId, 'redis-data');
    this.configDir = path.join(rootDir, 'trials', trialId, 'infrastructure');
    this.configFile = path.join(this.configDir, `redis-${containerSuffix}.conf`);
    this.networkNameOverride = networkNameOverride;
    this.replicaOf = replicaOf;
    this.ownsNetwork = !networkNameOverride;
    this.containerId = null;
    this.port = null;
    this.owned = { name: this.name, experimentId, trialId, image, dataDir: this.dataDir, configFile: this.configFile };
  }

  /**
   * Menjalankan kontainer Docker Redis terisolasi:
   * Menulis konfigurasi redis.conf, membuat network Docker terisolasi, me-mount direktori data,
   * dan memublikasikan port 6379 secara eksklusif ke host IP loopback 127.0.0.1.
   * @returns {Promise<{containerId: string, name: string, port: number, dataDir: string, image: string, networkName: string}>}
   */
  async start() {
    if (this.image !== DIGEST_IMAGE) throw new Error('Only the reviewed immutable Redis image digest is accepted');
    if (this.treatment?.status !== 'APPROVED' && !(this.allowTestingTreatment && this.treatment?.status === 'TESTING')) throw new Error(`Redis treatment ${this.durability} is not approved for this run`);
    const configText = this.renderConfig();
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    await writeFile(this.configFile, configText, { flag: 'wx', mode: 0o600 });
    if (this.ownsNetwork) {
      const existingNetwork = await inspectNetworkMaybe(this.networkName);
      if (existingNetwork) throw new Error(`Network identity already exists; refusing reuse: ${this.networkName}`);
      const network = await docker(['network', 'create', '--label', `dpop.experiment=${this.experimentId}`, '--label', `dpop.trial=${this.trialId}`, this.networkName]);
      this.networkId = network.stdout.trim();
    } else {
      const shared = await inspectNetworkMaybe(this.networkName);
      if (!shared || shared.Labels?.['dpop.experiment'] !== this.experimentId || shared.Labels?.['dpop.trial'] !== this.trialId) throw new Error('Shared Redis network is missing or not owned by this trial');
    }
    const args = [
      'run', '--detach', '--name', this.name,
      '--label', `dpop.experiment=${this.experimentId}`,
      '--label', `dpop.trial=${this.trialId}`,
      '--label', 'dpop.role=redis',
      '--network', this.networkName,
      '--publish', '127.0.0.1::6379',
      '--mount', `type=bind,source=${this.dataDir},target=/data`,
      '--mount', `type=bind,source=${this.configFile},target=/run/redis.conf,readonly`,
      '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      this.image, 'redis-server', '/run/redis.conf',
    ];
    try {
      const created = await docker(args);
      this.containerId = created.stdout.trim();
      const inspected = await assertOwnedContainer(this.containerId, this.owned);
      const port = inspected.NetworkSettings.Ports?.['6379/tcp']?.[0];
      if (!port || port.HostIp !== '127.0.0.1') throw new Error('Redis port is not restricted to loopback');
      this.port = Number(port.HostPort);
      if (!Number.isInteger(this.port) || this.port < 1) throw new Error('Invalid published Redis port');
      return { containerId: this.containerId, name: this.name, port: this.port, dataDir: this.dataDir, image: this.image, networkName: this.networkName };
    } catch (error) {
      await this.cleanup().catch(() => {});
      throw error;
    }
  }

  /**
   * Menghasilkan teks konfigurasi redis.conf sesuai dengan perlakuan durabilitas (D0: tanpa persistensi, D1: RDB snapshot, D2: AOF everysec, D3: AOF always).
   * @returns {string} String konten redis.conf.
   */
  renderConfig() {
    const fixed = ['port 6379', 'bind 0.0.0.0', 'protected-mode no', 'dir /data'];
    const allowed = new Set(['appendonly', 'appendfsync', 'no-appendfsync-on-rewrite', 'auto-aof-rewrite-percentage', 'auto-aof-rewrite-min-size', 'aof-use-rdb-preamble']);
    if (!Array.isArray(this.treatment.save)) throw new Error(`Redis ${this.durability} save must be an array of snapshot rules`);
    const lines = [...fixed];
    if (this.treatment.save.length === 0) lines.push('save ""');
    else {
      for (const rule of this.treatment.save) {
        if (typeof rule !== 'string' || !/^\d+\s+\d+$/.test(rule.trim())) throw new Error(`Invalid RDB save rule: ${rule}`);
        lines.push(`save ${rule.trim()}`);
      }
    }
    for (const [name, value] of Object.entries(this.treatment)) {
      if (name === 'status' || name === 'save') continue;
      if (!allowed.has(name)) throw new Error(`Redis setting is not allowlisted for trial config: ${name}`);
      if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`Redis setting must be scalar: ${name}`);
      const text = String(value);
      if (/[\r\n"\\]/.test(text)) throw new Error(`Unsafe Redis config value: ${name}`);
      lines.push(`${name} ${text}`);
    }
    if (this.treatment.appendonly === 'yes' && !['everysec', 'always'].includes(this.treatment.appendfsync)) throw new Error('AOF treatment requires appendfsync everysec or always');
    if (this.treatment.appendonly === 'no' && this.treatment.appendfsync !== undefined) throw new Error('appendfsync must not be set for no-AOF treatment');
    if (this.replicaOf) {
      if (!/^[a-z0-9][a-z0-9_.-]{2,50}$/.test(this.replicaOf.host) || this.replicaOf.port !== 6379) throw new Error('Invalid Redis replica target');
      lines.push(`replicaof ${this.replicaOf.host} ${this.replicaOf.port}`);
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * Memvalidasi kontainer Redis yang dimiliki dan mengembalikan informasi status terperinci kontainer.
   * @returns {Promise<object>}
   */
  async inspect() {
    if (!this.containerId) throw new Error('No owned Redis container');
    return assertOwnedContainer(this.containerId, this.owned);
  }

  /**
   * Mengambil log stdout dan stderr dari kontainer Redis dan menyimpannya ke berkas tujuan.
   * @param {string} destination Jalur berkas log tujuan.
   */
  async captureLogs(destination) {
    if (!this.containerId) throw new Error('No owned container from which to capture logs');
    await this.inspect();
    const { stdout, stderr } = await docker(['logs', this.containerId]);
    await writeFile(destination, `${stdout}${stderr}`, { flag: 'wx', mode: 0o600 });
  }

  /**
   * Menginjeksikan kegagalan proses F1 (process crash) dengan mengirimkan sinyal SIGKILL langsung ke kontainer Redis.
   * Memastikan kontainer benar-benar berhenti (running=false) setelah pengiriman sinyal.
   * @returns {Promise<{exitCode: number, finishedAt: string}>}
   */
  async killForF1() {
    const before = await this.inspect();
    if (before.State.Status !== 'running') throw new Error(`F1 target is not running: ${before.State.Status}`);
    await docker(['kill', '--signal', 'KILL', this.containerId]);
    const after = await this.inspect();
    if (after.State.Running) throw new Error('Redis container is still running after SIGKILL');
    return { exitCode: after.State.ExitCode, finishedAt: after.State.FinishedAt };
  }

  /**
   * Menghidupkan kembali kontainer Redis setelah kegagalan crash dan mengambil port loopback baru yang dialokasikan Docker.
   * @returns {Promise<{port: number, containerId: string}>}
   */
  async restart() {
    const before = await this.inspect();
    if (before.State.Running) throw new Error('Refusing to restart a running experiment container');
    await docker(['start', this.containerId]);
    const after = await this.inspect();
    const port = after.NetworkSettings.Ports?.['6379/tcp']?.[0];
    if (!port || port.HostIp !== '127.0.0.1') throw new Error('Redis restart lost its loopback-only port mapping');
    this.port = Number(port.HostPort);
    if (!Number.isInteger(this.port) || this.port < 1) throw new Error('Redis restart returned an invalid host port');
    return { port: this.port, containerId: this.containerId };
  }

  /**
   * Membersihkan seluruh sumber daya kontainer dan jaringan Docker yang dialokasikan untuk trial ini secara tuntas.
   */
  async cleanup() {
    if (this.containerId) {
      const value = await assertOwnedContainer(this.containerId, this.owned);
      if (value.State.Running) await docker(['stop', '--timeout', '2', this.containerId]);
      await assertOwnedContainer(this.containerId, this.owned);
      await docker(['rm', this.containerId]);
      if (await containerExists(this.containerId)) throw new Error('Container still exists after exact-identity removal');
      this.containerId = null;
    }
    if (this.networkName && this.ownsNetwork) {
      const network = await inspectNetworkMaybe(this.networkName);
      if (!network) throw new Error('Owned network disappeared before cleanup');
      if (network.Labels?.['dpop.experiment'] !== this.experimentId || network.Labels?.['dpop.trial'] !== this.trialId) throw new Error('Refusing to remove unowned Docker network');
      if (Object.keys(network.Containers ?? {}).length > 0) throw new Error('Owned Docker network still has attached containers');
      await docker(['network', 'rm', this.networkName]);
      if (await inspectNetworkMaybe(this.networkName)) throw new Error('Network still exists after exact-identity removal');
      this.networkName = null;
    }
  }
}

export { DIGEST_IMAGE };
