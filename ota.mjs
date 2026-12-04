// Mises à jour OTA de l'écran (ESP32-S3 2") : un seul firmware, dans firmware/.
//   /firmware/version.txt,    /firmware/latest.bin     (anciens firmwares)
//   /firmware/s3/version.txt, /firmware/s3/latest.bin  (firmwares 1.3.3 et plus : même fichier)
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
  channel('/firmware/s3', firmwareDir);

  return router;
}
