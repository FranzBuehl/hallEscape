const crypto = require('crypto');
const { sanitizeForSheet, getGermanYear } = require('./voucher-code');
const { acquireActionLock } = require('./rate-limit');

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
 * N: E-Mail-Status ("Ausstehend", "Versendet am ...", "Übersprungen")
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
  'E-Mail-Status',
];

function isSheetsConfigured() {
  return Boolean(
    process.env.GOOGLE_SHEETS_ID &&
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
    process.env.GOOGLE_PRIVATE_KEY
  );
}

function isProductionEnvironment() {
  return (
    process.env.CONTEXT === 'production' ||
    String(process.env.STRIPE_SECRET_KEY || '').trim().startsWith('sk_live_')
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
let cachedGoogleToken = null;
let cachedGoogleTokenExpiresAt = 0;
let cachedGoogleTokenEmail = '';

// Kurzzeit-Cache & Request-Coalescing für öffentliche Status-Prüfungen (Spalten A:D ohne PII).
// Schützt die Google-Sheets-API-Quota (60 Reads/Min.), damit Käufe & Scanner immer Vorrang behalten.
const PUBLIC_STATUS_CACHE_TTL_MS = 15 * 1000;
let cachedPublicStatusRows = null;
let cachedPublicStatusExpiresAt = 0;
let inFlightPublicStatusPromise = null;

function invalidatePublicStatusCache() {
  cachedPublicStatusRows = null;
  cachedPublicStatusExpiresAt = 0;
  inFlightPublicStatusPromise = null;
}

// Timeout & Retry für alle Google-API-Aufrufe (verhindert hängende Functions bis zum Netlify-Timeout)
const GOOGLE_FETCH_TIMEOUT_MS = 4000;
const GOOGLE_MAX_ATTEMPTS = 3;
const GOOGLE_RETRY_BASE_DELAY_MS = 300;
const GOOGLE_MAX_RETRY_AFTER_MS = 2000;
// Gesamtbudget pro Aufruf, damit das Netlify-Function-Limit (Standard 10 s) eingehalten wird
const GOOGLE_TOTAL_BUDGET_MS = 7000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let googleSleep = defaultSleep;

function isRetryableStatus(status, idempotent) {
  // 429 = Quota überschritten: Google hat die Anfrage NICHT verarbeitet -> immer wiederholbar.
  // 5xx: Nur bei idempotenten Aufrufen, da ein Schreibvorgang serverseitig evtl. schon erfolgt ist.
  if (status === 429) return true;
  return idempotent && status >= 500 && status <= 599;
}

function parseRetryAfterMs(res) {
  const raw = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  const seconds = Number(raw);
  if (!raw || !Number.isFinite(seconds) || seconds < 0) return 0;
  return Math.min(GOOGLE_MAX_RETRY_AFTER_MS, seconds * 1000);
}

/**
 * fetch-Wrapper für Google-APIs mit Timeout pro Versuch und begrenztem Retry (exponentieller Backoff).
 * - idempotent=true  (Lesen, OAuth-Token, batchUpdate mit festen Werten):
 *   Retry bei 429, 5xx, Timeout & Netzwerkfehler.
 * - idempotent=false (append): Retry NUR bei 429, sonst drohen doppelte Tabellenzeilen.
 * Gibt die letzte Response zurück (auch bei Fehlerstatus), damit die Aufrufer ihre Fehlermeldungen behalten.
 */
async function googleFetch(url, init = {}, { idempotent = true } = {}) {
  const startedAt = Date.now();

  for (let attempt = 1; ; attempt++) {
    let res = null;
    let networkError = null;

    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS) });
    } catch (err) {
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      networkError = new Error(
        isTimeout
          ? `Google API Timeout nach ${GOOGLE_FETCH_TIMEOUT_MS} ms`
          : `Google API Netzwerkfehler: ${(err && err.message) || String(err)}`
      );
    }

    const shouldRetry = res ? isRetryableStatus(res.status, idempotent) : idempotent;
    if (res && (res.ok || !shouldRetry)) return res;

    const delayMs = Math.max(
      GOOGLE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
      res ? parseRetryAfterMs(res) : 0
    );
    const budgetLeft = GOOGLE_TOTAL_BUDGET_MS - (Date.now() - startedAt);
    const canRetry =
      shouldRetry && attempt < GOOGLE_MAX_ATTEMPTS && budgetLeft > delayMs + GOOGLE_FETCH_TIMEOUT_MS;

    if (!canRetry) {
      if (res) return res;
      throw networkError;
    }

    console.warn(
      `[sheets] Google API ${res ? `HTTP ${res.status}` : networkError.message} – neuer Versuch ${attempt + 1}/${GOOGLE_MAX_ATTEMPTS} in ${delayMs} ms`
    );
    await googleSleep(delayMs);
  }
}

