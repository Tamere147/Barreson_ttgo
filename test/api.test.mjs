// Tests de l'API comptes : inscription, connexion, profil, suppression, mot de passe oublié, Google.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, signup, GOOGLE_CLIENT_ID, JWT_SECRET } from './helpers.mjs';
import { signJwt } from '../security.mjs';

describe('comptes e-mail + mot de passe', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.close(); });

  test('signup → 201 avec jeton et utilisateur', async () => {
    const r = await srv.api('POST', '/api/auth/signup', { body: { email: '  Thomas@Exemple.FR ', password: 'tres-secret' } });
    assert.equal(r.status, 201);
    assert.ok(r.body.token);
    assert.equal(r.body.user.email, 'thomas@exemple.fr');
    assert.equal(r.body.user.hasPassword, true);
    assert.equal(r.body.user.hasGoogle, false);
    assert.ok(r.body.user.id && r.body.user.createdAt);
    // le mot de passe n'est jamais stocké en clair
    const { rows } = await srv.db.query('select password_hash from users where email = $1', ['thomas@exemple.fr']);
    assert.match(rows[0].password_hash, /^scrypt\$/);
    assert.ok(!rows[0].password_hash.includes('tres-secret'));
  });

  test('signup : e-mail invalide, mot de passe faible, e-mail déjà pris', async () => {
    let r = await srv.api('POST', '/api/auth/signup', { body: { email: 'pas-un-email', password: 'tres-secret' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_email');
    assert.ok(r.body.message);
    r = await srv.api('POST', '/api/auth/signup', { body: { email: 'court@exemple.fr', password: '1234567' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'weak_password');
    r = await srv.api('POST', '/api/auth/signup', { body: { email: 'THOMAS@exemple.fr', password: 'autre-secret' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'email_taken');
  });

  test('login : bon et mauvais mot de passe, compte inconnu', async () => {
    let r = await srv.api('POST', '/api/auth/login', { body: { email: 'thomas@exemple.fr', password: 'tres-secret' } });
    assert.equal(r.status, 200);
    assert.ok(r.body.token);
    assert.equal(r.body.user.email, 'thomas@exemple.fr');
    r = await srv.api('POST', '/api/auth/login', { body: { email: 'thomas@exemple.fr', password: 'mauvais-mdp' } });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'bad_credentials');
    r = await srv.api('POST', '/api/auth/login', { body: { email: 'inconnu@exemple.fr', password: 'tres-secret' } });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'bad_credentials'); // même réponse : pas de fuite
  });

  test('me : avec jeton, sans jeton, jeton falsifié ou expiré', async () => {
    const u = await signup(srv);
    let r = await srv.api('GET', '/api/me', { token: u.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.email, u.email);
    r = await srv.api('GET', '/api/me');
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'unauthorized');
    r = await srv.api('GET', '/api/me', { token: signJwt({ sub: u.user.id, exp: 9999999999 }, 'autre-secret') });
    assert.equal(r.status, 401);
    r = await srv.api('GET', '/api/me', { token: signJwt({ sub: u.user.id, exp: 1000 }, JWT_SECRET) });
    assert.equal(r.status, 401);
  });

  test('delete me → 204 puis jeton refusé, ses écrans redeviennent non liés', async () => {
    const u = await signup(srv);
    await srv.db.query(`insert into devices (id, key_hash, owner_id, name) values ('aaaabbbbcccc', 'h', $1, 'Salon')`, [u.user.id]);
    let r = await srv.api('DELETE', '/api/me', { token: u.token });
    assert.equal(r.status, 204);
    r = await srv.api('GET', '/api/me', { token: u.token });
    assert.equal(r.status, 401);
    r = await srv.api('POST', '/api/auth/login', { body: { email: u.email, password: u.password } });
    assert.equal(r.status, 401);
    const { rows } = await srv.db.query(`select owner_id, name from devices where id = 'aaaabbbbcccc'`);
    assert.equal(rows[0].owner_id, null);
    assert.equal(rows[0].name, 'Mon écran');
  });

  test('JSON invalide → 400, route inconnue → 404', async () => {
    const res = await fetch(srv.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oups' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'bad_json');
    const r = await srv.api('GET', '/api/nimporte');
    assert.equal(r.status, 404);
  });
});

describe('mot de passe oublié', () => {
  let srv, u;
  before(async () => { srv = await startServer(); u = await signup(srv, 'oubli'); });
  after(async () => { await srv.close(); });

  const tick = () => new Promise((r) => setTimeout(r, 20));

  test('forgot : 204 toujours, e-mail seulement si le compte existe', async () => {
    let r = await srv.api('POST', '/api/auth/forgot', { body: { email: 'personne@exemple.fr' } });
    assert.equal(r.status, 204);
    await tick();
    assert.equal(srv.mailer.sent.length, 0);
    r = await srv.api('POST', '/api/auth/forgot', { body: { email: u.email } });
    assert.equal(r.status, 204);
    await tick();
    assert.equal(srv.mailer.sent.length, 1);
    assert.equal(srv.mailer.sent[0].to, u.email);
    assert.match(srv.mailer.sent[0].code, /^\d{6}$/);
  });

  test('reset : mauvais code, puis bon code → nouveau mot de passe, code à usage unique', async () => {
    const code = srv.mailer.sent.at(-1).code;
    const wrong = code === '000000' ? '111111' : '000000';
    let r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code: wrong, password: 'nouveau-secret' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_code');
    r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'court' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'weak_password');
    r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'nouveau-secret' } });
    assert.equal(r.status, 200);
    assert.ok(r.body.token);
    r = await srv.api('POST', '/api/auth/login', { body: { email: u.email, password: 'nouveau-secret' } });
    assert.equal(r.status, 200);
    r = await srv.api('POST', '/api/auth/login', { body: { email: u.email, password: u.password } });
    assert.equal(r.status, 401);
    r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'encore-autre' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_code');
  });

  test('reset : code expiré, et 5 essais maximum', async () => {
    // serveur neuf : la limite par IP (10 essais) ne doit pas interférer
    const srv = await startServer();
    const u = await signup(srv, 'oubli');
    try {
      await srv.api('POST', '/api/auth/forgot', { body: { email: u.email } });
      await tick();
      let code = srv.mailer.sent.at(-1).code;
      await srv.db.query('update reset_codes set expires_at = $1', [new Date(Date.now() - 1000)]);
      let r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'nouveau-secret-2' } });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'code_expired');
  
      await srv.api('POST', '/api/auth/forgot', { body: { email: u.email } });
      await tick();
      code = srv.mailer.sent.at(-1).code;
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i++) {
        r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code: wrong, password: 'nouveau-secret-2' } });
        assert.equal(r.body.error, 'bad_code');
      }
      // le bon code ne marche plus après 5 erreurs
      r = await srv.api('POST', '/api/auth/reset', { body: { email: u.email, code, password: 'nouveau-secret-2' } });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'bad_code');
    } finally { await srv.close(); }
  });

  test('limite anti-abus : 10 essais / 15 min / IP', async () => {
    let r;
    for (let i = 0; i < 12; i++) r = await srv.api('POST', '/api/auth/login', { body: { email: 'x@exemple.fr', password: 'mauvais-mdp' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.error, 'too_many_requests');
  });
});

