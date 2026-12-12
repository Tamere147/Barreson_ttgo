// [barres-mémoire] Barres de chaque morceau (sortie de l'analyse du son, 16 bandes), enregistrées par le PC pendant
// une écoute puis rejouées à l'heure aux écoutes suivantes (PC, puis écran / téléphone) : plus aucun retard.
//   PUT /api/barres/:key?dur=<ms>  (PC) : corps binaire (application/octet-stream), format « BRM » v1 (ci-dessous)
//   GET /api/barres/:key?dur=<ms>  : les barres du morceau de cette durée (±2 s), ou 404
//
// PARTAGÉES ENTRE COMPTES par clé de morceau (sha1 du titre nettoyé + 1er artiste, comme /api/calage) et durée :
// ce ne sont que des hauteurs de barres calculées sur le son du morceau, les mêmes pour tout le monde, rien de
// personnel (ni compte, ni heure d'écoute ne sont rendus). Une seule copie par morceau au lieu d'une par compte : la
// base gratuite (~0,5 Go pour tout le service) tient bien plus de morceaux, et un morceau déjà écouté par quelqu'un
// est tout de suite sans retard pour les autres. Chaque appareil vérifie en continu que les barres reçues
// ressemblent au son qu'il entend (sinon il revient au direct) : une donnée fausse ou malveillante ne s'affiche pas
// plus d'une seconde. Remplacement : par le même compte, ou par un envoi qui compte au moins autant d'écoutes.
// Bornes : 40 Ko par morceau, morceaux par compte (envoyeur), nombre et volume total de morceaux ; au-delà, les
// moins récemment utilisés sont effacés. Lecture et envoi réservés aux comptes (jeton), limités par compte.
//
// Format « BRM » v1 (petit-boutiste ; codé / décodé par pc/barreson_pc/barres_memoire.py) :
//   "BRM" | format u8 = 1 | durée ms u32 | écoutes u8 | style u8 | nb de flux u8
//   par flux : nom u8 ('b', 'd' : pas 25 ms ; 'g' : 50 ms) | pas ms u8 | images u16 | bloc T u8 | q0 u16 | qt u8 | qb u8
//              | nb de plages u16 | plages (début u16, longueur u16) | taille u32 | zlib(coefficients)
//   coefficients : ceil(images / T) x T x 16 entiers en zigzag, octet < 255, sinon 255 + u16.
// Le serveur ne recalcule pas les barres : il vérifie toute la structure (tailles, plages, zlib, nombre exact de
// coefficients) et la garde telle quelle.
import express from 'express';
import zlib from 'node:zlib';
import { apiError, asyncRoute, createRateLimiter, sendError } from './common.mjs';
import { requireUser } from './auth.mjs';

export const BARRES_LIMITS = {
  maxBytes: 40_000,             // un morceau (le PC vise ~25-35 Ko pour 4 min)
  minDurMs: 30_000,
  maxDurMs: 1_200_000,
  minCoverage: 0.5,             // part du morceau entendue (flux 'b')
  perUser: 2000,                // morceaux envoyés par un compte
  maxSongs: 5000,               // en tout
  maxTotalBytes: 150_000_000,   // en tout (~30 % de l'offre gratuite de Neon)
  durTolS: 2,
  putPer15Min: 60,
  getPer15Min: 600
};

const KEY_RE = /^[0-9a-f]{24}$/;
const STREAMS = { b: 25, d: 25, g: 50 };

const bad = () => apiError(400, 'bad_barres');

// bytea écrit sous sa forme texte hexadécimale (« \x0102… », décodée par PostgreSQL) : le pg-mem des tests abîme les
// paramètres Buffer et garde ce texte tel quel -> relu ici dans les deux cas (un contenu BRM ne commence jamais
// par « \x »).
const toDb = (buf) => '\\x' + buf.toString('hex');
export function fromDb(v) {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'latin1');
  return b.length >= 2 && b[0] === 0x5c && b[1] === 0x78 ? Buffer.from(b.toString('latin1', 2), 'hex') : b;
}

