# Serveur Barreson

Serveur Node.js (Express + `ws` + `pg`) de l'écran Barreson :
comptes (e-mail/mot de passe, Google), association des écrans par QR, relais WebSocket
téléphone → écran, mises à jour OTA du firmware. Contrat complet : `design/BACKEND.md` (dépôt barreson-bridge).

## Fichiers
| Fichier | Rôle |
|---|---|
| `server.mjs` | point d'entrée : lit l'environnement, crée les tables, écoute sur `PORT` |
| `app.mjs` | assemble Express, l'API et le relais (utilisé aussi par les tests) |
| `auth.mjs` | `/api/auth/*`, `/api/me` |
| `devices.mjs` | `/api/devices/*` + accès base pour le relais |
| `relay.mjs` | WebSocket `/ws/ttgo`, `/ws/phone`, `/relay/status` |
| `ota.mjs` | `/firmware/version.txt`, `/firmware/latest.bin` (inchangés) |
| `security.mjs` | scrypt, JWT HS256, sha256 |
| `mail.mjs`, `google.mjs`, `db.mjs`, `common.mjs` | Resend, vérification Google, schéma SQL, outils |
| `firmware/` | `maj.bin` + `firmware.json` (OTA : toujours les pousser dans le même commit) |

## Variables d'environnement
| Variable | Obligatoire | Rôle |
|---|---|---|
| `DATABASE_URL` | oui* | Postgres Neon, ex. `postgresql://…/neondb?sslmode=require` |
| `JWT_SECRET` | oui* | 64 caractères aléatoires (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) |
| `GOOGLE_CLIENT_ID` | non | ID client OAuth « Web » ; sans lui `/api/auth/google` → 503 |
| `RESEND_API_KEY`, `MAIL_FROM` | non | codes « mot de passe oublié » (ex. `Barreson <no-reply@ton-domaine.fr>`) ; sans eux `/api/auth/forgot` → 503 |
| `PORT` | non | 3000 par défaut |
| `TRUST_PROXY` | non | nombre de proxys devant le serveur (1 par défaut, pour lire l'IP réelle derrière Koyeb) |

\* Sans `DATABASE_URL` ou `JWT_SECRET`, le serveur démarre quand même : OTA et relais
fonctionnent en **mode transition** (tous les écrans sont considérés non liés) et `/api/*` répond
503 `api_disabled`. Si la base est configurée mais injoignable au démarrage, le serveur s'arrête
(pour ne jamais ouvrir les écrans liés sans contrôle).

Ne jamais mettre de secret dans le dépôt (il est public).

## En local
```bash
npm install
npm test                       # tests (base Postgres simulée en mémoire, aucun service externe)
npm start                      # mode transition (sans base)
DATABASE_URL=… JWT_SECRET=… npm start
```

## Déploiement Koyeb
1. Créer la base sur Neon, copier la chaîne de connexion.
2. Koyeb → service → *Settings → Environment variables* : ajouter les variables ci-dessus
   (de préférence en *Secret* pour `DATABASE_URL`, `JWT_SECRET`, `RESEND_API_KEY`).
3. Pousser sur la branche suivie par Koyeb : l'image Docker (`node:20-alpine`, `npm ci --omit=dev`)
   est reconstruite ; les tables sont créées au démarrage.
4. Vérifier : `GET /` répond, `GET /firmware/version.txt` renvoie la version, `GET /api/me` répond 401
   (et non 503) une fois la base configurée.
