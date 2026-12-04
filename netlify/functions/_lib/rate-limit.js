const crypto = require('crypto');
const { connectLambda, getStore } = require('@netlify/blobs');

const MAX_FAILED_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 Minuten Beobachtungsfenster pro IP
const LOCKOUT_MS = 15 * 60 * 1000; // 15 Minuten Sperrdauer nach 5 Fehlversuchen

// Globaler Schutz gegen verteilte Brute-Force-Angriffe (IP-Rotation / Botnetze):
// Wichtig: Löst KEINE globale Komplettsperre mehr aus (würde sonst den echten Admin vor Ort
// per DoS aussperren), sondern aktiviert eine erhöhte Tarpit-Verzögerung bei Fehlversuchen.
const GLOBAL_TARPIT_THRESHOLD = 20;
const GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_TARPIT_DELAY_MS = 2000;

const BLOB_OP_TIMEOUT_MS = 1500;

// Lokaler In-Memory-Speicher (schneller L1-Cache & Fallback für lokale Tests ohne Netlify Blobs)
const memoryStore = new Map();
const rateLimitStore = new Map();
const actionLockStore = new Map();

let globalFailureState = {
  attempts: 0,
  firstAttemptAt: 0,
};

let customBlobStoreForTests = null;

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/**
 * Führt eine Netlify-Blobs-Operation mit kurzem Timeout aus, damit ein temporärer
 * Storage-Ausfall niemals Checkout, Scanner oder Downloads blockiert.
 */
async function withBlobTimeout(fn, timeoutMs = BLOB_OP_TIMEOUT_MS) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Netlify Blobs Timeout')), timeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Öffnet einen nach Deploy-Kontext isolierten, stark konsistenten Netlify-Blobs-Store.
 * Unterstützt Lambda-kompatible Handler (`connectLambda(event)`), `netlify dev` sowie Test-Mocks.
 */
