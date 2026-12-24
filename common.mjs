// Petits outils partagés : erreurs JSON de l'API, limites anti-abus en mémoire, validations.

/** Erreur « métier » renvoyée telle quelle au client : { error, message }. */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(code);
    this.status = status;
    this.code = code;
    this.userMessage = message;
  }
}

// Messages français par défaut pour chaque code d'erreur
export const MESSAGES = {
  api_disabled: 'Les comptes ne sont pas encore disponibles sur ce serveur.',
  bad_json: 'Requête invalide.',
  bad_request: 'Requête invalide.',
  too_large: 'Requête trop volumineuse.',
  not_found: 'Introuvable.',
  server_error: 'Erreur du serveur, réessaie dans un instant.',
  unauthorized: 'Session expirée. Reconnecte-toi.',
  too_many_requests: "Trop d'essais. Réessaie dans quelques minutes.",
  invalid_email: 'Adresse e-mail invalide.',
  weak_password: 'Le mot de passe doit contenir au moins 8 caractères.',
  email_taken: 'Un compte existe déjà avec cette adresse e-mail.',
  bad_credentials: 'E-mail ou mot de passe incorrect.',
  bad_google_token: 'Connexion Google impossible. Réessaie.',
  google_disabled: "La connexion Google n'est pas disponible pour le moment.",
  mail_disabled: "L'envoi d'e-mails n'est pas disponible pour le moment.",
  bad_code: 'Code incorrect.',
  code_expired: 'Ce code a expiré. Demande un nouveau code.',
  bad_qr: 'QR code non reconnu. Scanne le QR affiché sur l’écran Barreson.',
  unknown_device: "Cet écran ne s'est encore jamais connecté. Allume-le, vérifie son Wi-Fi puis réessaie.",
  bad_key: "Ce QR code ne correspond pas à l'écran. Rescanne le QR affiché sur l'écran.",
  owned_by_other: 'Cet écran est déjà associé à un autre compte.',
  device_offline: "L'écran n'est pas connecté. Vérifie qu'il est allumé et relié au Wi-Fi (le QR doit être affiché), puis réessaie.",
  device_not_found: 'Écran introuvable.',
  bad_name: 'Nom invalide (1 à 40 caractères).',
  bad_calage: 'Calage des paroles invalide.',
  bad_lecture: 'Morceau en lecture invalide.',
  bad_affichage: "Réglage d'affichage invalide.",
  screen_offline: "L'écran est hors ligne.",
  screen_too_old: "Cet écran doit d'abord se mettre à jour : débranche-le, puis rebranche-le."
};

export function apiError(status, code, message) {
  return new ApiError(status, code, message ?? MESSAGES[code] ?? MESSAGES.bad_request);
}

export function sendError(res, status, code, message) {
  res.status(status).json({ error: code, message: message ?? MESSAGES[code] ?? '' });
}

/** Enveloppe un gestionnaire async pour qu'Express reçoive ses erreurs. */
export function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/**
 * Limiteur à fenêtre fixe en mémoire : max essais par clé et par fenêtre.
 * hit(clé) → true si autorisé.
 */
export function createRateLimiter({ max, windowMs, maxKeys = 100_000 }) {
  const hits = new Map(); // clé -> { count, resetAt }
  const sweep = () => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  };
  const timer = setInterval(sweep, Math.min(windowMs, 60_000));
  timer.unref?.();
  return {
    hit(key) {
      const now = Date.now();
      let e = hits.get(key);
      if (!e || e.resetAt <= now) {
        if (hits.size >= maxKeys) sweep();
        if (hits.size >= maxKeys) hits.clear(); // garde-fou mémoire
        e = { count: 0, resetAt: now + windowMs };
        hits.set(key, e);
      }
      e.count++;
      return e.count <= max;
    },
    stop() { clearInterval(timer); hits.clear(); }
  };
}

/** Middleware : limite par IP (et par nom de route) avec le limiteur donné. */
export function limitByIp(limiter, name) {
  return (req, res, next) => {
    if (limiter.hit(`${name}:${req.ip}`)) return next();
    sendError(res, 429, 'too_many_requests');
  };
}

// --- validations ---

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

/** E-mail normalisé (minuscules, sans espaces) ou null s'il est invalide. */
export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const e = value.trim().toLowerCase();
  if (e.length < 5 || e.length > 254 || !EMAIL_RE.test(e)) return null;
  return e;
}

/** Mot de passe acceptable : chaîne de 8 à 200 caractères. */
export function isStrongEnough(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 200;
}

/** Nom d'écran nettoyé (1 à 40 caractères, sans caractères de contrôle) ou null. */
export function cleanName(value) {
  if (typeof value !== 'string') return null;
  const n = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (n.length < 1 || n.length > 40) return null;
  return n;
}

/** Code d'écran : 12 hex minuscules (espaces, « : » et « - » tolérés à la saisie). */
export function normalizeDeviceCode(value) {
  if (typeof value !== 'string') return null;
  const c = value.replace(/[\s:-]/g, '').toLowerCase();
  return /^[0-9a-f]{12}$/.test(c) ? c : null;
}

/** Clé secrète d'écran : 32 hex minuscules. */
export function normalizeDeviceKey(value) {
  if (typeof value !== 'string') return null;
  const k = value.trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(k) ? k : null;
}

/** Date → texte ISO (ou null). */
export function iso(d) {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
