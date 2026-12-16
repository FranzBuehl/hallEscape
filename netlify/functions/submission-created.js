const { sanitizeTextField } = require('./_lib/voucher-code');
const { appendBookingEntry } = require('./_lib/sheets');
const { sendAdminAlertEmail } = require('./_lib/mailer');

/**
 * Netlify Event-Function: Wird automatisch nach jeder Netlify-Form-Einsendung aufgerufen.
 * Überträgt Buchungsanfragen ("buchungsanfrage") als neue Zeile in den Tab "Buchungen-und-Anfragen".
 */
function isoToGerman(iso) {
  const clean = sanitizeTextField(String(iso == null ? '' : iso), 20);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : clean;
}

function cleanField(value, max) {
  return sanitizeTextField(String(value == null ? '' : value), max);
}

exports.handler = async (event) => {
  let payload;
  try {
    payload = JSON.parse(event.body || '{}').payload || {};
  } catch {
    return { statusCode: 400, body: 'Ungültiges JSON.' };
  }

  if (payload.form_name !== 'buchungsanfrage') {
    return { statusCode: 200, body: 'Anderes Formular – ignoriert.' };
  }

  const d = payload.data || {};
  const name = [cleanField(d.vorname, 60), cleanField(d.nachname, 60)].filter(Boolean).join(' ');
  const timeStr = cleanField(d.time, 10);
  const wish = [isoToGerman(d.date), timeStr && `${timeStr} Uhr`].filter(Boolean).join(' ');
  const voucherStr = cleanField(d.gutscheinnummer, 25).toUpperCase();

  const note = [
    wish && `Wunschtermin ${wish}`,
    cleanField(d.participants, 30),
    voucherStr && `Gutschein ${voucherStr}`,
    cleanField(d.message, 500),
  ]
    .filter(Boolean)
    .join(' · ');

  const reference = payload.id ? `form:${cleanField(payload.id, 80)}` : '';
  const createdDate = payload.created_at ? new Date(payload.created_at) : new Date();
  const safeDate = Number.isNaN(createdDate.getTime()) ? new Date() : createdDate;

  try {
    const result = await appendBookingEntry({
      name,
      origin: 'Webseite',
      status: 'Offen',
      note,
      email: cleanField(d.email, 100),
      phone: cleanField(d.phone, 30),
      reference,
      date: safeDate,
    });
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('[submission-created] Eintrag in Google Sheets fehlgeschlagen:', err.message);

    await sendAdminAlertEmail({
      category: 'WARNUNG',
      title: 'Buchungsanfrage konnte nicht in Google Sheets eingetragen werden',
      dedupeKey: `submission-created-err:${reference || 'no-ref'}`,
      lines: [
        'Eine neue Buchungsanfrage über das Website-Formular ist in Netlify Forms eingegangen, konnte aber nicht automatisch in den Tab "Buchungen-und-Anfragen" übertragen werden:',
        '',
        reference ? `Formular-Referenz: ${reference}` : '',
        wish ? `Wunschtermin:      ${wish}` : '',
        `Fehlergrund:       ${err.message || String(err)}`,
        '',
        'Hinweis: Die Anfrage ist weiterhin im Netlify-Dashboard unter "Forms" gespeichert. Netlify wiederholt den Übertragungsversuch automatisch.',
      ],
    });

    // 500 -> Netlify wiederholt den Event-Aufruf; Duplikate verhindert die Referenz-Prüfung.
    return { statusCode: 500, body: 'Eintrag fehlgeschlagen.' };
  }
};
