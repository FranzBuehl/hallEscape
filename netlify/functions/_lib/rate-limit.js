const crypto = require('crypto');

const MAX_FAILED_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 Minuten Beobachtungsfenster pro IP
const LOCKOUT_MS = 15 * 60 * 1000; // 15 Minuten Sperrdauer nach 5 Fehlversuchen

// Globaler Schutz gegen verteilte Brute-Force-Angriffe (IP-Rotation / Botnetze)
const GLOBAL_MAX_FAILED_ATTEMPTS = 25;
const GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_LOCKOUT_MS = 5 * 60 * 1000;

// Reiner CommonJS In-Memory-Speicher (ohne externe ESM-Pakete)
const memoryStore = new Map();
const rateLimitStore = new Map();
let globalFailureState = {
  attempts: 0,
  firstAttemptAt: 0,
  lockedUntil: null,
};

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/**
 * Ermittelt die vertrauenswürdige Client-IP:
 * 1. Bevorzugt `x-nf-client-connection-ip` (wird von Netlify Edge gesetzt, nicht durch Clients fälschbar).
 * 2. Fallback (nur lokal / außerhalb von Netlify): Letzter Eintrag aus `x-forwarded-for`
 *    statt `split(',')[0]`, damit kein vom Angreifer vorangestellter Fake-Header greift.
 */
function extractTrustedClientIp(event = {}) {
  const headers = event.headers || {};
  const nfIp = String(getHeaderCaseInsensitive(headers, 'x-nf-client-connection-ip') || '').trim();
  if (nfIp) {
    return nfIp;
  }

  const forwardedRaw = String(getHeaderCaseInsensitive(headers, 'x-forwarded-for') || '').trim();
  if (forwardedRaw) {
    const parts = forwardedRaw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }

  return 'local-client';
}

/**
 * Erzeugt einen datenschutzkonformen (SHA-256 gehashten) Schlüssel aus der Client-IP.
 */
function getClientKey(event = {}, namespace = 'he-admin-rl') {
  const rawIp = extractTrustedClientIp(event);
  const hash = crypto
    .createHash('sha256')
    .update(`${namespace}:${rawIp}`)
    .digest('hex')
    .slice(0, 32);

  return `ip_${hash}`;
}

function cleanupStore(store, maxAgeMs) {
  if (store.size <= 500) return;
  const now = Date.now();
  for (const [k, v] of store.entries()) {
    const expiredLock = v.lockedUntil && now > v.lockedUntil;
    const refTime = v.firstAttemptAt || v.windowStart || 0;
    const expiredWindow = refTime && now - refTime > maxAgeMs;
    if (expiredLock || expiredWindow) {
      store.delete(k);
    }
  }
}

async function checkLockout(event, { checkGlobal = true } = {}) {
  const key = getClientKey(event);
  const now = Date.now();

  // 1. IP-spezifische Sperre prüfen
  const record = memoryStore.get(key) || null;
  if (record) {
    if (record.lockedUntil && now < record.lockedUntil) {
      return {
        locked: true,
        scope: 'ip',
        attempts: record.attempts || MAX_FAILED_ATTEMPTS,
        retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntil - now) / 1000)),
      };
    }

    if (
      (record.lockedUntil && now >= record.lockedUntil) ||
      (record.firstAttemptAt && now - record.firstAttemptAt > WINDOW_MS)
    ) {
      memoryStore.delete(key);
    }
  }

  // 2. Globale Brute-Force-Bremse (gegen IP-Rotation) prüfen
  if (checkGlobal && globalFailureState.lockedUntil) {
    if (now < globalFailureState.lockedUntil) {
      return {
        locked: true,
        scope: 'global',
        attempts: globalFailureState.attempts,
        retryAfterSeconds: Math.max(1, Math.ceil((globalFailureState.lockedUntil - now) / 1000)),
      };
    }
    globalFailureState = { attempts: 0, firstAttemptAt: 0, lockedUntil: null };
  }

  const activeRecord = memoryStore.get(key) || null;
  return {
    locked: false,
    attempts: activeRecord ? activeRecord.attempts || 0 : 0,
    retryAfterSeconds: 0,
  };
}

