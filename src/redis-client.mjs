import net from 'node:net';

/**
 * Meng-encode array argumen perintah menjadi format protokol biner RESP (Redis Serialization Protocol).
 * @param {any[]} args Argumen perintah Redis (misal ['SET', key, value, 'NX', 'PX', 65000]).
 * @returns {Buffer} Buffer data berformat RESP siap kirim melalui socket TCP.
 */
function encodeCommand(args) {
  const chunks = [`*${args.length}\r\n`];
  for (const arg of args) {
    const value = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg));
    chunks.push(`$${value.length}\r\n`, value, '\r\n');
  }
  return Buffer.concat(chunks.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part)));
}

/**
 * Mem-parsing balasan respons RESP dari buffer bita TCP Redis (string, integer, bulk string, array, atau error).
 * @param {Buffer} buffer Buffer data respons dari socket.
 * @param {number} [offset=0] Posisi pembacaan awal dalam buffer.
 * @returns {{value?: any, error?: Error, next: number}|null}
 */
function parseReply(buffer, offset = 0) {
  const type = String.fromCharCode(buffer[offset]);
  const end = buffer.indexOf('\r\n', offset);
  if (end < 0) return null;
  const head = buffer.toString('utf8', offset + 1, end);
  const afterHead = end + 2;
  if (type === '+') return { value: head, next: afterHead };
  if (type === '-') return { error: new Error(`Redis error: ${head}`), next: afterHead };
  if (type === ':') return { value: Number(head), next: afterHead };
  if (type === '$') {
    const length = Number(head);
    if (length === -1) return { value: null, next: afterHead };
    if (buffer.length < afterHead + length + 2) return null;
    return { value: buffer.toString('utf8', afterHead, afterHead + length), next: afterHead + length + 2 };
  }
  if (type === '*') {
    const count = Number(head);
    if (count === -1) return { value: null, next: afterHead };
    const values = [];
    let cursor = afterHead;
    for (let i = 0; i < count; i += 1) {
      const item = parseReply(buffer, cursor);
      if (!item) return null;
      if (item.error) return item;
      values.push(item.value);
      cursor = item.next;
    }
    return { value: values, next: cursor };
  }
  return { error: new Error(`Unsupported Redis RESP type ${type}`), next: afterHead };
}

/**
 * Klien ringan koneksi TCP Redis berbasis RESP tanpa pustaka eksternal (zero-dependency).
 */
export class RedisClient {
  /**
   * Menginisialisasi parameter koneksi host, port loopback, dan batas waktu perintah.
   * @param {{host?: string, port: number, timeoutMs?: number}} options
   */
  constructor({ host = '127.0.0.1', port, timeoutMs = 2_000 }) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Mengirimkan satu perintah RESP ke Redis melalui socket TCP net.createConnection dan mengembalikan hasilnya.
   * @param {...any} args Argumen perintah Redis.
   * @returns {Promise<any>}
   */
  async command(...args) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      let buffer = Buffer.alloc(0);
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        error ? reject(error) : resolve(value);
      };
      socket.setTimeout(this.timeoutMs, () => finish(new Error('Redis command timeout')));
      socket.once('error', (error) => finish(error));
      socket.once('connect', () => socket.write(encodeCommand(args)));
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const parsed = parseReply(buffer);
        if (!parsed) return;
        finish(parsed.error, parsed.value);
      });
    });
  }

  // Menguji ketersediaan Redis dengan perintah PING -> PONG.
  async ping() { return this.command('PING'); }
  // Menyimpan key dengan syarat Not-eXists (NX) dan masa kedaluwarsa milidetik (PX).
  async setNxPx(key, value, ttlMs) { return this.command('SET', key, value, 'NX', 'PX', ttlMs); }
  // Menyimpan key dengan syarat NX dan batas waktu kedaluwarsa absolut milidetik (PXAT).
  async setNxPxAt(key, value, expiresAtMs) { return this.command('SET', key, value, 'NX', 'PXAT', expiresAtMs); }
  // Mengambil nilai string dari key Redis.
  async get(key) { return this.command('GET', key); }
  // Mengambil sisa waktu kedaluwarsa key dalam satuan milidetik (PTTL).
  async pttl(key) { return this.command('PTTL', key); }
  // Menetapkan durasi TTL key dalam milidetik.
  async pexpire(key, ttlMs) { return this.command('PEXPIRE', key, ttlMs); }
  // Menetapkan batas waktu kedaluwarsa absolut (Unix timestamp ms) pada key (PEXPIREAT).
  async pexpireAt(key, expiresAtMs) { return this.command('PEXPIREAT', key, expiresAtMs); }
  // Mengambil waktu kedaluwarsa absolut key dalam Unix ms (PEXPIRETIME).
  async pexpireTime(key) { return this.command('PEXPIRETIME', key); }
  // Mengambil waktu server Redis saat ini dalam Unix ms (TIME).
  async timeMs() {
    const [seconds, microseconds] = await this.command('TIME');
    return Number(seconds) * 1_000 + Math.floor(Number(microseconds) / 1_000);
  }
  // Mengambil PTTL dan waktu server secara atomik melalui skrip Lua untuk kalkulasi masa kedaluwarsa absolut yang presisi.
  async pttlAndTime(key) {
    const [seconds, microseconds, ttlMs] = await this.command('EVAL', "local t=redis.call('TIME'); local p=redis.call('PTTL',KEYS[1]); return {t[1],t[2],p}", 1, key);
    const sampledAtMs = Number(seconds) * 1_000 + Math.floor(Number(microseconds) / 1_000);
    return { sampledAtMs, ttlMs: Number(ttlMs), expiresAtMs: sampledAtMs + Number(ttlMs) };
  }
  // Menghapus key dari Redis (DEL).
  async del(key) { return this.command('DEL', key); }
  // Mengambil informasi server Redis (INFO).
  async info(section = 'server') { return this.command('INFO', section); }
  // Membaca pengaturan konfigurasi runtime Redis (CONFIG GET).
  async configGet(...keys) { return this.command('CONFIG', 'GET', ...keys); }
}
