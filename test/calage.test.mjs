// Tests du calage des paroles partagé (PUT /api/calage, GET /api/calage/:key).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signup } from './helpers.mjs';
import { validateCalage } from '../calage.mjs';

const KEY = 'c368b76e0ca398b356e9eecc';
const FP = 'ab71b1f5211e1e56';

function calage(over = {}) {
  return {
    v: 1, key: KEY, fp: FP, dur: 215_000,
    lines: [12_340, 15_020, 18_900, 22_410],
    words: [[0, 410, 800], null, [0, 300], [0]],
    measured: 3,
    ...over
  };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

describe('calage partagé', () => {
  let srv, a, b;
  before(async () => {
    srv = await startServer({ calageLimits: { perSong: 2, perUser: 3, putPer15Min: 1000 } });
    a = await signup(srv, 'calage');
    b = await signup(srv, 'calage');
  });
  after(async () => { await srv.close(); });

  test('PUT puis GET : même compte, dernier envoi gagnant', async () => {
    let r = await srv.api('PUT', '/api/calage', { token: a.token, body: calage() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    r = await srv.api('PUT', '/api/calage', { token: a.token, body: calage({ lines: [12_300, 15_000, 18_950, 22_400], measured: 4 }) });
    assert.equal(r.status, 200);
    r = await srv.api('GET', `/api/calage/${KEY}`, { token: a.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.entries.length, 1);
    const e = r.body.entries[0];
    assert.equal(e.fp, FP);
    assert.equal(e.dur, 215_000);
    assert.deepEqual(e.lines, [12_300, 15_000, 18_950, 22_400]);
    assert.deepEqual(e.words, [[0, 410, 800], null, [0, 300], [0]]);
    assert.equal(e.measured, 4);
    assert.ok(e.updatedAt);
  });

  test('sans jeton : 401 ; un autre compte ne voit rien', async () => {
    let r = await srv.api('GET', `/api/calage/${KEY}`);
    assert.equal(r.status, 401);
    r = await srv.api('PUT', '/api/calage', { body: calage() });
    assert.equal(r.status, 401);
    r = await srv.api('GET', `/api/calage/${KEY}`, { token: b.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.entries, []);
  });

  test('clé invalide : 400', async () => {
    const r = await srv.api('GET', '/api/calage/pas-une-cle', { token: a.token });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_calage');
  });

  test('corps invalides : 400 bad_calage', async () => {
    const bads = [
      calage({ v: 2 }),
      calage({ key: 'ABC' }),
      calage({ fp: '123' }),
      calage({ dur: 5000 }),
      calage({ lines: [] }),
      calage({ lines: [100, 50, 200, 300] }),          // pas dans l'ordre
      calage({ lines: [1.5, 2, 3, 4] }),
      calage({ words: [[0, 10]] }),                     // pas autant que de lignes
      calage({ words: [[10, 5], null, null, null] }),   // mots pas dans l'ordre
      calage({ measured: 9 }),
      calage({ lines: Array.from({ length: 401 }, (_, i) => i * 100), words: null, measured: 0 })
    ];
    for (const body of bads) {
      const r = await srv.api('PUT', '/api/calage', { token: a.token, body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(r.body.error, 'bad_calage');
    }
  });

  test('versions par morceau et morceaux par compte bornés (les plus anciens effacés)', async () => {
    const u = await signup(srv, 'calage');
    const fps = ['1111111111111111', '2222222222222222', '3333333333333333'];
    for (const fp of fps) {
      const r = await srv.api('PUT', '/api/calage', { token: u.token, body: calage({ fp }) });
      assert.equal(r.status, 200);
      await pause(5);
    }
    let r = await srv.api('GET', `/api/calage/${KEY}`, { token: u.token });
    assert.deepEqual(r.body.entries.map((e) => e.fp), ['3333333333333333', '2222222222222222']);

    const keys = ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc'];
    for (const key of keys) {
      await pause(5);
      r = await srv.api('PUT', '/api/calage', { token: u.token, body: calage({ key }) });
      assert.equal(r.status, 200);
    }
    const { rows } = await srv.db.query('select song_key from lyric_timings where user_id = $1', [u.user.id]);
    assert.ok(rows.length <= 3, `${rows.length} calages gardés`);
    assert.ok(rows.some((x) => x.song_key === keys[2]), 'le plus récent est gardé');
    r = await srv.api('GET', `/api/calage/${KEY}`, { token: u.token });
    assert.deepEqual(r.body.entries, [], 'le plus ancien morceau est effacé');
  });

  test('suppression du compte : ses calages partent avec', async () => {
    const u = await signup(srv, 'calage');
    await srv.api('PUT', '/api/calage', { token: u.token, body: calage() });
    let { rows } = await srv.db.query('select count(*)::int as n from lyric_timings where user_id = $1', [u.user.id]);
    assert.equal(rows[0].n, 1);
    const r = await srv.api('DELETE', '/api/me', { token: u.token });
    assert.equal(r.status, 204);
    ({ rows } = await srv.db.query('select count(*)::int as n from lyric_timings where user_id = $1', [u.user.id]));
    assert.equal(rows[0].n, 0);
  });
});

describe('calage : limites', () => {
  test('trop d\'envois : 429', async () => {
    const srv = await startServer({ calageLimits: { putPer15Min: 2 } });
    try {
      const u = await signup(srv, 'calage');
      for (let i = 0; i < 2; i++) {
        const r = await srv.api('PUT', '/api/calage', { token: u.token, body: calage() });
        assert.equal(r.status, 200);
      }
      const r = await srv.api('PUT', '/api/calage', { token: u.token, body: calage() });
      assert.equal(r.status, 429);
    } finally {
      await srv.close();
    }
  });

  test('validateCalage : taille bornée, mots facultatifs', () => {
    const ok = validateCalage(calage({ words: undefined }));
    assert.equal(ok.durS, 215);
    assert.deepEqual(JSON.parse(ok.data).words, null);
    const many = Array.from({ length: 400 }, (_, i) => i * 500);
    const words = many.map(() => Array.from({ length: 10 }, (_, k) => k * 1000));
    assert.throws(() => validateCalage(calage({ lines: many, words, measured: 0 })), (e) => e.status === 400);
  });
});
