// Vérification d'un ID token Google (connexion depuis l'appli Android).
import { normalizeEmail } from './common.mjs';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

/**
 * Vérifie l'ID token via https://oauth2.googleapis.com/tokeninfo (Google contrôle la signature),
 * puis contrôle aud, iss, exp et email_verified.
 * Renvoie { sub, email } (email null si absent) ou null si le jeton est refusé.
 */
export async function verifyGoogleIdToken(idToken, clientId, fetchImpl = globalThis.fetch) {
  if (typeof idToken !== 'string' || idToken.length < 20 || idToken.length > 4096) return null;
  const res = await fetchImpl(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
    { signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) return null;
  const c = await res.json();
  if (!c || c.aud !== clientId) return null;
  if (!ISSUERS.has(c.iss)) return null;
  const exp = Number(c.exp);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) return null;
  if (typeof c.sub !== 'string' || !c.sub || c.sub.length > 255) return null;
  let email = null;
  if (c.email) {
    // e-mail présent mais non vérifié : on refuse (sinon risque d'usurpation de compte)
    const verified = c.email_verified === true || c.email_verified === 'true';
    if (!verified) return null;
    email = normalizeEmail(c.email);
  }
  return { sub: c.sub, email };
}
