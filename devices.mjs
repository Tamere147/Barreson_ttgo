// Écrans : accès base pour le relais, et routes /api/devices (liste, association par QR, renommage…).
import express from 'express';
import {
  apiError, asyncRoute, limitByIp, cleanName, normalizeDeviceCode, normalizeDeviceKey, iso
} from './common.mjs';
import { sha256Hex, safeEqual } from './security.mjs';
import { requireUser } from './auth.mjs';

const DEFAULT_NAME = 'Mon écran';

/** Accès base utilisé par le relais WebSocket. */
export function createDeviceStore(db) {
  return {
    async get(id) {
      const { rows } = await db.query('select id, key_hash, owner_id from devices where id = $1', [id]);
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
    /** Écran réinitialisé (nouvelle clé) : remplacé seulement s'il n'est lié à personne. */
    async replaceKey(id, keyHash, version) {
      const r = await db.query(
        `update devices set key_hash = $2, last_seen = now(), version = coalesce($3, version)
         where id = $1 and owner_id is null`,
        [id, keyHash, version ?? null]
      );
      return r.rowCount > 0;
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
    lastSeen: iso(row.last_seen)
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

    // mise à jour conditionnelle : évite qu'un autre compte le prenne au même instant
    const { rows: [row] } = await db.query(
      `update devices set owner_id = $1, name = coalesce($2, name)
       where id = $3 and key_hash = $4 and (owner_id is null or owner_id = $1) returning *`,
      [req.user.id, name, code, dev.key_hash]
    );
    if (!row) throw apiError(409, 'owned_by_other');
    // l'écran est désormais protégé : on coupe les connexions non autorisées
    relay.onDeviceClaimed(code, req.user.id, row.key_hash);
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
      'update devices set owner_id = null, name = $1 where id = $2 and owner_id = $3',
      [DEFAULT_NAME, dev.id, req.user.id]
    );
    res.status(204).end();
  }));

  router.get('/devices/:id/status', auth, asyncRoute(async (req, res) => {
    const dev = await ownedDevice(req);
    res.set('Cache-Control', 'no-store').json(relay.statusOf(dev.id));
  }));

  return router;
}
