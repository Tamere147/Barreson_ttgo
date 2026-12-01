// Mises à jour OTA de l'écran : routes inchangées (le firmware en service les appelle).
// firmware/firmware.json = { "latest": "x.y.z", "filename": "maj.bin" }
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';

export function createOtaRouter(firmwareDir) {
  const router = express.Router();

  router.get('/firmware/version.txt', (req, res) => {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(firmwareDir, 'firmware.json')));
      res.send(info.latest);
    } catch (err) {
      res.status(404).send('firmware.json introuvable');
    }
  });

  router.get('/firmware/latest.bin', (req, res) => {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(firmwareDir, 'firmware.json')));
      const firmwarePath = path.join(firmwareDir, info.filename);
      res.sendFile(firmwarePath);
    } catch (err) {
      res.status(404).send('Firmware introuvable');
    }
  });

  return router;
}
