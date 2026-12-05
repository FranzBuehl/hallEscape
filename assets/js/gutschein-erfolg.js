(function () {
  const params = new URLSearchParams(window.location.search);
  const sessionId = (params.get('session_id') || '').trim();

  const MAX_PENDING_AUTO_RETRIES = 3;
  const PENDING_RETRY_DELAY_MS = 4000;
  const MAX_INVOICE_SYNC_RETRIES = 2;
  const INVOICE_SYNC_DELAY_MS = 3000;

  let pendingAutoRetries = 0;
  let pendingRetryTimer = null;
  let invoiceSyncRetries = 0;
  let invoiceSyncTimer = null;

  const stateLoading = document.getElementById('stateLoading');
  const stateSuccess = document.getElementById('stateSuccess');
  const statePending = document.getElementById('statePending');
  const stateError = document.getElementById('stateError');
  const downloadInvoicePdfBtn = document.getElementById('downloadInvoicePdfBtn');
  const downloadInvoiceBtnLabel = document.getElementById('downloadInvoiceBtnLabel');

  function clearTimers() {
    if (pendingRetryTimer) {
      clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
    }
    if (invoiceSyncTimer) {
      clearTimeout(invoiceSyncTimer);
      invoiceSyncTimer = null;
    }
  }

  function showOnly(el) {
    [stateLoading, stateSuccess, statePending, stateError].forEach((node) => {
      node.classList.add('hidden');
    });
    el.classList.remove('hidden');
  }

  function updateInvoiceButton(data, baseDownloadUrl) {
    if (!downloadInvoicePdfBtn) return;
    if (data.invoiceAvailable) {
      downloadInvoicePdfBtn.setAttribute('href', baseDownloadUrl + '&type=invoice');
      if (downloadInvoiceBtnLabel) {
        downloadInvoiceBtnLabel.textContent = data.receiptNumber
          ? 'Kaufbeleg (' + data.receiptNumber + ') als PDF speichern'
          : 'Kaufbeleg / Rechnung als PDF speichern';
      }
      downloadInvoicePdfBtn.classList.remove('hidden');
    } else {
      downloadInvoicePdfBtn.classList.add('hidden');
    }
  }

  async function pollForInvoiceAvailability(baseDownloadUrl) {
    if (invoiceSyncRetries >= MAX_INVOICE_SYNC_RETRIES) return;
    invoiceSyncRetries += 1;

    try {
      const res = await fetch(baseDownloadUrl + '&format=json', {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.paid && data.invoiceAvailable) {
        updateInvoiceButton(data, baseDownloadUrl);
        return;
      }
      if (invoiceSyncRetries < MAX_INVOICE_SYNC_RETRIES) {
        invoiceSyncTimer = setTimeout(() => {
          pollForInvoiceAvailability(baseDownloadUrl);
        }, INVOICE_SYNC_DELAY_MS);
      }
    } catch (_) {}
  }

  async function checkVoucher({ isAutoRetry = false } = {}) {
    clearTimers();

    if (!sessionId || !sessionId.startsWith('cs_')) {
      showOnly(stateError);
      return;
    }

    if (!isAutoRetry) {
      showOnly(stateLoading);
    }

    try {
      const baseDownloadUrl =
        '/.netlify/functions/download-voucher?session_id=' + encodeURIComponent(sessionId);
      const res = await fetch(baseDownloadUrl + '&format=json', {
        headers: { Accept: 'application/json' },
      });
      const data = await res.json();

      if (!res.ok) {
        document.getElementById('errorMessage').textContent =
          data.error || 'Die Gutscheine konnten nicht geladen werden.';
        showOnly(stateError);
        return;
      }

      if (!data.paid) {
        const baseMsg = data.message || 'Deine Zahlung wird aktuell noch bestätigt.';
        if (pendingAutoRetries < MAX_PENDING_AUTO_RETRIES) {
          pendingAutoRetries += 1;
          document.getElementById('pendingMessage').textContent =
            baseMsg + ' (Automatische Prüfung ' + pendingAutoRetries + '/' + MAX_PENDING_AUTO_RETRIES + ' läuft …)';
          showOnly(statePending);
          pendingRetryTimer = setTimeout(() => {
            checkVoucher({ isAutoRetry: true });
          }, PENDING_RETRY_DELAY_MS);
        } else {
          document.getElementById('pendingMessage').textContent = baseMsg;
          showOnly(statePending);
        }
        return;
      }

      const vouchers =
        Array.isArray(data.vouchers) && data.vouchers.length > 0
          ? data.vouchers
          : [
              {
                index: 0,
                voucherCode: data.voucherCode,
                recipientName: data.recipientName || '',
                senderName: data.senderName || '',
              },
            ];

      const isMulti = vouchers.length > 1;
      const activeCount = vouchers.filter((v) => !v.refunded).length;
      const hasPartialRefund = activeCount < vouchers.length;
      const emailHint = data.customerEmail ? ' an ' + data.customerEmail : '';

      document.getElementById('successSubtext').textContent = isMulti
        ? 'Deine ' +
          vouchers.length +
          ' Gutscheine sind fertig! Du kannst unten alle zusammen zum schnellen Ausdrucken herunterladen oder jeden Gutschein einzeln speichern. Zusätzlich wurden alle PDFs samt Kaufbeleg per E-Mail' +
          emailHint +
          ' verschickt.'
        : 'Dein Hall Escape Gutschein ist fertig. Du kannst ihn jetzt direkt als druckfertiges DIN-A4-PDF herunterladen. Zusätzlich haben wir dir den Gutschein und deinen Kaufbeleg per E-Mail' +
          emailHint +
          ' geschickt.';

      document.getElementById('voucherDateDisplay').textContent =
        data.issuedDate + (data.expiryDate ? ' (gültig bis ' + data.expiryDate + ')' : '');

      document.getElementById('downloadAllPdfBtn').setAttribute('href', baseDownloadUrl);
      document.getElementById('downloadAllBtnLabel').textContent =
        activeCount > 1
          ? hasPartialRefund
            ? 'Alle ' + activeCount + ' gültigen Gutscheine als PDF herunterladen'
            : 'Alle ' + vouchers.length + ' Gutscheine zusammen als PDF herunterladen'
          : 'Gutschein jetzt als PDF herunterladen';

      updateInvoiceButton(data, baseDownloadUrl);
      if (!data.invoiceAvailable && invoiceSyncRetries < MAX_INVOICE_SYNC_RETRIES) {
        invoiceSyncTimer = setTimeout(() => {
          pollForInvoiceAvailability(baseDownloadUrl);
        }, INVOICE_SYNC_DELAY_MS);
      }

      document.getElementById('voucherListHeadline').textContent = isMulti
        ? 'Deine ' + vouchers.length + ' Gutscheine (Einzel-Downloads)'
        : 'Deine Gutscheindaten';

      const listContainer = document.getElementById('vouchersListContainer');
      listContainer.innerHTML = '';

      vouchers.forEach((v, idx) => {
        const item = document.createElement('div');
        item.className = v.refunded
          ? 'bg-rose-50/60 rounded-xl p-4 border border-rose-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 opacity-80'
          : 'bg-white rounded-xl p-4 border border-amber-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3';

        const left = document.createElement('div');
        left.className = 'space-y-0.5';

        if (isMulti) {
          const badge = document.createElement('span');
          badge.className = v.refunded
            ? 'block text-[11px] font-bold uppercase tracking-wider text-rose-700'
            : 'block text-[11px] font-bold uppercase tracking-wider text-amber-700';
          badge.textContent = 'Gutschein #' + (idx + 1);
          left.appendChild(badge);
        }

        const codeEl = document.createElement('div');
        codeEl.className = v.refunded
          ? 'font-mono font-bold text-base sm:text-lg text-slate-500 line-through tracking-wide'
          : 'font-mono font-bold text-base sm:text-lg text-slate-900 tracking-wide';
        codeEl.textContent = v.voucherCode;
        left.appendChild(codeEl);

        const names = [
          v.recipientName ? 'Für: ' + v.recipientName : '',
          v.senderName ? 'Von: ' + v.senderName : '',
        ]
          .filter(Boolean)
          .join(' · ');

        if (names) {
          const namesEl = document.createElement('div');
          namesEl.className = 'text-xs text-slate-600';
          namesEl.textContent = names;
          left.appendChild(namesEl);
        }

        item.appendChild(left);

        if (v.refunded) {
          const refundedBadge = document.createElement('span');
          refundedBadge.className =
            'inline-flex items-center justify-center px-3 py-1.5 rounded-lg bg-rose-100 text-rose-800 text-xs font-bold shrink-0';
          refundedBadge.textContent = 'Storniert / Erstattet';
          item.appendChild(refundedBadge);
        } else if (isMulti) {
          const singleBtn = document.createElement('a');
          const targetIdx = v.index !== undefined ? v.index : idx;
          singleBtn.href = baseDownloadUrl + '&index=' + targetIdx;
          singleBtn.className =
            'inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shrink-0 transition-colors';
          singleBtn.textContent = 'Einzel-PDF speichern';
          item.appendChild(singleBtn);
        }

        listContainer.appendChild(item);
      });

      showOnly(stateSuccess);
    } catch (_) {
      document.getElementById('errorMessage').textContent =
        'Verbindungsfehler beim Abrufen deiner Gutscheine. Bitte versuche es erneut oder prüfe dein E-Mail-Postfach.';
      showOnly(stateError);
    }
  }

  const retryBtn = document.getElementById('retryCheckBtn');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      pendingAutoRetries = 0;
      checkVoucher({ isAutoRetry: false });
    });
  }

  checkVoucher();
})();