function resolveSecurityStore(event) {
  if (customBlobStoreForTests) {
    return customBlobStoreForTests;
  }

  try {
    if (event && event.blobs) {
      connectLambda(event);
    }
    const isProd = process.env.CONTEXT === 'production';
    const storeName = isProd ? 'he-security-prod' : 'he-security-preview';
    return getStore({ name: storeName, consistency: 'strong' });
  } catch (err) {
    if (err && err.name === 'MissingBlobsEnvironmentError') {
      return null;
    }
    console.warn('[rate-limit] Netlify Blobs nicht verfügbar (nutze In-Memory-Fallback):', err.message);
    return null;
  }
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

function isGlobalPressureActive(now = Date.now()) {
  if (!globalFailureState.firstAttemptAt || now - globalFailureState.firstAttemptAt > GLOBAL_WINDOW_MS) {
    globalFailureState = { attempts: 0, firstAttemptAt: 0 };
    return false;
  }
  return globalFailureState.attempts >= GLOBAL_TARPIT_THRESHOLD;
}

async function checkLockout(event, { checkGlobal = true } = {}) {
  const key = getClientKey(event);
  const now = Date.now();
  const globalPressure = checkGlobal ? isGlobalPressureActive(now) : false;

  // 1. Schneller lokaler In-Memory-Check
  const record = memoryStore.get(key) || null;
  if (record) {
    if (record.lockedUntil && now < record.lockedUntil) {
      return {
        locked: true,
        scope: 'ip',
        attempts: record.attempts || MAX_FAILED_ATTEMPTS,
        retryAfterSeconds: Math.max(1, Math.ceil((record.lockedUntil - now) / 1000)),
        globalPressure,
      };
    }

    if (
      (record.lockedUntil && now >= record.lockedUntil) ||
      (record.firstAttemptAt && now - record.firstAttemptAt > WINDOW_MS)
    ) {
      memoryStore.delete(key);
    }
  }

  // 2. Instanzübergreifender Check in Netlify Blobs (übersteht Cold Starts & parallele Container)
  const store = resolveSecurityStore(event);
  if (store) {
    try {
      const lockKey = `lock/${key}`;
      const blobLock = await withBlobTimeout(() =>
        store.get(lockKey, { type: 'json', consistency: 'strong' })
      );
      if (blobLock && blobLock.lockedUntil) {
        if (now < blobLock.lockedUntil) {
          const attempts = blobLock.attempts || MAX_FAILED_ATTEMPTS;
          memoryStore.set(key, {
            attempts,
            firstAttemptAt: blobLock.firstAttemptAt || now,
            lockedUntil: blobLock.lockedUntil,
          });
          return {
            locked: true,
            scope: 'ip',
            attempts,
            retryAfterSeconds: Math.max(1, Math.ceil((blobLock.lockedUntil - now) / 1000)),
            globalPressure,
          };
        }
        await withBlobTimeout(() => store.delete(lockKey)).catch(() => {});
      }
    } catch (err) {
      console.warn('[rate-limit] Blob-Lockout-Check fehlgeschlagen:', err.message);
    }
  }

  const activeRecord = memoryStore.get(key) || null;
  return {
    locked: false,
    attempts: activeRecord ? activeRecord.attempts || 0 : 0,
    retryAfterSeconds: 0,
    globalPressure,
  };
}

async function recordFailedAttempt(event) {
  const key = getClientKey(event);
  const now = Date.now();
  const existing = memoryStore.get(key) || null;

  let localAttempts = 1;
  let firstAttemptAt = now;

  if (
    existing &&
    (!existing.lockedUntil || now >= existing.lockedUntil) &&
    existing.firstAttemptAt &&
    now - existing.firstAttemptAt <= WINDOW_MS
  ) {
    localAttempts = (existing.attempts || 0) + 1;
    firstAttemptAt = existing.firstAttemptAt;
  }

  let attempts = localAttempts;

  // Instanzübergreifend unveränderliche Fehlversuchs-Einträge schreiben (ohne Read-Modify-Write-Races)
  const store = resolveSecurityStore(event);
  if (store) {
    try {
      const nonce = crypto.randomBytes(6).toString('hex');
      const prefix = `fail/${key}/`;
      const attemptKey = `${prefix}${now}-${nonce}`;

      await withBlobTimeout(() => store.set(attemptKey, '1'));
      const listed = await withBlobTimeout(() => store.list({ prefix }));
      const blobs = Array.isArray(listed?.blobs) ? listed.blobs : [];

      let activeBlobCount = 0;
      let oldestActiveTs = now;
      const staleDeletes = [];

      for (const item of blobs) {
        const suffix = String(item.key || '').slice(prefix.length);
        const ts = parseInt(suffix.split('-')[0], 10);
        if (!Number.isNaN(ts) && now - ts <= WINDOW_MS) {
          activeBlobCount += 1;
          if (ts < oldestActiveTs) oldestActiveTs = ts;
        } else if (item.key) {
          staleDeletes.push(store.delete(item.key).catch(() => {}));
        }
      }

      if (staleDeletes.length > 0) {
        await withBlobTimeout(() => Promise.all(staleDeletes)).catch(() => {});
      }

      if (activeBlobCount > attempts) {
        attempts = activeBlobCount;
        firstAttemptAt = oldestActiveTs;
      }
    } catch (err) {
      console.warn('[rate-limit] Blob-Fehlversuch konnte nicht synchronisiert werden:', err.message);
    }
  }

  const isNowLocked = attempts >= MAX_FAILED_ATTEMPTS;
  const lockedUntil = isNowLocked ? now + LOCKOUT_MS : null;

  cleanupStore(memoryStore, WINDOW_MS * 2);
  memoryStore.set(key, {
    attempts,
    firstAttemptAt,
    lockedUntil,
  });

  if (isNowLocked && store) {
    await withBlobTimeout(() =>
      store.setJSON(`lock/${key}`, {
        attempts,
        firstAttemptAt,
        lockedUntil,
      })
    ).catch((err) => {
      console.warn('[rate-limit] Blob-Sperre konnte nicht gespeichert werden:', err.message);
    });
  }

  // Globalen Fehlversuchszähler für Tarpit-Verzögerung aktualisieren (sperrt keine unbeteiligten IPs)
  if (!globalFailureState.firstAttemptAt || now - globalFailureState.firstAttemptAt > GLOBAL_WINDOW_MS) {
    globalFailureState = { attempts: 1, firstAttemptAt: now };
  } else {
    globalFailureState.attempts += 1;
  }

  const globalPressure = globalFailureState.attempts >= GLOBAL_TARPIT_THRESHOLD;
  const baseDelayMs = Math.min(1600, attempts * 400);
  const tarpitDelayMs = globalPressure ? Math.max(GLOBAL_TARPIT_DELAY_MS, baseDelayMs) : baseDelayMs;

  return {
    attempts,
    remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - attempts),
    locked: isNowLocked,
    retryAfterSeconds: isNowLocked ? Math.ceil(LOCKOUT_MS / 1000) : 0,
    globalPressure,
    tarpitDelayMs,
  };
}

async function clearFailedAttempts(event) {
  const key = getClientKey(event);
  memoryStore.delete(key);

  const store = resolveSecurityStore(event);
  if (store) {
    try {
      const prefix = `fail/${key}/`;
      await withBlobTimeout(() => store.delete(`lock/${key}`)).catch(() => {});
      const listed = await withBlobTimeout(() => store.list({ prefix }));
      const blobs = Array.isArray(listed?.blobs) ? listed.blobs : [];
      if (blobs.length > 0) {
        await withBlobTimeout(() =>
          Promise.all(blobs.map((b) => store.delete(b.key).catch(() => {})))
        ).catch(() => {});
      }
    } catch (_) {}
  }
}

