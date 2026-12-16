(function () {
  const LEGACY_STORAGE_KEY = 'hall_escape_admin_secret';
  const CSRF_HEADER = { 'X-Requested-With': 'HallEscapeAdmin' };
  let isAuthenticated = false;

  // Altes Klartext-Secret aus früheren Versionen sofort aus dem localStorage entfernen
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch (_) {}

  const authCard = document.getElementById('authCard');
  const authForm = document.getElementById('authForm');
  const adminSecretInput = document.getElementById('adminSecretInput');
  const authError = document.getElementById('authError');
  const authSubmitBtn = document.getElementById('authSubmitBtn');
  const logoutBtn = document.getElementById('logoutBtn');
  const scannerApp = document.getElementById('scannerApp');

  const startScanBtn = document.getElementById('startScanBtn');
  const stopScanBtn = document.getElementById('stopScanBtn');
  const cameraContainer = document.getElementById('cameraContainer');
  const cameraVideo = document.getElementById('cameraVideo');
  const scanCanvas = document.getElementById('scanCanvas');
  const cameraError = document.getElementById('cameraError');

  const manualSearchForm = document.getElementById('manualSearchForm');
  const codeInput = document.getElementById('codeInput');
  const loadingBox = document.getElementById('loadingBox');

  const resultCard = document.getElementById('resultCard');
  const statusIconBox = document.getElementById('statusIconBox');
  const statusHeadline = document.getElementById('statusHeadline');
  const statusSubline = document.getElementById('statusSubline');
  const voucherDetailsGrid = document.getElementById('voucherDetailsGrid');
  const redeemActionArea = document.getElementById('redeemActionArea');
  const redeemNoteInput = document.getElementById('redeemNoteInput');
  const redeemNowBtn = document.getElementById('redeemNowBtn');
  const reopenActionArea = document.getElementById('reopenActionArea');
  const reopenBtn = document.getElementById('reopenBtn');
  const actionFeedback = document.getElementById('actionFeedback');

  let mediaStream = null;
  let scanTimer = null;
  let lockoutTimer = null;
  let currentVoucherCode = '';
  let jsQrLoadPromise = null;

  function ensureJsQrLoaded() {
    if (typeof window.jsQR === 'function') {
      return Promise.resolve(true);
    }
    if (jsQrLoadPromise) {
      return jsQrLoadPromise;
    }
    jsQrLoadPromise = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'assets/js/jsQR.js';
      script.async = true;
      script.onload = () => resolve(typeof window.jsQR === 'function');
      script.onerror = () => {
        jsQrLoadPromise = null;
        resolve(false);
      };
      document.head.appendChild(script);
    });
    return jsQrLoadPromise;
  }

  // Passwort im Klartext ein-/ausblenden
  const toggleSecretVisBtn = document.getElementById('toggleSecretVisBtn');
  const eyeIconOpen = document.getElementById('eyeIconOpen');
  const eyeIconClosed = document.getElementById('eyeIconClosed');

  function setPasswordVisible(visible) {
    adminSecretInput.type = visible ? 'text' : 'password';
    if (eyeIconOpen) eyeIconOpen.classList.toggle('hidden', visible);
    if (eyeIconClosed) eyeIconClosed.classList.toggle('hidden', !visible);
    if (toggleSecretVisBtn) {
      toggleSecretVisBtn.setAttribute(
        'aria-label',
        visible ? 'Passwort verbergen' : 'Passwort anzeigen'
      );
    }
  }

  if (toggleSecretVisBtn) {
    toggleSecretVisBtn.addEventListener('click', () => {
      setPasswordVisible(adminSecretInput.type === 'password');
      adminSecretInput.focus();
    });
  }

  function startLockoutCountdown(seconds) {
    if (lockoutTimer) clearInterval(lockoutTimer);
    let remaining = Math.max(1, Number(seconds) || 900);

    const updateDisplay = () => {
      const mins = Math.floor(remaining / 60);
      const secs = String(remaining % 60).padStart(2, '0');
      authError.textContent =
        'Zu viele Fehlversuche! Der Zugang ist zum Schutz gesperrt. Erneuter Versuch möglich in ' +
        mins +
        ':' +
        secs +
        ' Min.';
      authError.classList.remove('hidden');
      adminSecretInput.disabled = true;
      authSubmitBtn.disabled = true;
      authSubmitBtn.textContent = 'Vorübergehend gesperrt';
    };

    updateDisplay();
    lockoutTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(lockoutTimer);
        lockoutTimer = null;
        adminSecretInput.disabled = false;
        authSubmitBtn.disabled = false;
        authSubmitBtn.textContent = 'Anmelden & Scanner öffnen';
        authError.classList.add('hidden');
      } else {
        updateDisplay();
      }
    }, 1000);
  }

  function showLoggedInState() {
    isAuthenticated = true;
    authCard.classList.add('hidden');
    scannerApp.classList.remove('hidden');
    logoutBtn.classList.remove('hidden');

    // Falls URL bereits ?code=HE-... enthält, direkt prüfen
    const urlCode = new URLSearchParams(window.location.search).get('code');
    if (urlCode) {
      codeInput.value = extractDisplayCode(urlCode);
      lookupVoucher(urlCode);
    }
  }

  function showLoggedOutState(message) {
    isAuthenticated = false;
    stopCamera();
    scannerApp.classList.add('hidden');
    logoutBtn.classList.add('hidden');
    authCard.classList.remove('hidden');
    if (message) {
      authError.textContent = message;
      authError.classList.remove('hidden');
    } else {
      authError.classList.add('hidden');
    }
  }

  function extractDisplayCode(raw) {
    const str = String(raw || '').trim();
    const match = str.toUpperCase().match(/HE-[A-Z0-9]{4}-[A-Z0-9]{4}/);
    return match ? match[0] : str.toUpperCase();
  }

  async function safeReadJson(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error(
        'Server-Antwort konnte nicht gelesen werden (HTTP ' +
          res.status +
          '). Bitte Seite neu laden oder Netlify Function Logs prüfen.'
      );
    }
  }

  // Login prüfen
  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = adminSecretInput.value.trim();
    if (!candidate) return;

    authError.classList.add('hidden');
    authSubmitBtn.disabled = true;
    authSubmitBtn.textContent = 'Prüfe Zugang …';

    try {
      const res = await fetch('/.netlify/functions/admin-voucher?code=__ping__', {
        credentials: 'same-origin',
        headers: {
          ...CSRF_HEADER,
          'x-admin-secret': candidate,
        },
      });
      const data = await safeReadJson(res);

      if (res.status === 429 || data.locked) {
        startLockoutCountdown(data.retryAfterSeconds || 900);
        return;
      }

      if (!res.ok) {
        throw new Error(data.error || 'Anmeldung fehlgeschlagen.');
      }

      adminSecretInput.value = '';
      setPasswordVisible(false);
      showLoggedInState();
    } catch (err) {
      authError.textContent = err.message || 'Verbindungsfehler.';
      authError.classList.remove('hidden');
    } finally {
      if (!lockoutTimer) {
        authSubmitBtn.disabled = false;
        authSubmitBtn.textContent = 'Anmelden & Scanner öffnen';
      }
    }
  });

  logoutBtn.addEventListener('click', async () => {
    resultCard.classList.add('hidden');
    try {
      await fetch('/.netlify/functions/admin-voucher', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          ...CSRF_HEADER,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'logout' }),
      });
    } catch (_) {}
    showLoggedOutState('');
  });

  // Kamera-Scanner Logik (BarcodeDetector + jsQR Fallback für iOS & Android)
  async function startCamera() {
    cameraError.classList.add('hidden');
    resultCard.classList.add('hidden');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraError.textContent =
        'Dein Browser unterstützt keinen Kamera-Zugriff. Bitte nutze Safari (iOS) oder Chrome (Android) über HTTPS.';
      cameraError.classList.remove('hidden');
      return;
    }

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      cameraVideo.srcObject = mediaStream;
      await cameraVideo.play();

      cameraContainer.classList.remove('hidden');
      startScanBtn.classList.add('hidden');
      stopScanBtn.classList.remove('hidden');

      let nativeDetector = null;
      if ('BarcodeDetector' in window) {
        try {
          nativeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch (_) {
          nativeDetector = null;
        }
      }

      if (!nativeDetector) {
        await ensureJsQrLoaded();
      }

      const ctx = scanCanvas.getContext('2d', { willReadFrequently: true });
      let isScanningFrame = false;

      scanTimer = setInterval(async () => {
        if (isScanningFrame || !mediaStream || cameraVideo.readyState < cameraVideo.HAVE_ENOUGH_DATA) {
          return;
        }
        isScanningFrame = true;

        try {
          // 1. Schneller Hardware-Pfad (falls verfügbar)
          if (nativeDetector) {
            try {
              const codes = await nativeDetector.detect(cameraVideo);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                onQrDetected(codes[0].rawValue);
                return;
              }
            } catch (_) {}
          }

          // 2. Universeller Software-Fallback via jsQR (iOS Safari & alle Browser)
          if (typeof window.jsQR === 'function') {
            const vw = cameraVideo.videoWidth;
            const vh = cameraVideo.videoHeight;
            if (!vw || !vh) return;

            const scale = Math.min(1, 640 / Math.max(vw, vh));
            const cw = Math.floor(vw * scale);
            const ch = Math.floor(vh * scale);
            scanCanvas.width = cw;
            scanCanvas.height = ch;

            ctx.drawImage(cameraVideo, 0, 0, cw, ch);
            const imgData = ctx.getImageData(0, 0, cw, ch);
            const qr = window.jsQR(imgData.data, cw, ch, {
              inversionAttempts: 'dontInvert',
            });

            if (qr && qr.data) {
              onQrDetected(qr.data);
            }
          }
        } finally {
          isScanningFrame = false;
        }
      }, 110);
    } catch (err) {
      cameraError.textContent =
        'Kamera konnte nicht geöffnet werden. Bitte erlaube den Kamera-Zugriff im Browser oder gib den Code unten manuell ein.';
      cameraError.classList.remove('hidden');
      stopCamera();
    }
  }

  function stopCamera() {
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    cameraVideo.srcObject = null;
    cameraContainer.classList.add('hidden');
    stopScanBtn.classList.add('hidden');
    startScanBtn.classList.remove('hidden');
  }

  function onQrDetected(rawText) {
    if (!scanTimer && !mediaStream) return;
    stopCamera();
    if (navigator.vibrate) {
      navigator.vibrate(60);
    }
    const extracted = extractDisplayCode(rawText);
    codeInput.value = extracted;
    lookupVoucher(extracted);
  }

  startScanBtn.addEventListener('click', startCamera);
  stopScanBtn.addEventListener('click', stopCamera);

  // Kamera im Standby / bei App-Wechsel automatisch freigeben (spart Akku & verhindert eingefrorene Streams auf iOS)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && mediaStream) {
      stopCamera();
    }
  });
  window.addEventListener('pagehide', () => {
    if (mediaStream) {
      stopCamera();
    }
  });

  manualSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    stopCamera();
    const val = codeInput.value.trim();
    if (val) {
      lookupVoucher(val);
    }
  });

  // Ampel-Darstellung rendern
  function renderResult(data) {
    actionFeedback.classList.add('hidden');
    redeemNoteInput.value = '';

    // Nicht gefunden
    if (!data.found) {
      currentVoucherCode = '';
      resultCard.className =
        'rounded-3xl p-6 border-2 shadow-2xl space-y-5 bg-rose-950/90 border-rose-500 text-rose-50';
      statusIconBox.className =
        'w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 text-2xl font-bold bg-rose-500 text-white';
      statusIconBox.textContent = '✕';
      statusHeadline.textContent = 'NICHT GEFUNDEN';
      statusSubline.textContent =
        'Kein Gutschein mit Nummer „' + (data.searchedCode || '') + '" in Google Sheets vorhanden.';
      voucherDetailsGrid.classList.add('hidden');
      redeemActionArea.classList.add('hidden');
      reopenActionArea.classList.add('hidden');
      resultCard.classList.remove('hidden');
      return;
    }

    const v = data.voucher;
    currentVoucherCode = v.voucherCode;

    // Details befüllen
    document.getElementById('resCode').textContent = v.voucherCode;
    document.getElementById('resStatus').textContent = v.status;
    document.getElementById('resDates').textContent = v.issuedDate + ' → ' + (v.expiryDate || '—');

    const recRow = document.getElementById('resRecipientRow');
    if (v.recipientName) {
      document.getElementById('resRecipient').textContent = v.recipientName;
      recRow.classList.remove('hidden');
    } else {
      recRow.classList.add('hidden');
    }

    const senRow = document.getElementById('resSenderRow');
    if (v.senderName) {
      document.getElementById('resSender').textContent = v.senderName;
      senRow.classList.remove('hidden');
    } else {
      senRow.classList.add('hidden');
    }

    document.getElementById('resBuyer').textContent =
      [v.buyerName, v.buyerEmail].filter(Boolean).join(' · ') || '—';
    document.getElementById('resReceipt').textContent =
      [v.amount, v.receiptNumber].filter(Boolean).join(' · ') || '—';

    const noteRow = document.getElementById('resNoteRow');
    if (v.note) {
      document.getElementById('resNote').textContent = v.note;
      noteRow.classList.remove('hidden');
    } else {
      noteRow.classList.add('hidden');
    }

    voucherDetailsGrid.classList.remove('hidden');

    // Ampel-Farbe nach Statuskategorie wählen
    if (v.statusCategory === 'valid') {
      resultCard.className =
        'rounded-3xl p-6 border-2 shadow-2xl space-y-5 bg-emerald-950/90 border-emerald-400 text-emerald-50';
      statusIconBox.className =
        'w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 text-2xl font-bold bg-emerald-400 text-slate-950';
      statusIconBox.textContent = '✓';
      statusHeadline.textContent = 'GÜLTIG & OFFEN';
      statusSubline.textContent = 'Dieser Gutschein ist bezahlt und kann jetzt eingelöst werden.';
      redeemActionArea.classList.remove('hidden');
      reopenActionArea.classList.add('hidden');
    } else if (v.statusCategory === 'redeemed') {
      resultCard.className =
        'rounded-3xl p-6 border-2 shadow-2xl space-y-5 bg-amber-950/90 border-amber-400 text-amber-50';
      statusIconBox.className =
        'w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 text-2xl font-bold bg-amber-400 text-slate-950';
      statusIconBox.textContent = '!';
      statusHeadline.textContent = 'BEREITS EINGELÖST';
      statusSubline.textContent = 'Achtung: Dieser Gutschein wurde schon verwendet.';
      redeemActionArea.classList.add('hidden');
      reopenActionArea.classList.remove('hidden');
    } else if (v.statusCategory === 'refunded') {
      resultCard.className =
        'rounded-3xl p-6 border-2 shadow-2xl space-y-5 bg-rose-950/90 border-rose-500 text-rose-50';
      statusIconBox.className =
        'w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 text-2xl font-bold bg-rose-500 text-white';
      statusIconBox.textContent = '✕';
      statusHeadline.textContent = 'STORNIERT / ERSTATTET';
      statusSubline.textContent = 'Zahlung wurde zurückerstattet – Gutschein ist gesperrt!';
      redeemActionArea.classList.add('hidden');
      reopenActionArea.classList.add('hidden');
    } else {
      resultCard.className =
        'rounded-3xl p-6 border-2 shadow-2xl space-y-5 bg-rose-950/90 border-rose-500 text-rose-50';
      statusIconBox.className =
        'w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 text-2xl font-bold bg-rose-500 text-white';
      statusIconBox.textContent = '⌛';
      statusHeadline.textContent = 'ABGELAUFEN';
      statusSubline.textContent = 'Die Gültigkeitsfrist (' + v.expiryDate + ') ist überschritten.';
      redeemActionArea.classList.add('hidden');
      reopenActionArea.classList.add('hidden');
    }

    resultCard.classList.remove('hidden');
  }

  async function lookupVoucher(rawCode) {
    if (!isAuthenticated) {
      showLoggedOutState('Bitte zuerst anmelden.');
      return;
    }

    resultCard.classList.add('hidden');
    loadingBox.classList.remove('hidden');

    try {
      const res = await fetch(
        '/.netlify/functions/admin-voucher?code=' + encodeURIComponent(rawCode),
        {
          credentials: 'same-origin',
          headers: CSRF_HEADER,
        }
      );
      const data = await safeReadJson(res);

      if (res.status === 401) {
        loadingBox.classList.add('hidden');
        showLoggedOutState('Sitzung abgelaufen oder Zugangscode geändert. Bitte neu anmelden.');
        return;
      }

      if (!res.ok) {
        throw new Error(data.error || 'Abfrage fehlgeschlagen.');
      }

      loadingBox.classList.add('hidden');
      renderResult(data);
    } catch (err) {
      loadingBox.classList.add('hidden');
      cameraError.textContent = err.message || 'Verbindungsfehler.';
      cameraError.classList.remove('hidden');
    }
  }

  async function updateStatus(action) {
    if (!currentVoucherCode || !isAuthenticated) return;

    redeemNowBtn.disabled = true;
    reopenBtn.disabled = true;
    actionFeedback.textContent = 'Aktualisiere Google Tabelle …';
    actionFeedback.classList.remove('hidden');

    try {
      const res = await fetch('/.netlify/functions/admin-voucher', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          ...CSRF_HEADER,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: currentVoucherCode,
          action,
          note: action === 'redeem' ? redeemNoteInput.value.trim() : '',
        }),
      });
      const data = await safeReadJson(res);

      if (res.status === 401) {
        showLoggedOutState('Bitte neu anmelden.');
        return;
      }

      if (!res.ok || !data.updated) {
        throw new Error(data.error || 'Update konnte nicht gespeichert werden.');
      }

      if (navigator.vibrate) {
        navigator.vibrate([50, 40, 80]);
      }

      renderResult({ found: true, voucher: data.voucher });
      actionFeedback.textContent =
        action === 'redeem'
          ? '✓ Erfolgreich als „Eingelöst" in Google Sheets gespeichert!'
          : 'Status wurde wieder auf „Offen" zurückgesetzt.';
      actionFeedback.classList.remove('hidden');
    } catch (err) {
      actionFeedback.textContent = 'Fehler: ' + (err.message || 'Unbekannter Fehler');
      actionFeedback.classList.remove('hidden');
    } finally {
      redeemNowBtn.disabled = false;
      reopenBtn.disabled = false;
    }
  }

  redeemNowBtn.addEventListener('click', () => updateStatus('redeem'));

  reopenBtn.addEventListener('click', () => {
    if (
      window.confirm(
        'Gutschein ' + currentVoucherCode + ' wirklich wieder auf „Offen" zurücksetzen?'
      )
    ) {
      updateStatus('reopen');
    }
  });

  // Beim Laden prüfen, ob bereits ein gültiges HttpOnly-Session-Cookie existiert
  (async function checkExistingSession() {
    try {
      const res = await fetch('/.netlify/functions/admin-voucher?code=__session__', {
        credentials: 'same-origin',
        headers: CSRF_HEADER,
      });
      const data = await safeReadJson(res);
      if (res.ok && data.authenticated === true) {
        showLoggedInState();
      }
    } catch (_) {}
  })();
})();