describe('services optionnels absents', () => {
  test('sans expéditeur : forgot → 503 mail_disabled ; sans client Google : 503 google_disabled', async () => {
    const srv = await startServer({ mailer: null, googleClientId: null });
    try {
      let r = await srv.api('POST', '/api/auth/forgot', { body: { email: 'a@exemple.fr' } });
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'mail_disabled');
      r = await srv.api('POST', '/api/auth/google', { body: { idToken: 'x'.repeat(50) } });
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'google_disabled');
    } finally { await srv.close(); }
  });

  test('sans base : /api → 503 api_disabled, OTA toujours servie', async () => {
    const srv = await startServer({ withDb: false });
    try {
      const r = await srv.api('POST', '/api/auth/login', { body: { email: 'a@exemple.fr', password: 'x' } });
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'api_disabled');
      const res = await fetch(srv.base + '/firmware/version.txt');
      assert.equal(res.status, 200);
      assert.match(await res.text(), /^\d+\.\d+\.\d+$/);
    } finally { await srv.close(); }
  });
});

describe('connexion Google', () => {
  // faux tokeninfo : le « jeton » est le JSON des revendications, préfixé
  const fakeFetch = async (url) => {
    const tok = decodeURIComponent(String(url).split('id_token=')[1]);
    if (!tok.startsWith('jeton:')) return new Response('{}', { status: 400 });
    return new Response(tok.slice(6), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const idToken = (claims) => 'jeton:' + JSON.stringify({
    aud: GOOGLE_CLIENT_ID, iss: 'https://accounts.google.com', exp: String(Math.floor(Date.now() / 1000) + 600),
    sub: 'g-123', email: 'google@exemple.fr', email_verified: 'true', ...claims
  });
  let srv;
  before(async () => { srv = await startServer({ fetchImpl: fakeFetch }); });
  after(async () => { await srv.close(); });

  test('création puis reconnexion', async () => {
    let r = await srv.api('POST', '/api/auth/google', { body: { idToken: idToken({}) } });
    assert.equal(r.status, 200);
    assert.equal(r.body.created, true);
    assert.equal(r.body.user.hasGoogle, true);
    assert.equal(r.body.user.hasPassword, false);
    r = await srv.api('POST', '/api/auth/google', { body: { idToken: idToken({}) } });
    assert.equal(r.status, 200);
    assert.equal(r.body.created, false);
  });

  test('lie au compte existant de même e-mail vérifié', async () => {
    const u = await signup(srv, 'lien');
    const r = await srv.api('POST', '/api/auth/google', { body: { idToken: idToken({ sub: 'g-456', email: u.email }) } });
    assert.equal(r.status, 200);
    assert.equal(r.body.created, false);
    assert.equal(r.body.user.id, u.user.id);
    assert.equal(r.body.user.hasPassword, true);
    assert.equal(r.body.user.hasGoogle, true);
  });

  test('refus : mauvais aud, mauvais iss, expiré, e-mail non vérifié, jeton rejeté', async () => {
    for (const bad of [
      idToken({ aud: 'autre' }),
      idToken({ iss: 'evil.com' }),
      idToken({ exp: '1000' }),
      idToken({ sub: 'g-789', email: 'x@exemple.fr', email_verified: 'false' }),
      'pas-un-jeton-google-valide-du-tout'
    ]) {
      const r = await srv.api('POST', '/api/auth/google', { body: { idToken: bad } });
      assert.equal(r.status, 401, bad);
      assert.equal(r.body.error, 'bad_google_token');
    }
  });
});
