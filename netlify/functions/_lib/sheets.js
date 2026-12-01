const crypto = require('crypto');
const { sanitizeForSheet, getGermanYear } = require('./voucher-code');

/**
 * Spaltenstruktur im Google Sheet (Tab "Gutscheine", Zeile 1 = Überschriften):
 * A: Gutscheinnummer
 * B: Status ("Offen", "Eingelöst", "Storniert / Erstattet")
 * C: Ausgestellt am (TT.MM.JJJJ)
 * D: Gültig bis (31.12.JJJJ)
 * E: Für (Empfänger)
 * F: Von (Schenkender)
 * G: Käufer Name
 * H: Käufer E-Mail
 * I: Betrag (z. B. 60,00 €)
 * J: Belegnummer (z. B. HE-B-2026-0001)
 * K: Stripe Session ID
 * L: Stripe PaymentIntent ID
 * M: Eingelöst am / Notiz
 */
const HEADER_ROW = [
  'Gutscheinnummer',
  'Status',
  'Ausgestellt am',
  'Gültig bis',
  'Für',
  'Von',
  'Käufer Name',
  'Käufer E-Mail',
  'Betrag',
  'Belegnummer',
  'Stripe Session ID',
  'Stripe PaymentIntent ID',
  'Eingelöst am / Notiz',
];

