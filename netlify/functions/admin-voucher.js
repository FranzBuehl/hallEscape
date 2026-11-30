const crypto = require('crypto');
const { sanitizeTextField } = require('./_lib/voucher-code');
const {
  findVoucherByCode,
  updateVoucherRedemptionStatus,
} = require('./_lib/sheets');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
};

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/**
 * Zeitkonstanter Vergleich des Admin-Geheimnisses (verhindert Timing-Angriffe).
 */
function verifyAdminSecret(providedSecret, expectedSecret) {
  if (!providedSecret || !expectedSecret) return false;
  const hashA = crypto.createHash('sha256').update(String(providedSecret)).digest();
  const hashB = crypto.createHash('sha256').update(String(expectedSecret)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Extrahiert einen Gutscheincode aus einem gescannten QR-Text / einer URL oder einer Direkteingabe.
 * Unterstützt sowohl "https://hall-escape.de/?gutschein=HE-7K4M-9P2X#anfrage" als auch "HE-7K4M-9P2X".
 */
function extractVoucherCode(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';

  // Falls komplette URL gescannt wurde: Parameter ?gutschein=... oder Code-Muster auslesen
  const codeMatch = raw.toUpperCase().match(/HE-[A-Z0-9]{4}-[A-Z0-9]{4}/);
  if (codeMatch) {
    return codeMatch[0];
  }

  return sanitizeTextField(raw.toUpperCase(), 30);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  const configuredSecret = (process.env.ADMIN_SECRET || '').trim();
  if (!configuredSecret) {
    return {
      statusCode: 503,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'ADMIN_SECRET ist in den Netlify Environment Variables noch nicht eingerichtet.',
      }),
    };
  }

  const providedSecret = getHeaderCaseInsensitive(event.headers, 'x-admin-secret').trim();
  if (!verifyAdminSecret(providedSecret, configuredSecret)) {
    await sleep(300); // Bremst automatisierte Rate-Versuche aus
    return {
      statusCode: 401,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Ungültiger Admin-Zugangscode. Bitte erneut eingeben.',
      }),
    };
  }

  try {
    // 1. GET: Gutschein prüfen (Abscannen oder Suchen)
    if (event.httpMethod === 'GET') {
      const rawCode = (event.queryStringParameters?.code || '').trim();
      if (rawCode === '__ping__') {
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({ authenticated: true }),
        };
      }

      const code = extractVoucherCode(rawCode);
      if (!code) {
        return {
          statusCode: 400,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: 'Bitte gib eine Gutscheinnummer an.' }),
        };
      }

      const result = await findVoucherByCode(code);
      if (!result.found) {
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            found: false,
            searchedCode: code,
            statusCategory: 'not_found',
            message: 'Kein Gutschein mit dieser Nummer in der Google Tabelle gefunden.',
          }),
        };
      }

      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          found: true,
          voucher: result.voucher,
        }),
      };
    }

    // 2. POST: Status ändern ("redeem" oder "reopen")
    let body = {};
    try {
      body = JSON.parse(event.body || '{}');
    } catch {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Ungültiges JSON.' }),
      };
    }

    const code = extractVoucherCode(body.code);
    const action = body.action === 'reopen' ? 'reopen' : 'redeem';
    const customNote = sanitizeTextField(body.note || '', 120);

    if (!code) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Gutscheinnummer fehlt.' }),
      };
    }

    const updateResult = await updateVoucherRedemptionStatus({
      voucherCode: code,
      action,
      customNote,
    });

    if (!updateResult.updated) {
      return {
        statusCode: updateResult.notFound ? 404 : 409,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          updated: false,
          error: updateResult.error,
          voucher: updateResult.voucher || null,
        }),
      };
    }

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        updated: true,
        voucher: updateResult.voucher,
      }),
    };
  } catch (err) {
    console.error('[admin-voucher] Fehler:', err.message);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: err.message || 'Fehler bei der Verbindung zur Google Tabelle.',
      }),
    };
  }
};
