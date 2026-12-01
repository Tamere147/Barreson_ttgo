// Outils de sécurité sans dépendance : hachage des mots de passe (scrypt),
// jetons JWT HS256, empreintes sha256 et comparaisons en temps constant.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

// Paramètres scrypt (≈ 16 Mo de mémoire, quelques dizaines de ms par calcul)
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

/** sha256 en hexadécimal minuscule. */
export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Compare deux chaînes en temps constant (longueurs différentes → false). */
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) {
    // on compare quand même pour ne pas révéler la longueur par le temps de réponse
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/** Hache un mot de passe : "scrypt$N$r$p$sel$hash" (base64). */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(String(password).normalize('NFKC'), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), hash.toString('base64')].join('$');
}

// Empreinte factice : sert à garder un temps de réponse identique quand le compte n'existe pas
let dummyHash = null;

/** Vérifie un mot de passe contre une empreinte stockée (null → calcul factice puis false). */
export async function verifyPassword(password, stored) {
  if (!stored) {
    dummyHash ??= await hashPassword('mot-de-passe-factice');
    await verifyPassword(password, dummyHash);
    return false;
  }
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const got = await scryptAsync(String(password).normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024
  });
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// --- JWT HS256 ---

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const JWT_HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

/** Signe un jeton HS256 avec la charge utile donnée. */
export function signJwt(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`${JWT_HEADER}.${body}`).digest('base64url');
  return `${JWT_HEADER}.${body}.${sig}`;
}

/** Vérifie un jeton HS256 (signature, alg, exp). Renvoie la charge utile ou null. */
export function verifyJwt(token, secret) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256') return null;
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const got = Buffer.from(s, 'base64url');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  if (!payload || typeof payload.sub !== 'string') return null;
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
  return payload;
}

/** Jeton de session d'un utilisateur : valable 180 jours ; tv = version des jetons du compte. */
export function issueUserToken(userId, tokenVersion, secret) {
  const iat = Math.floor(Date.now() / 1000);
  return signJwt({ sub: userId, tv: tokenVersion ?? 0, iat, exp: iat + 180 * 24 * 3600 }, secret);
}

/** Le jeton n'a pas été révoqué (sa version correspond à celle du compte). */
export function tokenVersionMatches(payload, user) {
  return !!payload && !!user && (Number(payload.tv) || 0) === (Number(user.token_version) || 0);
}
