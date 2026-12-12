// Morceau en lecture sur le PC, montré par le téléphone du même compte (« En lecture sur ton PC »).
//   PUT /api/lecture  (PC) : { v: 1, playing: true, title, artist, album?, app?, dur, pos, cover? } à chaque
//                      changement et toutes les ~15 s tant que ça joue ; { v: 1, playing: false } à la pause,
//                      à l'arrêt ou à la fermeture de l'appli PC.
//   GET /api/lecture  (téléphone, toutes les ~5 s quand l'appli est ouverte) : { playing: false } ou le morceau,
//                      position extrapolée à maintenant. ?cover=<coverId> : pochette omise si le téléphone l'a déjà.
// En mémoire seulement (rien en base) : sans nouvelles du PC depuis 45 s, le morceau n'est plus « en lecture ».
// Rien d'autre que le morceau : titre, artiste, album, nom de l'appli, durée, position, petite pochette JPEG.
import crypto from 'node:crypto';
import express from 'express';
import { apiError, createRateLimiter, sendError } from './common.mjs';
import { requireUser } from './auth.mjs';

export const LECTURE_LIMITS = {
  ttlMs: 45_000,           // sans nouvelles du PC : plus en lecture
  endGraceMs: 5_000,       // position extrapolée au-delà de la durée + 5 s : morceau fini
  maxText: 200,            // titre, artiste, album (caractères)
  maxApp: 40,
  maxCoverB64: 11_000,     // pochette JPEG en base64 (~8 Ko) ; le corps JSON entier est limité à 16 Ko
  maxDurMs: 36_000_000,    // 10 h
  maxUsers: 20_000,        // comptes gardés en mémoire (les plus anciens oubliés au-delà)
  putPer15Min: 300,        // ~60 en lecture continue (1 toutes les 15 s) + changements de morceau, pauses
  getPer15Min: 600         // ~180 par téléphone (1 toutes les 5 s)
};

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** Texte nettoyé (contrôles retirés, espaces aux bords) ; null s'il n'est pas une chaîne ou dépasse [max]. */
function cleanText(v, max, { required = false } = {}) {
  if (v === undefined || v === null) return required ? null : '';
  if (typeof v !== 'string' || v.length > max * 2) return null;
  const s = v.replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > max || (required && !s)) return null;
  return s;
}

/**
 * Corps d'un PUT → { playing: false } ou { playing: true, title, artist, album, app, dur, pos, cover } ;
 * cover : undefined = inchangée (même morceau), null = aucune, sinon base64 d'un JPEG.
 * Lève 400 bad_lecture s'il est invalide.
 */
export function validateLecture(body, limits = LECTURE_LIMITS) {
  const bad = () => apiError(400, 'bad_lecture');
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== 1) throw bad();
  if (body.playing === false) return { playing: false };
  if (body.playing !== true) throw bad();
  const title = cleanText(body.title, limits.maxText, { required: true });
  const artist = cleanText(body.artist, limits.maxText);
  const album = cleanText(body.album, limits.maxText);
  const app = cleanText(body.app, limits.maxApp);
  if (title === null || artist === null || album === null || app === null) throw bad();
  const { dur, pos } = body;
  if (!isInt(dur, 0, limits.maxDurMs) || !isInt(pos, 0, limits.maxDurMs)) throw bad();
  if (dur > 0 && pos > dur + limits.endGraceMs) throw bad();
  let cover;
  if (body.cover === null) cover = null;
  else if (body.cover !== undefined) {
    const c = body.cover;
    if (typeof c !== 'string' || c.length < 16 || c.length > limits.maxCoverB64 || c.length % 4 !== 0 || !B64_RE.test(c)) {
      throw bad();
    }
    const head = Buffer.from(c.slice(0, 8), 'base64');
    if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) throw bad();   // JPEG seulement
    cover = c;
  }
  return { playing: true, title, artist, album, app, dur, pos, cover };
}

/**
 * Lectures en cours, par compte (en mémoire). now() : horloge en ms (tests).
 */
export function createLectureStore(limits = LECTURE_LIMITS, now = () => Date.now()) {
  const byUser = new Map();   // id -> { title, artist, album, app, dur, pos, at, cover, coverId }; ordre = dernier envoi
  const sweep = () => {
    const t = now();
    for (const [k, v] of byUser) if (t - v.at > limits.ttlMs) byUser.delete(k);
  };
  const timer = setInterval(sweep, 60_000);
  timer.unref?.();

  return {
    put(uid, l) {
      const prev = byUser.get(uid);
      byUser.delete(uid);
      if (!l.playing) return;
      let cover = l.cover;
      if (cover === undefined) {
        cover = prev && prev.title === l.title && prev.artist === l.artist ? prev.cover : null;
      }
      const coverId = cover ? crypto.createHash('sha1').update(cover).digest('hex').slice(0, 16) : null;
      byUser.set(uid, {
        title: l.title, artist: l.artist, album: l.album, app: l.app, dur: l.dur, pos: l.pos, at: now(), cover, coverId
      });
      if (byUser.size > limits.maxUsers) {
        sweep();
        while (byUser.size > limits.maxUsers) byUser.delete(byUser.keys().next().value);
      }
    },
    /** Vue du téléphone ; [haveCover] : coverId qu'il a déjà (pochette alors omise). */
    get(uid, haveCover) {
      const e = byUser.get(uid);
      if (!e) return { playing: false };
      const age = now() - e.at;
      let pos = e.pos + Math.max(0, age);
      if (age > limits.ttlMs || (e.dur > 0 && pos > e.dur + limits.endGraceMs)) {
        byUser.delete(uid);
        return { playing: false };
      }
      if (e.dur > 0) pos = Math.min(pos, e.dur);
      const out = {
        playing: true, title: e.title, artist: e.artist, album: e.album, app: e.app,
        dur: e.dur, pos, age, coverId: e.coverId
      };
      if (e.cover && haveCover !== e.coverId) out.cover = e.cover;
      return out;
    },
    forget(uid) { byUser.delete(uid); },
    size() { return byUser.size; },
    stop() { clearInterval(timer); byUser.clear(); }
  };
}

/**
 * Routes /api/lecture.
 * ctx = { db, jwtSecret, onClose, lectureLimits?, lectureNow? }
 */
export function createLectureRouter(ctx) {
  const limits = { ...LECTURE_LIMITS, ...(ctx.lectureLimits || {}) };
  const store = createLectureStore(limits, ctx.lectureNow || (() => Date.now()));
  const router = express.Router();
  const auth = requireUser(ctx);
  const putLimiter = createRateLimiter({ max: limits.putPer15Min, windowMs: 15 * 60 * 1000 });
  const getLimiter = createRateLimiter({ max: limits.getPer15Min, windowMs: 15 * 60 * 1000 });
  ctx.onClose?.(() => { putLimiter.stop(); getLimiter.stop(); store.stop(); });
  ctx.lecture = store;

  const perUser = (limiter) => (req, res, next) => {
    if (limiter.hit(req.user.id)) return next();
    sendError(res, 429, 'too_many_requests');
  };

  router.put('/lecture', auth, perUser(putLimiter), (req, res) => {
    store.put(req.user.id, validateLecture(req.body, limits));
    res.json({ ok: true });
  });

  router.get('/lecture', auth, perUser(getLimiter), (req, res) => {
    const have = typeof req.query.cover === 'string' ? req.query.cover : '';
    res.set('Cache-Control', 'no-store').json(store.get(req.user.id, have));
  });

  return router;
}