/** Contenu binaire → { durMs, listens, coverage } ; lève 400 bad_barres s'il est invalide. */
export function validateBarres(buf, durMs, limits = BARRES_LIMITS) {
  if (!Buffer.isBuffer(buf) || buf.length < 11 || buf.length > limits.maxBytes) throw bad();
  if (buf.toString('latin1', 0, 3) !== 'BRM' || buf[3] !== 1) throw bad();
  const dur = buf.readUInt32LE(4), listens = buf[8], ns = buf[10];
  if (dur !== durMs || dur < limits.minDurMs || dur > limits.maxDurMs || listens < 1 || ns < 2 || ns > 3) throw bad();
  let p = 11;
  const seen = new Set();
  let coverage = 0;
  for (let s = 0; s < ns; s++) {
    if (p + 13 > buf.length) throw bad();
    const name = String.fromCharCode(buf[p]), step = buf[p + 1], n = buf.readUInt16LE(p + 2), T = buf[p + 4];
    const q0 = buf.readUInt16LE(p + 5), nr = buf.readUInt16LE(p + 9);
    p += 11;
    if (!(name in STREAMS) || seen.has(name) || step !== STREAMS[name]) throw bad();
    if (n !== Math.floor(dur / step) || T < 1 || T > 128 || q0 < 1) throw bad();
    seen.add(name);
    if (p + 4 * nr + 4 > buf.length) throw bad();
    let end = 0, heard = 0;
    for (let r = 0; r < nr; r++) {
      const a = buf.readUInt16LE(p), l = buf.readUInt16LE(p + 2);
      p += 4;
      if (l < 1 || a < end || a + l > n) throw bad();       // plages dans l'ordre, sans chevauchement
      end = a + l;
      heard += l;
    }
    const size = buf.readUInt32LE(p);
    p += 4;
    if (size < 1 || p + size > buf.length) throw bad();
    const ncoef = Math.ceil(n / T) * T * 16;
    let raw;
    try {
      raw = zlib.inflateSync(buf.subarray(p, p + size), { maxOutputLength: 3 * ncoef + 1 });
    } catch {
      throw bad();
    }
    p += size;
    let j = 0, count = 0;
    while (j < raw.length) { j += raw[j] === 255 ? 3 : 1; count++; }     // octet, ou 255 + u16
    if (j !== raw.length || count !== ncoef) throw bad();
    if (name === 'b') coverage = heard / n;
  }
  if (p !== buf.length || !seen.has('b') || !seen.has('d')) throw bad();
  if (coverage < limits.minCoverage) throw bad();
  return { durMs: dur, listens, coverage };
}

function parseDur(q, limits) {
  const d = Number(q);
  if (!Number.isInteger(d) || d < limits.minDurMs || d > limits.maxDurMs) throw bad();
  return d;
}

/**
 * Routes /api/barres.
 * ctx = { db, jwtSecret, onClose, barresLimits? }
 */
