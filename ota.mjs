// Mises à jour OTA des écrans : routes inchangées pour le TTGO (le firmware en service les appelle),
// et un canal par autre carte, dans un sous-dossier (le binaire d'une carte ne tourne pas sur l'autre).
//   TTGO (ESP32)    : /firmware/version.txt,    /firmware/latest.bin     <- firmware/firmware.json
//   ESP32-S3 (2")   : /firmware/s3/version.txt, /firmware/s3/latest.bin  <- firmware/s3/firmware.json
// firmware.json = { "latest": "x.y.z", "filename": "maj.bin" }
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';

export function createOtaRouter(firmwareDir) {
  const router = express.Router();

  function channel(prefix, dir) {
    const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'firmware.json')));

    router.get(`${prefix}/version.txt`, (req, res) => {
      try {
        res.send(read().latest);
      } catch (err) {
        res.status(404).send('firmware.json introuvable');
      }
    });

    router.get(`${prefix}/latest.bin`, (req, res) => {
      try {
        res.sendFile(path.join(dir, read().filename));
      } catch (err) {
        res.status(404).send('Firmware introuvable');
      }
    });
  }

  channel('/firmware', firmwareDir);
  channel('/firmware/s3', path.join(firmwareDir, 's3'));

  return router;
}
