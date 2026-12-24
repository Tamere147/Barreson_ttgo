// Écrans : accès base pour le relais, et routes /api/devices (liste, association par QR, renommage…).
import express from 'express';
import {
  apiError, asyncRoute, limitByIp, cleanName, normalizeDeviceCode, normalizeDeviceKey, iso
} from './common.mjs';
import { sha256Hex, safeEqual } from './security.mjs';
import { requireUser } from './auth.mjs';
import { validateAffichage, commandPacket, parseAffichage, publicAffichage, withRevision } from './affichage.mjs';

const DEFAULT_NAME = 'Mon écran';
// une nouvelle clé ne remplace l'ancienne que si celle-ci n'a pas été vue depuis ce délai
export const KEY_REPLACE_DELAY_MS = 10 * 60 * 1000;

/** Accès base utilisé par le relais WebSocket. */
export function createDeviceStore(db) {
  return {
    async get(id) {
      const { rows } = await db.query('select id, key_hash, owner_id, last_seen, affichage from devices where id = $1', [id]);
      return rows[0] || null;
    },
    /** Premier contact : enregistre la clé (ne fait rien si l'écran existe déjà). */
    async insertIfAbsent(id, keyHash, version) {
      await db.query(
        `insert into devices (id, key_hash, version, last_seen) values ($1, $2, $3, now())
         on conflict (id) do nothing`,
        [id, keyHash, version ?? null]
      );
    },
    /** Écran vu : met à jour last_seen (et la version si elle est connue). */
    async touch(id, version) {
      await db.query(
        'update devices set last_seen = now(), version = coalesce($2, version) where id = $1',
        [id, version ?? null]
      );
    },
    /**
     * Écran réinitialisé (nouvelle clé) : remplacée seulement si l'écran n'est lié à personne
     * et que l'ancienne clé n'a pas été vue depuis KEY_REPLACE_DELAY_MS.
     */
    async replaceKey(id, oldKeyHash, keyHash, version) {
      const r = await db.query(
        `update devices set key_hash = $3, last_seen = now(), version = coalesce($4, version)
         where id = $1 and key_hash = $2 and owner_id is null and (last_seen is null or last_seen < $5)`,
        [id, oldKeyHash, keyHash, version ?? null, new Date(Date.now() - KEY_REPLACE_DELAY_MS)]
      );
      return r.rowCount > 0;
    },
    /** Version des jetons d'un compte (null si le compte n'existe plus). */
    async tokenVersion(userId) {
      const { rows } = await db.query('select token_version from users where id = $1', [userId]);
      return rows[0] ? Number(rows[0].token_version) || 0 : null;
    }
  };
}

/**
 * Routes /api/devices.
 * ctx = { db, jwtSecret, limiter, relay }
 */
export function createDevicesRouter(ctx) {
  const { db, relay } = ctx;
  const router = express.Router();
  const auth = requireUser(ctx);

  const toJson = (row) => ({
    id: row.id,
    name: row.name,
    online: relay.isOnline(row.id),
    version: row.version ?? null,
    lastSeen: iso(row.last_seen),
    affichage: publicAffichage(parseAffichage(row.affichage))
  });

  // Écran du compte connecté, sinon 404 (on ne révèle pas l'existence des écrans des autres)
  async function ownedDevice(req) {
    const id = String(req.params.id || '').toLowerCase();
    const { rows: [row] } = await db.query(
      'select * from devices where id = $1 and owner_id = $2', [id, req.user.id]
    );
    if (!row) throw apiError(404, 'device_not_found');
    return row;
  }

  router.get('/devices', auth, asyncRoute(async (req, res) => {
    const { rows } = await db.query(
      'select * from devices where owner_id = $1 order by first_seen', [req.user.id]
    );
    res.json(rows.map(toJson));
  }));

  // Association : code + clé lus dans le QR affiché par l'écran
  router.post('/devices/claim', limitByIp(ctx.limiter, 'claim'), auth, asyncRoute(async (req, res) => {
    const code = normalizeDeviceCode(req.body?.code);
    const key = normalizeDeviceKey(req.body?.key);
    if (!code || !key) throw apiError(400, 'bad_qr');
    let name = null;
    if (req.body?.name !== undefined && req.body?.name !== null && req.body?.name !== '') {
      name = cleanName(req.body.name);
      if (!name) throw apiError(400, 'bad_name');
    }

    const { rows: [dev] } = await db.query('select * from devices where id = $1', [code]);
    if (!dev) throw apiError(404, 'unknown_device');
    if (!safeEqual(sha256Hex(key), dev.key_hash)) throw apiError(403, 'bad_key');
    if (dev.owner_id && dev.owner_id !== req.user.id) throw apiError(409, 'owned_by_other');
    // preuve de présence : l'écran doit être connecté au relais avec cette clé à cet instant
    if (dev.owner_id !== req.user.id && !relay.hasScreenWithKey(code, dev.key_hash)) {
      throw apiError(503, 'device_offline');
    }

    // mise à jour conditionnelle : évite qu'un autre compte le prenne au même instant
    const { rows: [row] } = await db.query(
      `update devices set owner_id = $1, name = coalesce($2, name)
       where id = $3 and key_hash = $4 and (owner_id is null or owner_id = $1) returning *`,
      [req.user.id, name, code, dev.key_hash]
    );
    if (!row) throw apiError(409, 'owned_by_other');
    // l'écran est désormais protégé : on coupe les connexions non autorisées
    relay.onDeviceClaimed(code, req.user.id, row.key_hash);
    relay.pushConfig(code);                     // l'écran quitte son QR
    res.json({ device: toJson(row) });
  }));

  router.patch('/devices/:id', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    const name = cleanName(req.body?.name);
    if (!name) throw apiError(400, 'bad_name');
    const { rows: [row] } = await db.query(
      'update devices set name = $1 where id = $2 and owner_id = $3 returning *', [name, dev.id, req.user.id]
    );
    if (!row) throw apiError(404, 'device_not_found');
    res.json({ device: toJson(row) });
  }));

  // Délier l'écran (il redevient accessible sans compte, comme pendant la transition)
  router.delete('/devices/:id', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    await db.query(
      'update devices set owner_id = null, name = $1, affichage = null where id = $2 and owner_id = $3',
      [DEFAULT_NAME, dev.id, req.user.id]
    );
    relay.pushConfig(dev.id);                   // l'écran remontre son QR
    res.status(204).end();
  }));

  // Pages affichées (affichage.mjs) : gardées par écran, appliquées tout de suite ou à sa prochaine connexion
  router.put('/devices/:id/affichage', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    const cfg = withRevision(validateAffichage(req.body), parseAffichage(dev.affichage));
    const { rows: [row] } = await db.query(
      'update devices set affichage = $1 where id = $2 and owner_id = $3 returning *',
      [JSON.stringify(cfg), dev.id, req.user.id]
    );
    if (!row) throw apiError(404, 'device_not_found');
    await relay.pushConfig(dev.id);
    res.json({ device: toJson(row) });
  }));

  // Montrer une page maintenant, ou redémarrer pour se mettre à jour
  router.post('/devices/:id/commande', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    const packetFor = commandPacket(req.body);
    if (!relay.isOnline(dev.id)) throw apiError(503, 'screen_offline');
    if (relay.sendToScreens(dev.id, packetFor) === 0) throw apiError(409, 'screen_too_old');
    res.status(204).end();
  }));

  router.get('/devices/:id/status', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    res.set('Cache-Control', 'no-store').json(relay.statusOf(dev.id));
  }));

  return router;
}
