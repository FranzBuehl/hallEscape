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
  'X-Content-Type-Options': 'nosniff',
};

const MIN_ADMIN_SECRET_LENGTH = 12;
const SESSION_COOKIE_NAME = 'he_admin_session';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 Tage
const SCRYPT_SALT = crypto.createHash('sha256').update('hall-escape-admin-scrypt-v1').digest();

let cachedExpectedSecretDigest = null;
let cachedExpectedScryptKey = null;

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

function deriveSecretKey(secret) {
  return crypto.scryptSync(String(secret), SCRYPT_SALT, 32, { N: 16384, r: 8, p: 1 });
}

function getExpectedScryptKey(expectedSecret) {
  const digest = crypto.createHash('sha256').update(String(expectedSecret)).digest('hex');
  if (cachedExpectedSecretDigest !== digest || !cachedExpectedScryptKey) {
    cachedExpectedScryptKey = deriveSecretKey(expectedSecret);
    cachedExpectedSecretDigest = digest;
  }
  return cachedExpectedScryptKey;
}

function verifyAdminSecret(providedSecret, expectedSecret) {
  if (!providedSecret || !expectedSecret) return false;
  if (String(providedSecret).length > 256) return false;
  const keyA = deriveSecretKey(providedSecret);
  const keyB = getExpectedScryptKey(expectedSecret);
  return crypto.timingSafeEqual(keyA, keyB);
}

function isSecureRequest(event = {}) {
  if (process.env.CONTEXT === 'production') return true;
  const proto = String(getHeaderCaseInsensitive(event.headers, 'x-forwarded-proto') || '').toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  const origin = String(getHeaderCaseInsensitive(event.headers, 'origin') || '').toLowerCase();
  if (origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1')) return false;
  return Boolean((process.env.URL || '').startsWith('https://'));
}

/**
 * Optionale Sitzungs-Version (Env ADMIN_SESSION_VERSION): Wird der Wert geändert
 * (z. B. bei Verlust des Scanner-Handys), sind sofort alle bestehenden Sessions
 * ungültig – ohne dass das ADMIN_SECRET gewechselt werden muss.
 */
function getSessionVersion() {
  return String(process.env.ADMIN_SESSION_VERSION || '1').trim() || '1';
}

function signSessionPayload(payload, configuredSecret) {
  return crypto
    .createHmac('sha256', `he-session-key:${configuredSecret}`)
    .update(`he-admin-session-v1:${getSessionVersion()}:${payload}`)
    .digest('hex');
}

function createAdminSessionCookie(configuredSecret, secure) {
  const expiresAt = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = `${expiresAt}.${nonce}`;
  const signature = signSessionPayload(payload, configuredSecret);
  const token = `${payload}.${signature}`;
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/.netlify/functions/admin-voucher; Max-Age=${SESSION_MAX_AGE_SECONDS}${
    secure ? '; Secure' : ''
  }`;
}

function clearAdminSessionCookie(secure) {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/.netlify/functions/admin-voucher; Max-Age=0${
    secure ? '; Secure' : ''
  }`;
}

function parseCookieValue(cookieHeader, targetName) {
  if (!cookieHeader) return '';
  const parts = String(cookieHeader).split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === targetName) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return '';
}

