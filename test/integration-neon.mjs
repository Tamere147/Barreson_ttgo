// Test d'intégration contre une vraie base Postgres (Neon), dans un schéma jetable.
// Usage : TEST_DATABASE_URL=… npm run test:integration
// Crée un schéma test_<aléatoire>, déroule signup → login → claim → relais, puis supprime le schéma
// (même en cas d'échec). Le schéma public n'est jamais touché. La chaîne de connexion n'est jamais affichée.
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import WebSocket from 'ws';
import { createApp } from '../app.mjs';
import { initSchema } from '../db.mjs';

const raw = process.env.TEST_DATABASE_URL;
if (!raw) {
  console.log('TEST_DATABASE_URL absent : test d’intégration ignoré.');
  process.exit(0);
}

// Connexion directe (pas le « pooler » Neon, qui ne garde pas le search_path) et TLS vérifié
const url = new URL(raw.trim());
url.hostname = url.hostname.replace('-pooler', '');
url.searchParams.set('sslmode', 'verify-full');
const connectionString = url.toString();
const secretParts = [raw.trim(), connectionString, decodeURIComponent(url.password)].filter(Boolean);
const redact = (text) => secretParts.reduce((t, s) => t.split(s).join('<masqué>'), String(text));

const schema = 'test_' + crypto.randomBytes(6).toString('hex');
const quiet = { log() {}, warn() {}, error() {} };
const step = (msg) => console.log('  ✔ ' + msg);

const admin = new pg.Pool({ connectionString, max: 1 });
admin.on('error', () => {});
let pool = null;
let inst = null;
const sockets = [];
let failed = false;

function connect(port, path, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    sockets.push(ws);
    let done = false;
    const finish = (code) => { if (!done) { done = true; resolve({ ws, code }); } };
    ws.on('open', () => setTimeout(() => finish(null), 300));
    ws.on('close', (code) => finish(code));
    ws.on('error', () => finish(-1));
  });
}

try {
  await admin.query(`create schema ${schema}`);
  console.log(`Schéma ${schema} créé`);

  pool = new pg.Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  pool.on('error', () => {});
  const { rows: [sp] } = await pool.query('show search_path');
  assert.equal(sp.search_path, schema);
  await initSchema(pool);
  const { rows: tables } = await pool.query(
    'select table_name from information_schema.tables where table_schema = $1 order by 1', [schema]
  );
  assert.deepEqual(tables.map((t) => t.table_name), ['devices', 'reset_codes', 'users']);
  await initSchema(pool); // deuxième passage : migration idempotente
  step('tables créées dans le schéma de test');

  inst = createApp({ db: pool, jwtSecret: crypto.randomBytes(32).toString('hex'), log: quiet });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const port = inst.server.address().port;
  const api = async (method, path, { body, token } = {}) => {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const email = `integration-${crypto.randomBytes(4).toString('hex')}@exemple.fr`;
  let r = await api('POST', '/api/auth/signup', { body: { email, password: 'mot-de-passe-test' } });
  assert.equal(r.status, 201);
  step('signup');
  r = await api('POST', '/api/auth/login', { body: { email, password: 'mot-de-passe-test' } });
  assert.equal(r.status, 200);
  const token = r.body.token;
  r = await api('POST', '/api/auth/login', { body: { email, password: 'mauvais' } });
  assert.equal(r.status, 401);
  r = await api('GET', '/api/me', { token });
  assert.equal(r.body.user.email, email);
  step('login + me');

  const code = crypto.randomBytes(6).toString('hex');
  const key = crypto.randomBytes(16).toString('hex');
  const screen = await connect(port, `/ws/ttgo?deviceId=${code}&key=${key}&v=9.9.9`);
  assert.equal(screen.code, null);
  r = await api('POST', '/api/devices/claim', { token, body: { code, key: 'f'.repeat(32) } });
  assert.equal(r.status, 403);
  r = await api('POST', '/api/devices/claim', { token, body: { code, key, name: 'Intégration' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.device.online, true);
  assert.equal(r.body.device.version, '9.9.9');
  step('écran simulé connecté puis associé (claim)');

  const anon = await connect(port, `/ws/phone?deviceId=${code}`);
  assert.equal(anon.code, 4001);
  const other = await connect(port, `/ws/ttgo?deviceId=${code}&key=${'b'.repeat(32)}`);
  assert.equal(other.code, 4003);
  const phone = await connect(port, `/ws/phone?deviceId=${code}&token=${token}`);
  assert.equal(phone.code, null);
  const packet = Buffer.alloc(33, 7);
  packet[0] = 0x47;
  const got = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('aucun paquet reçu')), 3000);
    screen.ws.once('message', (d) => { clearTimeout(t); resolve(Buffer.from(d)); });
  });
  phone.ws.send(packet);
  assert.deepEqual(await got, packet);
  step('relais : téléphone sans jeton refusé (4001), autre clé refusée (4003), paquet G relayé');

  r = await api('POST', '/api/auth/logout-all', { token });
  assert.equal(r.status, 204);
  assert.equal((await api('GET', '/api/me', { token })).status, 401);
  r = await api('POST', '/api/auth/login', { body: { email, password: 'mot-de-passe-test' } });
  const token2 = r.body.token;
  assert.equal((await api('GET', '/api/me', { token: token2 })).status, 200);
  step('logout-all : ancien jeton révoqué (token_version), nouveau jeton OK');

  r = await api('DELETE', '/api/me', { token: token2 });
  assert.equal(r.status, 204);
  const { rows: [dev] } = await pool.query('select owner_id from devices where id = $1', [code]);
  assert.equal(dev.owner_id, null);
  step('suppression du compte (écran délié)');
  console.log('Intégration Neon : OK');
} catch (err) {
  failed = true;
  console.error('Intégration Neon : ÉCHEC —', redact(err && err.message));
} finally {
  for (const ws of sockets) { try { ws.terminate(); } catch {} }
  try { await inst?.close(); } catch {}
  try { await pool?.end(); } catch {}
  try {
    await admin.query(`drop schema if exists ${schema} cascade`);
    const { rowCount } = await admin.query('select 1 from information_schema.schemata where schema_name = $1', [schema]);
    console.log(rowCount === 0 ? `Schéma ${schema} supprimé` : `⚠️ Schéma ${schema} toujours présent !`);
  } catch (err) {
    failed = true;
    console.error(`⚠️ Suppression du schéma ${schema} impossible —`, redact(err.message));
  }
  await admin.end().catch(() => {});
}
process.exit(failed ? 1 : 0);
