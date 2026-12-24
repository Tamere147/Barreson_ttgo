// Relais WebSocket téléphone -> écran.
// Écran     : /ws/ttgo?deviceId=<code>&key=<clé>&v=<version>
// Téléphone : /ws/phone?deviceId=<code>&token=<jeton>   (ou en-tête Authorization: Bearer)
// Chaque message du téléphone ('M' morceau, 'C' pochette, 'B'/'F'/'G' barres…) est retransmis
// tel quel aux écrans du même code. Les messages texte de l'écran sont son diagnostic (JSON).
//
// Le serveur envoie aussi à l'écran les pages choisies dans l'appli (paquet 'D', affichage.mjs) ; lui seul :
// un 'D' venant d'un téléphone est ignoré.
//
// Sécurité (voir design/BACKEND.md §6) :
// - écran lié à un compte : clé obligatoire et correcte (sinon close 4003) ; téléphone avec jeton du propriétaire (sinon 4001) ;
// - écran non lié : accepté comme avant (transition), la clé éventuelle est enregistrée/remplacée.
// Sans base (store = null) : mode transition, tous les écrans sont considérés non liés.
import { WebSocketServer } from 'ws';
import { sha256Hex, safeEqual } from './security.mjs';
import { normalizeDeviceKey } from './common.mjs';
import { configPacket, pageCount, parseAffichage } from './affichage.mjs';

const MAX_SOCKETS_PER_ROLE = 8;                 // par écran : au-delà on ferme la plus ancienne
const ROOM_IDLE_MS = 24 * 3600 * 1000;          // salle oubliée après 24 h sans activité
export const CLOSE_BAD_TOKEN = 4001;
export const CLOSE_BAD_KEY = 4003;

/** Version annoncée par l'écran : courte et sans caractères exotiques. */
function cleanVersion(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^[\w.+-]{1,32}$/.test(s) ? s : null;
}

/**
 * store : accès base (createDeviceStore) ou null ; verifyToken(jeton) → { sub } | null.
 */
