// Tests des écrans : association par QR (claim) et relais WebSocket sécurisé.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signup, newScreen, nextMessage, waitClose } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screenPath = (s, key = s.key, v = '1.2.0') =>
  `/ws/ttgo?deviceId=${s.code}${key ? `&key=${key}` : ''}${v ? `&v=${v}` : ''}`;

describe('association par QR (claim)', () => {
  let srv, alice, bob;
  before(async () => {
    srv = await startServer();
    alice = await signup(srv, 'alice');
    bob = await signup(srv, 'bob');
  });
  after(async () => { await srv.close(); });

  test('QR mal formé → 400, écran jamais connecté → 404', async () => {
    let r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: 'zz', key: 'abc' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_qr');
    const s = newScreen();
    r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: s.code, key: s.key } });
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'unknown_device');
    r = await srv.api('POST', '/api/devices/claim', { body: { code: s.code, key: s.key } });
    assert.equal(r.status, 401);
  });

  test('mauvaise clé → 403, OK, idempotent, déjà à quelqu’un → 409', async () => {
    const s = newScreen();
    const { ws, code } = await srv.connect(screenPath(s));
    assert.equal(code, null); // premier contact accepté, clé enregistrée

    let r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: s.code, key: 'f'.repeat(32) } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'bad_key');

    r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: s.code.toUpperCase(), key: s.key, name: 'Salon' } });
    assert.equal(r.status, 200);
    assert.deepEqual(
      { id: r.body.device.id, name: r.body.device.name, online: r.body.device.online, version: r.body.device.version },
      { id: s.code, name: 'Salon', online: true, version: '1.2.0' }
    );
    assert.ok(r.body.device.lastSeen);

    r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: s.code, key: s.key } });
    assert.equal(r.status, 200); // idempotent
    assert.equal(r.body.device.name, 'Salon');

    r = await srv.api('POST', '/api/devices/claim', { token: bob.token, body: { code: s.code, key: s.key } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'owned_by_other');

    // liste, renommage, diagnostic, délier
    r = await srv.api('GET', '/api/devices', { token: alice.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 1);
    assert.equal(r.body[0].online, true);
    r = await srv.api('GET', '/api/devices', { token: bob.token });
    assert.deepEqual(r.body, []);
    r = await srv.api('PATCH', `/api/devices/${s.code}`, { token: alice.token, body: { name: 'Chambre' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.device.name, 'Chambre');
    r = await srv.api('PATCH', `/api/devices/${s.code}`, { token: bob.token, body: { name: 'Pirate' } });
    assert.equal(r.status, 404);
    r = await srv.api('GET', `/api/devices/${s.code}/status`, { token: alice.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.ttgoConnecte, 1);
    r = await srv.api('GET', `/api/devices/${s.code}/status`, { token: bob.token });
    assert.equal(r.status, 404);
    r = await srv.api('DELETE', `/api/devices/${s.code}`, { token: bob.token });
    assert.equal(r.status, 404);
    r = await srv.api('DELETE', `/api/devices/${s.code}`, { token: alice.token });
    assert.equal(r.status, 204);
    r = await srv.api('POST', '/api/devices/claim', { token: bob.token, body: { code: s.code, key: s.key } });
    assert.equal(r.status, 200); // délié → bob peut l'associer
    ws.close();
  });
});

describe('relais WebSocket', () => {
  let srv, alice, bob;
  before(async () => {
    srv = await startServer({ rateLimitMax: 100 }); // beaucoup de claims depuis la même IP
    alice = await signup(srv, 'ra');
    bob = await signup(srv, 'rb');
  });
  after(async () => { await srv.close(); });

  const claim = (u, s) => srv.api('POST', '/api/devices/claim', { token: u.token, body: { code: s.code, key: s.key } });
  const setLastSeen = (id, minutesAgo) =>
    srv.db.query('update devices set last_seen = $1 where id = $2', [new Date(Date.now() - minutesAgo * 60_000), id]);

  test('claim : écran hors ligne → 503 device_offline', async () => {
    const s = newScreen();
    const c = await srv.connect(screenPath(s));
    c.ws.close();
    await sleep(150);
    const r = await claim(alice, s);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'device_offline');
    assert.match(r.body.message, /connecté/);
    // reconnecté avec la bonne clé → OK
    const again = await srv.connect(screenPath(s));
    assert.equal((await claim(alice, s)).status, 200);
    again.ws.close();
  });

  test('claim : un écran connecté avec une autre clé ne suffit pas', async () => {
    const s = newScreen();
    const first = await srv.connect(screenPath(s));
    first.ws.close();
    await sleep(150);
    // un tiers se connecte sans clé (accepté : écran non lié) mais ne prouve rien
    const intrus = await srv.connect(screenPath(s, null));
    assert.equal(intrus.code, null);
    const r = await claim(alice, s);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'device_offline');
  });

  test('révocation : logout-all et reset coupent les jetons (API et WebSocket)', async () => {
    const u = await signup(srv, 'revoc');
    const s = newScreen();
    const screen = await srv.connect(screenPath(s));
    assert.equal((await claim(u, s)).status, 200);
    const phone = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${u.token}`);
    assert.equal(phone.code, null);

    const closed = waitClose(phone.ws);
    let r = await srv.api('POST', '/api/auth/logout-all', { token: u.token });
    assert.equal(r.status, 204);
    assert.equal(await closed, 4001); // téléphone connecté coupé
    r = await srv.api('GET', '/api/me', { token: u.token });
    assert.equal(r.status, 401);
    let c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${u.token}`);
    assert.equal(c.code, 4001); // ancien jeton refusé au relais

    r = await srv.api('POST', '/api/auth/login', { body: { email: u.email, password: u.password } });
    assert.equal(r.status, 200);
    const fresh = r.body.token;
    assert.equal((await srv.api('GET', '/api/me', { token: fresh })).status, 200);
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${fresh}`);
    assert.equal(c.code, null);
    c.ws.close();

    // reset du mot de passe : révoque aussi les jetons existants
    await srv.api('POST', '/api/auth/forgot', { body: { email: u.email } });
    await sleep(20);
    const code = srv.mailer.sent.at(-1).code;
    r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'apres-reset-123' } });
    assert.equal(r.status, 200);
    assert.equal((await srv.api('GET', '/api/me', { token: fresh })).status, 401);
    assert.equal((await srv.api('GET', '/api/me', { token: r.body.token })).status, 200);
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${fresh}`);
    assert.equal(c.code, 4001);
    screen.ws.close();
  });

  test('écran avec clé : première fois, même clé, autre clé (non lié puis lié)', async () => {
    const s = newScreen();
    let c = await srv.connect(screenPath(s));
    assert.equal(c.code, null);
    let { rows } = await srv.db.query('select version, last_seen from devices where id = $1', [s.code]);
    assert.equal(rows[0].version, '1.2.0');
    assert.ok(rows[0].last_seen);
    c.ws.close();

    c = await srv.connect(screenPath(s, s.key, '1.3.0'));
    assert.equal(c.code, null);
    ({ rows } = await srv.db.query('select version from devices where id = $1', [s.code]));
    assert.equal(rows[0].version, '1.3.0');
    const old = c.ws;

    // non lié + autre clé pendant que l'ancienne clé est connectée → refus
    const newKey = 'a'.repeat(32);
    c = await srv.connect(screenPath(s, newKey));
    assert.equal(c.code, 4003);
    old.close();
    await sleep(150);
    // ancienne clé déconnectée mais vue il y a moins de 10 min → refus
    c = await srv.connect(screenPath(s, newKey));
    assert.equal(c.code, 4003);
    // ancienne clé absente depuis plus de 10 min → la nouvelle clé remplace l'ancienne (écran réinitialisé)
    await setLastSeen(s.code, 11);
    c = await srv.connect(screenPath(s, newKey));
    assert.equal(c.code, null);
    let r = await claim(alice, s);
    assert.equal(r.status, 403); // l'ancienne clé ne vaut plus rien
    r = await claim(alice, { code: s.code, key: newKey });
    assert.equal(r.status, 200);
    c.ws.close();
    await sleep(150);

    // lié + autre clé → refus 4003 (même si l'écran est absent depuis longtemps) ; lié + bonne clé → OK
    await setLastSeen(s.code, 60);
    c = await srv.connect(screenPath(s, 'b'.repeat(32)));
    assert.equal(c.code, 4003);
    c = await srv.connect(screenPath(s, newKey));
    assert.equal(c.code, null);
    c.ws.close();
  });

  test('écran sans clé (ancien firmware) : accepté si non lié, refusé si lié', async () => {
    const s = newScreen();
    let c = await srv.connect(screenPath(s, null));
    assert.equal(c.code, null);
    c.ws.close();
    await srv.connect(screenPath(s)); // enregistre la clé
    assert.equal((await claim(alice, s)).status, 200);
    c = await srv.connect(screenPath(s, null));
    assert.equal(c.code, 4003);
  });

  test('téléphone : avec/sans jeton sur écran non lié puis lié', async () => {
    const s = newScreen();
    await srv.connect(screenPath(s));
    let c = await srv.connect(`/ws/phone?deviceId=${s.code}`);
    assert.equal(c.code, null); // non lié : sans jeton OK
    const anonymous = c.ws;
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${bob.token}`);
    assert.equal(c.code, null); // non lié : avec jeton OK
    const bobPhone = c.ws;

    // association par alice : les téléphones non autorisés sont coupés
    const closes = [waitClose(anonymous), waitClose(bobPhone)];
    assert.equal((await claim(alice, s)).status, 200);
    assert.deepEqual(await Promise.all(closes), [4001, 4001]);

    c = await srv.connect(`/ws/phone?deviceId=${s.code}`);
    assert.equal(c.code, 4001); // lié : sans jeton refusé
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${bob.token}`);
    assert.equal(c.code, 4001); // lié : jeton d'un autre compte refusé
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=n.importe.quoi`);
    assert.equal(c.code, 4001);
    c = await srv.connect(`/ws/phone?deviceId=${s.code}&token=${alice.token}`);
    assert.equal(c.code, null); // propriétaire : OK
    c.ws.close();
    c = await srv.connect(`/ws/phone?deviceId=${s.code}`, { authorization: `Bearer ${alice.token}` });
    assert.equal(c.code, null); // jeton aussi accepté en en-tête
    c.ws.close();
  });

  test('relaie les messages binaires du téléphone vers l’écran, diagnostic et stats', async () => {
    const s = newScreen();
    const screen = (await srv.connect(screenPath(s))).ws;
    assert.equal((await claim(alice, s)).status, 200);
    const phone = (await srv.connect(`/ws/phone?deviceId=${s.code}&token=${alice.token}`)).ws;

    // paquet 'G' de 33 octets : retransmis à l'identique
    const g = Buffer.alloc(33);
    g[0] = 0x47;
    for (let i = 1; i < 33; i++) g[i] = i * 7;
    let got = nextMessage(screen);
    phone.send(g);
    let m = await got;
    assert.equal(m.isBinary, true);
    assert.deepEqual(Buffer.from(m.data), g);

    // 'M' avec stats de l'appli → visibles dans le diagnostic
    const mPacket = Buffer.concat([Buffer.from('M'), Buffer.from(JSON.stringify({ t: 'Titre', lb: { img: 20 } }))]);
    got = nextMessage(screen);
    phone.send(mPacket);
    m = await got;
    assert.deepEqual(Buffer.from(m.data), mPacket);

    // diagnostic texte de l'écran
    screen.send(JSON.stringify({ boot: 1, v: '1.2.0', reset: 'POWERON' }));
    await new Promise((r) => setTimeout(r, 50));
    const r = await srv.api('GET', `/api/devices/${s.code}/status`, { token: alice.token });
    assert.equal(r.body.ttgoConnecte, 1);
    assert.equal(r.body.telephoneConnecte, 1);
    assert.equal(r.body.messagesRecusDuTel, 2);
    assert.equal(r.body.messagesEnvoyesAuTtgo, 2);
    assert.equal(r.body.dernierType, 'M');
    assert.deepEqual(r.body.statsTelephone, { img: 20 });
    assert.equal(r.body.diagTtgo.reset, 'POWERON');
    assert.equal(r.body.demarragesTtgo.length, 1);
    phone.close();
    screen.close();
  });

  test('/relay/status : public pour un écran non lié, 404 une fois lié', async () => {
    const s = newScreen();
    const { ws } = await srv.connect(screenPath(s));
    let res = await fetch(`${srv.base}/relay/status?deviceId=${s.code}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ttgoConnecte, 1);
    assert.equal((await claim(alice, s)).status, 200);
    res = await fetch(`${srv.base}/relay/status?deviceId=${s.code}`);
    assert.equal(res.status, 404);
    ws.close();
  });

  test('chemin ou code invalide : connexion coupée', async () => {
    let c = await srv.connect('/ws/autre?deviceId=abcdabcdabcd');
    assert.equal(c.code, -1);
    c = await srv.connect('/ws/ttgo?deviceId=a');
    assert.equal(c.code, -1);
    c = await srv.connect(`/ws/ttgo?deviceId=${newScreen().code}&key=pas-hex`);
    assert.equal(c.code, 4003);
  });
});

describe('mode transition (sans base)', () => {
  let srv;
  before(async () => { srv = await startServer({ withDb: false }); });
  after(async () => { await srv.close(); });

  test('écran et téléphone acceptés sans clé ni jeton, relais actif', async () => {
    const s = newScreen();
    const screen = await srv.connect(screenPath(s, null, null));
    assert.equal(screen.code, null);
    const screen2 = await srv.connect(screenPath(s));
    assert.equal(screen2.code, null);
    const phone = await srv.connect(`/ws/phone?deviceId=${s.code}`);
    assert.equal(phone.code, null);
    const got = nextMessage(screen.ws);
    phone.ws.send(Buffer.from([0x42, 1, 2, 3]));
    assert.deepEqual(Buffer.from((await got).data), Buffer.from([0x42, 1, 2, 3]));
    const res = await fetch(`${srv.base}/relay/status?deviceId=${s.code}`);
    assert.equal((await res.json()).ttgoConnecte, 2);
  });
});
