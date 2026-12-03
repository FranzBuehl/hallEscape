(function () {
  const MAX_QTY = 5;
  const voucherForm = document.getElementById('voucherCheckoutForm');
  const configuredCents = parseInt(voucherForm?.dataset.unitPriceCents || '6000', 10);
  const UNIT_PRICE_CENTS = !Number.isNaN(configuredCents) && configuredCents >= 100 ? configuredCents : 6000;
  const UNIT_PRICE_EUR = UNIT_PRICE_CENTS / 100;
  const TAX_MODE = String(voucherForm?.dataset.taxMode || 'kleinunternehmer').toLowerCase();

  // Zustand für bis zu 5 Gutscheine merken (damit Eingaben beim Wechsel erhalten bleiben)
  const voucherState = Array.from({ length: MAX_QTY }, () => ({
    recipientName: '',
    senderName: '',
  }));

  let currentQty = 1;
  let activePreviewIdx = 0;

  const previewRecipient = document.getElementById('previewRecipient');
  const previewSender = document.getElementById('previewSender');
  const previewIssuedDate = document.getElementById('previewIssuedDate');
  const previewTabsWrapper = document.getElementById('previewTabsWrapper');
  const previewTabs = document.getElementById('previewTabs');

  const quantitySelect = document.getElementById('voucherQuantity');
  const fieldsContainer = document.getElementById('voucherFieldsContainer');
  const copySenderToAllBtn = document.getElementById('copySenderToAllBtn');

  const summaryLineLabel = document.getElementById('summaryLineLabel');
  const summaryLineAmount = document.getElementById('summaryLineAmount');
  const summaryTotalAmount = document.getElementById('summaryTotalAmount');
  const summaryTaxNote = document.getElementById('summaryTaxNote');
  const voucherBuyBtn = document.getElementById('voucherBuyBtn');
  const voucherBuyBtnLabel = document.getElementById('voucherBuyBtnLabel');
  const voucherBuySpinner = document.getElementById('voucherBuySpinner');
  const voucherError = document.getElementById('voucherError');

  if (previewIssuedDate) {
    previewIssuedDate.textContent = new Intl.DateTimeFormat('de-DE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date());
  }

  function formatEuro(amount) {
    return amount.toFixed(2).replace('.', ',') + ' €';
  }

  function syncSelectOptionLabels() {
    if (!quantitySelect) return;
    Array.from(quantitySelect.options).forEach((opt) => {
      const q = Number(opt.value) || 1;
      const labelWord = q === 1 ? 'Gutschein' : 'Gutscheine';
      opt.textContent = q + ' ' + labelWord + ' (' + formatEuro(q * UNIT_PRICE_EUR) + ')';
    });
  }

  function syncTaxNote() {
    if (!summaryTaxNote) return;
    summaryTaxNote.textContent =
      TAX_MODE === 'ust_19'
        ? 'Endpreis inkl. 19 % gesetzlicher MwSt. Gültig bis zum Ende des dritten Kalenderjahres nach Ausstellung.'
        : 'Endpreis gemäß § 19 UStG (keine Ausweisung von Umsatzsteuer). Gültig bis zum Ende des dritten Kalenderjahres nach Ausstellung.';
  }

  function updateLivePreview() {
    if (activePreviewIdx >= currentQty) {
      activePreviewIdx = currentQty - 1;
    }
    const activeItem = voucherState[activePreviewIdx] || { recipientName: '', senderName: '' };
    previewRecipient.textContent = activeItem.recipientName.trim();
    previewSender.textContent = activeItem.senderName.trim();

    // Vorschau-Tabs bei > 1 Gutschein rendern
    if (currentQty > 1) {
      previewTabsWrapper.classList.remove('hidden');
      previewTabs.innerHTML = '';
      for (let i = 0; i < currentQty; i++) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '#' + (i + 1);
        btn.className =
          i === activePreviewIdx
            ? 'px-2.5 py-1 rounded-lg text-xs font-bold bg-amber-500 text-slate-950'
            : 'px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700';
        btn.addEventListener('click', () => {
          activePreviewIdx = i;
          updateLivePreview();
        });
        previewTabs.appendChild(btn);
      }
    } else {
      previewTabsWrapper.classList.add('hidden');
    }
  }

  function updatePrices() {
    const total = currentQty * UNIT_PRICE_EUR;
    const totalStr = formatEuro(total);

    summaryLineLabel.textContent =
      currentQty === 1
        ? '1× Erlebnisgutschein „Hall Escape" (für 2–5 Personen)'
        : currentQty + '× Erlebnisgutschein „Hall Escape" (je für 2–5 Personen)';
    summaryLineAmount.textContent = totalStr;
    summaryTotalAmount.textContent = totalStr;

    if (!voucherBuyBtn.disabled) {
      voucherBuyBtnLabel.textContent = 'Zahlungspflichtig bestellen';
    }

    if (currentQty > 1) {
      copySenderToAllBtn.classList.remove('hidden');
    } else {
      copySenderToAllBtn.classList.add('hidden');
    }
  }

  function renderVoucherFields() {
    fieldsContainer.innerHTML = '';

    for (let i = 0; i < currentQty; i++) {
      const card = document.createElement('div');
      card.className =
        currentQty > 1
          ? 'p-4 rounded-2xl bg-slate-50/80 border border-slate-200 space-y-3'
          : 'space-y-2';

      if (currentQty > 1) {
        const titleRow = document.createElement('div');
        titleRow.className = 'flex items-center justify-between';
        const badge = document.createElement('span');
        badge.className = 'text-xs font-bold text-amber-700 uppercase tracking-wider';
        badge.textContent = 'Gutschein #' + (i + 1);
        titleRow.appendChild(badge);
        card.appendChild(titleRow);
      }

      const grid = document.createElement('div');
      grid.className = 'grid grid-cols-1 sm:grid-cols-2 gap-4';

      // Für-Feld
      const recWrap = document.createElement('div');
      const recLabel = document.createElement('label');
      recLabel.setAttribute('for', 'recipient_' + i);
      recLabel.className = 'block text-xs font-bold text-slate-700 mb-1.5';
      recLabel.textContent = 'Für wen?';
      const recInput = document.createElement('input');
      recInput.type = 'text';
      recInput.id = 'recipient_' + i;
      recInput.maxLength = 45;
      recInput.placeholder = 'z. B. Lisa & Tom';
      recInput.value = voucherState[i].recipientName;
      recInput.className =
        'w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm';

      recInput.addEventListener('focus', () => {
        if (activePreviewIdx !== i) {
          activePreviewIdx = i;
          updateLivePreview();
        }
      });
      recInput.addEventListener('input', () => {
        voucherState[i].recipientName = recInput.value;
        activePreviewIdx = i;
        updateLivePreview();
      });

      recWrap.appendChild(recLabel);
      recWrap.appendChild(recInput);

      // Von-Feld
      const senWrap = document.createElement('div');
      const senLabel = document.createElement('label');
      senLabel.setAttribute('for', 'sender_' + i);
      senLabel.className = 'block text-xs font-bold text-slate-700 mb-1.5';
      senLabel.textContent = 'Von wem?';
      const senInput = document.createElement('input');
      senInput.type = 'text';
      senInput.id = 'sender_' + i;
      senInput.maxLength = 45;
      senInput.placeholder = 'z. B. Familie Müller';
      senInput.value = voucherState[i].senderName;
      senInput.className =
        'w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-amber-500 text-sm';

      senInput.addEventListener('focus', () => {
        if (activePreviewIdx !== i) {
          activePreviewIdx = i;
          updateLivePreview();
        }
      });
      senInput.addEventListener('input', () => {
        voucherState[i].senderName = senInput.value;
        activePreviewIdx = i;
        updateLivePreview();
      });

      senWrap.appendChild(senLabel);
      senWrap.appendChild(senInput);

      grid.appendChild(recWrap);
      grid.appendChild(senWrap);
      card.appendChild(grid);

      fieldsContainer.appendChild(card);
    }
  }

  if (quantitySelect) {
    quantitySelect.addEventListener('change', () => {
      currentQty = Number(quantitySelect.value) || 1;
      renderVoucherFields();
      updatePrices();
      updateLivePreview();
    });
  }

  copySenderToAllBtn.addEventListener('click', () => {
    const firstSender = voucherState[0].senderName;
    for (let i = 1; i < currentQty; i++) {
      voucherState[i].senderName = firstSender;
    }
    renderVoucherFields();
    updateLivePreview();
  });

  voucherForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    voucherError.classList.add('hidden');
    voucherError.textContent = '';

    const termsEl = document.getElementById('voucherTerms');
    if (!termsEl || !termsEl.checked) {
      voucherError.textContent = 'Bitte bestätige die AGB und die Widerrufsbelehrung.';
      voucherError.classList.remove('hidden');
      return;
    }

    voucherBuyBtn.disabled = true;
    voucherBuyBtnLabel.textContent = 'Weiterleitung zur Bezahlung …';
    voucherBuySpinner.classList.remove('hidden');

    try {
      const vouchersPayload = voucherState.slice(0, currentQty).map((v) => ({
        recipientName: v.recipientName,
        senderName: v.senderName,
      }));

      const response = await fetch('/.netlify/functions/create-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: currentQty,
          vouchers: vouchersPayload,
          acceptedTerms: true,
        }),
      });

      const data = await response.json();
      if (!response.ok || !data.url || !String(data.url).startsWith('https://checkout.stripe.com/')) {
        throw new Error(data.error || 'Die Bezahlseite konnte nicht geöffnet werden.');
      }

      window.location.href = data.url;
    } catch (err) {
      voucherError.textContent = err.message || 'Ein Fehler ist aufgetreten. Bitte versuche es erneut.';
      voucherError.classList.remove('hidden');
      voucherBuyBtn.disabled = false;
      updatePrices();
      voucherBuySpinner.classList.add('hidden');
    }
  });

  // Mobiles Menü (Öffnen, Schließen & Schließen bei Link-Klick)
  const mobileMenuBtn = document.getElementById('mobileMenuBtn');
  const mobileNav = document.getElementById('mobileNav');
  const menuIconClosed = document.getElementById('menuIconClosed');
  const menuIconOpen = document.getElementById('menuIconOpen');
  if (mobileMenuBtn && mobileNav) {
    const toggleMenu = () => {
      const isHidden = mobileNav.classList.contains('hidden');
      mobileNav.classList.toggle('hidden', !isHidden);
      if (menuIconClosed) menuIconClosed.classList.toggle('hidden', isHidden);
      if (menuIconOpen) menuIconOpen.classList.toggle('hidden', !isHidden);
      mobileMenuBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
      mobileMenuBtn.setAttribute('aria-label', isHidden ? 'Menü schließen' : 'Menü öffnen');
    };

    mobileMenuBtn.addEventListener('click', toggleMenu);

    document.querySelectorAll('.mobile-nav-link').forEach((link) => {
      link.addEventListener('click', () => {
        if (!mobileNav.classList.contains('hidden')) {
          toggleMenu();
        }
      });
    });
  }

  syncSelectOptionLabels();
  syncTaxNote();
  renderVoucherFields();
  updatePrices();
  updateLivePreview();
})();
