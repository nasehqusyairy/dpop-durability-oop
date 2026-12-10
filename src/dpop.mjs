import { createHash, generateKeyPairSync, sign, verify, createPublicKey, createPrivateKey } from 'node:crypto';

// Mengubah buffer atau string menjadi representasi Base64-URL tanpa padding '='.
const b64u = (input) => Buffer.from(input).toString('base64url');

// Mengonversi objek JavaScript menjadi string JSON lalu di-encode ke Base64-URL.
const jsonPart = (value) => b64u(Buffer.from(JSON.stringify(value), 'utf8'));

// Mendekode segmen string Base64-URL menjadi objek JavaScript parsed JSON.
const decodePart = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Membangkitkan pasangan kunci kriptografi eliptik kurva P-256 (prime256v1) format JWK.
 * @returns {{privateJwk: object, publicJwk: object}}
 */
export function generateP256KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateJwk = privateKey.export({ format: 'jwk' });
  const publicJwk = publicKey.export({ format: 'jwk' });
  return { privateJwk, publicJwk };
}

/**
 * Menyaring hanya parameter publik dari objek JWK kurva eliptik (kty, crv, x, y).
 * @param {object} jwk Objek JWK.
 * @returns {{kty: string, crv: string, x: string, y: string}}
 */
export function publicOnlyJwk(jwk) {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

/**
 * Menghitung thumbprint kunci JWK sesuai standar RFC 7638 (SHA-256 base64url).
 * Digunakan sebagai nilai confirmation jkt (cnf.jkt) pada token yang terikat ke kunci klien.
 * @param {object} jwk Objek JWK publik.
 * @returns {string} String thumbprint base64url.
 */
export function jwkThumbprint(jwk) {
  const pub = publicOnlyJwk(jwk);
  const canonical = JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y });
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

/**
 * Menghitung digest SHA-256 dalam representasi base64url dari string masukan (misal access token hash / ath).
 * @param {string} value String masukan.
 * @returns {string} Nilai hash base64url.
 */
export function sha256b64(value) {
  return createHash('sha256').update(value, 'ascii').digest('base64url');
}

/**
 * Menandatangani header dan payload JWT dengan kunci privat JWK menggunakan algoritma ES256 (format IEEE P1363).
 * @param {object} header Header JWT.
 * @param {object} payload Klaim payload JWT.
 * @param {object} privateJwk Kunci privat JWK.
 * @returns {string} Token JWT serialisasi compact.
 */
