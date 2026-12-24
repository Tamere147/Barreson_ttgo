// Comptes : inscription, connexion (e-mail ou Google), mot de passe oublié, profil.
import crypto from 'node:crypto';
import express from 'express';
import {
  apiError, asyncRoute, limitByIp, createRateLimiter, normalizeEmail, isStrongEnough, iso
} from './common.mjs';
import {
  hashPassword, verifyPassword, issueUserToken, verifyJwt, tokenVersionMatches, sha256Hex, safeEqual
} from './security.mjs';
import { isUniqueViolation } from './db.mjs';
import { verifyGoogleIdToken } from './google.mjs';

const RESET_TTL_MS = 15 * 60 * 1000; // code valable 15 min
const RESET_MAX_ATTEMPTS = 5;

/** Forme publique d'un utilisateur. */
export function publicUser(row) {
  return {
    id: row.id,
    email: row.email ?? null,
    hasPassword: !!row.password_hash,
    hasGoogle: !!row.google_sub,
    createdAt: iso(row.created_at)
  };
}

/** Middleware : exige un jeton valide et un compte existant → req.user. */
export function requireUser(ctx) {
  return asyncRoute(async (req, res, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const payload = m ? verifyJwt(m[1].trim(), ctx.jwtSecret) : null;
    if (!payload) throw apiError(401, 'unauthorized');
    const { rows } = await ctx.db.query('select * from users where id = $1', [payload.sub]);
    // compte supprimé ou jetons révoqués (reset, logout-all)
    if (!rows[0] || !tokenVersionMatches(payload, rows[0])) throw apiError(401, 'unauthorized');
    req.user = rows[0];
    next();
  });
}

/**
 * Routes /api/auth/* et /api/me.
 * ctx = { db, jwtSecret, googleClientId, mailer, fetchImpl, log, limiter }
 */
