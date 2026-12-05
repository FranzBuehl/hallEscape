const { isValidVoucherCodeFormat } = require('./_lib/voucher-code');
const { isSheetsConfigured, findPublicVoucherStatusByCode } = require('./_lib/sheets');
const { checkRateLimit } = require('./_lib/rate-limit');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Öffentlicher, datenschutzkonformer Read-Only-Check für einen gescannten Gutscheincode.
 * Liest über einen 15-Sekunden-Cache ausschließlich die Spalten A:D (keine personenbezogenen Daten
 * wie Käufername, E-Mail oder Für/Von im Speicher) und schont die Google-Sheets-API-Quota.
 */
exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  const rl = await checkRateLimit(event, {
    namespace: 'voucher-status',
    maxRequests: 15,
    windowMs: 60 * 1000,
    maxGlobalRequests: 45,
  });
  if (!rl.allowed) {
    return {
      statusCode: 429,
      headers: {
        ...JSON_HEADERS,
        'Retry-After': String(rl.retryAfterSeconds),
      },
      body: JSON.stringify({
        found: false,
        error: 'Zu viele Abfragen in kurzer Zeit. Bitte warte einen Moment.',
      }),
    };
  }

  const rawCode = (event.queryStringParameters?.code || '').trim().toUpperCase();
  if (!isValidVoucherCodeFormat(rawCode)) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        found: false,
        statusCategory: 'invalid_format',
        error: 'Ungültiges Gutscheinnummer-Format.',
      }),
    };
  }

  if (!isSheetsConfigured()) {
    return {
      statusCode: 503,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        found: false,
        error: 'Gutschein-Prüfung ist noch nicht konfiguriert.',
      }),
    };
  }

  try {
    const result = await findPublicVoucherStatusByCode(rawCode);
    if (!result.found) {
      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          found: false,
          voucherCode: rawCode,
          statusCategory: 'not_found',
        }),
      };
    }

    const v = result.voucher;
    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        found: true,
        voucherCode: v.voucherCode,
        status: v.status,
        statusCategory: v.statusCategory,
        validToRedeem: v.validToRedeem,
        issuedDate: v.issuedDate,
        expiryDate: v.expiryDate,
      }),
    };
  } catch (err) {
    console.error('[voucher-status] Fehler:', err.message);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Status konnte gerade nicht abgefragt werden.',
      }),
    };
  }
};