export function createRelay({ store, verifyToken, log = console }) {
  const rooms = new Map(); // code -> salle
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  function room(id) {
    let r = rooms.get(id);
    if (!r) {
      r = { ttgos: new Set(), phones: new Set(), msgs: 0, relayed: 0, last: 0, lastType: '', ttgoConnexions: 0, diag: null, diagAt: 0, crashs: [], tel: null, telAt: 0, touched: Date.now() };
      rooms.set(id, r);
    }
    return r;
  }

  /** Diagnostic d'un écran (même contenu que l'ancien /relay/status). */
  function statusOf(id) {
    const r = rooms.get(id);
    return {
      deviceId: id,
      ttgoConnecte: r ? r.ttgos.size : 0,
      telephoneConnecte: r ? r.phones.size : 0,
      messagesRecusDuTel: r ? r.msgs : 0,
      messagesEnvoyesAuTtgo: r ? r.relayed : 0,
      dernierMessageIlYaSec: r && r.last ? Math.round((Date.now() - r.last) / 1000) : null,
      dernierType: r ? r.lastType : '',
      connexionsTtgo: r ? r.ttgoConnexions : 0,
      diagTtgo: r ? r.diag : null,
      diagIlYaSec: r && r.diagAt ? Math.round((Date.now() - r.diagAt) / 1000) : null,
      demarragesTtgo: r ? r.crashs : [],
      statsTelephone: r ? r.tel : null,
      statsTelephoneIlYaSec: r && r.telAt ? Math.round((Date.now() - r.telAt) / 1000) : null
    };
  }

  const isOnline = (id) => (rooms.get(id)?.ttgos.size ?? 0) > 0;

  // Route Express : /relay/status?deviceId=<code> — réservée aux écrans non liés
  async function statusHandler(req, res, next) {
    try {
      const id = String(req.query.deviceId || '').trim().toLowerCase();
      if (store && id) {
        const dev = await store.get(id);
        if (dev && dev.owner_id) {
          res.status(404).json({ error: 'device_not_found', message: 'Écran introuvable.' });
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(statusOf(id), null, 2));
    } catch (err) {
      next(err);
    }
  }

  // --- authentification avant l'ouverture du WebSocket ---

  /** Écran : renvoie { ok, keyHash } ou { ok:false, code }. */
  async function authScreen(id, rawKey, version) {
    const key = rawKey ? normalizeDeviceKey(rawKey) : null;
    if (rawKey && !key) return { ok: false, code: CLOSE_BAD_KEY };
    if (!store) return { ok: true, keyHash: key ? sha256Hex(key) : null };

    if (!key) {
      // ancien firmware sans clé : seulement si l'écran n'est lié à personne
      const dev = await store.get(id);
      if (dev && dev.owner_id) return { ok: false, code: CLOSE_BAD_KEY };
      if (dev) await store.touch(id, version);
      return { ok: true, keyHash: null };
    }

    const keyHash = sha256Hex(key);
    let dev = await store.get(id);
    if (!dev) {
      // premier contact : confiance, on enregistre la clé (sans écraser une insertion concurrente)
      await store.insertIfAbsent(id, keyHash, version);
      dev = await store.get(id);
      if (!dev) return { ok: false, code: CLOSE_BAD_KEY };
    }
    if (safeEqual(dev.key_hash, keyHash)) {
      await store.touch(id, version);
      return { ok: true, keyHash };
    }
    // clé différente : écran réinitialisé ? accepté seulement s'il n'est lié à personne,
    // qu'aucun écran n'est connecté avec l'ancienne clé et que celle-ci n'a pas été vue depuis 10 min
    // (sinon n'importe qui connaissant le code pourrait imposer sa clé puis s'approprier l'écran)
    if (!dev.owner_id && !hasScreenWithKey(id, dev.key_hash) &&
        await store.replaceKey(id, dev.key_hash, keyHash, version)) {
      log.log(`🔑 Nouvelle clé enregistrée pour l'écran ${id} (non lié)`);
      return { ok: true, keyHash };
    }
    return { ok: false, code: CLOSE_BAD_KEY };
  }

  /** Un écran est-il connecté avec cette clé (empreinte) ? */
  function hasScreenWithKey(id, keyHash) {
    const r = rooms.get(id);
    if (!r || !keyHash) return false;
    for (const ws of r.ttgos) if (ws.readyState === 1 && ws.keyHash === keyHash) return true;
    return false;
  }

  /** Téléphone : renvoie { ok, userId } ou { ok:false, code }. */
  async function authPhone(id, token) {
    const payload = token ? verifyToken(token) : null;
    if (!store) return { ok: true, userId: payload ? payload.sub : null };
    // jeton révoqué (reset, logout-all) ou compte supprimé → considéré comme absent
    let userId = null;
    if (payload) {
      const tv = await store.tokenVersion(payload.sub);
      if (tv !== null && (Number(payload.tv) || 0) === tv) userId = payload.sub;
    }
    const dev = await store.get(id);
    if (dev && dev.owner_id && userId !== dev.owner_id) return { ok: false, code: CLOSE_BAD_TOKEN };
    return { ok: true, userId };
  }

  async function onUpgrade(req, socket, head) {
    socket.on('error', () => {});
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    const m = url.pathname.match(/^\/ws\/(phone|ttgo)\/?$/);
    const deviceId = (url.searchParams.get('deviceId') || '').trim().toLowerCase();
    if (!m || !/^[a-z0-9_-]{4,40}$/.test(deviceId)) {
      socket.destroy();
      return;
    }
    const role = m[1];
    let verdict;
    try {
      if (role === 'ttgo') {
        verdict = await authScreen(deviceId, url.searchParams.get('key'), cleanVersion(url.searchParams.get('v')));
      } else {
        const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        verdict = await authPhone(deviceId, url.searchParams.get('token') || (bearer ? bearer[1].trim() : null));
      }
    } catch (err) {
      log.warn(`⚠️ Relais : base indisponible (${err.code || err.message})`);
      verdict = { ok: false, code: 1013 }; // « réessaie plus tard »
    }
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!verdict.ok) {
        // refus explicite : le client lit le code (4001 jeton, 4003 clé).
        // La bibliothèque WebSocket de l'écran ne transmet pas le code de fermeture :
        // on lui envoie aussi un message texte contenant le code, qu'il sait reconnaître.
        if (role === 'ttgo' && verdict.code === CLOSE_BAD_KEY) {
          try { ws.send(JSON.stringify({ refus: CLOSE_BAD_KEY, message: 'cle refusee (4003)' })); } catch {}
        }
        ws.close(verdict.code, verdict.code === CLOSE_BAD_TOKEN ? 'jeton requis' : verdict.code === CLOSE_BAD_KEY ? 'cle refusee' : 'reessayer');
        if (verdict.code !== 1013) log.log(`⛔ ${role === 'ttgo' ? 'Écran' : 'Téléphone'} refusé (${deviceId}) : ${verdict.code}`);
        return;
      }
      onConnection(ws, role, deviceId, verdict, cleanVersion(url.searchParams.get('v')));
    });
  }

  /** Garde au plus MAX_SOCKETS_PER_ROLE connexions : ferme la plus ancienne. */
  function addCapped(set, ws) {
    set.add(ws);
    while (set.size > MAX_SOCKETS_PER_ROLE) {
      const oldest = set.values().next().value;
      set.delete(oldest);
      try { oldest.close(1008, 'trop de connexions'); } catch {}
    }
  }

  function onConnection(ws, role, deviceId, verdict, version) {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    const r = room(deviceId);
    r.touched = Date.now();

    if (role === 'ttgo') {
      ws.keyHash = verdict.keyHash;
      ws.version = version;
      addCapped(r.ttgos, ws);
      r.ttgoConnexions++;
      log.log(`📟 TTGO connecté (${deviceId}) — ${r.ttgos.size} écran(s)`);
      pushConfig(deviceId);
      // 🩺 rapport de l'écran (texte JSON) : version, RAM, cause du dernier redémarrage, plantage
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const txt = data.toString().slice(0, 2000);
        let d;
        try { d = JSON.parse(txt); } catch { d = { brut: txt }; }
        r.diag = d;
        r.diagAt = Date.now();
        r.touched = r.diagAt;
        if (d && d.boot) {
          r.crashs.unshift({ le: new Date().toISOString(), version: d.v, reset: d.reset, avantReset: d.avantReset, crash: d.crash });
          r.crashs = r.crashs.slice(0, 10);
          log.log(`🩺 TTGO ${deviceId} démarré : ${d.reset}${d.crash ? ' — ' + d.crash : ''}`);
        }
        // ancien firmware sans ?v= : la version vient du diagnostic
        const v = d && cleanVersion(typeof d.v === 'string' ? d.v : d.v != null ? String(d.v) : null);
        if (store && v && v !== ws.version) {
          ws.version = v;
          store.touch(deviceId, v).catch(() => {});
          pushConfig(deviceId);
        }
      });
      ws.on('close', () => {
        r.ttgos.delete(ws);
        r.touched = Date.now();
        if (store) store.touch(deviceId, null).catch(() => {});
        log.log(`📟 TTGO déconnecté (${deviceId})`);
      });
      return;
    }

    ws.userId = verdict.userId;
    addCapped(r.phones, ws);
    log.log(`📱 Téléphone connecté (${deviceId})`);
    ws.on('close', () => {
      r.phones.delete(ws);
      r.touched = Date.now();
      log.log(`📱 Téléphone déconnecté (${deviceId})`);
    });
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length === 0 || buf[0] === 0x44) return;
      r.msgs++;
      r.last = Date.now();
      r.lastType = String.fromCharCode(buf[0]);
      // 'M' : infos du morceau ; l'appli y joint ses stats d'envoi (diagnostic)
      if (buf[0] === 0x4D) {
        try {
          const j = JSON.parse(buf.subarray(1).toString('utf8'));
          if (j && j.lb) { r.tel = j.lb; r.telAt = Date.now(); }
        } catch {}
      }
      // barres ('B'/'F'/'G') : jamais de file d'attente (sinon retard), le reste peut attendre un peu
      const isBars = buf[0] === 0x42 || buf[0] === 0x46 || buf[0] === 0x47;
      const limit = isBars ? 64 : 32 * 1024;
      for (const client of r.ttgos) {
        // si l'écran n'arrive pas à suivre, on saute des images plutôt que d'empiler
        if (client.readyState === 1 && client.bufferedAmount < limit) {
          client.send(buf, { binary: true });
          r.relayed++;
        }
      }
    });
  }

  /**
   * Paquet du serveur aux écrans connectés qui le comprennent ; renvoie leur nombre.
   * packetFor(version) : le paquet pour un écran de cette version, ou null.
   */
  function sendToScreens(id, packetFor) {
    let n = 0;
    for (const ws of rooms.get(id)?.ttgos ?? []) {
      const packet = ws.readyState === 1 && pageCount(ws.version) > 0 ? packetFor(ws.version) : null;
      if (!packet) continue;
      ws.send(packet, { binary: true });
      n++;
    }
    return n;
  }

  /**
   * Envoie à l'écran s'il est lié à un compte et ses pages (relus en base). L'un après l'autre pour un même écran :
   * le dernier envoi porte toujours le dernier réglage. Ne rejette jamais.
   */
  function pushConfig(id) {
    const r = rooms.get(id);
    if (!store || !r || r.ttgos.size === 0) return Promise.resolve();
    r.push = (r.push ?? Promise.resolve()).then(async () => {
      const dev = await store.get(id);
      if (!dev) return;
      const cfg = parseAffichage(dev.affichage);
      sendToScreens(id, (version) => configPacket(!!dev.owner_id, cfg, version));
    }).catch((err) => log.warn(`⚠️ Relais : réglage des pages non envoyé (${err.code || err.message})`));
    return r.push;
  }

  /** Après association : ferme les téléphones d'autres comptes et les écrans à l'ancienne clé. */
  function onDeviceClaimed(id, ownerId, keyHash) {
    const r = rooms.get(id);
    if (!r) return;
    for (const ws of r.phones) {
      if (ws.userId !== ownerId) ws.close(CLOSE_BAD_TOKEN, 'jeton requis');
    }
    for (const ws of r.ttgos) {
      if (!ws.keyHash || ws.keyHash !== keyHash) ws.close(CLOSE_BAD_KEY, 'cle refusee');
    }
  }

  /** Jetons d'un compte révoqués : on coupe ses téléphones connectés. */
  function onTokensRevoked(userId) {
    for (const r of rooms.values()) {
      for (const ws of r.phones) if (ws.userId === userId) ws.close(CLOSE_BAD_TOKEN, 'jeton revoque');
    }
  }

  // Ping toutes les 20 s : garde la connexion ouverte derrière Koyeb et coupe les morts
  const pingTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 20000);

  // Ménage : oublie les salles vides et inactives (évite une croissance sans fin de la mémoire)
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, r] of rooms) {
      if (r.ttgos.size === 0 && r.phones.size === 0 && now - Math.max(r.touched, r.last) > ROOM_IDLE_MS) rooms.delete(id);
    }
  }, 10 * 60 * 1000);
  sweepTimer.unref?.();

  return {
    attach(server) {
      server.on('upgrade', (req, socket, head) => { onUpgrade(req, socket, head); });
      log.log(`📱 Relais téléphone actif sur /ws/phone et /ws/ttgo${store ? '' : ' (mode transition : écrans non liés)'}`);
    },
    statusHandler,
    statusOf,
    isOnline,
    hasScreenWithKey,
    onDeviceClaimed,
    onTokensRevoked,
    sendToScreens,
    pushConfig,
    close() {
      clearInterval(pingTimer);
      clearInterval(sweepTimer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    }
  };
}
