(function () {
  // Automatisches Copyright-Jahr
  const yearEl = document.getElementById('currentYear');
  if (yearEl) {
    yearEl.textContent = new Date().getFullYear();
  }

  // Datums-Validierung: Kein vergangenes Datum buchbar (in Zeitzone Europe/Berlin statt UTC)
  const dateInput = document.getElementById('date');
  if (dateInput) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) {
      dateInput.min = `${y}-${m}-${d}`;
    }
  }

  // Gutscheinnummer per QR-Code (?gutschein=HE-...) vorausfüllen, zum Formular springen & Live-Status prüfen
  const VALID_VOUCHER_REGEX = /^HE-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;
  const GENERAL_HE_FORMAT_REGEX = /^HE-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

  const voucherParam = new URLSearchParams(window.location.search).get('gutschein');
  const bookingVoucherInput = document.getElementById('gutscheinnummer');
  const voucherStatusBanner = document.getElementById('voucherStatusBanner');
  const voucherBannerTitle = document.getElementById('voucherBannerTitle');
  const voucherBannerText = document.getElementById('voucherBannerText');
  const bookingWaBtn = document.getElementById('bookingWhatsappBtn');
  const defaultWaHref = bookingWaBtn ? bookingWaBtn.getAttribute('href') : '';

  function normalizeVoucherInput(raw) {
    const cleaned = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!cleaned) return '';
    // Fehlende Bindestriche automatisch ergänzen (z. B. HE7K4M9P2X -> HE-7K4M-9P2X)
    if (/^HE[A-Z0-9]{8}$/.test(cleaned)) {
      return 'HE-' + cleaned.slice(2, 6) + '-' + cleaned.slice(6, 10);
    }
    // Fehlendes Präfix HE- automatisch ergänzen (z. B. 7K4M-9P2X -> HE-7K4M-9P2X)
    if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(cleaned)) {
      return 'HE-' + cleaned;
    }
    return cleaned;
  }

  function updateWhatsappLinkForVoucher(code) {
    if (!bookingWaBtn) return;
    if (code && VALID_VOUCHER_REGEX.test(code)) {
      const waMsg =
        'Hallo, ich möchte gerne meinen Gutschein (' +
        code +
        ') für eine Tour bei Hall Escape einlösen!';
      bookingWaBtn.setAttribute(
        'href',
        'https://wa.me/4915565956297?text=' + encodeURIComponent(waMsg)
      );
    } else if (defaultWaHref) {
      bookingWaBtn.setAttribute('href', defaultWaHref);
    }
  }

  function showVoucherTypoWarning(code) {
    if (!voucherStatusBanner) return;
    const bodyPart = code.startsWith('HE-') ? code.slice(3) : code;
    const hasConfusableChars = GENERAL_HE_FORMAT_REGEX.test(code) && /[0O1IL]/.test(bodyPart);

    voucherStatusBanner.className =
      'mb-6 rounded-2xl p-4 sm:p-5 border-2 text-sm space-y-1 bg-rose-50 border-rose-300 text-rose-950';
    if (hasConfusableChars) {
      voucherBannerTitle.textContent = 'Bitte Schreibweise prüfen: ' + code;
      voucherBannerText.textContent =
        'Unsere Gutscheinnummern enthalten niemals die Zeichen 0, O, 1, I oder L (Verwechslungsschutz). Bitte vergleiche den Code noch einmal mit deinem Gutschein.';
    } else {
      voucherBannerTitle.textContent = 'Ungültiges Gutscheinnummer-Format';
      voucherBannerText.textContent =
        'Bitte gib deine vollständige Gutscheinnummer im Format HE-XXXX-XXXX ein (z. B. HE-7K4M-9P2X).';
    }
    voucherStatusBanner.classList.remove('hidden');
  }

  async function checkPublicVoucherStatus(code) {
    if (!voucherStatusBanner || !code) {
      return;
    }

    if (!VALID_VOUCHER_REGEX.test(code)) {
      showVoucherTypoWarning(code);
      return;
    }

    voucherStatusBanner.className =
      'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-slate-50 border-slate-300 text-slate-800';
    voucherBannerTitle.textContent = 'Gutschein ' + code + ' wird geprüft …';
    voucherBannerText.textContent = 'Einen kurzen Moment bitte.';
    voucherStatusBanner.classList.remove('hidden');

    try {
      const res = await fetch('/.netlify/functions/voucher-status?code=' + encodeURIComponent(code));
      const data = await res.json().catch(() => ({}));

      if (res.status === 400 || data.statusCategory === 'invalid_format') {
        showVoucherTypoWarning(code);
        return;
      }

      if (!res.ok) {
        voucherStatusBanner.className =
          'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-amber-50 border-amber-300 text-amber-950';
        voucherBannerTitle.textContent = 'Gutscheinnummer ' + code + ' übernommen';
        voucherBannerText.textContent =
          'Deine Gutscheinnummer wurde unten eingetragen. Wähle jetzt einfach deinen Wunschtermin aus!';
        return;
      }

      if (data.found && data.statusCategory === 'valid') {
        voucherStatusBanner.className =
          'mb-6 rounded-2xl p-4 sm:p-5 border-2 text-sm space-y-1 bg-emerald-50 border-emerald-400 text-emerald-950';
        voucherBannerTitle.textContent = '✓ Gutschein ' + code + ' ist gültig & einlösbar';
        voucherBannerText.textContent =
          (data.expiryDate ? 'Gültig bis ' + data.expiryDate + '. ' : '') +
          'Deine Gutscheinnummer wurde unten bereits eingetragen – wähle jetzt einfach deinen Wunschtermin!';
      } else if (data.found && data.statusCategory === 'redeemed') {
        voucherStatusBanner.className =
          'mb-6 rounded-2xl p-4 sm:p-5 border-2 text-sm space-y-1 bg-amber-50 border-amber-400 text-amber-950';
        voucherBannerTitle.textContent = 'Hinweis: Gutschein ' + code + ' wurde bereits eingelöst';
        voucherBannerText.textContent =
          'Dieser Gutschein ist bereits als eingelöst vermerkt. Bei Rückfragen melde dich gerne kurz per WhatsApp.';
      } else if (data.found && (data.statusCategory === 'refunded' || data.statusCategory === 'expired')) {
        voucherStatusBanner.className =
          'mb-6 rounded-2xl p-4 sm:p-5 border-2 text-sm space-y-1 bg-rose-50 border-rose-400 text-rose-950';
        voucherBannerTitle.textContent = '✕ Gutschein ' + code + ' ist nicht mehr gültig';
        voucherBannerText.textContent =
          data.statusCategory === 'refunded'
            ? 'Dieser Gutschein wurde storniert bzw. erstattet.'
            : 'Die Gültigkeitsdauer dieses Gutscheins ist leider abgelaufen.';
      } else {
        voucherStatusBanner.className =
          'mb-6 rounded-2xl p-4 sm:p-5 border-2 text-sm space-y-1 bg-amber-50 border-amber-400 text-amber-950';
        voucherBannerTitle.textContent = 'Hinweis: Gutscheinnummer ' + code + ' nicht gefunden';
        voucherBannerText.textContent =
          'Unter dieser Nummer wurde kein Gutschein gefunden – bitte prüfe kurz auf einen Tippfehler. Falls du den Gutschein gerade erst erhalten hast, kannst du deine Anfrage trotzdem absenden.';
      }
    } catch (_) {
      voucherStatusBanner.className =
        'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-amber-50 border-amber-300 text-amber-950';
      voucherBannerTitle.textContent = 'Gutscheinnummer ' + code + ' übernommen';
      voucherBannerText.textContent = 'Deine Gutscheinnummer wurde unten im Formular vorausgefüllt.';
    }
  }

  if (voucherParam && /^[A-Z0-9-]+$/i.test(voucherParam.trim())) {
    const cleanVoucher = normalizeVoucherInput(voucherParam);
    if (bookingVoucherInput) {
      bookingVoucherInput.value = cleanVoucher;
      bookingVoucherInput.classList.add('border-amber-500', 'bg-amber-50/40');
    }
    updateWhatsappLinkForVoucher(cleanVoucher);

    // Automatisch direkt zum Buchungsformular springen (auch wenn Kamera-Apps #anfrage abschneiden)
    setTimeout(() => {
      const anfrageSection = document.getElementById('anfrage');
      if (anfrageSection) {
        anfrageSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 150);

    checkPublicVoucherStatus(cleanVoucher);
  }

  if (bookingVoucherInput) {
    bookingVoucherInput.addEventListener('change', () => {
      const typed = normalizeVoucherInput(bookingVoucherInput.value);
      bookingVoucherInput.value = typed;
      updateWhatsappLinkForVoucher(typed);

      if (!typed) {
        bookingVoucherInput.classList.remove('border-amber-500', 'bg-amber-50/40');
        if (voucherStatusBanner) {
          voucherStatusBanner.classList.add('hidden');
        }
        return;
      }

      checkPublicVoucherStatus(typed);
    });
  }

  // Doppel-Submit-Schutz beim Buchungsformular (verhindert doppelte Anfragen im Mobilfunknetz)
  const bookingForm = document.getElementById('bookingForm');
  const bookingSubmitBtn = document.getElementById('bookingSubmitBtn');
  let isBookingSubmitting = false;

  if (bookingForm && bookingSubmitBtn) {
    const defaultSubmitLabel = bookingSubmitBtn.textContent.trim();

    bookingForm.addEventListener('submit', (e) => {
      if (isBookingSubmitting) {
        e.preventDefault();
        return;
      }
      if (typeof bookingForm.checkValidity === 'function' && !bookingForm.checkValidity()) {
        return;
      }
      isBookingSubmitting = true;
      bookingSubmitBtn.disabled = true;
      bookingSubmitBtn.textContent = 'Anfrage wird gesendet …';
    });

    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        isBookingSubmitting = false;
        bookingSubmitBtn.disabled = false;
        bookingSubmitBtn.textContent = defaultSubmitLabel;
      }
    });
  }
})();
