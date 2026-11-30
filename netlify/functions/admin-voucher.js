const crypto = require('crypto');
const { sanitizeTextField } = require('./_lib/voucher-code');
const {
  findVoucherByCode,
  updateVoucherRedemptionStatus,
} = require('./_lib/sheets');
const {
  checkLockout,
  recordFailedAttempt,
  clearFailedAttempts,
} = require('./_lib/rate-limit');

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

function verifyAdminSecret(providedSecret, expectedSecret) {
  if (!providedSecret || !expectedSecret) return false;
  const hashA = crypto.createHash('sha256').update(String(providedSecret)).digest();
  const hashB = crypto.createHash('sha256').update(String(expectedSecret)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function extractVoucherCode(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return '';

  const codeMatch = raw.toUpperCase().match(/HE-[A-Z0-9]{4}-[A-Z0-9]{4}/);
  if (codeMatch) {
    return codeMatch[0];
  }

  return sanitizeTextField(raw.toUpperCase(), 30);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatWaitMinutes(seconds) {
  const mins = Math.ceil(seconds / 60);
  return mins <= 1 ? 'ca. 1 Minute' : `${mins} Minuten`;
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

  // 1. Brute-Force-Sperre vorab prüfen
  const lockoutState = await checkLockout(event);
  if (lockoutState.locked) {
    return {
      statusCode: 429,
      headers: {
        ...JSON_HEADERS,
        'Retry-After': String(lockoutState.retryAfterSeconds),
      },
      body: JSON.stringify({
        locked: true,
        retryAfterSeconds: lockoutState.retryAfterSeconds,
        error: `Zu viele Fehlversuche! Der Zugang ist zum Schutz für ${formatWaitMinutes(lockoutState.retryAfterSeconds)} gesperrt.`,
      }),
    };
  }

  // 2. Admin-Passwort zeitkonstant prüfen
  const providedSecret = getHeaderCaseInsensitive(event.headers, 'x-admin-secret').trim();
  if (!verifyAdminSecret(providedSecret, configuredSecret)) {
    const failState = await recordFailedAttempt(event);
    // Steigende Verzögerung (400 ms bis 1600 ms) bremst automatisierte Skripte zusätzlich aus
    await sleep(Math.min(1600, failState.attempts * 400));

    if (failState.locked) {
      return {
        statusCode: 429,
        headers: {
          ...JSON_HEADERS,
          'Retry-After': String(failState.retryAfterSeconds),
        },
        body: JSON.stringify({
          locked: true,
          retryAfterSeconds: failState.retryAfterSeconds,
          error: 'Zu viele Fehlversuche! Der Zugang wurde zum Schutz für 15 Minuten gesperrt.',
        }),
      };
    }

    const triesText =
      failState.remainingAttempts === 1
        ? 'Noch 1 Versuch vor 15 Min. Sperre.'
        : `Noch ${failState.remainingAttempts} Versuche vor 15 Min. Sperre.`;

    return {
      statusCode: 401,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        remainingAttempts: failState.remainingAttempts,
        error: `Ungültiger Zugangscode. ${triesText}`,
      }),
    };
  }

  // Erfolgreiche Authentifizierung -> bisherige Fehlversuche löschen
  if (lockoutState.attempts > 0) {
    await clearFailedAttempts(event);
  }

  try {
    // GET: Gutschein prüfen (Abscannen oder Suchen)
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

    // POST: Status ändern ("redeem" oder "reopen")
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