export function createBarresRouter(ctx) {
  const { db } = ctx;
  const limits = { ...BARRES_LIMITS, ...(ctx.barresLimits || {}) };
  const router = express.Router();
  const auth = requireUser(ctx);
  const putLimiter = createRateLimiter({ max: limits.putPer15Min, windowMs: 15 * 60 * 1000 });
  const getLimiter = createRateLimiter({ max: limits.getPer15Min, windowMs: 15 * 60 * 1000 });
  ctx.onClose?.(() => { putLimiter.stop(); getLimiter.stop(); });
  const perUser = (limiter) => (req, res, next) => {
    if (limiter.hit(req.user.id)) return next();
    sendError(res, 429, 'too_many_requests');
  };
  const body = express.raw({ type: 'application/octet-stream', limit: limits.maxBytes });

  router.put('/barres/:key', auth, perUser(putLimiter), body, asyncRoute(async (req, res) => {
    const key = String(req.params.key || '');
    if (!KEY_RE.test(key)) throw bad();
    const durMs = parseDur(req.query.dur, limits);
    if (!Buffer.isBuffer(req.body)) throw bad();               // mauvais type de contenu
    const v = validateBarres(req.body, durMs, limits);
    const uid = req.user.id;
    const durS = Math.round(durMs / 1000);
    const { rows: old } = await db.query(
      'select dur_s, listens, uploader from song_bars where song_key = $1 and dur_s between $2 and $3',
      [key, durS - limits.durTolS, durS + limits.durTolS]
    );
    // déjà connu : remplacé par le même compte, ou par un envoi qui compte au moins autant d'écoutes
    if (old.some((o) => o.uploader !== uid && o.listens > v.listens)) {
      return res.json({ ok: true, stored: false });
    }
    for (const o of old) {
      await db.query('delete from song_bars where song_key = $1 and dur_s = $2', [key, o.dur_s]);
    }
    await db.query(
      `insert into song_bars (song_key, dur_s, data, size, listens, coverage, uploader, updated_at, used_at)
       values ($1, $2, $3, $4, $5, $6, $7, now(), now())`,
      [key, durS, toDb(req.body), req.body.length, v.listens, Math.round(v.coverage * 1000), uid]
    );
    await enforceCaps(db, uid, limits);
    res.json({ ok: true, stored: true });
  }));

  router.get('/barres/:key', auth, perUser(getLimiter), asyncRoute(async (req, res) => {
    const key = String(req.params.key || '');
    if (!KEY_RE.test(key)) throw bad();
    const durS = Math.round(parseDur(req.query.dur, limits) / 1000);
    const { rows } = await db.query(
      `select dur_s, data, listens, used_at from song_bars where song_key = $1 and dur_s between $2 and $3`,
      [key, durS - limits.durTolS, durS + limits.durTolS]
    );
    if (!rows.length) return sendError(res, 404, 'not_found');
    rows.sort((a, b) => Math.abs(a.dur_s - durS) - Math.abs(b.dur_s - durS));
    const r = rows[0];
    // « utilisé » : repousse son effacement (au plus une écriture par heure et par morceau)
    if (!r.used_at || Date.now() - new Date(r.used_at).getTime() > 3600_000) {
      await db.query('update song_bars set used_at = now() where song_key = $1 and dur_s = $2', [key, r.dur_s]);
    }
    res.set('Cache-Control', 'no-store').type('application/octet-stream').send(fromDb(r.data));
  }));

  return router;
}

/** Plafonds : morceaux du compte (les plus anciens envois effacés), puis nombre et volume total (les moins récemment
 *  utilisés effacés). */
export async function enforceCaps(db, uid, limits = BARRES_LIMITS) {
  const { rows: [{ n }] } = await db.query('select count(*)::int as n from song_bars where uploader = $1', [uid]);
  if (n > limits.perUser) {
    const { rows } = await db.query(
      'select song_key, dur_s from song_bars where uploader = $1 order by updated_at asc limit $2', [uid, n - limits.perUser]
    );
    for (const r of rows) await db.query('delete from song_bars where song_key = $1 and dur_s = $2', [r.song_key, r.dur_s]);
  }
  for (let guard = 0; guard < 50; guard++) {
    const { rows: [t] } = await db.query('select count(*)::int as n, coalesce(sum(size), 0)::bigint as bytes from song_bars');
    const over = Math.max(t.n - limits.maxSongs, 0);
    const bytes = Number(t.bytes);
    if (!over && bytes <= limits.maxTotalBytes) return;
    const k = Math.max(over, bytes > limits.maxTotalBytes ? Math.ceil((bytes - limits.maxTotalBytes) / 20_000) : 0, 1);
    const { rows } = await db.query('select song_key, dur_s from song_bars order by used_at asc limit $1', [Math.min(k, 500)]);
    if (!rows.length) return;
    for (const r of rows) await db.query('delete from song_bars where song_key = $1 and dur_s = $2', [r.song_key, r.dur_s]);
  }
}