async function recordFailedAttempt(event) {
  const key = getClientKey(event);
  const now = Date.now();
  const existing = memoryStore.get(key) || null;

  let attempts = 1;
  let firstAttemptAt = now;

  if (
    existing &&
    (!existing.lockedUntil || now >= existing.lockedUntil) &&
    existing.firstAttemptAt &&
    now - existing.firstAttemptAt <= WINDOW_MS
  ) {
    attempts = (existing.attempts || 0) + 1;
    firstAttemptAt = existing.firstAttemptAt;
  }

  const isNowLocked = attempts >= MAX_FAILED_ATTEMPTS;
  const lockedUntil = isNowLocked ? now + LOCKOUT_MS : null;

  cleanupStore(memoryStore, WINDOW_MS * 2);
  memoryStore.set(key, {
    attempts,
    firstAttemptAt,
    lockedUntil,
  });

  // Globalen Fehlversuchszähler aktualisieren
  if (
    !globalFailureState.firstAttemptAt ||
    now - globalFailureState.firstAttemptAt > GLOBAL_WINDOW_MS ||
    (globalFailureState.lockedUntil && now >= globalFailureState.lockedUntil)
  ) {
    globalFailureState = { attempts: 1, firstAttemptAt: now, lockedUntil: null };
  } else {
    globalFailureState.attempts += 1;
    if (globalFailureState.attempts >= GLOBAL_MAX_FAILED_ATTEMPTS) {
      globalFailureState.lockedUntil = now + GLOBAL_LOCKOUT_MS;
    }
  }

  const globallyLocked = Boolean(globalFailureState.lockedUntil && now < globalFailureState.lockedUntil);
  const effectiveLocked = isNowLocked || globallyLocked;
  const retryAfterSeconds = isNowLocked
    ? Math.ceil(LOCKOUT_MS / 1000)
    : globallyLocked
    ? Math.max(1, Math.ceil((globalFailureState.lockedUntil - now) / 1000))
    : 0;

  return {
    attempts,
    remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - attempts),
    locked: effectiveLocked,
    retryAfterSeconds,
  };
}

async function clearFailedAttempts(event) {
  const key = getClientKey(event);
  memoryStore.delete(key);
}

/**
 * Allgemeines Request-Rate-Limit (Fixed Window pro IP + optionales globales Limit)
 * zum Schutz öffentlicher Endpunkte vor Scraping und API-Quota-Erschöpfung.
 */
function checkRateLimit(
  event,
  { namespace = 'public-api', maxRequests = 20, windowMs = 60 * 1000, maxGlobalRequests = 0 } = {}
) {
  const now = Date.now();
  cleanupStore(rateLimitStore, windowMs * 2);

  if (maxGlobalRequests > 0) {
    const globalKey = `global:${namespace}`;
    const gEntry = rateLimitStore.get(globalKey);
    if (!gEntry || now - gEntry.windowStart >= windowMs) {
      rateLimitStore.set(globalKey, { count: 1, windowStart: now });
    } else if (gEntry.count >= maxGlobalRequests) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((gEntry.windowStart + windowMs - now) / 1000)),
      };
    } else {
      gEntry.count += 1;
    }
  }

  const clientKey = `${namespace}:${getClientKey(event, namespace)}`;
  const entry = rateLimitStore.get(clientKey);

  if (!entry || now - entry.windowStart >= windowMs) {
    rateLimitStore.set(clientKey, { count: 1, windowStart: now });
    return { allowed: true, remaining: maxRequests - 1, retryAfterSeconds: 0 };
  }

  if (entry.count >= maxRequests) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.windowStart + windowMs - now) / 1000)),
    };
  }

  entry.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - entry.count),
    retryAfterSeconds: 0,
  };
}

function resetAllRateLimitsForTests() {
  memoryStore.clear();
  rateLimitStore.clear();
  globalFailureState = { attempts: 0, firstAttemptAt: 0, lockedUntil: null };
}

module.exports = {
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MS,
  extractTrustedClientIp,
  checkLockout,
  recordFailedAttempt,
  clearFailedAttempts,
  checkRateLimit,
  resetAllRateLimitsForTests,
};