function verifyAdminSessionCookie(event, configuredSecret) {
  // Doppelter CSRF-Schutz zusätzlich zu SameSite=Strict: erfordert Custom Header
  const requestedWith = getHeaderCaseInsensitive(event.headers, 'x-requested-with').trim();
  if (requestedWith !== 'HallEscapeAdmin') return false;

  const cookieHeader = getHeaderCaseInsensitive(event.headers, 'cookie');
  const rawToken = parseCookieValue(cookieHeader, SESSION_COOKIE_NAME);
  if (!rawToken) return false;

  const segments = rawToken.split('.');
  if (segments.length !== 3) return false;
  const [expiresAtStr, nonce, providedSig] = segments;

  const expiresAt = Number(expiresAtStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  if (!/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(providedSig)) return false;

  const expectedSig = signSessionPayload(`${expiresAtStr}.${nonce}`, configuredSecret);
  const bufA = Buffer.from(providedSig, 'hex');
  const bufB = Buffer.from(expectedSig, 'hex');
  if (bufA.length !== bufB.length) return false;

  return crypto.timingSafeEqual(bufA, bufB);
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
  if (!configuredSecret || configuredSecret.length < MIN_ADMIN_SECRET_LENGTH) {
    console.error(
      `[admin-voucher] ADMIN_SECRET fehlt oder ist kürzer als ${MIN_ADMIN_SECRET_LENGTH} Zeichen.`
    );
    return {
      statusCode: 503,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Der Scanner-Zugang ist momentan nicht verfügbar.',
      }),
    };
  }

  const secureCookie = isSecureRequest(event);

  // POST-Body vorab lesen, falls es sich um einen expliziten Logout handelt
  let parsedPostBody = null;
  if (event.httpMethod === 'POST') {
    try {
      parsedPostBody = JSON.parse(event.body || '{}');
    } catch {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Ungültiges JSON.' }),
      };
    }

    if (parsedPostBody && parsedPostBody.action === 'logout') {
      const requestedWith = getHeaderCaseInsensitive(event.headers, 'x-requested-with').trim();
      if (requestedWith !== 'HallEscapeAdmin') {
        return {
          statusCode: 403,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: 'Ungültige Anfrage.' }),
        };
      }

      return {
        statusCode: 200,
        headers: {
          ...JSON_HEADERS,
          'Set-Cookie': clearAdminSessionCookie(secureCookie),
        },
        body: JSON.stringify({ loggedOut: true }),
      };
    }
  }

  const providedSecret = getHeaderCaseInsensitive(event.headers, 'x-admin-secret').trim();
  const hasValidSessionCookie = !providedSecret && verifyAdminSessionCookie(event, configuredSecret);

  // Passiver Session-Status-Check beim Seitenaufruf (löst keinen Fehlversuch aus)
  if (event.httpMethod === 'GET' && (event.queryStringParameters?.code || '').trim() === '__session__' && !providedSecret) {
    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ authenticated: hasValidSessionCookie }),
    };
  }

  const responseHeaders = { ...JSON_HEADERS };

  // Falls kein gültiges HttpOnly-Session-Cookie vorliegt: Passwort + Brute-Force-Sperre prüfen
  if (!hasValidSessionCookie) {
    const lockoutState = await checkLockout(event, { checkGlobal: true });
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

    if (!verifyAdminSecret(providedSecret, configuredSecret)) {
      const failState = await recordFailedAttempt(event);
      // Steigende Verzögerung (400 ms bis 1600 ms, bzw. 2000 ms bei globalem Tarpit-Druck)
      await sleep(failState.tarpitDelayMs || Math.min(1600, failState.attempts * 400));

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
            error: `Zu viele Fehlversuche! Der Zugang wurde zum Schutz für ${formatWaitMinutes(failState.retryAfterSeconds)} gesperrt.`,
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

    if (lockoutState.attempts > 0) {
      await clearFailedAttempts(event);
    }

    // Nach erfolgreicher Passwortprüfung HttpOnly-Session-Cookie setzen
    responseHeaders['Set-Cookie'] = createAdminSessionCookie(configuredSecret, secureCookie);
  }

  try {
    // GET: Gutschein prüfen (Abscannen oder Suchen)
    if (event.httpMethod === 'GET') {
      const rawCode = (event.queryStringParameters?.code || '').trim();
      if (rawCode === '__ping__') {
        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ authenticated: true }),
        };
      }

      const code = extractVoucherCode(rawCode);
      if (!code) {
        return {
          statusCode: 400,
          headers: responseHeaders,
          body: JSON.stringify({ error: 'Bitte gib eine Gutscheinnummer an.' }),
        };
      }

      const result = await findVoucherByCode(code);
      if (!result.found) {
        return {
          statusCode: 200,
          headers: responseHeaders,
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
        headers: responseHeaders,
        body: JSON.stringify({
          found: true,
          voucher: result.voucher,
        }),
      };
    }

    // POST: Status ändern ("redeem" oder "reopen")
    const body = parsedPostBody || {};
    const code = extractVoucherCode(body.code);
    const action = body.action === 'reopen' ? 'reopen' : 'redeem';
    const customNote = sanitizeTextField(body.note || '', 120);

    if (!code) {
      return {
        statusCode: 400,
        headers: responseHeaders,
        body: JSON.stringify({ error: 'Gutscheinnummer fehlt.' }),
      };
    }

    const updateResult = await updateVoucherRedemptionStatus({
      voucherCode: code,
      action,
      customNote,
      event,
    });

    if (!updateResult.updated) {
      return {
        statusCode: updateResult.notFound ? 404 : 409,
        headers: responseHeaders,
        body: JSON.stringify({
          updated: false,
          error: updateResult.error,
          voucher: updateResult.voucher || null,
        }),
      };
    }

    return {
      statusCode: 200,
      headers: responseHeaders,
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
        error: 'Interner Fehler bei der Verbindung zur Gutschein-Tabelle.',
      }),
    };
  }
};
