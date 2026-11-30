const nodemailer = require('nodemailer');

function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

function createTransporter() {
  const port = parseInt(process.env.SMTP_PORT || '465', 10);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE.toLowerCase() === 'true'
      : port === 465;

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST.trim(),
    port,
    secure,
    auth: {
      user: process.env.SMTP_USER.trim(),
      pass: process.env.SMTP_PASS,
    },
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Versendet die Bestätigungs-E-Mail inkl. Gutschein-PDF, Kaufbeleg-PDF und
 * gesetzlicher Widerrufsbelehrung (dauerhafter Datenträger gem. § 312f BGB)
 * an den Käufer sowie eine kurze Verkaufs-Benachrichtigung an info@hall-escape.de.
 */
async function sendVoucherEmails({
  buyerEmail,
  buyerName,
  voucherCode,
  issuedDate,
  expiryDate,
  recipientName,
  senderName,
  amountFormatted,
  receiptNumber,
  downloadUrl,
  voucherPdfBuffer,
  invoicePdfBuffer,
}) {
  if (!isSmtpConfigured()) {
    throw new Error('SMTP-Zugangsdaten (SMTP_HOST, SMTP_USER, SMTP_PASS) sind nicht gesetzt.');
  }

  const transporter = createTransporter();
  const fromAddress = process.env.MAIL_FROM || `Hall Escape <${process.env.SMTP_USER.trim()}>`;
  const notifyTo = (process.env.MAIL_NOTIFY_TO || process.env.SMTP_USER || '').trim();

  const greetingName = buyerName ? `Hallo ${buyerName},` : 'Hallo,';
  const greetingNameHtml = buyerName ? `Hallo ${escapeHtml(buyerName)},` : 'Hallo,';

  const textBody = `${greetingName}

vielen Dank für deinen Gutscheinkauf bei Hall Escape!

Im Anhang dieser E-Mail findest du:
1. Deinen druckfertigen Gutschein als PDF (Gutscheinnummer: ${voucherCode})
2. Deinen Kaufbeleg / deine Rechnung (${receiptNumber})

ZUSAMMENFASSUNG DEINES GUTSCHEINS
--------------------------------------------------
Gutscheinnummer: ${voucherCode}
Ausgestellt am:  ${issuedDate}
Gültig bis:      ${expiryDate}
${recipientName ? `Für:             ${recipientName}\n` : ''}${senderName ? `Von:             ${senderName}\n` : ''}Betrag:          ${amountFormatted} (bezahlt)

Direkt-Download im Browser:
${downloadUrl}

SO WIRD DER GUTSCHEIN EINGELÖST
Der oder die Beschenkte kann den Wunschtermin ganz einfach über das Buchungsformular auf https://hall-escape.de/#anfrage oder direkt per WhatsApp unter +49 15565 956297 mit Angabe der Gutscheinnummer ${voucherCode} anfragen.

Herzliche Grüße aus Schwäbisch Hall
Franz Bühler – Hall Escape
Friedrichstraße 19, 74523 Schwäbisch Hall
Tel. / WhatsApp: +49 15565 956297
E-Mail: info@hall-escape.de
Web: https://hall-escape.de

--------------------------------------------------
WIDERRUFSBELEHRUNG (FÜR VERBRAUCHER)

Widerrufsrecht:
Sie haben das Recht, binnen vierzehn Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen. Die Widerrufsfrist beträgt vierzehn Tage ab dem Tag des Vertragsabschlusses.

Um Ihr Widerrufsrecht auszuüben, müssen Sie uns (Franz Bühler, Hall Escape, Friedrichstraße 19, 74523 Schwäbisch Hall, E-Mail: info@hall-escape.de, Telefon: +49 15565 956297) mittels einer eindeutigen Erklärung (z. B. ein mit der Post versandter Brief oder eine E-Mail) über Ihren Entschluss, diesen Vertrag zu widerrufen, informieren.

Zur Wahrung der Widerrufsfrist reicht es aus, dass Sie die Mitteilung über die Ausübung des Widerrufsrechts vor Ablauf der Widerrufsfrist absenden.

Folgen des Widerrufs:
Wenn Sie diesen Vertrag widerrufen, haben wir Ihnen alle Zahlungen, die wir von Ihnen erhalten haben, unverzüglich und spätestens binnen vierzehn Tagen ab dem Tag zurückzuzahlen, an dem die Mitteilung über Ihren Widerruf dieses Vertrags bei uns eingegangen ist. Für diese Rückzahlung verwenden wir dasselbe Zahlungsmittel, das Sie bei der ursprünglichen Transaktion eingesetzt haben, es sei denn, mit Ihnen wurde ausdrücklich etwas anderes vereinbart; in keinem Fall werden Ihnen wegen dieser Rückzahlung Entgelte berechnet. Nach erfolgtem Widerruf verliert die ausgestellte Gutscheinnummer ihre Gültigkeit.

Vollständige AGB & Muster-Widerrufsformular: https://hall-escape.de/agb.html
`;

  const htmlBody = `<!DOCTYPE html>
<html lang="de">
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:#0f172a;padding:28px 32px;border-bottom:4px solid #f59e0b;">
      <div style="font-size:22px;font-weight:700;color:#ffffff;letter-spacing:-0.3px;">Hall Escape</div>
      <div style="font-size:13px;color:#fbbf24;margin-top:4px;">Das Stadträtsel-Abenteuer in Schwäbisch Hall</div>
    </div>

    <div style="padding:32px;">
      <p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#0f172a;">${greetingNameHtml}</p>
      <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#334155;">
        vielen Dank für deinen Gutscheinkauf! Dein personalisierter <strong>Hall Escape Gutschein</strong> sowie dein <strong>Kaufbeleg</strong> hängen druckfertig als PDF-Dateien an dieser E-Mail.
      </p>

      <div style="background:#fefce8;border:1px solid #fde68a;border-radius:12px;padding:20px;margin:24px 0;">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#b45309;font-weight:700;margin-bottom:8px;">Dein Gutschein im Überblick</div>
        <table style="width:100%;border-collapse:collapse;font-size:14px;color:#1e293b;">
          <tr>
            <td style="padding:5px 0;color:#64748b;">Gutscheinnummer:</td>
            <td style="padding:5px 0;font-weight:700;font-family:monospace;font-size:15px;">${escapeHtml(voucherCode)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#64748b;">Ausgestellt am:</td>
            <td style="padding:5px 0;">${escapeHtml(issuedDate)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#64748b;">Gültig bis:</td>
            <td style="padding:5px 0;">${escapeHtml(expiryDate)}</td>
          </tr>
          ${
            recipientName
              ? `<tr><td style="padding:5px 0;color:#64748b;">Für:</td><td style="padding:5px 0;">${escapeHtml(recipientName)}</td></tr>`
              : ''
          }
          ${
            senderName
              ? `<tr><td style="padding:5px 0;color:#64748b;">Von:</td><td style="padding:5px 0;">${escapeHtml(senderName)}</td></tr>`
              : ''
          }
          <tr>
            <td style="padding:5px 0;color:#64748b;">Betrag:</td>
            <td style="padding:5px 0;font-weight:600;">${escapeHtml(amountFormatted)} (bezahlt)</td>
          </tr>
        </table>
      </div>

      <div style="text-align:center;margin:28px 0;">
        <a href="${escapeHtml(downloadUrl)}" style="display:inline-block;background:#f59e0b;color:#0f172a;font-weight:700;font-size:15px;text-decoration:none;padding:14px 26px;border-radius:10px;">
          Gutschein-PDF zusätzlich online öffnen
        </a>
      </div>

      <h3 style="font-size:15px;color:#0f172a;margin:24px 0 8px;">So wird der Gutschein eingelöst</h3>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#475569;">
        Der Wunschtermin kann jederzeit über das Formular auf <a href="https://hall-escape.de/#anfrage" style="color:#d97706;font-weight:600;">hall-escape.de</a> oder direkt per WhatsApp unter <strong>+49 15565 956297</strong> unter Angabe der Gutscheinnummer <strong>${escapeHtml(voucherCode)}</strong> angefragt werden.
      </p>

      <p style="margin:24px 0 0;font-size:14px;line-height:1.6;color:#334155;">
        Herzliche Grüße aus Schwäbisch Hall<br>
        <strong>Franz Bühler – Hall Escape</strong>
      </p>
    </div>

    <div style="background:#f1f5f9;padding:24px 32px;font-size:12px;line-height:1.55;color:#64748b;border-top:1px solid #e2e8f0;">
      <p style="margin:0 0 10px;"><strong>Widerrufsbelehrung (für Verbraucher):</strong> Sie haben das Recht, binnen 14 Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen. Die Frist beträgt 14 Tage ab Vertragsschluss. Um Ihr Widerrufsrecht auszuüben, informieren Sie uns (Franz Bühler, Hall Escape, Friedrichstraße 19, 74523 Schwäbisch Hall, E-Mail: info@hall-escape.de, Tel.: +49 15565 956297) mittels eindeutiger Erklärung (z. B. per E-Mail) über Ihren Entschluss. Im Falle eines wirksamen Widerrufs erstatten wir alle Zahlungen binnen 14 Tagen über dasselbe Zahlungsmittel; die ausgestellte Gutscheinnummer wird damit ungültig. Details &amp; Muster-Widerrufsformular unter <a href="https://hall-escape.de/agb.html" style="color:#475569;">hall-escape.de/agb.html</a>.</p>
      <p style="margin:0;">Hall Escape · Friedrichstraße 19 · 74523 Schwäbisch Hall · <a href="https://hall-escape.de/impressum.html" style="color:#475569;">Impressum</a> · <a href="https://hall-escape.de/datenschutz.html" style="color:#475569;">Datenschutz</a></p>
    </div>
  </div>
</body>
</html>`;

  const attachments = [
    {
      filename: `Hall-Escape-Gutschein-${voucherCode}.pdf`,
      content: voucherPdfBuffer,
      contentType: 'application/pdf',
    },
  ];

  if (invoicePdfBuffer) {
    attachments.push({
      filename: `Hall-Escape-Kaufbeleg-${receiptNumber}.pdf`,
      content: invoicePdfBuffer,
      contentType: 'application/pdf',
    });
  }

  // 1. E-Mail an den Käufer senden
  await transporter.sendMail({
    from: fromAddress,
    to: buyerEmail,
    replyTo: 'info@hall-escape.de',
    subject: `Dein Hall Escape Gutschein (${voucherCode})`,
    text: textBody,
    html: htmlBody,
    attachments,
  });

  // 2. Interne Info-Mail an dich senden (Fehler hier soll Kunden-Erfolg nicht blockieren)
  if (notifyTo && notifyTo.toLowerCase() !== buyerEmail.toLowerCase()) {
    try {
      await transporter.sendMail({
        from: fromAddress,
        to: notifyTo,
        subject: `[Verkauf] Neuer Gutschein ${voucherCode} (${amountFormatted})`,
        text: `Neuer Hall Escape Gutschein verkauft!\n\nGutscheinnummer: ${voucherCode}\nBelegnummer:     ${receiptNumber}\nAusgestellt am:  ${issuedDate}\nGültig bis:      ${expiryDate}\nKäufer:          ${buyerName || '—'} (${buyerEmail})\nFür:             ${recipientName || '—'}\nVon:             ${senderName || '—'}\nBetrag:          ${amountFormatted}\n\nDer Gutschein wurde in Google Sheets eingetragen und per E-Mail an den Kunden verschickt.`,
        attachments,
      });
    } catch (adminErr) {
      console.warn('[mailer] Interne Benachrichtigungsmail fehlgeschlagen:', adminErr.message);
    }
  }
}

module.exports = {
  isSmtpConfigured,
  sendVoucherEmails,
};
