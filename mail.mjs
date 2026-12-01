// Envoi des e-mails « mot de passe oublié » via l'API HTTP de Resend.

/**
 * Crée un expéditeur Resend. Renvoie null si la configuration est absente
 * (l'API répond alors 503 mail_disabled sur /api/auth/forgot).
 */
export function createResendMailer({ apiKey, from, fetchImpl = globalThis.fetch }) {
  if (!apiKey || !from) return null;
  return {
    async sendResetCode(to, code) {
      const text =
        `Bonjour,\n\nTon code Barreson : ${code}\n\n` +
        `Il est valable 15 minutes. Saisis-le dans l'appli pour choisir un nouveau mot de passe.\n\n` +
        `Si tu n'as rien demandé, ignore simplement cet e-mail.\n`;
      const html =
        `<p>Bonjour,</p><p>Ton code Barreson :</p>` +
        `<p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p>` +
        `<p>Il est valable 15 minutes. Saisis-le dans l'appli pour choisir un nouveau mot de passe.</p>` +
        `<p style="color:#777">Si tu n'as rien demandé, ignore simplement cet e-mail.</p>`;
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject: 'Ton code Barreson', text, html }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
    }
  };
}