function setGoogleSleepForTests(fn) {
  googleSleep = typeof fn === 'function' ? fn : defaultSleep;
}

function resetSheetsCachesForTests() {
  resolvedTabNameCache = null;
  cachedGoogleToken = null;
  cachedGoogleTokenExpiresAt = 0;
  cachedGoogleTokenEmail = '';
  invalidatePublicStatusCache();
}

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
 * rein mit Node.js Bordmitteln (crypto + fetch) und cached es für ~55 Minuten.
 */
async function getGoogleAccessToken() {
  const clientEmail = normalizeClientEmail(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL);
  if (
    cachedGoogleToken &&
    cachedGoogleTokenEmail === clientEmail &&
    Date.now() < cachedGoogleTokenExpiresAt
  ) {
    return cachedGoogleToken;
  }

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

  const res = await googleFetch('https://oauth2.googleapis.com/token', {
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
  const ttlSeconds = Math.max(60, (Number(data.expires_in) || 3600) - 300);
  cachedGoogleToken = data.access_token;
  cachedGoogleTokenEmail = clientEmail;
  cachedGoogleTokenExpiresAt = Date.now() + ttlSeconds * 1000;
  return data.access_token;
}

function quoteSheetTab(tabName) {
  const clean = String(tabName || '').replace(/^'+|'+$/g, '');
  return `'${clean.replace(/'/g, "''")}'`;
}

function getSheetConfig() {
  const rawId = cleanQuotes(process.env.GOOGLE_SHEETS_ID);
  const urlMatch = rawId.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  const spreadsheetId = urlMatch ? urlMatch[1] : rawId;

  const configuredTab = cleanQuotes(process.env.GOOGLE_SHEETS_TAB) || 'Gutscheine';
  const tabName = resolvedTabNameCache || configuredTab;
  return { spreadsheetId, tabName, quotedTabName: quoteSheetTab(tabName) };
}

async function readSheetRange(accessToken, a1ColsRange = 'A:N') {
  let { spreadsheetId, tabName, quotedTabName } = getSheetConfig();
  let range = encodeURIComponent(`${quotedTabName}!${a1ColsRange}`);
  let url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`;

  let res = await googleFetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (res.status === 400 && !resolvedTabNameCache) {
    const metaRes = await googleFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties.title`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const firstTitle = meta.sheets?.[0]?.properties?.title;
      if (firstTitle && firstTitle !== tabName) {
        resolvedTabNameCache = firstTitle;
        tabName = firstTitle;
        quotedTabName = quoteSheetTab(firstTitle);
        range = encodeURIComponent(`${quotedTabName}!${a1ColsRange}`);
        url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}`;
        res = await googleFetch(url, {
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
 * Liest alle vorhandenen Zeilen (A:N) aus dem Tabellenblatt.
 */
async function readAllRows(accessToken) {
  return readSheetRange(accessToken, 'A:N');
}

/**
 * Hängt eine oder mehrere Zeilen im RAW-Modus an (verhindert jegliche Formel-Ausführung)
 * und gibt das Google-Sheets-Antwortobjekt inkl. `updates.updatedRange` zurück.
 */
async function appendRawRows(accessToken, rowsMatrix) {
  const { spreadsheetId, quotedTabName } = getSheetConfig();
  const range = encodeURIComponent(`${quotedTabName}!A:N`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  // Nicht idempotent: Retry nur bei 429 (sonst drohen doppelte Zeilen)
  const res = await googleFetch(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: rowsMatrix }),
    },
    { idempotent: false }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets Schreibfehler (${res.status}): ${errText}`);
  }

  invalidatePublicStatusCache();
  return res.json();
}

