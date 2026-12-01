// Point d'entrée : branche le relais téléphone (phone.mjs) sur le serveur HTTP
// créé par index.mjs (app.listen), sans modifier index.mjs.
import http from 'http';
import { attachPhoneRelay } from './phone.mjs';

const originalListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  http.Server.prototype.listen = originalListen; // une seule fois
  attachPhoneRelay(this);
  return originalListen.apply(this, args);
};

await import('./index.mjs');
