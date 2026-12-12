// Tests du morceau en lecture sur le PC (PUT /api/lecture, GET /api/lecture).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signup } from './helpers.mjs';
import { validateLecture, LECTURE_LIMITS } from '../lecture.mjs';

// petit JPEG (en-tête FF D8 FF E0) en base64
const COVER = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 7)]).toString('base64');
const COVER2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(90, 3)]).toString('base64');

function lecture(over = {}) {
  return {
    v: 1, playing: true, title: 'Bohemian Rhapsody', artist: 'Queen', album: 'A Night at the Opera',
    app: 'Spotify', dur: 354_000, pos: 61_000, cover: COVER, ...over
  };
}

describe('lecture sur le PC', () => {
  let srv, a, b, clock;
  before(async () => {
    clock = { t: 1_000_000 };
    srv = await startServer({ lectureNow: () => clock.t });
    a = await signup(srv, 'lecture');
    b = await signup(srv, 'lecture');
  });
  after(async () => { await srv.close(); });

  test('rien au départ', async () => {
    const r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { playing: false });
  });

  test('PUT puis GET : morceau, position extrapolée, pochette', async () => {
    let r = await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    clock.t += 4000;
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.status, 200);
    const e = r.body;
    assert.equal(e.playing, true);
    assert.equal(e.title, 'Bohemian Rhapsody');
    assert.equal(e.artist, 'Queen');
    assert.equal(e.album, 'A Night at the Opera');
    assert.equal(e.app, 'Spotify');
    assert.equal(e.dur, 354_000);
    assert.equal(e.pos, 65_000);
    assert.equal(e.age, 4000);
    assert.equal(e.cover, COVER);
    assert.match(e.coverId, /^[0-9a-f]{16}$/);

    // le téléphone a déjà la pochette : elle n'est pas renvoyée
    r = await srv.api('GET', `/api/lecture?cover=${e.coverId}`, { token: a.token });
    assert.equal(r.body.cover, undefined);
    assert.equal(r.body.coverId, e.coverId);
  });

  test('pochette gardée pour le même morceau, oubliée au suivant', async () => {
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture({ cover: COVER2 }) });
    let r = await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture({ cover: undefined, pos: 80_000 }) });
    assert.equal(r.status, 200);
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.body.cover, COVER2);
    assert.equal(r.body.pos, 80_000);
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture({ title: 'Autre', cover: undefined, pos: 0 }) });
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.body.title, 'Autre');
    assert.equal(r.body.coverId, null);
    assert.equal(r.body.cover, undefined);
  });

  test('pause / arrêt explicite : plus rien', async () => {
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture() });
    let r = await srv.api('PUT', '/api/lecture', { token: a.token, body: { v: 1, playing: false } });
    assert.equal(r.status, 200);
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.deepEqual(r.body, { playing: false });
  });

  test('sans nouvelles du PC depuis 45 s : plus en lecture', async () => {
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture({ pos: 0 }) });
    clock.t += 44_000;
    let r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.body.playing, true);
    clock.t += 2_000;
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.deepEqual(r.body, { playing: false });
  });

  test('morceau fini (position au-delà de la durée) : plus en lecture', async () => {
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture({ dur: 30_000, pos: 20_000 }) });
    clock.t += 12_000;
    let r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(r.body.playing, true);
    assert.equal(r.body.pos, 30_000, 'position bornée à la durée');
    clock.t += 5_000;
    r = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.deepEqual(r.body, { playing: false });
  });

  test('sans jeton : 401 ; un autre compte ne voit rien', async () => {
    await srv.api('PUT', '/api/lecture', { token: a.token, body: lecture() });
    let r = await srv.api('GET', '/api/lecture');
    assert.equal(r.status, 401);
    r = await srv.api('PUT', '/api/lecture', { body: lecture() });
    assert.equal(r.status, 401);
    r = await srv.api('GET', '/api/lecture', { token: 'pas.un.jeton' });
    assert.equal(r.status, 401);
    r = await srv.api('GET', '/api/lecture', { token: b.token });
    assert.deepEqual(r.body, { playing: false });
  });

  test('corps invalides : 400 bad_lecture', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40)]).toString('base64');
    const r0 = await srv.api('PUT', '/api/lecture', { token: a.token, body: null });   // refusé par express.json
    assert.equal(r0.status, 400);
    const bads = [
      [],
      { v: 2, playing: false },
      { v: 1 },
      { v: 1, playing: 'oui' },
      lecture({ title: '' }),
      lecture({ title: '   ' }),
      lecture({ title: 42 }),
      lecture({ title: 'x'.repeat(201) }),
      lecture({ artist: ['Queen'] }),
      lecture({ app: 'x'.repeat(41) }),
      lecture({ dur: -1 }),
      lecture({ dur: 1.5 }),
      lecture({ pos: '12' }),
      lecture({ dur: 100_000, pos: 200_000 }),
      lecture({ dur: 40_000_000 }),
      lecture({ cover: 'pas du base64 !!!' }),
      lecture({ cover: png }),                                         // pas un JPEG
      lecture({ cover: 12 }),
      lecture({ cover: '/9j/' + 'A'.repeat(LECTURE_LIMITS.maxCoverB64) })   // trop grande
    ];
    for (const body of bads) {
      const r = await srv.api('PUT', '/api/lecture', { token: a.token, body });
      assert.equal(r.status, 400, JSON.stringify(body)?.slice(0, 80));
      assert.equal(r.body.error, 'bad_lecture');
    }
  });

  test('textes nettoyés (contrôles retirés), sans pochette', async () => {
    const r = await srv.api('PUT', '/api/lecture', {
      token: a.token, body: lecture({ title: '  Titre\u0000\n  à\tla ligne ', artist: undefined, album: null, app: undefined, cover: null })
    });
    assert.equal(r.status, 200);
    const g = await srv.api('GET', '/api/lecture', { token: a.token });
    assert.equal(g.body.title, 'Titre à la ligne');
    assert.equal(g.body.artist, '');
    assert.equal(g.body.album, '');
    assert.equal(g.body.coverId, null);
  });

  test('suppression du compte : sa lecture part avec', async () => {
    const u = await signup(srv, 'lecture');
    await srv.api('PUT', '/api/lecture', { token: u.token, body: lecture() });
    assert.equal(srv.inst.lecture.get(u.user.id).playing, true);
    const r = await srv.api('DELETE', '/api/me', { token: u.token });
    assert.equal(r.status, 204);
    assert.deepEqual(srv.inst.lecture.get(u.user.id), { playing: false });
  });
});

