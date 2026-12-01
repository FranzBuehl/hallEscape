const crypto = require('crypto');

const MAX_FAILED_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 Minuten Beobachtungsfenster
const LOCKOUT_MS = 15 * 60 * 1000; // 15 Minuten Sperrdauer nach 5 Fehlversuchen

// Reiner CommonJS In-Memory-Speicher (ohne externe ESM-Pakete)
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

function cleanupMemoryStore() {
  if (memoryStore.size <= 500) return;
  const now = Date.now();
  for (const [k, v] of memoryStore.entries()) {
    const expiredLock = v.lockedUntil && now > v.lockedUntil;
    const expiredWindow = v.firstAttemptAt && now - v.firstAttemptAt > WINDOW_MS * 2;
    if (expiredLock || expiredWindow) {
      memoryStore.delete(k);
    }
  }
}

async function checkLockout(event) {
  const key = getClientKey(event);
  const now = Date.now();
  const record = memoryStore.get(key) || null;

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

  if (
    (record.lockedUntil && now >= record.lockedUntil) ||
    (record.firstAttemptAt && now - record.firstAttemptAt > WINDOW_MS)
  ) {
    memoryStore.delete(key);
    return { locked: false, attempts: 0, retryAfterSeconds: 0 };
  }

  return {
    locked: false,
    attempts: record.attempts || 0,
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

  cleanupMemoryStore();
  memoryStore.set(key, {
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

async function clearFailedAttempts(event) {
  const key = getClientKey(event);
  memoryStore.delete(key);
}

module.exports = {
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MS,
  checkLockout,
  recordFailedAttempt,
  clearFailedAttempts,
};
