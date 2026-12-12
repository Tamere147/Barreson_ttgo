// Assemble le serveur HTTP : OTA, diagnostic du relais, API /api, relais WebSocket.
// Utilisé par server.mjs (production) et par les tests (base en mémoire).
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { ApiError, sendError, createRateLimiter, MESSAGES } from './common.mjs';
import { verifyJwt } from './security.mjs';
import { createOtaRouter } from './ota.mjs';
import { createRelay } from './relay.mjs';
import { createAuthRouter } from './auth.mjs';
import { createDeviceStore, createDevicesRouter } from './devices.mjs';
import { createCalageRouter } from './calage.mjs';
import { createLectureRouter } from './lecture.mjs';
import { createBarresRouter } from './barres.mjs';   // [barres-mémoire]

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * options :
 *  db           — objet { query(text, params) } (pg.Pool) ou null
 *  jwtSecret    — secret des jetons ; sans db ET jwtSecret, l'API est coupée (503) et le relais est en mode transition
 *  googleClientId, mailer, fetchImpl, firmwareDir, trustProxy, rateLimitMax (essais / 15 min / IP), log,
 *  calageLimits (tests : limites de calage.mjs), lectureLimits / lectureNow (tests : limites et horloge de lecture.mjs),
 *  barresLimits (tests : limites de barres.mjs)
 */
export function createApp(options = {}) {
  const {
    db = null,
    jwtSecret = null,
    googleClientId = null,
    mailer = null,
    fetchImpl = globalThis.fetch,
    firmwareDir = path.join(__dirname, 'firmware'),
    trustProxy = 1,
    rateLimitMax = 10,
    calageLimits = null,
    lectureLimits = null,
    lectureNow = null,
    barresLimits = null,   // [barres-mémoire]
    log = console
  } = options;

  const apiEnabled = !!(db && jwtSecret);
  const closers = [];
  let lecture = null;
  const store = apiEnabled ? createDeviceStore(db) : null;
  const relay = createRelay({
    store,
    verifyToken: (t) => (jwtSecret ? verifyJwt(t, jwtSecret) : null),
    log
  });

  const app = express();
  app.disable('x-powered-by');
  // Koyeb est devant nous : l'IP du client est la dernière ajoutée à X-Forwarded-For
  app.set('trust proxy', trustProxy);

  app.get('/', (req, res) => {
    res.type('text/plain; charset=utf-8').send('Barreson : serveur prêt (relais + OTA).');
  });

  app.use(createOtaRouter(firmwareDir));
  app.get('/relay/status', relay.statusHandler);

  if (apiEnabled) {
    // 10 essais / 15 min / IP sur les routes sensibles
    const limiter = createRateLimiter({ max: rateLimitMax, windowMs: 15 * 60 * 1000 });
    closers.push(() => limiter.stop());
    const ctx = {
      db, jwtSecret, googleClientId, mailer, fetchImpl, log, limiter, relay, calageLimits, lectureLimits, lectureNow,
      barresLimits,
      onClose: (fn) => closers.push(fn)
    };
    const api = express.Router();
    api.use(express.json({ limit: '16kb' }));
    api.use(createAuthRouter(ctx));
    api.use(createDevicesRouter(ctx));
    api.use(createCalageRouter(ctx));
    api.use(createLectureRouter(ctx));
    lecture = ctx.lecture;
    api.use(createBarresRouter(ctx));   // [barres-mémoire] corps binaire (son propre analyseur, 40 Ko)
    app.use('/api', api);
  } else {
    app.use('/api', (req, res) => sendError(res, 503, 'api_disabled'));
  }

  app.use('/api', (req, res) => sendError(res, 404, 'not_found'));

  // Gestion des erreurs : jamais de détail interne côté client
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) { res.end(); return; }
    const isApi = req.path.startsWith('/api');
    if (err instanceof ApiError) {
      return sendError(res, err.status, err.code, err.userMessage); // ApiError
    }
    if (err.type === 'entity.parse.failed') return sendError(res, 400, 'bad_json');
    if (err.type === 'entity.too.large') return sendError(res, 413, 'too_large');
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log.error(`💥 Erreur ${req.method} ${req.path} : ${err.code || ''} ${err.message}`);
    if (isApi) {
      if (status >= 500) return sendError(res, 500, 'server_error');
      return sendError(res, status, 'bad_request', MESSAGES.bad_request);
    }
    res.status(status).type('text/plain; charset=utf-8').send(status === 404 ? 'Introuvable' : 'Erreur serveur');
  });

  const server = http.createServer(app);
  relay.attach(server);

  return {
    app,
    server,
    relay,
    apiEnabled,
    /** Lectures en cours sur les PC (lecture.mjs), null sans API. */
    lecture,
    /** Arrête proprement (tests / SIGTERM). */
    async close() {
      relay.close();
      for (const fn of closers) fn();
      await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
    }
  };
}