export function createAuthRouter(ctx) {
  const { db, jwtSecret, log } = ctx;
  const router = express.Router();
  const limit = (name) => limitByIp(ctx.limiter, name);
  // anti-« bombardement » d'e-mails : 3 codes par adresse et par heure (silencieux)
  const forgotPerEmail = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });
  ctx.onClose?.(() => forgotPerEmail.stop());

  const session = (user) => ({ token: issueUserToken(user.id, user.token_version, jwtSecret), user: publicUser(user) });

  // Inscription e-mail + mot de passe
  router.post('/auth/signup', limit('signup'), asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!email) throw apiError(400, 'invalid_email');
    if (!isStrongEnough(req.body?.password)) throw apiError(400, 'weak_password');
    const hash = await hashPassword(req.body.password);
    try {
      const { rows } = await db.query(
        'insert into users (id, email, password_hash) values ($1, $2, $3) returning *',
        [crypto.randomUUID(), email, hash]
      );
      res.status(201).json(session(rows[0]));
    } catch (err) {
      if (isUniqueViolation(err)) throw apiError(409, 'email_taken');
      throw err;
    }
  }));

  // Connexion e-mail + mot de passe
  router.post('/auth/login', limit('login'), asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    let user = null;
    if (email && password.length <= 200) {
      ({ rows: [user] } = await db.query('select * from users where email = $1', [email]));
    }
    // vérification même si le compte n'existe pas (temps de réponse constant)
    const ok = await verifyPassword(password, user?.password_hash);
    if (!user || !ok) throw apiError(401, 'bad_credentials');
    res.json(session(user));
  }));

  // Connexion Google (ID token obtenu par Credential Manager côté appli)
  router.post('/auth/google', limit('google'), asyncRoute(async (req, res) => {
    if (!ctx.googleClientId) throw apiError(503, 'google_disabled');
    let claims = null;
    try {
      claims = await verifyGoogleIdToken(req.body?.idToken, ctx.googleClientId, ctx.fetchImpl);
    } catch (err) {
      log.warn(`⚠️ Google tokeninfo injoignable (${err.name})`);
    }
    if (!claims) throw apiError(401, 'bad_google_token');

    // 1) compte déjà lié à ce compte Google
    let { rows: [user] } = await db.query('select * from users where google_sub = $1', [claims.sub]);
    if (user) return res.json({ ...session(user), created: false });

    // 2) compte existant avec le même e-mail (vérifié par Google) → on le lie
    if (claims.email) {
      ({ rows: [user] } = await db.query('select * from users where email = $1', [claims.email]));
      if (user) {
        if (user.google_sub) throw apiError(401, 'bad_google_token'); // déjà lié à un autre compte Google
        ({ rows: [user] } = await db.query(
          'update users set google_sub = $1 where id = $2 returning *', [claims.sub, user.id]
        ));
        return res.json({ ...session(user), created: false });
      }
    }

    // 3) nouveau compte
    try {
      ({ rows: [user] } = await db.query(
        'insert into users (id, email, google_sub) values ($1, $2, $3) returning *',
        [crypto.randomUUID(), claims.email, claims.sub]
      ));
    } catch (err) {
      if (isUniqueViolation(err)) throw apiError(409, 'email_taken');
      throw err;
    }
    res.json({ ...session(user), created: true });
  }));

  // Mot de passe oublié : envoie un code à 6 chiffres (réponse identique que le compte existe ou non)
  router.post('/auth/forgot', limit('forgot'), asyncRoute(async (req, res) => {
    if (!ctx.mailer) throw apiError(503, 'mail_disabled');
    const email = normalizeEmail(req.body?.email);
    if (!email) throw apiError(400, 'invalid_email');
    const { rows: [user] } = await db.query('select id from users where email = $1', [email]);
    if (user && forgotPerEmail.hit(email)) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      await db.query(
        `insert into reset_codes (user_id, code_hash, expires_at, attempts) values ($1, $2, $3, 0)
         on conflict (user_id) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
        [user.id, sha256Hex(code), new Date(Date.now() + RESET_TTL_MS)]
      );
      // envoi en arrière-plan : le temps de réponse ne dépend pas de l'existence du compte
      Promise.resolve()
        .then(() => ctx.mailer.sendResetCode(email, code))
        .catch((err) => log.warn(`⚠️ Envoi du code impossible (${err.message})`));
    }
    res.status(204).end();
  }));

  // Nouveau mot de passe avec le code reçu par e-mail
  router.post('/auth/reset', limit('reset'), asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\s/g, '') : String(req.body?.code ?? '');
    if (!isStrongEnough(req.body?.password)) throw apiError(400, 'weak_password');
    if (!email || !/^\d{6}$/.test(code)) throw apiError(400, 'bad_code');

    const { rows: [user] } = await db.query('select * from users where email = $1', [email]);
    if (!user) throw apiError(400, 'bad_code');
    const { rows: [rc] } = await db.query('select * from reset_codes where user_id = $1', [user.id]);
    if (!rc) throw apiError(400, 'bad_code');
    if (new Date(rc.expires_at).getTime() <= Date.now()) {
      await db.query('delete from reset_codes where user_id = $1', [user.id]);
      throw apiError(400, 'code_expired');
    }
    if (rc.attempts >= RESET_MAX_ATTEMPTS) {
      await db.query('delete from reset_codes where user_id = $1', [user.id]);
      throw apiError(400, 'bad_code');
    }
    if (!safeEqual(sha256Hex(code), rc.code_hash)) {
      const { rows: [u] } = await db.query(
        'update reset_codes set attempts = attempts + 1 where user_id = $1 returning attempts', [user.id]
      );
      if (u && u.attempts >= RESET_MAX_ATTEMPTS) {
        await db.query('delete from reset_codes where user_id = $1', [user.id]);
      }
      throw apiError(400, 'bad_code');
    }
    // code bon : à usage unique
    const del = await db.query('delete from reset_codes where user_id = $1 and code_hash = $2', [user.id, rc.code_hash]);
    if (del.rowCount === 0) throw apiError(400, 'bad_code');
    const hash = await hashPassword(req.body.password);
    // nouveau mot de passe : toutes les anciennes sessions sont révoquées
    const { rows: [updated] } = await db.query(
      'update users set password_hash = $1, token_version = token_version + 1 where id = $2 returning *', [hash, user.id]
    );
    ctx.relay?.onTokensRevoked(user.id);
    res.json(session(updated));
  }));

  const auth = requireUser(ctx);

  // Déconnecte tous les appareils : révoque tous les jetons du compte (y compris celui utilisé ici)
  router.post('/auth/logout-all', auth, asyncRoute(async (req, res) => {
    await db.query('update users set token_version = token_version + 1 where id = $1', [req.user.id]);
    ctx.relay?.onTokensRevoked(req.user.id);
    res.status(204).end();
  }));

  router.get('/me', auth, (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  // Suppression du compte : ses écrans redeviennent non liés
  router.delete('/me', auth, asyncRoute(async (req, res) => {
    const id = req.user.id;
    const { rows: freed } = await db.query(
      `update devices set owner_id = null, name = 'Mon écran', affichage = null where owner_id = $1 returning id`, [id]
    );
    await db.query('delete from reset_codes where user_id = $1', [id]);
    await db.query('delete from lyric_timings where user_id = $1', [id]);
    await db.query('delete from users where id = $1', [id]);
    ctx.lecture?.forget(id);                    // morceau en lecture sur le PC (en mémoire)
    for (const d of freed) ctx.relay?.pushConfig(d.id);   // ils remontrent leur QR
    res.status(204).end();
  }));

  return router;
}
