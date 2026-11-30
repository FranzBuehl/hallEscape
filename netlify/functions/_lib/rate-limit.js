const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');

const MAX_FAILED_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 Minuten Beobachtungsfenster
const LOCKOUT_MS = 15 * 60 * 1000; // 15 Minuten Sperrdauer nach 5 Fehlversuchen
const STORE_NAME = 'hall-escape-auth-ratelimit';

// In-Memory-Fallback (für lokale Tests & als schneller Zweitspeicher pro Instanz)
const memoryStore = new Map();

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/**
 * Erzeugt einen datenschutzkonformen (SHA-256 gehashten) Schlüssel aus der Client-IP.
 * Bevorzugt Netlifys nicht fälschbaren Edge-Header `x-nf-client-connection-ip`.
 */
function getClientKey(event = {}) {
  const headers = event.headers || {};
  const nfIp = getHeaderCaseInsensitive(headers, 'x-nf-client-connection-ip').trim();
  const forwarded = getHeaderCaseInsensitive(headers, 'x-forwarded-for')
    .split(',')[0]
    .trim();
  const rawIp = nfIp || forwarded || 'local-client';

  const hash = crypto
    .createHash('sha256')
    .update(`he-admin-rl:${rawIp}`)
    .digest('hex')
    .slice(0, 32);

  return `ip_${hash}`;
}

function tryGetBlobStore(event) {
  if (!event || !event.blobs) return null;
  try {
    connectLambda(event);
    return getStore(STORE_NAME);
  } catch {
    return null;
  }
}

async function readRecord(event, key) {
  const blobStore = tryGetBlobStore(event);
  if (blobStore) {
    try {
      const data = await blobStore.get(key, { type: 'json' });
      if (data && typeof data === 'object') return data;
    } catch (_) {
      // Fallback auf memoryStore
    }
  }
  return memoryStore.get(key) || null;
}

async function writeRecord(event, key, record) {
  memoryStore.set(key, record);
  // Veraltete Einträge im In-Memory-Speicher gelegentlich aufräumen
  if (memoryStore.size > 500) {
    const now = Date.now();
    for (const [k, v] of memoryStore.entries()) {
      const expiredLock = v.lockedUntil && now > v.lockedUntil;
      const expiredWindow = v.firstAttemptAt && now - v.firstAttemptAt > WINDOW_MS * 2;
      if (expiredLock || expiredWindow) {
        memoryStore.delete(k);
      }
    }
  }

  const blobStore = tryGetBlobStore(event);
  if (blobStore) {
    try {
      await blobStore.setJSON(key, record);
    } catch (_) {}
  }
}

async function deleteRecord(event, key) {
  memoryStore.delete(key);
  const blobStore = tryGetBlobStore(event);
  if (blobStore) {
    try {
      await blobStore.delete(key);
    } catch (_) {}
  }
}

/**
 * Prüft vor der Passwortkontrolle, ob die IP aktuell wegen zu vieler Fehlversuche gesperrt ist.
 */
async function checkLockout(event) {
  const key = getClientKey(event);
  const now = Date.now();
  const record = await readRecord(event, key);

  if (!record) {
    return { locked: false, attempts: 0, retryAfterSeconds: 0 };
  }

  if (record.lockedUntil && now < record.lockedUntil) {
    return {
      locked: true,
      attempts: record.attempts || MAX_FAILED_ATTEMPTS,
      retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntil - now) / 1000)),
    };
  }

  // Sperre oder Zeitfenster ist abgelaufen -> zurücksetzen
  if (
    (record.lockedUntil && now >= record.lockedUntil) ||
    (record.firstAttemptAt && now - record.firstAttemptAt > WINDOW_MS)
  ) {
    await deleteRecord(event, key);
    return { locked: false, attempts: 0, retryAfterSeconds: 0 };
  }

  return {
    locked: false,
    attempts: record.attempts || 0,
    retryAfterSeconds: 0,
  };
}

/**
 * Registriert einen fehlgeschlagenen Anmeldeversuch und aktiviert ab dem 5. Fehlversuch
 * automatisch die 15-minütige Sperre.
 */
async function recordFailedAttempt(event) {
  const key = getClientKey(event);
  const now = Date.now();
  const existing = await readRecord(event, key);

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

  await writeRecord(event, key, {
    attempts,
    firstAttemptAt,
    lockedUntil,
  });

  return {
    attempts,
    remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - attempts),
    locked: isNowLocked,
    retryAfterSeconds: isNowLocked ? Math.ceil(LOCKOUT_MS / 1000) : 0,
  };
}

/**
 * Löscht gespeicherte Fehlversuche nach erfolgreicher Authentifizierung.
 */
async function clearFailedAttempts(event) {
  const key = getClientKey(event);
  await deleteRecord(event, key);
}

module.exports = {
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MS,
  checkLockout,
  recordFailedAttempt,
  clearFailedAttempts,
};
