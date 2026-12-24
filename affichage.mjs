// Pages affichées par un écran, choisies dans l'appli (un écran sans bouton se règle entièrement d'ici).
//   PUT  /api/devices/:id/affichage : { mode, page, musique, repos, duree } -> gardé en base, envoyé à l'écran
//   POST /api/devices/:id/commande  : { action: 'montrer', page } ou { action: 'maj' } (rien n'est gardé)
// Le relais renvoie le réglage à chaque connexion de l'écran : il marche téléphone éteint, après une coupure…
//
// Paquets 'D' serveur -> écran (firmware 1.4.7+, voir deco.h ; un ancien écran les ignore) :
//   'D' 1 drapeaux mode page musique repos durée(u16 LE) révision(u16 LE)   (11 octets)
//        drapeaux : bit0 = lié à un compte (sinon l'écran montre son QR), bit1 = réglage présent
//   'D' 2 page                                                               montre cette page maintenant
//   'D' 3                                                                    redémarre pour se mettre à jour
import crypto from 'node:crypto';
import { apiError } from './common.mjs';

/** Pages, dans l'ordre du firmware (PAGE_ORDER). */
export const PAGES = ['musique', 'paroles', 'pochette', 'horloge', 'meteo', 'previsions'];
const MODES = ['fixe', 'auto'];
const MIN_S = 5;
const MAX_S = 3600;

const bad = () => apiError(400, 'bad_affichage');

/** Liste de pages : 1 à 6 noms connus, sans doublon, remise dans l'ordre. */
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

/** Corps d'un POST commande -> paquet à envoyer ; lève 400 bad_affichage. */
export function commandPacket(body) {
  if (body?.action === 'maj') return Buffer.from([0x44, 3]);
  if (body?.action === 'montrer') {
    const i = PAGES.indexOf(body.page);
    if (i >= 0) return Buffer.from([0x44, 2, i]);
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

/** Firmware qui comprend les paquets 'D' (1.4.7 et plus). */
export function supportsPages(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  return !!m && Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]) >= 1_004_007;
}

const mask = (names) => names.reduce((m, p) => m | (1 << PAGES.indexOf(p)), 0);

/** Paquet 'D' 1 : l'écran est-il lié, et son réglage. */
export function configPacket(linked, cfg) {
  const b = Buffer.alloc(11);
  b[0] = 0x44;
  b[1] = 1;
  b[2] = (linked ? 1 : 0) | (linked && cfg ? 2 : 0);
  if (linked && cfg) {
    b[3] = MODES.indexOf(cfg.mode);
    b[4] = PAGES.indexOf(cfg.page);
    b[5] = mask(cfg.musique);
    b[6] = mask(cfg.repos);
    b.writeUInt16LE(cfg.duree, 7);
    b.writeUInt16LE(cfg.rev, 9);
  }
  return b;
}

/** Ce que l'appli voit (sans la révision). */
export function publicAffichage(cfg) {
  if (!cfg) return null;
  const { rev, ...rest } = cfg;
  return rest;
}