/**
 * Allgemeines Request-Rate-Limit (Fixed Window pro IP + optionales globales Limit)
 * mit instanzübergreifender Sperr-Synchronisation über Netlify Blobs bei Überschreitung.
 */
async function checkRateLimit(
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

  const ipKey = getClientKey(event, namespace);
  const clientKey = `${namespace}:${ipKey}`;
  const blockBlobKey = `rl-block/${namespace}/${ipKey}`;
  const entry = rateLimitStore.get(clientKey);
  const store = resolveSecurityStore(event);

  if (!entry || now - entry.windowStart >= windowMs) {
    // Beim ersten Kontakt auf dieser Instanz prüfen, ob die IP bereits instanzübergreifend geblockt wurde
    if (store) {
      try {
        const remoteBlock = await withBlobTimeout(() =>
          store.get(blockBlobKey, { type: 'json', consistency: 'strong' })
        );
        if (remoteBlock && remoteBlock.blockedUntil && now < remoteBlock.blockedUntil) {
          rateLimitStore.set(clientKey, {
            count: maxRequests,
            windowStart: remoteBlock.blockedUntil - windowMs,
            blobBlockWritten: true,
          });
          return {
            allowed: false,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil((remoteBlock.blockedUntil - now) / 1000)),
          };
        }
      } catch (_) {}
    }

    rateLimitStore.set(clientKey, { count: 1, windowStart: now, blobBlockWritten: false });
    return { allowed: true, remaining: maxRequests - 1, retryAfterSeconds: 0 };
  }

  if (entry.count >= maxRequests) {
    const blockedUntil = entry.windowStart + windowMs;
    if (store && !entry.blobBlockWritten) {
      entry.blobBlockWritten = true;
      await withBlobTimeout(() => store.setJSON(blockBlobKey, { blockedUntil })).catch(() => {});
    }

    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((blockedUntil - now) / 1000)),
    };
  }

  entry.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - entry.count),
    retryAfterSeconds: 0,
  };
}

/**
 * Atomarer Kurzzeit-Lock für kritische Schreibaktionen (z. B. Gutschein-Einlösung gegen TOCTOU-Doppelklicks).
 * Kombiniert lokalen In-Memory-Lock mit bedingtem Netlify-Blobs-Schreibzugriff (`onlyIfNew: true`).
 */
async function acquireActionLock(event, lockName, ttlMs = 15000) {
  const cleanName = String(lockName || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  const now = Date.now();

  const localExpiry = actionLockStore.get(cleanName) || 0;
  if (localExpiry > now) {
    return { acquired: false };
  }
  actionLockStore.set(cleanName, now + ttlMs);

  const store = resolveSecurityStore(event);
  const blobKey = `action-lock/${cleanName}`;

  if (store) {
    try {
      const existing = await withBlobTimeout(() =>
        store.get(blobKey, { type: 'json', consistency: 'strong' })
      );
      if (existing && existing.expiresAt && existing.expiresAt <= now) {
        await withBlobTimeout(() => store.delete(blobKey)).catch(() => {});
      }

      const writeRes = await withBlobTimeout(() =>
        store.setJSON(blobKey, { expiresAt: now + ttlMs }, { onlyIfNew: true })
      );
      if (writeRes && writeRes.modified === false) {
        actionLockStore.delete(cleanName);
        return { acquired: false };
      }
    } catch (err) {
      console.warn('[rate-limit] Blob-Action-Lock Fallback auf In-Memory:', err.message);
    }
  }

  let released = false;
  return {
    acquired: true,
    release: async () => {
      if (released) return;
      released = true;
      actionLockStore.delete(cleanName);
      if (store) {
        await withBlobTimeout(() => store.delete(blobKey)).catch(() => {});
      }
    },
  };
}

function setBlobStoreForTests(mockStore) {
  customBlobStoreForTests = mockStore || null;
}

function resetAllRateLimitsForTests() {
  memoryStore.clear();
  rateLimitStore.clear();
  actionLockStore.clear();
  globalFailureState = { attempts: 0, firstAttemptAt: 0 };
}

module.exports = {
  MAX_FAILED_ATTEMPTS,
  LOCKOUT_MS,
  GLOBAL_TARPIT_THRESHOLD,
  extractTrustedClientIp,
  checkLockout,
  recordFailedAttempt,
  clearFailedAttempts,
  checkRateLimit,
  acquireActionLock,
  setBlobStoreForTests,
  resetAllRateLimitsForTests,
};