function isSheetsConfigured() {
  return Boolean(
    process.env.GOOGLE_SHEETS_ID &&
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
    process.env.GOOGLE_PRIVATE_KEY
  );
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

let resolvedTabNameCache = null;

function cleanQuotes(val) {
  return String(val || '').trim().replace(/^["']/, '').replace(/["'],?$/, '').trim();
}

function normalizePrivateKey(raw) {
  let key = String(raw || '').trim();
  // Falls versehentlich die komplette JSON-Datei des Service-Accounts eingefügt wurde:
  if (key.startsWith('{')) {
    try {
      const parsed = JSON.parse(key);
      if (parsed.private_key) key = parsed.private_key;
    } catch (_) {}
  }
  key = cleanQuotes(key);
  key = key.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();

  // Rekonstruiert ein sauberes 64-Zeichen-PEM-Format – selbst wenn das einzeilige
  // Netlify-Eingabefeld alle Zeilenumbrüche entfernt oder durch Leerzeichen ersetzt hat!
  const isRsa = /BEGIN\s+RSA\s+PRIVATE\s+KEY/i.test(key);
  const tag = isRsa ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';

  const base64Body = key
    .replace(/-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----/gi, '')
    .replace(/-----END\s+(?:RSA\s+)?PRIVATE\s+KEY-----/gi, '')
    .replace(/\s+/g, '');

  if (!base64Body) {
    throw new Error('GOOGLE_PRIVATE_KEY ist leer.');
  }

  const lines = base64Body.match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${tag}-----\n${lines}\n-----END ${tag}-----\n`;
}

function normalizeClientEmail(raw) {
  let val = String(raw || '').trim();
  if (val.startsWith('{')) {
    try {
      const parsed = JSON.parse(val);
      if (parsed.client_email) val = parsed.client_email;
    } catch (_) {}
  }
  return cleanQuotes(val);
}

/**
 * Erzeugt ein kurzlebiges OAuth2 Access Token für die Google Sheets API v4
 * rein mit Node.js Bordmitteln (crypto + fetch).
 */
async function getGoogleAccessToken() {
  const clientEmail = normalizeClientEmail(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL);
  const privateKey = normalizePrivateKey(process.env.GOOGLE_PRIVATE_KEY);

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const unsignedToken = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  let signature;
  try {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedToken);
    signer.end();
    signature = signer.sign(privateKey);
  } catch (signErr) {
    throw new Error(
      `GOOGLE_PRIVATE_KEY konnte nicht gelesen werden (${signErr.message}). Bitte prüfe in Netlify, dass der vollständige Wert von "private_key" aus der Google-JSON-Datei eingetragen ist.`
    );
  }
  const jwt = `${unsignedToken}.${base64UrlEncode(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth Fehler (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.access_token;
}

function getSheetConfig() {
  let rawId = cleanQuotes(process.env.GOOGLE_SHEETS_ID);
  const urlMatch = rawId.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  const spreadsheetId = urlMatch ? urlMatch[1] : rawId;

  const configuredTab = cleanQuotes(process.env.GOOGLE_SHEETS_TAB) || 'Gutscheine';
  const tabName = resolvedTabNameCache || configuredTab;
  return { spreadsheetId, tabName };
}

/**
 * Liest alle vorhandenen Zeilen aus dem Tabellenblatt.
 * Falls das Tabellenblatt noch "Tabellenblatt1" oder "Sheet1" statt "Gutscheine" heißt,
 * wird automatisch das erste vorhandene Blatt der Tabelle ermittelt und verwendet.
 */
async function readAllRows(accessToken) {
  let { spreadsheetId, tabName } = getSheetConfig();
  let range = encodeURIComponent(`${tabName}!A:M`);
  let url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`;

  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 400 && !resolvedTabNameCache) {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const firstTitle = meta.sheets?.[0]?.properties?.title;
      if (firstTitle && firstTitle !== tabName) {
        resolvedTabNameCache = firstTitle;
        tabName = firstTitle;
        range = encodeURIComponent(`${tabName}!A:M`);
        url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`;
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
    }
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets Lesefehler (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.values || [];
}

/**
 * Hängt eine oder mehrere Zeilen im RAW-Modus an (verhindert jegliche Formel-Ausführung).
 */
async function appendRawRows(accessToken, rowsMatrix) {
  const { spreadsheetId, tabName } = getSheetConfig();
  const range = encodeURIComponent(`${tabName}!A:M`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: rowsMatrix }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets Schreibfehler (${res.status}): ${errText}`);
  }
}

async function appendRawRow(accessToken, rowValues) {
  return appendRawRows(accessToken, [rowValues]);
}

/**
 * Speichert einen verkauften Gutschein idempotent in Google Sheets.
 * Falls die Stripe-Session-ID bereits existiert, wird kein Duplikat angelegt,
 * sondern der bestehende Datensatz zurückgegeben.
 */
async function recordVoucherSale({
  voucherCode,
  issuedDate,
  expiryDate,
  recipientName,
  senderName,
  buyerName,
  buyerEmail,
  amountFormatted,
  stripeSessionId,
  paymentIntentId,
  issueDateObj = new Date(),
}) {
  const year = getGermanYear(issueDateObj);

  if (!isSheetsConfigured()) {
    console.warn('[sheets] Google Sheets ist noch nicht konfiguriert – verwende Fallback-Belegnummer.');
    const fallbackSuffix = stripeSessionId ? stripeSessionId.slice(-6).toUpperCase() : 'LOCAL1';
    return {
      alreadyRecorded: false,
      sheetsSaved: false,
      receiptNumber: `HE-B-${year}-${fallbackSuffix}`,
    };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);

  // Falls Tabelle komplett leer ist: Kopfzeile automatisch anlegen
  if (rows.length === 0) {
    await appendRawRow(accessToken, HEADER_ROW);
    rows.push(HEADER_ROW);
  }

  // Prüfen, ob diese Stripe Session oder Gutscheinnummer schon eingetragen wurde (Idempotenz)
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const existingCode = row[0] || '';
    const existingReceipt = row[9] || '';
    const existingSessionId = row[10] || '';

    if (
      (stripeSessionId && existingSessionId === stripeSessionId) ||
      (voucherCode && existingCode === voucherCode)
    ) {
      return {
        alreadyRecorded: true,
        sheetsSaved: true,
        receiptNumber: existingReceipt || `HE-B-${year}-${String(i).padStart(4, '0')}`,
        status: row[1] || 'Offen',
      };
    }
  }

  // Fortlaufende Belegnummer für das aktuelle Jahr berechnen (z. B. HE-B-2026-0001)
  const yearPrefix = `HE-B-${year}-`;
  let maxSeq = 0;
  for (let i = 1; i < rows.length; i++) {
    const rNum = rows[i][9] || '';
    if (rNum.startsWith(yearPrefix)) {
      const parsed = parseInt(rNum.slice(yearPrefix.length), 10);
      if (!Number.isNaN(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
  }
  const receiptNumber = `${yearPrefix}${String(maxSeq + 1).padStart(4, '0')}`;

  const newRow = [
    sanitizeForSheet(voucherCode),
    'Offen',
    sanitizeForSheet(issuedDate),
    sanitizeForSheet(expiryDate),
    sanitizeForSheet(recipientName || '—'),
    sanitizeForSheet(senderName || '—'),
    sanitizeForSheet(buyerName || '—'),
    sanitizeForSheet(buyerEmail || '—'),
    sanitizeForSheet(amountFormatted),
    receiptNumber,
    sanitizeForSheet(stripeSessionId || ''),
    sanitizeForSheet(paymentIntentId || ''),
    '',
  ];

  await appendRawRow(accessToken, newRow);

  return {
    alreadyRecorded: false,
    sheetsSaved: true,
    receiptNumber,
    status: 'Offen',
  };
}

/**
 * Speichert 1 bis 5 verkaufte Gutscheine einer Bestellung idempotent in einem Rutsch
 * in Google Sheets (eine eigene Zeile pro Gutscheinnummer, gemeinsame Belegnummer).
 */
async function recordMultipleVoucherSales({
  vouchers = [],
  issuedDate,
  expiryDate,
  buyerName,
  buyerEmail,
  unitAmountFormatted,
  receiptNumber: precomputedReceiptNumber,
  stripeSessionId,
  paymentIntentId,
  issueDateObj = new Date(),
}) {
  const year = getGermanYear(issueDateObj);

  if (!isSheetsConfigured()) {
    console.warn('[sheets] Google Sheets ist noch nicht konfiguriert – verwende Fallback-Belegnummer.');
    const fallbackSuffix = stripeSessionId ? stripeSessionId.slice(-6).toUpperCase() : 'LOCAL1';
    return {
      alreadyRecorded: false,
      sheetsSaved: false,
      receiptNumber: precomputedReceiptNumber || `HE-B-${year}-${fallbackSuffix}`,
    };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);

  if (rows.length === 0) {
    await appendRawRow(accessToken, HEADER_ROW);
    rows.push(HEADER_ROW);
  }

  const codesSet = new Set(vouchers.map((v) => v.voucherCode).filter(Boolean));
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const existingCode = row[0] || '';
    const existingReceipt = row[9] || '';
    const existingSessionId = row[10] || '';

    if (
      (stripeSessionId && existingSessionId === stripeSessionId) ||
      (existingCode && codesSet.has(existingCode))
    ) {
      return {
        alreadyRecorded: true,
        sheetsSaved: true,
        receiptNumber: existingReceipt || precomputedReceiptNumber || `HE-B-${year}-${String(i).padStart(4, '0')}`,
        status: row[1] || 'Offen',
      };
    }
  }

  let receiptNumber = precomputedReceiptNumber;
  if (!receiptNumber) {
    const yearPrefix = `HE-B-${year}-`;
    let maxSeq = 0;
    for (let i = 1; i < rows.length; i++) {
      const rNum = rows[i][9] || '';
      if (rNum.startsWith(yearPrefix)) {
        const parsed = parseInt(rNum.slice(yearPrefix.length), 10);
        if (!Number.isNaN(parsed) && parsed > maxSeq) {
          maxSeq = parsed;
        }
      }
    }
    receiptNumber = `${yearPrefix}${String(maxSeq + 1).padStart(4, '0')}`;
  }

  const newRows = vouchers.map((v) => [
    sanitizeForSheet(v.voucherCode),
    'Offen',
    sanitizeForSheet(issuedDate),
    sanitizeForSheet(expiryDate),
    sanitizeForSheet(v.recipientName || '—'),
    sanitizeForSheet(v.senderName || '—'),
    sanitizeForSheet(buyerName || '—'),
    sanitizeForSheet(buyerEmail || '—'),
    sanitizeForSheet(unitAmountFormatted),
    receiptNumber,
    sanitizeForSheet(stripeSessionId || ''),
    sanitizeForSheet(paymentIntentId || ''),
    '',
  ]);

  if (newRows.length > 0) {
    await appendRawRows(accessToken, newRows);
  }

  return {
    alreadyRecorded: false,
    sheetsSaved: true,
    receiptNumber,
    status: 'Offen',
  };
}

/**
 * Markiert Gutscheine bei Rückerstattung / Widerruf (charge.refunded) in Google Sheets.
 * - Vollständige Erstattung: Alle zugehörigen Gutscheine der Bestellung werden auf "Storniert / Erstattet" gesetzt.
 * - Teilerstattung (z. B. 1 von 3 Gutscheinen erstattet): Hinterlegt einen klaren Prüfhinweis in der Notizspalte,
 *   damit nicht versehentlich alle 3 Gutscheine gesperrt werden.
 */
async function markVoucherRefunded({
  paymentIntentId,
  stripeSessionId,
  isFullRefund = true,
  refundAmountFormatted = '',
  refundReason = '',
}) {
  if (!isSheetsConfigured()) {
    console.warn('[sheets] Google Sheets nicht konfiguriert – Storno-Update übersprungen.');
    return { updated: false, updatedCount: 0 };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);
  const { spreadsheetId, tabName } = getSheetConfig();

  let updatedCount = 0;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowSessionId = row[10] || '';
    const rowPaymentIntentId = row[11] || '';

    const matchesPi = paymentIntentId && rowPaymentIntentId === paymentIntentId;
    const matchesSession = stripeSessionId && rowSessionId === stripeSessionId;

    if (matchesPi || matchesSession) {
      const rowNumber = i + 1;
      const existingNote = row[12] ? `${row[12]} | ` : '';
      const timestamp = new Intl.DateTimeFormat('de-DE', {
        timeZone: 'Europe/Berlin',
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date());

      if (isFullRefund) {
        const note = `${existingNote}Erstattet via Stripe am ${timestamp}${refundReason ? ` (${refundReason})` : ''}`;
        const statusRange = encodeURIComponent(`${tabName}!B${rowNumber}`);
        const noteRange = encodeURIComponent(`${tabName}!M${rowNumber}`);

        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${statusRange}?valueInputOption=RAW`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ values: [['Storniert / Erstattet']] }),
          }
        );

        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${noteRange}?valueInputOption=RAW`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ values: [[sanitizeForSheet(note)]] }),
          }
        );
      } else {
        const partialNote = `${existingNote}Teilerstattung (${refundAmountFormatted || 'Stripe'}) am ${timestamp} – bitte stornierten Einzelgutschein prüfen`;
        const noteRange = encodeURIComponent(`${tabName}!M${rowNumber}`);

        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${noteRange}?valueInputOption=RAW`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ values: [[sanitizeForSheet(partialNote)]] }),
          }
        );
      }

      updatedCount++;
    }
  }

  return { updated: updatedCount > 0, updatedCount };
}

