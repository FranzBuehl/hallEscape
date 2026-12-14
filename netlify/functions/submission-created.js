const { appendBookingEntry } = require('./_lib/sheets');

/**
 * Netlify Event-Function: Wird automatisch nach jeder Netlify-Form-Einsendung aufgerufen.
 * Überträgt Buchungsanfragen ("buchungsanfrage") als neue Zeile in den Tab "Buchungen-und-Anfragen".
 */
function isoToGerman(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || '').trim();
}

function clip(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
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
  const name = [clip(d.vorname, 60), clip(d.nachname, 60)].filter(Boolean).join(' ');
  const wish = [isoToGerman(d.date), clip(d.time, 10) && `${clip(d.time, 10)} Uhr`].filter(Boolean).join(' ');

  const note = [
    wish && `Wunschtermin ${wish}`,
    clip(d.participants, 30),
    clip(d.gutscheinnummer, 25) && `Gutschein ${clip(d.gutscheinnummer, 25)}`,
    clip(d.message, 500),
  ]
    .filter(Boolean)
    .join(' · ');

  try {
    const result = await appendBookingEntry({
      name,
      origin: 'Webseite',
      status: 'Offen',
      note,
      email: clip(d.email, 100),
      phone: clip(d.phone, 30),
      reference: payload.id ? `form:${payload.id}` : '',
      date: payload.created_at ? new Date(payload.created_at) : new Date(),
    });
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (err) {
    console.error('[submission-created] Eintrag in Google Sheets fehlgeschlagen:', err);
    // 500 -> Netlify wiederholt den Event-Aufruf; Duplikate verhindert die Referenz-Prüfung.
    return { statusCode: 500, body: 'Eintrag fehlgeschlagen.' };
  }
};
