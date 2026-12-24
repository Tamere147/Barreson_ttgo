// Outils de test : serveur complet sur un port libre avec une base Postgres en mémoire (pg-mem).
import crypto from 'node:crypto';
import { newDb, DataType } from 'pg-mem';
import WebSocket from 'ws';
import { createApp } from '../app.mjs';
import { initSchema } from '../db.mjs';

export const JWT_SECRET = 'secret-de-test-0123456789abcdef0123456789abcdef';
export const GOOGLE_CLIENT_ID = 'client-test.apps.googleusercontent.com';

const quiet = { log() {}, warn() {}, error() {} };

/** Base pg-mem avec le schéma de production. */
export async function memoryDb() {
  const mem = newDb();
  mem.public.registerFunction({
    name: 'gen_random_uuid', returns: DataType.uuid, implementation: () => crypto.randomUUID(), impure: true
  });
  const { Pool } = mem.adapters.createPg();
  const db = new Pool();
  await initSchema(db);
  return db;
}

/** Faux expéditeur d'e-mails : garde les codes envoyés. */
export function fakeMailer() {
  const sent = [];
  return { sent, async sendResetCode(to, code) { sent.push({ to, code }); } };
}

/** Démarre un serveur de test. options : { withDb, mailer, fetchImpl, googleClientId, rateLimitMax, calageLimits, lectureLimits, lectureNow } */
export async function startServer(options = {}) {
  const { withDb = true, mailer = fakeMailer(), fetchImpl, googleClientId = GOOGLE_CLIENT_ID, rateLimitMax, calageLimits, lectureLimits, lectureNow } = options;
  const db = withDb ? await memoryDb() : null;
  const inst = createApp({
    db,
    jwtSecret: withDb ? JWT_SECRET : null,
    mailer,
    fetchImpl,
    googleClientId,
    rateLimitMax,
    calageLimits,
    lectureLimits,
    lectureNow,
    log: quiet
  });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;
  const sockets = new Set();

  return {
    db,
    mailer,
    base,
    wsBase: `ws://127.0.0.1:${port}`,
    inst,
    /** Requête JSON : renvoie { status, body }. */
    async api(method, path, { body, token } = {}) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      return { status: res.status, body: json };
    },
    /**
     * Ouvre un WebSocket et attend l'issue : { ws, code } où code = null si la connexion reste ouverte,
     * sinon le code de fermeture envoyé par le serveur (4001, 4003…).
     */
    connect(path, headers) {
      return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        sockets.add(ws);
        ws.received = [];                      // paquets binaires reçus depuis l'ouverture (tableaux d'octets)
        ws.on('message', (d, isBinary) => { if (isBinary) ws.received.push([...Buffer.from(d)]); });
        let done = false;
        const finish = (code) => { if (!done) { done = true; resolve({ ws, code }); } };
        ws.on('open', () => setTimeout(() => finish(null), 150));
        ws.on('close', (code) => finish(code));
        ws.on('error', () => finish(-1));
      });
    },
    async close() {
      for (const ws of sockets) { try { ws.terminate(); } catch {} }
      await inst.close();
    }
  };
}

/** Attend le prochain message d'un WebSocket. */
export function nextMessage(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('aucun message reçu')), timeoutMs);
    ws.once('message', (data, isBinary) => { clearTimeout(t); resolve({ data, isBinary }); });
  });
}

/** Attend la fermeture d'un WebSocket et renvoie son code. */
export function waitClose(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(null);
    const t = setTimeout(() => reject(new Error('pas fermé')), timeoutMs);
    ws.once('close', (code) => { clearTimeout(t); resolve(code); });
  });
}

/** Code d'écran et clé aléatoires (comme le firmware). */
export function newScreen() {
  return { code: crypto.randomBytes(6).toString('hex'), key: crypto.randomBytes(16).toString('hex') };
}

let counter = 0;
/** Crée un compte et renvoie { token, user, email, password }. */
export async function signup(srv, prefix = 'user') {
  const email = `${prefix}${++counter}@exemple.fr`;
  const password = 'motdepasse-solide';
  const r = await srv.api('POST', '/api/auth/signup', { body: { email, password } });
  if (r.status !== 201) throw new Error('signup ' + r.status + ' ' + JSON.stringify(r.body));
  return { ...r.body, email, password };
}