/**
 * Prüft vorab lesend, ob eine Stripe-Session bereits verarbeitet wurde,
 * und ermittelt die nächste freie Belegnummer für das Jahr.
 */
async function prepareVoucherRecord({ voucherCode, stripeSessionId, issueDateObj = new Date() }) {
  const year = getGermanYear(issueDateObj);

  if (!isSheetsConfigured()) {
    const fallbackSuffix = stripeSessionId ? stripeSessionId.slice(-6).toUpperCase() : 'LOCAL1';
    return {
      alreadyRecorded: false,
      sheetsConfigured: false,
      receiptNumber: `HE-B-${year}-${fallbackSuffix}`,
    };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (
      (stripeSessionId && row[10] === stripeSessionId) ||
      (voucherCode && row[0] === voucherCode)
    ) {
      return {
        alreadyRecorded: true,
        sheetsConfigured: true,
        receiptNumber: row[9] || `HE-B-${year}-${String(i).padStart(4, '0')}`,
        status: row[1] || 'Offen',
      };
    }
  }

  const yearPrefix = `HE-B-${year}-`;
  let maxSeq = 0;
  for (let i = 1; i < rows.length; i++) {
    const rNum = rows[i][9] || '';
    if (rNum.startsWith(yearPrefix)) {
      const parsed = parseInt(rNum.slice(yearPrefix.length), 10);
      if (!Number.isNaN(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
  }

  return {
    alreadyRecorded: false,
    sheetsConfigured: true,
    receiptNumber: `${yearPrefix}${String(maxSeq + 1).padStart(4, '0')}`,
  };
}

/**
 * Prüft anhand eines deutschen Datumsstrings (TT.MM.JJJJ), ob das Ablaufdatum
 * in der Zeitzone Europe/Berlin bereits überschritten ist.
 */
function isGermanDateExpired(dateStr) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec((dateStr || '').trim());
  if (!match) return false;
  const expiryIso = `${match[3]}-${match[2]}-${match[1]}`;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());

  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  const todayIso = `${y}-${m}-${d}`;

  return todayIso > expiryIso;
}

function mapRowToVoucher(row, rowNumber) {
  const status = (row[1] || 'Offen').trim();
  const expiryDate = (row[3] || '').trim();
  const expired = isGermanDateExpired(expiryDate);

  let statusCategory = 'valid';
  const statusLower = status.toLowerCase();
  if (statusLower.includes('storniert') || statusLower.includes('erstattet')) {
    statusCategory = 'refunded';
  } else if (statusLower.includes('eingelöst') || statusLower.includes('eingeloest')) {
    statusCategory = 'redeemed';
  } else if (expired) {
    statusCategory = 'expired';
  }

  return {
    rowNumber,
    voucherCode: (row[0] || '').trim(),
    status,
    statusCategory,
    validToRedeem: statusCategory === 'valid',
    issuedDate: row[2] || '',
    expiryDate,
    isExpired: expired,
    recipientName: row[4] && row[4] !== '—' ? row[4] : '',
    senderName: row[5] && row[5] !== '—' ? row[5] : '',
    buyerName: row[6] && row[6] !== '—' ? row[6] : '',
    buyerEmail: row[7] && row[7] !== '—' ? row[7] : '',
    amount: row[8] || '',
    receiptNumber: row[9] || '',
    note: row[12] || '',
  };
}

/**
 * Sucht einen Gutschein anhand seiner Gutscheinnummer (für den Handy-Scanner).
 */
async function findVoucherByCode(voucherCode) {
  if (!isSheetsConfigured()) {
    throw new Error('Google Sheets ist noch nicht in den Umgebungsvariablen konfiguriert.');
  }

  const normalizedTarget = String(voucherCode || '')
    .replace(/^'+/, '')
    .trim()
    .toUpperCase();

  if (!normalizedTarget) {
    return { found: false };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowCode = String(row[0] || '')
      .replace(/^'+/, '')
      .trim()
      .toUpperCase();

    if (rowCode === normalizedTarget) {
      return {
        found: true,
        voucher: mapRowToVoucher(row, i + 1),
      };
    }
  }

  return { found: false };
}

/**
 * Aktualisiert den Einlösestatus eines Gutscheins in Google Sheets
 * ("redeem" -> Status "Eingelöst", "reopen" -> Status "Offen").
 */
async function updateVoucherRedemptionStatus({ voucherCode, action = 'redeem', customNote = '' }) {
  if (!isSheetsConfigured()) {
    throw new Error('Google Sheets ist noch nicht in den Umgebungsvariablen konfiguriert.');
  }

  const normalizedTarget = String(voucherCode || '')
    .replace(/^'+/, '')
    .trim()
    .toUpperCase();

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);
  const { spreadsheetId, tabName } = getSheetConfig();

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowCode = String(row[0] || '')
      .replace(/^'+/, '')
      .trim()
      .toUpperCase();

    if (rowCode === normalizedTarget) {
      const current = mapRowToVoucher(row, i + 1);

      if (current.statusCategory === 'refunded') {
        return {
          updated: false,
          error: 'Dieser Gutschein wurde erstattet/storniert und kann nicht eingelöst werden.',
          voucher: current,
        };
      }

      const timestamp = new Intl.DateTimeFormat('de-DE', {
        timeZone: 'Europe/Berlin',
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date());

      let nextStatus = 'Eingelöst';
      let nextNote = '';
      const cleanCustom = String(customNote || '').trim().slice(0, 120);

      if (action === 'reopen') {
        nextStatus = 'Offen';
        const prefix = current.note ? `${current.note} | ` : '';
        nextNote = `${prefix}Wieder geöffnet am ${timestamp}${cleanCustom ? ` (${cleanCustom})` : ''}`;
      } else {
        if (current.statusCategory === 'redeemed') {
          return {
            updated: false,
            error: 'Dieser Gutschein ist bereits als eingelöst markiert.',
            voucher: current,
          };
        }
        nextStatus = 'Eingelöst';
        const prefix = current.note ? `${current.note} | ` : '';
        nextNote = `${prefix}Eingelöst am ${timestamp} Uhr${cleanCustom ? ` – ${cleanCustom}` : ''}`;
      }

      const rowNumber = i + 1;
      const statusRange = encodeURIComponent(`${tabName}!B${rowNumber}`);
      const noteRange = encodeURIComponent(`${tabName}!M${rowNumber}`);

      const statusRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${statusRange}?valueInputOption=RAW`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [[nextStatus]] }),
        }
      );
      if (!statusRes.ok) {
        throw new Error(`Fehler beim Status-Update (${statusRes.status})`);
      }

      const noteRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${noteRange}?valueInputOption=RAW`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [[sanitizeForSheet(nextNote)]] }),
        }
      );
      if (!noteRes.ok) {
        throw new Error(`Fehler beim Notiz-Update (${noteRes.status})`);
      }

      const updatedRow = [...row];
      updatedRow[1] = nextStatus;
      updatedRow[12] = nextNote;

      return {
        updated: true,
        voucher: mapRowToVoucher(updatedRow, rowNumber),
      };
    }
  }

  return {
    updated: false,
    notFound: true,
    error: 'Gutscheinnummer wurde in der Tabelle nicht gefunden.',
  };
}

module.exports = {
  isSheetsConfigured,
  prepareVoucherRecord,
  recordVoucherSale,
  recordMultipleVoucherSales,
  markVoucherRefunded,
  findVoucherByCode,
  updateVoucherRedemptionStatus,
  isGermanDateExpired,
};
