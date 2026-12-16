const nodemailer = require('nodemailer');

function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

const ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 Minuten Cooldown je Ereignis-Schlüssel
const alertCooldownStore = new Map();

function cleanEnv(val) {
  return String(val || '').trim().replace(/^["']|["']$/g, '');
}

function createTransporter({ fastFail = false, pooled = false } = {}) {
  const port = parseInt(cleanEnv(process.env.SMTP_PORT) || '465', 10);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? cleanEnv(process.env.SMTP_SECURE).toLowerCase() === 'true'
      : port === 465;

  return nodemailer.createTransport({
    host: cleanEnv(process.env.SMTP_HOST),
    port,
    secure,
    ...(pooled ? { pool: true, maxConnections: 1 } : {}),
    ...(fastFail
      ? {
          connectionTimeout: 4000,
          greetingTimeout: 4000,
          socketTimeout: 6000,
        }
      : {
          connectionTimeout: 8000,
          greetingTimeout: 8000,
          socketTimeout: 18000,
        }),
    auth: {
      user: cleanEnv(process.env.SMTP_USER),
      pass: String(process.env.SMTP_PASS || '').replace(/^["']|["']$/g, ''),
    },
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Versendet die Bestätigungs-E-Mail inkl. 1 bis 5 einzelnen Gutschein-PDFs,
 * dem gemeinsamen Kaufbeleg-PDF und der gesetzlichen Widerrufsbelehrung
 * an den Käufer sowie eine Verkaufs-Info an info@hall-escape.de.
 */
async function sendVoucherEmails({
  buyerEmail,
  buyerName,
  vouchers = [],
  issuedDate,
  expiryDate,
  amountFormatted,
  receiptNumber,
  downloadUrl,
  invoicePdfBuffer,
}) {
  if (!isSmtpConfigured()) {
    throw new Error('SMTP-Zugangsdaten (SMTP_HOST, SMTP_USER, SMTP_PASS) sind nicht gesetzt.');
  }

  const transporter = createTransporter({ pooled: true });
  const cleanUser = cleanEnv(process.env.SMTP_USER);
  const fromAddress = cleanEnv(process.env.MAIL_FROM) || `Hall Escape <${cleanUser}>`;
  const notifyTo = cleanEnv(process.env.MAIL_NOTIFY_TO || cleanUser);

  const isMulti = vouchers.length > 1;
  const greetingName = buyerName ? `Hallo ${buyerName},` : 'Hallo,';
  const greetingNameHtml = buyerName ? `Hallo ${escapeHtml(buyerName)},` : 'Hallo,';

  const codesSummary = vouchers.map((v) => v.voucherCode).join(', ');
  const subject = isMulti
    ? `Deine ${vouchers.length} Hall Escape Gutscheine (${codesSummary})`
    : `Dein Hall Escape Gutschein (${codesSummary})`;

  const voucherLinesText = vouchers
    .map((v, i) => {
      const details = [
        v.recipientName ? `Für: ${v.recipientName}` : '',
        v.senderName ? `Von: ${v.senderName}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
      return `${isMulti ? `Gutschein #${i + 1}: ` : 'Gutscheinnummer: '}${v.voucherCode}${details ? ` (${details})` : ''}`;
    })
    .join('\n');

  const voucherRowsHtml = vouchers
    .map((v, i) => {
      const subInfo = [
        v.recipientName ? `Für: ${escapeHtml(v.recipientName)}` : '',
        v.senderName ? `Von: ${escapeHtml(v.senderName)}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      return `<tr>
        <td style="padding:6px 0;color:#64748b;vertical-align:top;">${isMulti ? `Gutschein #${i + 1}:` : 'Gutscheinnummer:'}</td>
        <td style="padding:6px 0;">
          <span style="font-weight:700;font-family:monospace;font-size:15px;color:#0f172a;">${escapeHtml(v.voucherCode)}</span>
          ${subInfo ? `<div style="font-size:12px;color:#475569;margin-top:2px;">${subInfo}</div>` : ''}
        </td>
      </tr>`;
    })
    .join('');

  const textBody = `${greetingName}

vielen Dank für deinen Gutscheinkauf bei Hall Escape!

Im Anhang dieser E-Mail findest du:
1. ${isMulti ? `Deine ${vouchers.length} druckfertigen Gutscheine jeweils als einzelnes DIN-A4-PDF` : 'Deinen druckfertigen Gutschein als DIN-A4-PDF'}
2. Deinen Kaufbeleg / deine Rechnung (${receiptNumber})

ZUSAMMENFASSUNG DEINER BESTELLUNG
--------------------------------------------------
${voucherLinesText}
Ausgestellt am:  ${issuedDate}
Gültig bis:      ${expiryDate}
Gesamtbetrag:    ${amountFormatted} (bezahlt)

Direkt-Download im Browser:
${downloadUrl}

SO WIRD EIN GUTSCHEIN EINGELÖST
Der oder die Beschenkte kann den Wunschtermin ganz einfach über das Buchungsformular auf https://hall-escape.de/#anfrage (oder per Scan des QR-Codes auf dem Gutschein) bzw. direkt per WhatsApp unter +49 15565 956297 mit Angabe der jeweiligen Gutscheinnummer anfragen.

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
Wenn Sie diesen Vertrag widerrufen, haben wir Ihnen alle Zahlungen, die wir von Ihnen erhalten haben, unverzüglich und spätestens binnen vierzehn Tagen ab dem Tag zurückzuzahlen, an dem die Mitteilung über Ihren Widerruf dieses Vertrags bei uns eingegangen ist. Für diese Rückzahlung verwenden wir dasselbe Zahlungsmittel, das Sie bei der ursprünglichen Transaktion eingesetzt haben, es sei denn, mit Ihnen wurde ausdrücklich etwas anderes vereinbart; in keinem Fall werden Ihnen wegen dieser Rückzahlung Entgelte berechnet. Nach erfolgtem Widerruf verliert die betreffende Gutscheinnummer ihre Gültigkeit.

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
        vielen Dank für deinen Einkauf! ${
          isMulti
            ? `Deine <strong>${vouchers.length} personalisierten Hall Escape Gutscheine</strong> (praktisch als separate PDF-Dateien zum einzelnen Ausdrucken oder Weiterleiten)`
            : 'Dein personalisierter <strong>Hall Escape Gutschein</strong>'
        } sowie dein <strong>Kaufbeleg</strong> hängen druckfertig an dieser E-Mail.
      </p>

      <div style="background:#fefce8;border:1px solid #fde68a;border-radius:12px;padding:20px;margin:24px 0;">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#b45309;font-weight:700;margin-bottom:8px;">
          ${isMulti ? `Deine ${vouchers.length} Gutscheine im Überblick` : 'Dein Gutschein im Überblick'}
        </div>
        <table style="width:100%;border-collapse:collapse;font-size:14px;color:#1e293b;">
          ${voucherRowsHtml}
          <tr>
            <td style="padding:6px 0;color:#64748b;border-top:1px solid #fde68a;">Ausgestellt am:</td>
            <td style="padding:6px 0;border-top:1px solid #fde68a;">${escapeHtml(issuedDate)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#64748b;">Gültig bis:</td>
            <td style="padding:5px 0;">${escapeHtml(expiryDate)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;color:#64748b;">Gesamtbetrag:</td>
            <td style="padding:5px 0;font-weight:600;">${escapeHtml(amountFormatted)} (bezahlt)</td>
          </tr>
        </table>
      </div>

      <div style="text-align:center;margin:28px 0;">
        <a href="${escapeHtml(downloadUrl)}" style="display:inline-block;background:#f59e0b;color:#0f172a;font-weight:700;font-size:15px;text-decoration:none;padding:14px 26px;border-radius:10px;">
          ${isMulti ? 'Gutscheine zusätzlich online öffnen' : 'Gutschein-PDF zusätzlich online öffnen'}
        </a>
      </div>

      <h3 style="font-size:15px;color:#0f172a;margin:24px 0 8px;">So wird ein Gutschein eingelöst</h3>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#475569;">
        Einfach den QR-Code unten rechts auf dem Gutschein scannen oder auf <a href="https://hall-escape.de/#anfrage" style="color:#d97706;font-weight:600;">hall-escape.de</a> bzw. per WhatsApp unter <strong>+49 15565 956297</strong> mit der jeweiligen Gutscheinnummer den Wunschtermin anfragen.
      </p>

      <p style="margin:24px 0 0;font-size:14px;line-height:1.6;color:#334155;">
        Herzliche Grüße aus Schwäbisch Hall<br>
        <strong>Franz Bühler – Hall Escape</strong>
      </p>
    </div>

    <div style="background:#f1f5f9;padding:24px 32px;font-size:12px;line-height:1.55;color:#64748b;border-top:1px solid #e2e8f0;">
      <p style="margin:0 0 10px;"><strong>Widerrufsbelehrung (für Verbraucher):</strong> Sie haben das Recht, binnen 14 Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen. Die Frist beträgt 14 Tage ab Vertragsschluss. Um Ihr Widerrufsrecht auszuüben, informieren Sie uns (Franz Bühler, Hall Escape, Friedrichstraße 19, 74523 Schwäbisch Hall, E-Mail: info@hall-escape.de, Tel.: +49 15565 956297) mittels eindeutiger Erklärung (z. B. per E-Mail) über Ihren Entschluss. Im Falle eines wirksamen Widerrufs erstatten wir alle Zahlungen binnen 14 Tagen über dasselbe Zahlungsmittel; die ausgestellten Gutscheinnummern werden damit ungültig. Details &amp; Muster-Widerrufsformular unter <a href="https://hall-escape.de/agb.html" style="color:#475569;">hall-escape.de/agb.html</a>.</p>
      <p style="margin:0;">Hall Escape · Friedrichstraße 19 · 74523 Schwäbisch Hall · <a href="https://hall-escape.de/impressum.html" style="color:#475569;">Impressum</a> · <a href="https://hall-escape.de/datenschutz.html" style="color:#475569;">Datenschutz</a></p>
    </div>
  </div>
</body>
</html>`;

  const attachments = vouchers
    .filter((v) => v.pdfBuffer)
    .map((v) => ({
      filename: `Hall-Escape-Gutschein-${v.voucherCode}.pdf`,
      content: v.pdfBuffer,
      contentType: 'application/pdf',
    }));

  if (invoicePdfBuffer) {
    attachments.push({
      filename: `Hall-Escape-Kaufbeleg-${receiptNumber}.pdf`,
      content: invoicePdfBuffer,
      contentType: 'application/pdf',
    });
  }

  try {
    await transporter.sendMail({
      from: fromAddress,
      to: buyerEmail,
      replyTo: 'info@hall-escape.de',
      subject,
      text: textBody,
      html: htmlBody,
      attachments,
    });

    if (notifyTo && notifyTo.toLowerCase() !== buyerEmail.toLowerCase()) {
      // Nur den schlanken Kaufbeleg (~25 KB) für die Buchhaltung anhängen statt alle großen
      // Gutschein-PDFs ein zweites Mal hochzuladen (verhindert ~20 MB Upload & Webhook-Timeouts).
      const adminAttachments = invoicePdfBuffer
        ? [
            {
              filename: `Hall-Escape-Kaufbeleg-${receiptNumber}.pdf`,
              content: invoicePdfBuffer,
              contentType: 'application/pdf',
            },
          ]
        : [];

      try {
        await transporter.sendMail({
          from: fromAddress,
          to: notifyTo,
          subject: `[Verkauf] ${vouchers.length}x Gutschein (${amountFormatted}) – ${codesSummary}`,
          text: `Neue Gutschein-Bestellung (${vouchers.length} Stück)!\n\n${voucherLinesText}\nBelegnummer:     ${receiptNumber}\nAusgestellt am:  ${issuedDate}\nGültig bis:      ${expiryDate}\nKäufer:          ${buyerName || '—'} (${buyerEmail})\nGesamtbetrag:    ${amountFormatted}${downloadUrl ? `\nOnline-Ansicht:  ${downloadUrl}` : ''}\n\nAlle Gutscheine wurden in Google Sheets eingetragen und per E-Mail an den Kunden verschickt.`,
          attachments: adminAttachments,
        });
      } catch (adminErr) {
        console.warn('[mailer] Interne Benachrichtigungsmail fehlgeschlagen:', adminErr.message);
      }
    }
  } finally {
    if (typeof transporter.close === 'function') {
      transporter.close();
    }
  }
}

/**
 * Versendet fehlertolerant eine interne Warn- oder Hinweis-E-Mail an MAIL_NOTIFY_TO
 * (mit Cooldown pro dedupeKey gegen Postfach-Überflutung). Wirft niemals einen Fehler.
 */
async function sendAdminAlertEmail({
  category = 'WARNUNG',
  title = 'Fehler im Gutschein-System',
  lines = [],
  dedupeKey = '',
  cooldownMs = ALERT_COOLDOWN_MS,
} = {}) {
  if (!isSmtpConfigured()) {
    return { sent: false, reason: 'smtp_not_configured' };
  }

  const cleanUser = cleanEnv(process.env.SMTP_USER);
  const notifyTo = cleanEnv(process.env.MAIL_NOTIFY_TO || cleanUser);
  if (!notifyTo) {
    return { sent: false, reason: 'no_recipient' };
  }

  const now = Date.now();
  const key = String(dedupeKey || `${category}:${title}`).slice(0, 160);
  const blockedUntil = alertCooldownStore.get(key) || 0;
  if (now < blockedUntil) {
    return { sent: false, reason: 'throttled' };
  }

  if (alertCooldownStore.size > 200) {
    for (const [k, exp] of alertCooldownStore.entries()) {
      if (now >= exp) alertCooldownStore.delete(k);
    }
  }
  alertCooldownStore.set(key, now + cooldownMs);

  const timestamp = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(new Date(now));

  const fromAddress = cleanEnv(process.env.MAIL_FROM) || `Hall Escape <${cleanUser}>`;
  const cleanTitle = String(title).replace(/[\r\n]+/g, ' ').trim();
  const bodyLines = Array.isArray(lines) ? lines.filter(Boolean) : [String(lines || '')];

  const textBody = [
    `Automatische Systemmeldung von hall-escape.de (${timestamp} Uhr)`,
    '------------------------------------------------------------',
    ...bodyLines,
    '',
    '------------------------------------------------------------',
    'Prüf-Links:',
    '- Stripe Dashboard: https://dashboard.stripe.com',
    '- Netlify Functions: https://app.netlify.com',
  ].join('\n');

  try {
    const transporter = createTransporter({ fastFail: true });
    await transporter.sendMail({
      from: fromAddress,
      to: notifyTo,
      subject: `[${category} Hall Escape] ${cleanTitle}`,
      text: textBody,
    });
    return { sent: true };
  } catch (err) {
    // Kurzer 2-Minuten-Backoff bei SMTP-Störung, damit Folgerequests nicht hängen bleiben
    alertCooldownStore.set(key, now + Math.min(cooldownMs, 2 * 60 * 1000));
    console.error('[mailer] Admin-Warnmail konnte nicht gesendet werden:', err.message);
    return { sent: false, reason: 'send_failed', error: err.message };
  }
}

function resetAlertCooldownsForTests() {
  alertCooldownStore.clear();
}

module.exports = {
  isSmtpConfigured,
  sendVoucherEmails,
  sendAdminAlertEmail,
  resetAlertCooldownsForTests,
};