describe('lecture : limites', () => {
  test('trop d\'envois ou de lectures : 429', async () => {
    const srv = await startServer({ lectureLimits: { putPer15Min: 2, getPer15Min: 3 } });
    try {
      const u = await signup(srv, 'lecture');
      for (let i = 0; i < 2; i++) {
        const r = await srv.api('PUT', '/api/lecture', { token: u.token, body: lecture() });
        assert.equal(r.status, 200);
      }
      let r = await srv.api('PUT', '/api/lecture', { token: u.token, body: lecture() });
      assert.equal(r.status, 429);
      for (let i = 0; i < 3; i++) {
        r = await srv.api('GET', '/api/lecture', { token: u.token });
        assert.equal(r.status, 200);
      }
      r = await srv.api('GET', '/api/lecture', { token: u.token });
      assert.equal(r.status, 429);
      // un autre compte n'est pas touché
      const v = await signup(srv, 'lecture');
      r = await srv.api('GET', '/api/lecture', { token: v.token });
      assert.equal(r.status, 200);
    } finally {
      await srv.close();
    }
  });

  test('comptes gardés en mémoire bornés (les plus anciens oubliés)', async () => {
    const srv = await startServer({ lectureLimits: { maxUsers: 2 } });
    try {
      const us = [];
      for (let i = 0; i < 3; i++) {
        const u = await signup(srv, 'lecture');
        us.push(u);
        const r = await srv.api('PUT', '/api/lecture', { token: u.token, body: lecture({ title: `T${i}` }) });
        assert.equal(r.status, 200);
      }
      let r = await srv.api('GET', '/api/lecture', { token: us[0].token });
      assert.deepEqual(r.body, { playing: false });
      r = await srv.api('GET', '/api/lecture', { token: us[2].token });
      assert.equal(r.body.title, 'T2');
    } finally {
      await srv.close();
    }
  });

  test('corps trop gros : 413', async () => {
    const srv = await startServer();
    try {
      const u = await signup(srv, 'lecture');
      const r = await srv.api('PUT', '/api/lecture', { token: u.token, body: lecture({ album: 'x'.repeat(20_000) }) });
      assert.equal(r.status, 413);
    } finally {
      await srv.close();
    }
  });

  test('validateLecture : pochette facultative, arrêt minimal', () => {
    assert.deepEqual(validateLecture({ v: 1, playing: false, title: 'ignoré' }), { playing: false });
    const ok = validateLecture(lecture({ cover: undefined }));
    assert.equal(ok.cover, undefined);
    assert.equal(validateLecture(lecture({ cover: null })).cover, null);
    assert.equal(validateLecture(lecture({ dur: 0, pos: 5_000_000 })).pos, 5_000_000, 'durée inconnue (radio)');
  });
});
