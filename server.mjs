// Point d'entrée en production (Koyeb) : lit la configuration, prépare la base, écoute sur PORT.
import { createApp } from './app.mjs';
import { createPool, initSchema } from './db.mjs';
import { createResendMailer } from './mail.mjs';

const env = process.env;
const port = Number(env.PORT) || 3000;

let db = null;
let jwtSecret = env.JWT_SECRET || null;

if (jwtSecret && jwtSecret.length < 32) {
  console.warn('⚠️ JWT_SECRET trop court (32 caractères minimum, 64 conseillés) : API désactivée.');
  jwtSecret = null;
}

if (env.DATABASE_URL && jwtSecret) {
  db = createPool(env.DATABASE_URL);
  // la base peut mettre quelques secondes à se réveiller (Neon) : quelques essais avant d'abandonner
  for (let essai = 1; ; essai++) {
    try {
      await initSchema(db);
      console.log('🗄️ Base prête (tables vérifiées)');
      break;
    } catch (err) {
      console.error(`⚠️ Base injoignable (essai ${essai}/5) : ${err.code || err.message}`);
      if (essai >= 5) {
        // on ne démarre pas en mode dégradé : les écrans liés seraient exposés sans contrôle
        console.error('💥 Abandon : vérifie DATABASE_URL.');
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 2000 * essai));
    }
  }
} else {
  const manque = [!env.DATABASE_URL && 'DATABASE_URL', !jwtSecret && 'JWT_SECRET'].filter(Boolean).join(', ');
  console.warn(`⚠️ ${manque} absent(s) : API /api désactivée (503), relais en mode transition.`);
}

const mailer = createResendMailer({ apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM });
if (db && !mailer) console.warn('ℹ️ RESEND_API_KEY / MAIL_FROM absents : « mot de passe oublié » désactivé.');
if (db && !env.GOOGLE_CLIENT_ID) console.warn('ℹ️ GOOGLE_CLIENT_ID absent : connexion Google désactivée.');

const instance = createApp({
  db,
  jwtSecret,
  googleClientId: env.GOOGLE_CLIENT_ID || null,
  mailer,
  trustProxy: env.TRUST_PROXY !== undefined ? parseTrustProxy(env.TRUST_PROXY) : 1
});

instance.server.listen(port, () => {
  console.log(`🚀 Serveur Barreson sur le port ${port}${instance.apiEnabled ? '' : ' (API désactivée)'}`);
});

// Arrêt propre lors d'un redéploiement
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`👋 ${sig} : arrêt`);
    setTimeout(() => process.exit(0), 5000).unref();
    try { await instance.close(); } catch {}
    try { await db?.end(); } catch {}
    process.exit(0);
  });
}

function parseTrustProxy(v) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  return /^\d+$/.test(v) ? Number(v) : v;
}
