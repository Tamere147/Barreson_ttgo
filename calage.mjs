// Calage précis des paroles partagé entre le PC et le téléphone d'un même compte.
//   PUT /api/calage        (PC) : débuts corrigés des lignes (et des mots) d'un morceau calé sur son vrai son (Whisper)
//   GET /api/calage/:key   (téléphone) : les calages de ce morceau, les plus récents d'abord
// Clé du morceau et empreinte des lignes : calculées pareil sur le PC (partage.py) et le téléphone (PcTimings.kt).
// Petit et borné : 12 Ko par calage, 4 versions par morceau, 3000 morceaux par compte (les plus anciens effacés),
// limites d'appels par compte. Rien de personnel : seulement des instants en millisecondes.
import express from 'express';
import { apiError, asyncRoute, createRateLimiter, iso, sendError } from './common.mjs';
import { requireUser } from './auth.mjs';

export const CALAGE_LIMITS = {
  maxBytes: 12_000,      // données d'un calage (JSON)
  maxLines: 400,
  maxWords: 80,          // mots par ligne
  perSong: 4,            // versions gardées par morceau (empreinte des lignes, durée)
  perUser: 3000,         // morceaux gardés par compte
  putPer15Min: 120,
  getPer15Min: 600
};

const KEY_RE = /^[0-9a-f]{24}$/;
const FP_RE = /^[0-9a-f]{16}$/;

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** Corps d'un PUT → { key, fp, durS, data } ; lève 400 bad_calage s'il est invalide. */
export function validateCalage(body, limits = CALAGE_LIMITS) {
  const bad = () => apiError(400, 'bad_calage');
  if (!body || typeof body !== 'object' || body.v !== 1) throw bad();
  const { key, fp, dur, lines, words, measured } = body;
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw bad();
  if (typeof fp !== 'string' || !FP_RE.test(fp)) throw bad();
  if (!isInt(dur, 10_000, 1_800_000)) throw bad();
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > limits.maxLines) throw bad();
  let prev = -1;
  for (const t of lines) {
    if (!isInt(t, 0, dur + 60_000) || t < prev) throw bad();
    prev = t;
  }
  let w = null;
  if (words !== undefined && words !== null) {
    if (!Array.isArray(words) || words.length !== lines.length) throw bad();
    for (const ws of words) {
      if (ws === null) continue;
      if (!Array.isArray(ws) || ws.length > limits.maxWords) throw bad();
      let p = 0;
      for (const v of ws) {
        if (!isInt(v, 0, 60_000) || v < p) throw bad();
        p = v;
      }
    }
    w = words;
  }
  if (!isInt(measured, 0, lines.length)) throw bad();
  const data = JSON.stringify({ dur, lines, words: w, measured });
  if (data.length > limits.maxBytes) throw bad();
  return { key, fp, durS: Math.round(dur / 1000), data };
}

/**
 * Routes /api/calage.
 * ctx = { db, jwtSecret, onClose, calageLimits? }
 */
export function createCalageRouter(ctx) {
  const { db } = ctx;
  const limits = { ...CALAGE_LIMITS, ...(ctx.calageLimits || {}) };
  const router = express.Router();
  const auth = requireUser(ctx);
  const putLimiter = createRateLimiter({ max: limits.putPer15Min, windowMs: 15 * 60 * 1000 });
  const getLimiter = createRateLimiter({ max: limits.getPer15Min, windowMs: 15 * 60 * 1000 });
  ctx.onClose?.(() => { putLimiter.stop(); getLimiter.stop(); });

  const perUser = (limiter) => (req, res, next) => {
    if (limiter.hit(req.user.id)) return next();
    sendError(res, 429, 'too_many_requests');
  };

  router.put('/calage', auth, perUser(putLimiter), asyncRoute(async (req, res) => {
    const c = validateCalage(req.body, limits);
    const uid = req.user.id;
    await db.query(
      `insert into lyric_timings (user_id, song_key, fp, dur_s, data, updated_at) values ($1, $2, $3, $4, $5, now())
       on conflict (user_id, song_key, fp, dur_s) do update set data = excluded.data, updated_at = now()`,
      [uid, c.key, c.fp, c.durS, c.data]
    );
    // versions de ce morceau : les plus récentes seulement
    const { rows: versions } = await db.query(
      'select fp, dur_s from lyric_timings where user_id = $1 and song_key = $2 order by updated_at desc',
      [uid, c.key]
    );
    for (const v of versions.slice(limits.perSong)) {
      await db.query('delete from lyric_timings where user_id = $1 and song_key = $2 and fp = $3 and dur_s = $4',
        [uid, c.key, v.fp, v.dur_s]);
    }
    // morceaux du compte : au-delà de la limite, les plus anciens sont effacés
    const { rows: [{ n }] } = await db.query(
      'select count(*)::int as n from lyric_timings where user_id = $1', [uid]
    );
    if (n > limits.perUser) {
      const { rows: [cut] } = await db.query(
        'select updated_at from lyric_timings where user_id = $1 order by updated_at desc offset $2 limit 1',
        [uid, limits.perUser]
      );
      if (cut) await db.query('delete from lyric_timings where user_id = $1 and updated_at <= $2', [uid, cut.updated_at]);
    }
    res.json({ ok: true });
  }));

  router.get('/calage/:key', auth, perUser(getLimiter), asyncRoute(async (req, res) => {
    const key = String(req.params.key || '');
    if (!KEY_RE.test(key)) throw apiError(400, 'bad_calage');
    const { rows } = await db.query(
      `select fp, data, updated_at from lyric_timings where user_id = $1 and song_key = $2
       order by updated_at desc limit $3`,
      [req.user.id, key, limits.perSong]
    );
    const entries = [];
    for (const r of rows) {
      try {
        entries.push({ fp: r.fp, ...JSON.parse(r.data), updatedAt: iso(r.updated_at) });
      } catch {
        // donnée illisible : ignorée
      }
    }
    res.set('Cache-Control', 'no-store').json({ entries });
  }));

  return router;
}