function signJwt(header, payload, privateJwk) {
  const encodedHeader = jsonPart(header);
  const encodedPayload = jsonPart(payload);
  const input = `${encodedHeader}.${encodedPayload}`;
  const key = createPrivateKey({ key: privateJwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

/**
 * Memverifikasi integritas tanda tangan JWT kompak menggunakan kunci publik JWK.
 * @param {string} compact String JWT format compact (header.payload.signature).
 * @param {object} publicJwk Kunci publik JWK.
 * @returns {{header: object, payload: object}}
 */
function verifyJwt(compact, publicJwk) {
  const parts = compact.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error('malformed_jwt');
  const header = decodePart(parts[0]);
  const payload = decodePart(parts[1]);
  const signature = Buffer.from(parts[2], 'base64url');
  const key = createPublicKey({ key: publicJwk, format: 'jwk' });
  const valid = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, signature);
  if (!valid) throw new Error('invalid_signature');
  return { header, payload };
}

/**
 * Menerbitkan Access Token JWT eksperimen yang mengikat thumbprint kunci DPoP pada klaim cnf.jkt.
 * @param {object} params Parameter penerbitan token.
 * @returns {string} Token akses kompak bertanda tangan ES256.
 */
export function issueAccessToken({ issuerPrivateJwk, subject, audience, confirmationJkt, lifetimeSeconds = 600, nowSeconds = Math.floor(Date.now() / 1000) }) {
  return signJwt(
    { typ: 'JWT', alg: 'ES256' },
    { iss: 'dpop-experiment', sub: subject, aud: audience, iat: nowSeconds, exp: nowSeconds + lifetimeSeconds, cnf: { jkt: confirmationJkt } },
    issuerPrivateJwk,
  );
}

/**
 * Membuat bukti kepemilikan DPoP Proof JWT sesuai spesifikasi RFC 9449:
 * Menyertakan jwk publik di header, serta klaim jti, iat, htm (metode HTTP), htu (URI tujuan), dan ath (hash token akses).
 * @param {object} params Parameter pembuatan bukti DPoP.
 * @returns {string} DPoP Proof JWT.
 */
export function createDpopProof({ proofPrivateJwk, proofPublicJwk, accessToken, method, htu, jti, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: publicOnlyJwk(proofPublicJwk) };
  const payload = { jti, iat: nowSeconds, htm: method.toUpperCase(), htu: normalizeHtu(htu), ath: sha256b64(accessToken) };
  return signJwt(header, payload, proofPrivateJwk);
}

/**
 * Menormalisasi URL target HTTP URI (HTU) dengan menghapus query parameters dan fragmen hash.
 * @param {string} value URL target.
 * @returns {string} URL kanonikal.
 */
export function normalizeHtu(value) {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * Menghitung kunci penyimpanan Redis terisolasi untuk state pencegahan replay:
 * Format: dpop:replay:<sha256(thumbprint + null_byte + jti)>
 * @param {string} jti JWT ID unik dari bukti DPoP.
 * @param {string} thumbprint Thumbprint kunci publik klien.
 * @returns {string} Kunci string Redis.
 */
export function replayKey(jti, thumbprint) {
  const digest = createHash('sha256').update(`dpop-replay\0${thumbprint}\0${jti}`, 'utf8').digest('hex');
  return `dpop:replay:${digest}`;
}

/**
 * Memverifikasi keabsahan Access Token: tanda tangan penerbit, audiens, kedaluwarsa, dan keberadaan klaim cnf.jkt.
 * @param {string} token String access token.
 * @param {object} issuerPublicJwk Kunci publik penerbit token.
 * @param {object} options Opsi audiens dan waktu acuan.
 * @returns {object} Klaim payload token akses.
 */
export function verifyAccessToken(token, issuerPublicJwk, { audience, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const { header, payload } = verifyJwt(token, issuerPublicJwk);
  if (header.alg !== 'ES256' || header.typ !== 'JWT') throw new Error('invalid_access_token_header');
  if (payload.iss !== 'dpop-experiment' || payload.aud !== audience) throw new Error('invalid_access_token_claims');
  if (!Number.isInteger(payload.exp) || nowSeconds >= payload.exp) throw new Error('access_token_expired');
  if (!Number.isInteger(payload.iat) || payload.iat > nowSeconds) throw new Error('invalid_access_token_iat');
  if (typeof payload.cnf?.jkt !== 'string') throw new Error('access_token_missing_cnf');
  return payload;
}

/**
 * Memvalidasi bukti DPoP Proof secara komprehensif sesuai RFC 9449:
 * 1. Memeriksa header JWT (typ = dpop+jwt, alg = ES256, jwk publik P-256 tanpa parameter privat).
 * 2. Memverifikasi keabsahan tanda tangan kriptografi bukti menggunakan jwk dari header itu sendiri.
 * 3. Memverifikasi format jti, iat tidak boleh di masa depan (future_iat), dan bukti belum kedaluwarsa.
 * 4. Memverifikasi kesesuaian metode HTTP (htm), URI target (htu), dan hash access token (ath).
 * 5. Memverifikasi key-binding: thumbprint jwk bukti harus cocok persis dengan klaim cnf.jkt pada access token.
 * @param {object} params Parameter verifikasi.
 * @returns {{claims: object, publicJwk: object, thumbprint: string, replayKey: string}}
 */
export function verifyDpopProof({ proof, accessToken, issuerPublicJwk, audience, method, htu, proofValiditySeconds = 60, futureSkewSeconds = 0, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const { header, payload } = verifyJwt(proof, headerJwk(proof));
  if (header.typ !== 'dpop+jwt' || header.alg !== 'ES256') throw new Error('invalid_dpop_header');
  if (header.crit !== undefined || header.b64 === false) throw new Error('unsupported_critical_header');
  if (header.jwk?.kty !== 'EC' || header.jwk?.crv !== 'P-256' || !header.jwk.x || !header.jwk.y) throw new Error('invalid_public_jwk');
  for (const privateMember of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) {
    if (Object.hasOwn(header.jwk, privateMember)) throw new Error('private_jwk_parameter');
  }
  if (typeof payload.jti !== 'string' || payload.jti.length < 16 || payload.jti.length > 256) throw new Error('invalid_jti');
  if (!Number.isInteger(payload.iat)) throw new Error('invalid_iat');
  if (payload.iat > nowSeconds + futureSkewSeconds) throw new Error('future_iat');
  if (nowSeconds >= payload.iat + proofValiditySeconds) throw new Error('proof_expired');
  if (payload.htm !== method.toUpperCase()) throw new Error('htm_mismatch');
  if (payload.htu !== normalizeHtu(htu)) throw new Error('htu_mismatch');
  if (payload.ath !== sha256b64(accessToken)) throw new Error('ath_mismatch');
  const thumbprint = jwkThumbprint(header.jwk);
  const tokenClaims = verifyAccessToken(accessToken, issuerPublicJwk, { audience, nowSeconds });
  if (tokenClaims.cnf.jkt !== thumbprint) throw new Error('key_binding_mismatch');
  return { claims: payload, publicJwk: publicOnlyJwk(header.jwk), thumbprint, replayKey: replayKey(payload.jti, thumbprint) };
}

/**
 * Mengekstrak dan mem-parsing parameter kunci publik JWK yang ada di dalam header token JWT.
 * @param {string} compact Token JWT format compact.
 * @returns {object} Kunci JWK publik dari header.
 */
function headerJwk(compact) {
  const first = compact.split('.', 1)[0];
  try {
    const header = decodePart(first);
    if (!header.jwk) throw new Error('missing_jwk');
    return header.jwk;
  } catch (error) {
    throw new Error(`invalid_dpop_header:${error.message}`);
  }
}
