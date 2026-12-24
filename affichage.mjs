// Pages affichées par un écran, choisies dans l'appli (un écran sans bouton se règle entièrement d'ici).
//   PUT  /api/devices/:id/affichage : { mode, page, musique, repos, duree } -> gardé en base, envoyé à l'écran
//   POST /api/devices/:id/commande  : { action: 'montrer', page } ou { action: 'maj' } (rien n'est gardé)
// Le relais renvoie le réglage à chaque connexion de l'écran : il marche téléphone éteint, après une coupure…
//
// Paquets 'D' serveur -> écran (firmware 1.4.7+, voir deco.h ; un ancien écran les ignore) :
//   'D' 1 drapeaux mode page musique repos durée(u16 LE) révision(u16 LE)   (11 octets)
//        drapeaux : bit0 = lié à un compte (sinon l'écran montre son QR), bit1 = réglage présent
//        1.4.8+ : + musique et repos, pages 8 à 15 (13 octets)
//   'D' 2 page                                                               montre cette page maintenant
//   'D' 3                                                                    redémarre pour se mettre à jour
import crypto from 'node:crypto';
import { apiError } from './common.mjs';

/** Pages, dans l'ordre du firmware (PAGE_ORDER) ; les trois dernières depuis l'écran 1.4.8. */
export const PAGES = ['musique', 'paroles', 'pochette', 'horloge', 'meteo', 'previsions', 'ciel', 'volets', 'vinyle'];
/** Page la plus proche, pour un écran qui n'a pas encore la nouvelle. */
const PROCHE = { ciel: 'meteo', volets: 'horloge', vinyle: 'pochette' };
const MODES = ['fixe', 'auto'];
const MIN_S = 5;
const MAX_S = 3600;

const bad = () => apiError(400, 'bad_affichage');

/** Liste de pages : 1 à 9 noms connus, sans doublon, remise dans l'ordre. */
function pageList(v) {
  if (!Array.isArray(v) || v.length < 1 || v.length > PAGES.length || v.some((p) => !PAGES.includes(p))) throw bad();
  return PAGES.filter((p) => v.includes(p));
}

/** Corps d'un PUT -> réglage propre ; lève 400 bad_affichage. */
export function validateAffichage(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad();
  if (!MODES.includes(body.mode) || !PAGES.includes(body.page)) throw bad();
  if (!Number.isInteger(body.duree) || body.duree < MIN_S || body.duree > MAX_S) throw bad();
  return { mode: body.mode, page: body.page, musique: pageList(body.musique), repos: pageList(body.repos), duree: body.duree };
}

/** Corps d'un POST commande -> (version de l'écran) => paquet, null s'il n'a pas cette page ; lève 400 bad_affichage. */
export function commandPacket(body) {
  if (body?.action === 'maj') return () => Buffer.from([0x44, 3]);
  if (body?.action === 'montrer') {
    const i = PAGES.indexOf(body.page);
    if (i >= 0) return (version) => (i < pageCount(version) ? Buffer.from([0x44, 2, i]) : null);
  }
  throw bad();
}

/** Colonne de la base (texte JSON) -> réglage, null si absent ou illisible. */
export function parseAffichage(text) {
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    return { ...validateAffichage(j), rev: Number.isInteger(j.rev) ? j.rev : 1 };
  } catch { return null; }
}

/** Réglage à ranger, avec une révision différente de la précédente (l'écran n'applique que du nouveau), jamais 0. */
export function withRevision(cfg, previous) {
  let rev;
  do rev = crypto.randomInt(1, 0x10000); while (rev === previous?.rev);   // au hasard : deux envois simultanés diffèrent
  return { ...cfg, rev };
}

/** Nombre de pages que ce firmware sait afficher sur demande : 0 (ne comprend pas les paquets 'D'), 6 (1.4.7) ou 9. */
export function pageCount(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  const v = m ? Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]) : 0;
  return v >= 1_004_008 ? PAGES.length : v >= 1_004_007 ? 6 : 0;
}

/** Paquet 'D' 1 pour un écran de cette version : est-il lié, et son réglage. */
export function configPacket(linked, cfg, version) {
  const known = pageCount(version);
  const index = (p) => { const i = PAGES.indexOf(p); return i < known ? i : PAGES.indexOf(PROCHE[p]); };
  const mask = (names) => names.reduce((m, p) => m | (1 << index(p)), 0);
  const b = Buffer.alloc(known > 6 ? 13 : 11);
  b[0] = 0x44;
  b[1] = 1;
  b[2] = (linked ? 1 : 0) | (linked && cfg ? 2 : 0);
  if (linked && cfg) {
    b[3] = MODES.indexOf(cfg.mode);
    b[4] = index(cfg.page);
    b[5] = mask(cfg.musique) & 0xff;
    b[6] = mask(cfg.repos) & 0xff;
    b.writeUInt16LE(cfg.duree, 7);
    b.writeUInt16LE(cfg.rev, 9);
    if (known > 6) {
      b[11] = mask(cfg.musique) >> 8;
      b[12] = mask(cfg.repos) >> 8;
    }
  }
  return b;
}

/** Ce que l'appli voit (sans la révision). */
export function publicAffichage(cfg) {
  if (!cfg) return null;
  const { rev, ...rest } = cfg;
  return rest;
}
