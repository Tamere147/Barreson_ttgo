// [barres-mémoire] Tests des barres de morceaux partagées (PUT / GET /api/barres/:key, barres.mjs).
// Les fichiers test/fixtures/*.brm sont produits par le vrai codeur du PC (pc/barreson_pc/barres_memoire.py).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { startServer, signup } from './helpers.mjs';
import { createApp } from '../app.mjs';
import { memoryDb, JWT_SECRET } from './helpers.mjs';
import { validateBarres, BARRES_LIMITS } from '../barres.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => fs.readFileSync(path.join(HERE, 'fixtures', n + '.brm'));
const B60 = fx('b60'), B90 = fx('b90'), HOLES = fx('trous60'), FEW = fx('peu60');
const KEY = 'c368b76e0ca398b356e9eecc';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {}, warn() {}, error() {} };

/** Requête binaire : { status, buf, json }. */
async function raw(srv, method, p, { token, body, type = 'application/octet-stream' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = type;
  const res = await fetch(srv.base + p, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binaire */ }
  return { status: res.status, buf, json, type: res.headers.get('content-type') };
}

/** Copie avec le nombre d'écoutes (octet 8) changé. */
function withListens(buf, n) { const b = Buffer.from(buf); b[8] = n; return b; }

/** Serveur de test avec des limites de barres à soi (helpers.startServer ne les transmet pas). */
async function startWithLimits(barresLimits) {
  const db = await memoryDb();
  const inst = createApp({ db, jwtSecret: JWT_SECRET, barresLimits, log: quiet });
  await new Promise((r) => inst.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${inst.server.address().port}`;
  const srv = {
    db, base,
    async api(method, p, { body, token } = {}) {
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      return { status: res.status, body: json };
    },
    close: () => inst.close()
  };
  return srv;
}

describe('validation du format (fichiers du codeur Python)', () => {
  test('fichiers valides acceptés', () => {
    assert.deepEqual(validateBarres(B60, 60_000), { durMs: 60_000, listens: 1, coverage: 1 });
    assert.equal(validateBarres(B90, 90_000).durMs, 90_000);
    assert.ok(Math.abs(validateBarres(HOLES, 60_000).coverage - 0.9) < 0.01);
  });

  test('fichiers abîmés refusés', () => {
    const bads = [];
    bads.push(Buffer.from(B60).fill(0x41, 0, 3));                       // mauvaise signature
    { const b = Buffer.from(B60); b[3] = 2; bads.push(b); }              // version inconnue
    { const b = Buffer.from(B60); b[8] = 0; bads.push(b); }              // 0 écoute
    bads.push(B60.subarray(0, B60.length - 1));                          // tronqué
    bads.push(Buffer.concat([B60, Buffer.from([0])]));                   // octet en trop
    { const b = Buffer.from(B60); b[11] = 'x'.charCodeAt(0); bads.push(b); }  // flux inconnu
    { const b = Buffer.from(B60); b[12] = 50; bads.push(b); }            // mauvais pas
    { const b = Buffer.from(B60); b.writeUInt16LE(b.readUInt16LE(13) + 1, 13); bads.push(b); }  // nb d'images faux
    { const b = Buffer.from(B60); b[15] = 0; bads.push(b); }             // bloc nul
    { // zlib abîmé (1er flux : données après en-tête 11 + 11 + 4 x plages + 4)
      const b = Buffer.from(B60); const nr = b.readUInt16LE(20); const at = 22 + 4 * nr + 4; b[at + 5] ^= 0xff; bads.push(b);
    }
    { // plages qui se chevauchent
      const b = Buffer.from(HOLES); assert.equal(b.readUInt16LE(20), 2);
      b.writeUInt16LE(b.readUInt16LE(22) + 1, 26); bads.push(b);
    }
    { // nombre de coefficients faux : zlib d'un octet de moins
      const b = Buffer.from(B60); const nr = b.readUInt16LE(20); const at = 22 + 4 * nr; const size = b.readUInt32LE(at);
      const inner = zlib.inflateSync(b.subarray(at + 4, at + 4 + size));
      const z = zlib.deflateSync(inner.subarray(0, inner.length - 1));
      const out = Buffer.alloc(4); out.writeUInt32LE(z.length);
      bads.push(Buffer.concat([b.subarray(0, at), out, z, b.subarray(at + 4 + size)]));
    }
    { // flux 'd' manquant : on ne garde que l'en-tête et le 1er flux
      const b = Buffer.from(B60); const nr = b.readUInt16LE(20); const at = 22 + 4 * nr; const size = b.readUInt32LE(at);
      const one = Buffer.from(b.subarray(0, at + 4 + size)); one[10] = 1; bads.push(one);
    }
    for (const [i, b] of bads.entries()) assert.throws(() => validateBarres(b, 60_000), /bad_barres/, `cas ${i}`);
    assert.throws(() => validateBarres(B60, 61_000), /bad_barres/, 'durée de l\'adresse différente');
    assert.throws(() => validateBarres(FEW, 60_000), /bad_barres/, 'moins de la moitié du morceau');
  });
});

describe('barres partagées (API)', () => {
  let srv, a, b;
  before(async () => {
    srv = await startServer();
    a = await signup(srv, 'barres');
    b = await signup(srv, 'barres');
  });
  after(async () => { await srv.close(); });

  test('PUT puis GET : mêmes octets, et un autre compte les reçoit aussi (partagées)', async () => {
    let r = await raw(srv, 'PUT', `/api/barres/${KEY}?dur=60000`, { token: a.token, body: B60 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, stored: true });
    for (const u of [a, b]) {
      r = await raw(srv, 'GET', `/api/barres/${KEY}?dur=60000`, { token: u.token });
      assert.equal(r.status, 200);
      assert.match(r.type, /octet-stream/);
      assert.ok(r.buf.equals(B60));
    }
  });

  test('durée à ±2 s retrouvée, au-delà non ; morceau inconnu : 404', async () => {
    assert.equal((await raw(srv, 'GET', `/api/barres/${KEY}?dur=61500`, { token: b.token })).status, 200);
    assert.equal((await raw(srv, 'GET', `/api/barres/${KEY}?dur=58200`, { token: b.token })).status, 200);
    assert.equal((await raw(srv, 'GET', `/api/barres/${KEY}?dur=63000`, { token: b.token })).status, 404);
    const r = await raw(srv, 'GET', '/api/barres/aaaaaaaaaaaaaaaaaaaaaaaa?dur=60000', { token: b.token });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'not_found');
  });

  test('sans jeton : 401', async () => {
    assert.equal((await raw(srv, 'GET', `/api/barres/${KEY}?dur=60000`)).status, 401);
    assert.equal((await raw(srv, 'PUT', `/api/barres/${KEY}?dur=60000`, { body: B60 })).status, 401);
  });

  test('adresse ou contenu invalides : 400 bad_barres ; trop gros : 413', async () => {
    const cases = [
      [`/api/barres/PAS-UNE-CLE?dur=60000`, B60],
      [`/api/barres/${KEY}`, B60],
      [`/api/barres/${KEY}?dur=abc`, B60],
      [`/api/barres/${KEY}?dur=1000`, B60],
      [`/api/barres/${KEY}?dur=90000`, B60],                       // durée différente de celle du contenu
      [`/api/barres/${KEY}?dur=60000`, B60.subarray(0, 100)]
    ];
    for (const [p, body] of cases) {
      const r = await raw(srv, 'PUT', p, { token: a.token, body });
      assert.equal(r.status, 400, p);
      assert.equal(r.json.error, 'bad_barres');
    }
    let r = await raw(srv, 'PUT', `/api/barres/${KEY}?dur=60000`, { token: a.token, body: '{"a":1}', type: 'application/json' });
    assert.equal(r.status, 400);
    r = await raw(srv, 'PUT', `/api/barres/${KEY}?dur=60000`, { token: a.token, body: Buffer.alloc(BARRES_LIMITS.maxBytes + 1, 1) });
    assert.equal(r.status, 413);
    r = await raw(srv, 'GET', '/api/barres/PAS-UNE-CLE?dur=60000', { token: a.token });
    assert.equal(r.status, 400);
  });

  test('remplacement : même compte toujours ; un autre seulement avec au moins autant d\'écoutes', async () => {
    const K = 'bbbbbbbbbbbbbbbbbbbbbbbb';
    const put = (u, body) => raw(srv, 'PUT', `/api/barres/${K}?dur=60000`, { token: u.token, body });
    const get = async () => (await raw(srv, 'GET', `/api/barres/${K}?dur=60000`, { token: a.token })).buf[8];
    assert.equal((await put(a, withListens(B60, 3))).json.stored, true);
    assert.equal((await put(b, withListens(B60, 2))).json.stored, false);
    assert.equal(await get(), 3);
    assert.equal((await put(b, withListens(B60, 3))).json.stored, true);
    assert.equal(await get(), 3);
    assert.equal((await put(b, withListens(B60, 1))).json.stored, true, 'même envoyeur : remplacé');
    assert.equal(await get(), 1);
    // durée voisine (±2 s) : remplace la ligne, pas de doublon
    const r = await raw(srv, 'PUT', `/api/barres/${K}?dur=60000`, { token: b.token, body: withListens(B60, 4) });
    assert.equal(r.json.stored, true);
    const { rows } = await srv.db.query('select count(*)::int as n from song_bars where song_key = $1', [K]);
    assert.equal(rows[0].n, 1);
  });

  test('suppression du compte : ses barres restent (rien de personnel), sans envoyeur', async () => {
    const u = await signup(srv, 'barres');
    const K = 'cccccccccccccccccccccccc';
    await raw(srv, 'PUT', `/api/barres/${K}?dur=90000`, { token: u.token, body: B90 });
    assert.equal((await srv.api('DELETE', '/api/me', { token: u.token })).status, 204);
    const { rows } = await srv.db.query('select uploader from song_bars where song_key = $1', [K]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].uploader, null);
    assert.equal((await raw(srv, 'GET', `/api/barres/${K}?dur=90000`, { token: a.token })).status, 200);
  });
});

describe('plafonds (les plus anciens effacés)', () => {
  test('morceaux par compte', async () => {
    const srv = await startWithLimits({ perUser: 2, putPer15Min: 1000 });
    try {
      const u = await signup(srv, 'plafond');
      const keys = ['111111111111111111111111', '222222222222222222222222', '333333333333333333333333'];
      for (const k of keys) {
        assert.equal((await raw(srv, 'PUT', `/api/barres/${k}?dur=60000`, { token: u.token, body: B60 })).status, 200);
        await pause(5);
      }
      const { rows } = await srv.db.query('select song_key from song_bars order by song_key');
      assert.deepEqual(rows.map((r) => r.song_key), keys.slice(1));
    } finally { await srv.close(); }
  });

  test('nombre total et volume total : les moins récemment utilisés partent', async () => {
    const srv = await startWithLimits({ maxSongs: 3, maxTotalBytes: 1e9, putPer15Min: 1000 });
    try {
      const u = await signup(srv, 'plafond'), v = await signup(srv, 'plafond');
      const keys = ['a1a1a1a1a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2b2b2b2b2', 'c3c3c3c3c3c3c3c3c3c3c3c3', 'd4d4d4d4d4d4d4d4d4d4d4d4'];
      for (const [i, k] of keys.entries()) {
        await raw(srv, 'PUT', `/api/barres/${k}?dur=60000`, { token: (i % 2 ? v : u).token, body: B60 });
        await pause(5);
      }
      let { rows } = await srv.db.query('select song_key from song_bars order by song_key');
      assert.deepEqual(rows.map((r) => r.song_key), keys.slice(1));
    } finally { await srv.close(); }
    const srv2 = await startWithLimits({ maxSongs: 100, maxTotalBytes: 2 * B90.length + 10, putPer15Min: 1000 });
    try {
      const u = await signup(srv2, 'plafond');
      for (const k of ['e5e5e5e5e5e5e5e5e5e5e5e5', 'f6f6f6f6f6f6f6f6f6f6f6f6', 'a7a7a7a7a7a7a7a7a7a7a7a7']) {
        await raw(srv2, 'PUT', `/api/barres/${k}?dur=90000`, { token: u.token, body: B90 });
        await pause(5);
      }
      const { rows } = await srv2.db.query('select song_key, size from song_bars');
      assert.ok(rows.reduce((s, r) => s + r.size, 0) <= 2 * B90.length + 10);
      assert.ok(!rows.some((r) => r.song_key === 'e5e5e5e5e5e5e5e5e5e5e5e5'), 'le plus ancien est effacé');
      assert.equal(rows.length, 2);
    } finally { await srv2.close(); }
  });

  test('limite d\'envois par compte : 429', async () => {
    const srv = await startWithLimits({ putPer15Min: 2 });
    try {
      const u = await signup(srv, 'plafond');
      const st = [];
      for (let i = 0; i < 3; i++) st.push((await raw(srv, 'PUT', `/api/barres/${KEY}?dur=60000`, { token: u.token, body: B60 })).status);
      assert.deepEqual(st, [200, 200, 429]);
    } finally { await srv.close(); }
  });
});
