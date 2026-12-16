const crypto = require('crypto');

// Verwechslungsfreies Alphabet (ohne 0/O und 1/I/L)
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Erzeugt eine eindeutige, kryptografisch zufällige Gutscheinnummer
 * im Format HE-XXXX-XXXX (über 850 Milliarden Kombinationen).
 */
function generateVoucherCode() {
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
    part2 += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  }
  return `HE-${part1}-${part2}`;
}

/**
 * Prüft grob, ob ein String dem Hall-Escape-Gutscheincode-Format entspricht.
 */
function isValidVoucherCodeFormat(code) {
  if (typeof code !== 'string') return false;
  return /^HE-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/.test(code.trim().toUpperCase());
}

/**
 * Bereinigt optionale Namen ("Für" / "Von"):
 * - Entfernt Steuerzeichen und Emojis (Surrogate Pairs / Pictographs),
 *   damit PDF-Rendering in jeder Schriftart stabil bleibt.
 * - Begrenzt die Länge auf maxLength Zeichen.
 */
function sanitizeTextField(input, maxLength = 45) {
  if (!input || typeof input !== 'string') return '';
  const cleaned = input
    // Steuerzeichen entfernen
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    // Emojis / Symbole außerhalb des regulären Textbereichs entfernen
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    .replace(/[\u2600-\u27BF\uFE00-\uFE0F]/g, '')
    // Mehrfache Leerzeichen zusammenfassen
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.slice(0, maxLength);
}

/**
 * Schutz gegen Spreadsheet-Formula-Injection (falls jemand in Google Sheets auf USER_ENTERED umstellt
 * oder die Tabelle als CSV exportiert). Internationale Telefonnummern wie "+49 15565 956297" bleiben
 * ohne sichtbares führendes Apostroph erhalten, da sie keine Formelsyntax enthalten können.
 */
function sanitizeForSheet(value) {
  if (value === null || value === undefined) return '';
  const str = String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (/^\+\d[\d\s()/.-]*$/.test(str)) {
    return str;
  }
  if (/^[=+\-@|]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Formatiert ein Datum als TT.MM.JJJJ in deutscher Zeitzone (Europe/Berlin).
 */
function formatGermanDate(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  return new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

/**
 * Ermittelt das Kalenderjahr in Europe/Berlin.
 */
function getGermanYear(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const yearStr = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
  }).format(date);
  return parseInt(yearStr, 10);
}

/**
 * Berechnet das gesetzliche Ablaufdatum: 31.12. des dritten Jahres nach Ausstellung.
 * Beispiel: Ausgestellt am 28.11.2026 -> Gültig bis 31.12.2029.
 */
function calculateExpiryDateString(dateInput = new Date()) {
  const issueYear = getGermanYear(dateInput);
  return `31.12.${issueYear + 3}`;
}

/**
 * Formatiert einen Cent-Betrag als deutschen Euro-String (z. B. 6000 -> "60,00 €").
 */
function formatEuroCents(cents) {
  const euros = (Number(cents || 0) / 100).toFixed(2).replace('.', ',');
  return `${euros} €`;
}

/**
 * Liest alle Gutscheine (1 bis 5 Stück) konsistent aus den Stripe-Session-Metadaten aus.
 * Unterstützt sowohl Mehrfach-Bestellungen (voucher_codes, recipient_1..5, sender_1..5)
 * als auch Einzel-Bestellungen (voucher_code, recipient_name, sender_name).
 */
function parseVouchersFromMetadata(metadata = {}) {
  const rawCodes = (metadata.voucher_codes || metadata.voucher_code || '').trim();
  if (!rawCodes) return [];

  const codes = rawCodes
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  return codes.map((code, idx) => {
    const num = idx + 1;
    const recipientName =
      metadata[`recipient_${num}`] !== undefined
        ? metadata[`recipient_${num}`]
        : idx === 0
        ? metadata.recipient_name || ''
        : '';
    const senderName =
      metadata[`sender_${num}`] !== undefined
        ? metadata[`sender_${num}`]
        : idx === 0
        ? metadata.sender_name || ''
        : '';

    return {
      index: idx,
      voucherCode: code,
      recipientName: recipientName || '',
      senderName: senderName || '',
    };
  });
}

/**
 * Maskiert eine E-Mail-Adresse datenschutzfreundlich für öffentliche Bestellbestätigungen
 * (z. B. "erika@example.de" -> "e***a@example.de"), falls der Link weitergeleitet wird.
 */
function maskEmail(email) {
  const str = String(email || '').trim();
  const atIdx = str.indexOf('@');
  if (atIdx <= 0 || atIdx === str.length - 1) return '';

  const local = str.slice(0, atIdx);
  const domain = str.slice(atIdx + 1);
  const maskedLocal =
    local.length <= 2
      ? `${local[0]}***`
      : `${local[0]}***${local[local.length - 1]}`;

  return `${maskedLocal}@${domain}`;
}

module.exports = {
  generateVoucherCode,
  isValidVoucherCodeFormat,
  sanitizeTextField,
  sanitizeForSheet,
  formatGermanDate,
  getGermanYear,
  calculateExpiryDateString,
  formatEuroCents,
  parseVouchersFromMetadata,
  maskEmail,
};
