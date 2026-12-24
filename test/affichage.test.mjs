// Tests des pages affichées par l'écran, choisies dans l'appli (écran sans bouton).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signup, newScreen } from './helpers.mjs';
import { configPacket, pageCount, parseAffichage } from '../affichage.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screenPath = (s, v = '1.4.8') => `/ws/ttgo?deviceId=${s.code}&key=${s.key}&v=${v}`;
const CFG = { mode: 'auto', page: 'horloge', musique: ['paroles', 'musique'], repos: ['horloge', 'meteo'], duree: 30 };

describe('pages affichées', () => {
  let srv, alice, bob, neuf;
  before(async () => {
    srv = await startServer();
    alice = await signup(srv, 'alice');
    bob = await signup(srv, 'bob');
  });
  after(async () => { await srv.close(); });

  async function linked(v) {
    const s = newScreen();
    const { ws } = await srv.connect(screenPath(s, v));
    const got = ws.received;
    const r = await srv.api('POST', '/api/devices/claim', { token: alice.token, body: { code: s.code, key: s.key } });
    assert.equal(r.status, 200);
    await sleep(60);
    return { s, ws, got };
  }
  const put = (s, body, user = alice) => srv.api('PUT', `/api/devices/${s.code}/affichage`, { token: user.token, body });
  const cmd = (s, body, user = alice) => srv.api('POST', `/api/devices/${s.code}/commande`, { token: user.token, body });

  test('écran neuf : « pas lié », puis « lié » dès que son QR est scanné, puis de nouveau « pas lié » une fois retiré', async () => {
    const { s, ws, got } = await linked();
    assert.equal(got.length, 2);
    assert.deepEqual(got[0], [0x44, 1, ...new Array(11).fill(0)]);
    assert.deepEqual(got.at(-1), [0x44, 1, 1, ...new Array(10).fill(0)]);
    assert.equal((await put(s, CFG)).status, 200);
    assert.equal((await srv.api('DELETE', `/api/devices/${s.code}`, { token: alice.token })).status, 204);
    await sleep(60);
    assert.deepEqual(got.at(-1), new Array(13).fill(0).with(0, 0x44).with(1, 1));
    const { rows } = await srv.db.query('select affichage from devices where id = $1', [s.code]);
    assert.equal(rows[0].affichage, null);       // le prochain propriétaire part de zéro
    ws.close();
  });

  test('réglage envoyé tout de suite, gardé, renvoyé à la reconnexion', async () => {
    const { s, ws, got } = await linked();
    let r = await put(s, CFG);
    assert.equal(r.status, 200);
    const want = { mode: 'auto', page: 'horloge', musique: ['musique', 'paroles'], repos: ['horloge', 'meteo'], duree: 30 };
    assert.deepEqual(r.body.device.affichage, want);
    await sleep(30);
    const p = got.at(-1);
    assert.deepEqual(p.slice(0, 9), [0x44, 1, 3, 1, 3, 0b000011, 0b011000, 30, 0]);
    const rev = p[9] | (p[10] << 8);
    assert.notEqual(rev, 0);
    r = await srv.api('GET', '/api/devices', { token: alice.token });
    assert.deepEqual(r.body.find((d) => d.id === s.code).affichage, want);

    ws.close();
    await sleep(30);
    const c2 = await srv.connect(screenPath(s));
    const got2 = c2.ws.received;
    assert.deepEqual(got2, [p]);                 // même révision : l'écran n'y retouche pas
    await put(s, { ...CFG, duree: 300 });
    await sleep(30);
    assert.equal(got2.at(-1)[7] | (got2.at(-1)[8] << 8), 300);
    assert.notEqual(got2.at(-1)[9] | (got2.at(-1)[10] << 8), rev);
    c2.ws.close();
  });

  test('réglé écran éteint : appliqué quand il se rallume', async () => {
    const { s, ws } = await linked();
    ws.close();
    await sleep(30);
    assert.equal((await put(s, { ...CFG, mode: 'fixe', page: 'meteo' })).status, 200);
    const c = await srv.connect(screenPath(s));
    assert.equal(c.ws.received.length, 1);
    assert.deepEqual(c.ws.received[0].slice(0, 5), [0x44, 1, 3, 0, 4]);
    c.ws.close();
  });

  test('chaque écran a ses pages ; réglages envoyés coup sur coup : le dernier gagne', async () => {
    const a = await linked(), b = await linked();
    const before = b.got.length;
    const pages = ['musique', 'paroles', 'pochette', 'horloge', 'meteo', 'previsions', 'ciel', 'volets', 'vinyle'];
    for (const page of pages) assert.equal((await put(a.s, { ...CFG, mode: 'fixe', page })).status, 200);
    await sleep(60);
    assert.equal(a.got.at(-1)[4], 8);
    assert.equal(b.got.length, before);
    a.ws.close(); b.ws.close();
  });

  test('montrer une page, mettre à jour, écran hors ligne', async () => {
    const { s, ws, got } = await linked();
    assert.equal((await cmd(s, { action: 'montrer', page: 'pochette' })).status, 204);
    assert.equal((await cmd(s, { action: 'maj' })).status, 204);
    await sleep(30);
    assert.deepEqual(got.slice(-2), [[0x44, 2, 2], [0x44, 3]]);
    for (const body of [{}, { action: 'montrer' }, { action: 'montrer', page: 'qr' }, { action: 'autre' }]) {
      assert.equal((await cmd(s, body)).status, 400);
    }
    ws.close();
    await sleep(30);
    const r = await cmd(s, { action: 'maj' });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'screen_offline');
  });

  test('nouvelles pages (Ciel, Volets, Vinyle) : écran 1.4.8', async () => {
    const { s, ws, got } = await linked();
    neuf = s;                                   // repris plus bas : le serveur limite les ajouts d'écrans
    const cfg = { mode: 'auto', page: 'vinyle', musique: ['vinyle', 'musique'], repos: ['volets', 'ciel'], duree: 30 };
    const r = await put(s, cfg);
    assert.deepEqual(r.body.device.affichage, { ...cfg, musique: ['musique', 'vinyle'], repos: ['ciel', 'volets'] });
    await sleep(30);
    const p = got.at(-1);
    assert.equal(p.length, 13);
    assert.deepEqual([p[4], p[5] | (p[11] << 8), p[6] | (p[12] << 8)], [8, 0b1_0000_0001, 0b0_1100_0000]);
    assert.equal((await cmd(s, { action: 'montrer', page: 'ciel' })).status, 204);
    await sleep(30);
    assert.deepEqual(got.at(-1), [0x44, 2, 6]);
    ws.close();
  });

  test('écran 1.4.7 : reçoit la page la plus proche, et ne montre pas ce qu’il n’a pas', async () => {
    const s = neuf;
    const { ws } = await srv.connect(screenPath(s, '1.4.7'));
    const got = ws.received;
    await put(s, { mode: 'auto', page: 'vinyle', musique: ['vinyle'], repos: ['volets', 'ciel', 'horloge'], duree: 30 });
    await sleep(30);
    const p = got.at(-1);
    assert.equal(p.length, 11);
    assert.deepEqual(p.slice(0, 7), [0x44, 1, 3, 1, 2, 0b100, 0b011000]);
    const n = got.length;
    const r = await cmd(s, { action: 'montrer', page: 'ciel' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'screen_too_old');
    assert.equal((await cmd(s, { action: 'maj' })).status, 204);
    await sleep(30);
    assert.deepEqual(got.slice(n), [[0x44, 3]]);
    ws.close();
  });

  test('ancien firmware : ne reçoit rien, la commande le dit', async () => {
    const { s, ws, got } = await linked('1.4.6');
    assert.equal((await put(s, CFG)).status, 200);
    const r = await cmd(s, { action: 'montrer', page: 'horloge' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'screen_too_old');
    await sleep(30);
    assert.equal(got.length, 0);
    ws.close();
  });

  test('l’écran d’un autre → 404, sans jeton → 401, un téléphone ne peut pas envoyer de paquet « D »', async () => {
    const { s, ws, got } = await linked();
    assert.equal((await put(s, CFG, bob)).status, 404);
    assert.equal((await cmd(s, { action: 'maj' }, bob)).status, 404);
    assert.equal((await srv.api('PUT', `/api/devices/${s.code}/affichage`, { body: CFG })).status, 401);
    const phone = (await srv.connect(`/ws/phone?deviceId=${s.code}&token=${alice.token}`)).ws;
    const n = got.length;
    phone.send(Buffer.from([0x44, 3]));
    phone.send(Buffer.from('M{}'));
    await sleep(60);
    assert.deepEqual(got.slice(n), [[...Buffer.from('M{}')]]);
    phone.close(); ws.close();
  });

  test('réglages invalides → 400', async () => {
    const s = neuf;
    const wrong = [
      null, [], {}, { ...CFG, mode: 'x' }, { ...CFG, page: 'qr' }, { ...CFG, musique: [] }, { ...CFG, repos: ['horloge', 'x'] },
      { ...CFG, repos: 'horloge' }, { ...CFG, duree: 4 }, { ...CFG, duree: 3601 }, { ...CFG, duree: '30' }, { ...CFG, duree: 10.5 }
    ];
    for (const body of wrong) assert.equal((await put(s, body)).status, 400, JSON.stringify(body));
  });

  test('compte supprimé : ses écrans remontrent leur QR', async () => {
    const carl = await signup(srv, 'carl');
    const s = newScreen();
    const { ws } = await srv.connect(screenPath(s));
    const got = ws.received;
    await srv.api('POST', '/api/devices/claim', { token: carl.token, body: { code: s.code, key: s.key } });
    await put(s, CFG, carl);
    assert.equal((await srv.api('DELETE', '/api/me', { token: carl.token })).status, 204);
    await sleep(60);
    assert.equal(got.at(-1)[2], 0);
    ws.close();
  });

  test('versions et valeurs illisibles en base', () => {
    assert.deepEqual(['1.4.8', '1.5.0', '2.0.0', '1.10.0', '1.4.8-test'].map(pageCount), [9, 9, 9, 9, 9]);
    assert.deepEqual(['1.4.7', '1.4.7-test'].map(pageCount), [6, 6]);
    assert.deepEqual(['1.4.6', '1.3.9', '0.9.99', '', null, 'x'].map(pageCount), [0, 0, 0, 0, 0, 0]);
    assert.equal(configPacket(true, null, '1.4.7').length, 11);
    assert.equal(parseAffichage('{oups'), null);
    assert.equal(parseAffichage('{"mode":"auto"}'), null);
    assert.equal(parseAffichage(null), null);
  });
});