async function appendRawRow(accessToken, rowValues) {
  return appendRawRows(accessToken, [rowValues]);
}

/**
 * Führt mehrere Zell-Updates atomar in einem einzigen API-Aufruf aus.
 */
async function batchUpdateValues(accessToken, dataEntries) {
  if (!Array.isArray(dataEntries) || dataEntries.length === 0) return;
  const { spreadsheetId } = getSheetConfig();
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`;

  const res = await googleFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      valueInputOption: 'RAW',
      data: dataEntries,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Sheets Batch-Schreibfehler (${res.status}): ${errText}`);
  }

  invalidatePublicStatusCache();
}

function parseUpdatedRowNumbers(appendResult, rowCount) {
  const updatedRange = String(appendResult?.updates?.updatedRange || '');
  const match = /![A-Z]+(\d+)(?::[A-Z]+(\d+))?$/i.exec(updatedRange);
  if (!match) return [];
  const startRow = parseInt(match[1], 10);
  const endRow = match[2] ? parseInt(match[2], 10) : startRow + Math.max(0, rowCount - 1);
  if (Number.isNaN(startRow) || startRow < 1) return [];

  const nums = [];
  for (let r = startRow; r <= endRow; r++) {
    nums.push(r);
  }
  return nums;
}

function formatBerlinTimestamp(date = new Date()) {
  return new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

/**
 * Speichert 1 bis 5 verkaufte Gutscheine einer Bestellung idempotent und race-sicher
 * in Google Sheets, BEVOR die Bestätigungs-E-Mail versendet wird:
 * - Im Produktions-/Live-Betrieb schlägt ein fehlendes Google-Sheets-Setup hart fehl (kein stiller Datenverlust).
 * - Parallele Käufe erhalten über die atomare Zeilenposition (`updatedRange`) garantiert eindeutige Belegnummern.
 * - Spalte N protokolliert den E-Mail-Versandstatus ("Ausstehend" -> "Versendet am ..."), sodass
 *   Stripe-Webhook-Retries bei kurzzeitigem SMTP-Ausfall die E-Mail nachholen, ohne Tabellenzeilen zu duplizieren.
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
    if (isProductionEnvironment()) {
      throw new Error(
        'Google Sheets ist im Live-Betrieb nicht konfiguriert – Verarbeitung abgebrochen, damit Stripe das Event wiederholt.'
      );
    }
    console.warn('[sheets] Google Sheets ist noch nicht konfiguriert – verwende lokalen Test-Fallback.');
    const fallbackSuffix = stripeSessionId ? stripeSessionId.slice(-6).toUpperCase() : 'LOCAL1';
    return {
      alreadyRecorded: false,
      emailAlreadySent: false,
      sheetsSaved: false,
      receiptNumber: precomputedReceiptNumber || `HE-B-${year}-${fallbackSuffix}`,
      rowNumbers: [],
    };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);

  if (rows.length === 0) {
    await appendRawRow(accessToken, HEADER_ROW);
    rows.push(HEADER_ROW);
  }

  const codesSet = new Set(vouchers.map((v) => v.voucherCode).filter(Boolean));
  const existingMatchedRows = [];
  let firstMatchRow = null;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const existingCode = row[0] || '';
    const existingSessionId = row[10] || '';

    if (
      (stripeSessionId && existingSessionId === stripeSessionId) ||
      (existingCode && codesSet.has(existingCode))
    ) {
      if (!firstMatchRow) firstMatchRow = row;
      existingMatchedRows.push(i + 1);
    }
  }

  if (firstMatchRow) {
    const emailStatus = String(firstMatchRow[13] || '').trim();
    // Ältere Bestandszeilen (ohne Spalte N) sowie bereits versendete Zeilen gelten als abgeschlossen;
    // nur Zeilen mit "Ausstehend" hatten einen abgebrochenen Mailversand und sollen beim Retry erneut senden.
    const emailAlreadySent = emailStatus !== 'Ausstehend';

    return {
      alreadyRecorded: true,
      emailAlreadySent,
      sheetsSaved: true,
      receiptNumber:
        firstMatchRow[9] ||
        precomputedReceiptNumber ||
        `HE-B-${year}-${String(existingMatchedRows[0]).padStart(4, '0')}`,
      rowNumbers: existingMatchedRows,
      status: firstMatchRow[1] || 'Offen',
    };
  }

  const yearPrefix = `HE-B-${year}-`;
  let tentativeSeq = 1;
  let receiptNumber = precomputedReceiptNumber;

  if (!receiptNumber) {
    let maxSeq = 0;
    for (let i = 1; i < rows.length; i++) {
      const rNum = String(rows[i][9] || '').trim();
      if (rNum.startsWith(yearPrefix)) {
        const parsed = parseInt(rNum.slice(yearPrefix.length), 10);
        if (!Number.isNaN(parsed) && parsed > maxSeq) {
          maxSeq = parsed;
        }
      }
    }
    tentativeSeq = maxSeq + 1;
    receiptNumber = `${yearPrefix}${String(tentativeSeq).padStart(4, '0')}`;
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
    'Ausstehend',
  ]);

  let rowNumbers = [];
  if (newRows.length > 0) {
    const appendRes = await appendRawRows(accessToken, newRows);
    rowNumbers = parseUpdatedRowNumbers(appendRes, newRows.length);
  }

  // Nachkontrolle anhand der atomaren Zeilenposition (verhindert doppelte Rechnungsnummern & Doppel-Webhooks)
  if (!precomputedReceiptNumber && rowNumbers.length > 0 && rowNumbers[0] > 2) {
    const startRow = rowNumbers[0];
    const endRow = rowNumbers[rowNumbers.length - 1];
    const { quotedTabName } = getSheetConfig();
    const priorRows = await readSheetRange(accessToken, `J1:K${startRow - 1}`);

    const competingOrders = new Set();
    let maxPriorSeq = 0;

    for (let i = 1; i < priorRows.length; i++) {
      const priorReceipt = String(priorRows[i]?.[0] || '').trim();
      const priorSession = String(priorRows[i]?.[1] || '').trim();

      // Falls derselbe Stripe-Webhook exakt zeitgleich doppelt ankam: früherer Eintrag gewinnt
      if (stripeSessionId && priorSession === stripeSessionId) {
        await batchUpdateValues(
          accessToken,
          rowNumbers.map((r) => ({
            range: `${quotedTabName}!B${r}:N${r}`,
            values: [
              [
                'Storniert / Duplikat',
                sanitizeForSheet(issuedDate),
                sanitizeForSheet(expiryDate),
                '—',
                '—',
                '—',
                '—',
                '—',
                priorReceipt || receiptNumber,
                sanitizeForSheet(stripeSessionId),
                sanitizeForSheet(paymentIntentId || ''),
                'Automatisches Webhook-Duplikat verworfen',
                'Übersprungen',
              ],
            ],
          }))
        );

        return {
          alreadyRecorded: true,
          emailAlreadySent: true,
          sheetsSaved: true,
          receiptNumber: priorReceipt || receiptNumber,
          rowNumbers: [],
          status: 'Offen',
        };
      }

      if (priorReceipt.startsWith(yearPrefix)) {
        const parsed = parseInt(priorReceipt.slice(yearPrefix.length), 10);
        if (!Number.isNaN(parsed)) {
          if (parsed > maxPriorSeq) maxPriorSeq = parsed;
          if (parsed >= tentativeSeq) {
            competingOrders.add(priorSession || `row_${i + 1}`);
          }
        }
      }
    }

    if (competingOrders.size > 0) {
      const resolvedSeq = Math.max(tentativeSeq + competingOrders.size, maxPriorSeq + 1);
      receiptNumber = `${yearPrefix}${String(resolvedSeq).padStart(4, '0')}`;
      await batchUpdateValues(accessToken, [
        {
          range: `${quotedTabName}!J${startRow}:J${endRow}`,
          values: rowNumbers.map(() => [receiptNumber]),
        },
      ]);
    }
  }

  return {
    alreadyRecorded: false,
    emailAlreadySent: false,
    sheetsSaved: true,
    receiptNumber,
    rowNumbers,
    status: 'Offen',
  };
}

/**
 * Quittiert in Spalte N den erfolgreichen (oder nicht benötigten) E-Mail-Versand.
 */
async function markVoucherEmailStatus({ rowNumbers = [], statusText = '' }) {
  if (!isSheetsConfigured() || !Array.isArray(rowNumbers) || rowNumbers.length === 0) {
    return;
  }

  const label = statusText || `Versendet am ${formatBerlinTimestamp()}`;
  const accessToken = await getGoogleAccessToken();
  const { quotedTabName } = getSheetConfig();

  await batchUpdateValues(
    accessToken,
    rowNumbers.map((rowNum) => ({
      range: `${quotedTabName}!N${rowNum}`,
      values: [[sanitizeForSheet(label)]],
    }))
  );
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
    if (isProductionEnvironment()) {
      throw new Error(
        'Google Sheets ist im Live-Betrieb nicht konfiguriert – Storno-Update fehlgeschlagen.'
      );
    }
    console.warn('[sheets] Google Sheets nicht konfiguriert – Storno-Update übersprungen.');
    return { updated: false, updatedCount: 0 };
  }

  const accessToken = await getGoogleAccessToken();
  const rows = await readAllRows(accessToken);
  const { quotedTabName } = getSheetConfig();

  const batchEntries = [];
  let updatedCount = 0;
  const timestamp = formatBerlinTimestamp();

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowSessionId = row[10] || '';
    const rowPaymentIntentId = row[11] || '';

    const matchesPi = paymentIntentId && rowPaymentIntentId === paymentIntentId;
    const matchesSession = stripeSessionId && rowSessionId === stripeSessionId;

    if (matchesPi || matchesSession) {
      // Ignoriere verworfene Webhook-Duplikatzeilen
      if (String(row[1] || '').includes('Duplikat')) continue;

      const rowNumber = i + 1;
      const existingNote = row[12] ? `${row[12]} | ` : '';

      if (isFullRefund) {
        const note = `${existingNote}Erstattet via Stripe am ${timestamp}${refundReason ? ` (${refundReason})` : ''}`;
        batchEntries.push(
          {
            range: `${quotedTabName}!B${rowNumber}`,
            values: [['Storniert / Erstattet']],
          },
          {
            range: `${quotedTabName}!M${rowNumber}`,
            values: [[sanitizeForSheet(note)]],
          }
        );
      } else {
        const partialNote = `${existingNote}Teilerstattung (${refundAmountFormatted || 'Stripe'}) am ${timestamp} – bitte stornierten Einzelgutschein prüfen`;
        batchEntries.push({
          range: `${quotedTabName}!M${rowNumber}`,
          values: [[sanitizeForSheet(partialNote)]],
        });
      }

      updatedCount++;
    }
  }

  if (batchEntries.length > 0) {
    await batchUpdateValues(accessToken, batchEntries);
  }

  return { updated: updatedCount > 0, updatedCount };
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
 * Liest für den öffentlichen Status-Check ausschließlich die Spalten A:D (ohne Käufer-/Personendaten)
 * und bündelt zeitgleiche Anfragen über einen 15-Sekunden-Kurzzeit-Cache zum Schutz der API-Quota.
 */
