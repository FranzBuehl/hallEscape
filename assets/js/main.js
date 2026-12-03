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

  // Mobiles Menü (Öffnen, Schließen & Schließen bei Link-Klick)
  const mobileMenuBtn = document.getElementById('mobileMenuBtn');
  const mobileNav = document.getElementById('mobileNav');
  const menuIconClosed = document.getElementById('menuIconClosed');
  const menuIconOpen = document.getElementById('menuIconOpen');

  if (mobileMenuBtn && mobileNav) {
    const toggleMenu = () => {
      const isHidden = mobileNav.classList.contains('hidden');
      if (isHidden) {
        mobileNav.classList.remove('hidden');
        menuIconClosed?.classList.add('hidden');
        menuIconOpen?.classList.remove('hidden');
        mobileMenuBtn.setAttribute('aria-expanded', 'true');
        mobileMenuBtn.setAttribute('aria-label', 'Menü schließen');
      } else {
        mobileNav.classList.add('hidden');
        menuIconClosed?.classList.remove('hidden');
        menuIconOpen?.classList.add('hidden');
        mobileMenuBtn.setAttribute('aria-expanded', 'false');
        mobileMenuBtn.setAttribute('aria-label', 'Menü öffnen');
      }
    };

    mobileMenuBtn.addEventListener('click', toggleMenu);

    // Bei Klick auf einen Anker-Link das mobile Menü automatisch einklappen
    document.querySelectorAll('.mobile-nav-link').forEach((link) => {
      link.addEventListener('click', () => {
        if (!mobileNav.classList.contains('hidden')) {
          toggleMenu();
        }
      });
    });
  }

  // Gutscheinnummer per QR-Code (?gutschein=HE-...) vorausfüllen, zum Formular springen & Live-Status prüfen
  const voucherParam = new URLSearchParams(window.location.search).get('gutschein');
  const bookingVoucherInput = document.getElementById('gutscheinnummer');
  const voucherStatusBanner = document.getElementById('voucherStatusBanner');
  const voucherBannerTitle = document.getElementById('voucherBannerTitle');
  const voucherBannerText = document.getElementById('voucherBannerText');

  async function checkPublicVoucherStatus(code) {
    if (!voucherStatusBanner || !/^HE-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
      return;
    }

    voucherStatusBanner.className =
      'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-slate-50 border-slate-300 text-slate-800';
    voucherBannerTitle.textContent = 'Gutschein ' + code + ' wird geprüft …';
    voucherBannerText.textContent = 'Einen kurzen Moment bitte.';
    voucherStatusBanner.classList.remove('hidden');

    try {
      const res = await fetch('/.netlify/functions/voucher-status?code=' + encodeURIComponent(code));
      const data = await res.json();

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
          'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-amber-50 border-amber-300 text-amber-950';
        voucherBannerTitle.textContent = 'Gutscheinnummer ' + code + ' eingetragen';
        voucherBannerText.textContent =
          'Deine Gutscheinnummer wurde unten im Formular übernommen. Wähle jetzt einfach deinen Wunschtermin!';
      }
    } catch (_) {
      voucherStatusBanner.className =
        'mb-6 rounded-2xl p-4 sm:p-5 border text-sm space-y-1 bg-amber-50 border-amber-300 text-amber-950';
      voucherBannerTitle.textContent = 'Gutscheinnummer ' + code + ' übernommen';
      voucherBannerText.textContent = 'Deine Gutscheinnummer wurde unten im Formular vorausgefüllt.';
    }
  }

  if (voucherParam && /^HE-[A-Z0-9-]+$/i.test(voucherParam.trim())) {
    const cleanVoucher = voucherParam.trim().toUpperCase();
    if (bookingVoucherInput) {
      bookingVoucherInput.value = cleanVoucher;
      bookingVoucherInput.classList.add('border-amber-500', 'bg-amber-50/40');
    }
    const bookingWaBtn = document.getElementById('bookingWhatsappBtn');
    if (bookingWaBtn) {
      const waMsg =
        'Hallo, ich möchte gerne meinen Gutschein (' +
        cleanVoucher +
        ') für eine Tour bei Hall Escape einlösen!';
      bookingWaBtn.setAttribute(
        'href',
        'https://wa.me/4915565956297?text=' + encodeURIComponent(waMsg)
      );
    }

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
      const typed = bookingVoucherInput.value.trim().toUpperCase();
      bookingVoucherInput.value = typed;
      if (/^HE-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(typed)) {
        checkPublicVoucherStatus(typed);
      }
    });
  }
})();
