// 📱 Relais téléphone -> TTGO (WebSocket)
// L'appli Android "Barreson Bridge" se connecte sur  /ws/phone?deviceId=<id>
// Le TTGO se connecte sur                           /ws/ttgo?deviceId=<id>
// Chaque message binaire du téléphone ('M' morceau, 'C' pochette, 'B' barres)
// est retransmis tel quel aux TTGO du même deviceId.
import { WebSocketServer } from 'ws';

const rooms = new Map(); // deviceId -> { ttgos: Set, phones: Set }

function room(id) {
  let r = rooms.get(id);
  if (!r) {
    r = { ttgos: new Set(), phones: new Set(), msgs: 0, relayed: 0, last: 0, lastType: '', ttgoConnexions: 0, diag: null, diagAt: 0, crashs: [], tel: null, telAt: 0 };
    rooms.set(id, r);
  }
  return r;
}

export function attachPhoneRelay(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  // Page de diagnostic : /relay/status?deviceId=<id>
  const others = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.url && req.url.startsWith('/relay/status')) {
      const u = new URL(req.url, 'http://localhost');
      const id = (u.searchParams.get('deviceId') || '').trim().toLowerCase();
      const r = rooms.get(id);
      const body = {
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
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body, null, 2));
      return;
    }
    for (const l of others) l.call(server, req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    const m = url.pathname.match(/^\/ws\/(phone|ttgo)\/?$/);
    const deviceId = (url.searchParams.get('deviceId') || '').trim().toLowerCase();
    if (!m || !/^[a-z0-9_-]{4,40}$/.test(deviceId)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, m[1], deviceId));
  });

  // Ping toutes les 20 s : garde la connexion ouverte derrière Koyeb et coupe les morts
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 20000);
  wss.on('close', () => clearInterval(timer));

  console.log('📱 Relais téléphone actif sur /ws/phone et /ws/ttgo');
}

function onConnection(ws, role, deviceId) {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  const r = room(deviceId);

  if (role === 'ttgo') {
    r.ttgos.add(ws);
    r.ttgoConnexions++;
    console.log(`📟 TTGO connecté (${deviceId}) — ${r.ttgos.size} écran(s)`);
    // 🩺 rapport du TTGO (texte JSON) : version, RAM, cause du dernier redémarrage, plantage
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const txt = data.toString().slice(0, 2000);
      let d;
      try { d = JSON.parse(txt); } catch { d = { brut: txt }; }
      r.diag = d;
      r.diagAt = Date.now();
      if (d && d.boot) {
        r.crashs.unshift({ le: new Date().toISOString(), version: d.v, reset: d.reset, avantReset: d.avantReset, crash: d.crash });
        r.crashs = r.crashs.slice(0, 10);
        console.log(`🩺 TTGO ${deviceId} démarré : ${d.reset}${d.crash ? ' — ' + d.crash : ''}`);
      }
    });
    ws.on('close', () => {
      r.ttgos.delete(ws);
      console.log(`📟 TTGO déconnecté (${deviceId})`);
    });
    return;
  }

  r.phones.add(ws);
  console.log(`📱 Téléphone connecté (${deviceId})`);
  ws.on('close', () => {
    r.phones.delete(ws);
    console.log(`📱 Téléphone déconnecté (${deviceId})`);
  });
  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length === 0) return;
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
      // si le TTGO n'arrive pas à suivre, on saute des images plutôt que d'empiler
      if (client.readyState === 1 && client.bufferedAmount < limit) {
        client.send(buf, { binary: true });
        r.relayed++;
      }
    }
  });
}