async function readPublicStatusRowsCached(accessToken) {
  const now = Date.now();
  if (cachedPublicStatusRows && now < cachedPublicStatusExpiresAt) {
    return cachedPublicStatusRows;
  }

  if (inFlightPublicStatusPromise) {
    return inFlightPublicStatusPromise;
  }

  inFlightPublicStatusPromise = (async () => {
    try {
      const rows = await readSheetRange(accessToken, 'A:D');
      cachedPublicStatusRows = rows;
      cachedPublicStatusExpiresAt = Date.now() + PUBLIC_STATUS_CACHE_TTL_MS;
      return rows;
    } finally {
      inFlightPublicStatusPromise = null;
    }
  })();

  return inFlightPublicStatusPromise;
}

async function findPublicVoucherStatusByCode(voucherCode) {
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
  const rows = await readPublicStatusRowsCached(accessToken);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (String(row[1] || '').includes('Duplikat')) continue;

    const rowCode = String(row[0] || '')
      .replace(/^'+/, '')
      .trim()
      .toUpperCase();

    if (rowCode === normalizedTarget) {
      const mapped = mapRowToVoucher(row, i + 1);
      return {
        found: true,
        voucher: {
          voucherCode: mapped.voucherCode,
          status: mapped.status,
          statusCategory: mapped.statusCategory,
          validToRedeem: mapped.validToRedeem,
          issuedDate: mapped.issuedDate,
          expiryDate: mapped.expiryDate,
        },
      };
    }
  }

  return { found: false };
}

/**
 * Sucht einen Gutschein anhand seiner Gutscheinnummer (für den authentifizierten Admin-Scanner).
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
    if (String(row[1] || '').includes('Duplikat')) continue;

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
 * Liest den aktuellen Tabellen-Status und die Belegnummer für mehrere Gutscheincodes in einem einzigen Read-Aufruf (Spalten A:J)
 * (für Einzel-Storno-Prüfung & optionalen Kaufbeleg-Download auf der Erfolgsseite).
 */
async function getVoucherStatusesByCodes(voucherCodes = []) {
  const statusMap = new Map();
  if (!isSheetsConfigured() || !Array.isArray(voucherCodes) || voucherCodes.length === 0) {
    return statusMap;
  }

  const targets = new Set(
    voucherCodes
      .map((c) => String(c || '').replace(/^'+/, '').trim().toUpperCase())
      .filter(Boolean)
  );
  if (targets.size === 0) return statusMap;

  const accessToken = await getGoogleAccessToken();
  const rows = await readSheetRange(accessToken, 'A:J');

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (String(row[1] || '').includes('Duplikat')) continue;

    const rowCode = String(row[0] || '')
      .replace(/^'+/, '')
      .trim()
      .toUpperCase();

    if (targets.has(rowCode)) {
      statusMap.set(rowCode, mapRowToVoucher(row, i + 1));
    }
  }

  return statusMap;
}

/**
 * Aktualisiert den Einlösestatus eines Gutscheins race-sicher in Google Sheets
 * ("redeem" -> Status "Eingelöst", "reopen" -> Status "Offen").
 * Verhindert doppelte zeitgleiche Einlösungen per Action-Lock + Zeilen-Gegencheck vor dem Schreiben.
 */
async function updateVoucherRedemptionStatus({
  voucherCode,
  action = 'redeem',
  customNote = '',
  event = null,
}) {
  if (!isSheetsConfigured()) {
    throw new Error('Google Sheets ist noch nicht in den Umgebungsvariablen konfiguriert.');
  }

  const normalizedTarget = String(voucherCode || '')
    .replace(/^'+/, '')
    .trim()
    .toUpperCase();

  if (!normalizedTarget) {
    return {
      updated: false,
      notFound: true,
      error: 'Gutscheinnummer fehlt.',
    };
  }

  const actionLock = await acquireActionLock(event, `redeem-${normalizedTarget}`, 15000);
  if (!actionLock.acquired) {
    return {
      updated: false,
      conflict: true,
      error: 'Dieser Gutschein wird gerade bereits bearbeitet. Bitte einen Moment warten und erneut prüfen.',
    };
  }

  try {
    const accessToken = await getGoogleAccessToken();
    const rows = await readAllRows(accessToken);
    const { quotedTabName } = getSheetConfig();

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (String(row[1] || '').includes('Duplikat')) continue;

      const rowCode = String(row[0] || '')
        .replace(/^'+/, '')
        .trim()
        .toUpperCase();

      if (rowCode === normalizedTarget) {
        const rowNumber = i + 1;
        const current = mapRowToVoucher(row, rowNumber);

        if (current.statusCategory === 'refunded') {
          return {
            updated: false,
            error: 'Dieser Gutschein wurde erstattet/storniert und kann nicht eingelöst werden.',
            voucher: current,
          };
        }

        if (action !== 'reopen' && current.statusCategory === 'redeemed') {
          return {
            updated: false,
            error: 'Dieser Gutschein ist bereits als eingelöst markiert.',
            voucher: current,
          };
        }

        // Atomarer TOCTOU- & Zeilenpositions-Gegencheck unmittelbar vor dem Schreibzugriff
        const verifySlice = await readSheetRange(accessToken, `A${rowNumber}:D${rowNumber}`);
        const freshRow = verifySlice[0] || [];
        const freshCode = String(freshRow[0] || '')
          .replace(/^'+/, '')
          .trim()
          .toUpperCase();

        if (freshCode !== normalizedTarget) {
          return {
            updated: false,
            conflict: true,
            error: 'Die Tabellenzeile hat sich zwischenzeitlich verschoben. Bitte Gutschein kurz erneut scannen.',
          };
        }

        const freshMapped = mapRowToVoucher(freshRow, rowNumber);
        if (freshMapped.statusCategory === 'refunded') {
          return {
            updated: false,
            error: 'Dieser Gutschein wurde zwischenzeitlich erstattet/storniert.',
            voucher: { ...current, status: freshMapped.status, statusCategory: 'refunded', validToRedeem: false },
          };
        }
        if (action !== 'reopen' && freshMapped.statusCategory === 'redeemed') {
          return {
            updated: false,
            error: 'Dieser Gutschein wurde soeben bereits eingelöst.',
            voucher: { ...current, status: freshMapped.status, statusCategory: 'redeemed', validToRedeem: false },
          };
        }

        const timestamp = formatBerlinTimestamp();
        let nextStatus = 'Eingelöst';
        let nextNote = '';
        const cleanCustom = String(customNote || '').trim().slice(0, 120);

        if (action === 'reopen') {
          nextStatus = 'Offen';
          const prefix = current.note ? `${current.note} | ` : '';
          nextNote = `${prefix}Wieder geöffnet am ${timestamp}${cleanCustom ? ` (${cleanCustom})` : ''}`;
        } else {
          nextStatus = 'Eingelöst';
          const prefix = current.note ? `${current.note} | ` : '';
          nextNote = `${prefix}Eingelöst am ${timestamp} Uhr${cleanCustom ? ` – ${cleanCustom}` : ''}`;
        }

        await batchUpdateValues(accessToken, [
          {
            range: `${quotedTabName}!B${rowNumber}`,
            values: [[nextStatus]],
          },
          {
            range: `${quotedTabName}!M${rowNumber}`,
            values: [[sanitizeForSheet(nextNote)]],
          },
        ]);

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
  } finally {
    await actionLock.release();
  }
}

/**
 * Tab "Buchungen-und-Anfragen" (Zeile 1 = Überschriften):
 * A: Datum (Eingang, TT.MM.JJJJ) | B: Name | C: Herkunft | D: Status | E: Anmerkung
 * F: E-Mail | G: Telefon | H: Referenz (technische ID zur Duplikat-Erkennung, z. B. Stripe-Session)
 */
const BOOKING_HEADER_ROW = ['Datum', 'Name', 'Herkunft', 'Status', 'Anmerkung', 'E-Mail', 'Telefon', 'Referenz'];

function getBookingTabName() {
  return cleanQuotes(process.env.GOOGLE_SHEETS_BOOKINGS_TAB) || 'Buchungen-und-Anfragen';
}

/**
 * Trägt eine Anfrage / Buchung / einen Gutschein-Kauf im Tab "Buchungen-und-Anfragen" ein.
 * - Idempotent über `reference` (Spalte H): Webhook-/Form-Retries erzeugen keine Doppelzeilen.
 * - Wirft NIE bei fehlender Konfiguration; Aufrufer sollten Fehler trotzdem abfangen,
 *   damit Zahlungs- bzw. Formularverarbeitung nicht an der Übersichtstabelle scheitert.
 */
async function appendBookingEntry({
  name = '',
  origin = 'Webseite',
  status = 'Offen',
  note = '',
  email = '',
  phone = '',
  reference = '',
  date = new Date(),
}) {
  if (!isSheetsConfigured()) {
    console.warn('[sheets] Google Sheets nicht konfiguriert – Eintrag in "Buchungen-und-Anfragen" übersprungen.');
    return { appended: false, reason: 'not_configured' };
  }

  const accessToken = await getGoogleAccessToken();
  const { spreadsheetId } = getSheetConfig();
  const tab = getBookingTabName();
  const quotedTab = quoteSheetTab(tab);

  let hasExistingRows = false;
  if (reference) {
    const refRes = await googleFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${quotedTab}!H:H`)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!refRes.ok) {
      throw new Error(`Google Sheets Lesefehler Buchungen (${refRes.status}): ${await refRes.text()}`);
    }
    const refData = await refRes.json();
    const refValues = refData.values || [];
    hasExistingRows = refValues.length > 0;
    if (refValues.some((r) => (r[0] || '') === reference)) {
      return { appended: false, reason: 'duplicate' };
    }
  }

  let isSheetEmpty = false;
  if (!hasExistingRows) {
    const headRes = await googleFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${quotedTab}!A1:H1`)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!headRes.ok) {
      throw new Error(`Google Sheets Lesefehler Buchungen (${headRes.status}): ${await headRes.text()}`);
    }
    const headData = await headRes.json();
    const firstRow = headData.values?.[0] || [];
    isSheetEmpty = firstRow.length === 0 || firstRow.every((cell) => !String(cell || '').trim());
  }

  const row = [
    toBerlinSheetSerialDate(date),
    sanitizeForSheet(name || '—'),
    sanitizeForSheet(origin),
    sanitizeForSheet(status),
    sanitizeForSheet(note),
    sanitizeForSheet(email),
    sanitizeForSheet(phone),
    sanitizeForSheet(reference),
  ];

  const rowsToWrite = isSheetEmpty ? [BOOKING_HEADER_ROW, row] : [row];

  const res = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${quotedTab}!A:H`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: rowsToWrite }),
    },
    { idempotent: false }
  );

  if (!res.ok) {
    throw new Error(`Google Sheets Schreibfehler Buchungen (${res.status}): ${await res.text()}`);
  }
  return { appended: true };
}

/**
 * Wandelt ein Datum (Zeitzone Europe/Berlin) in eine Google-Sheets-Seriennummer um
 * (Tage seit 30.12.1899), damit `valueInputOption=RAW` echte, chronologisch sortierbare Datumswerte schreibt.
 */
function toBerlinSheetSerialDate(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  const day = Number(parts.find((p) => p.type === 'day')?.value);
  return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

module.exports = {
  appendBookingEntry,
  BOOKING_HEADER_ROW,
  isSheetsConfigured,
  isProductionEnvironment,
  recordMultipleVoucherSales,
  markVoucherEmailStatus,
  markVoucherRefunded,
  findPublicVoucherStatusByCode,
  findVoucherByCode,
  getVoucherStatusesByCodes,
  updateVoucherRedemptionStatus,
  isGermanDateExpired,
  resetSheetsCachesForTests,
  googleFetch,
  setGoogleSleepForTests,
};
