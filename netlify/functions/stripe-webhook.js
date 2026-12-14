const Stripe = require('stripe');
const {
  formatGermanDate,
  calculateExpiryDateString,
  formatEuroCents,
  parseVouchersFromMetadata,
} = require('./_lib/voucher-code');
const { generateVoucherPdf } = require('./_lib/voucher-pdf');
const { generateInvoicePdf } = require('./_lib/invoice-pdf');
const {
  isProductionEnvironment,
  recordMultipleVoucherSales,
  markVoucherEmailStatus,
  markVoucherRefunded,
  appendBookingEntry,
} = require('./_lib/sheets');
const { isSmtpConfigured, sendVoucherEmails, sendAdminAlertEmail } = require('./_lib/mailer');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

function getHeaderCaseInsensitive(headers = {}, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractAddressLines(address) {
  if (!address) return [];
  const lines = [];
  if (address.line1) lines.push(address.line1);
  if (address.line2) lines.push(address.line2);
  const cityLine = [address.postal_code, address.city].filter(Boolean).join(' ');
  if (cityLine) lines.push(cityLine);
  if (address.country && address.country !== 'DE') {
    lines.push(address.country);
  }
  return lines;
}

async function handlePaidCheckoutSession(session) {
  if (session.metadata?.product_type !== 'hall_escape_voucher') {
    return { skipped: true, reason: 'Kein Hall-Escape-Gutschein' };
  }

  if (session.payment_status !== 'paid') {
    return { skipped: true, reason: 'Zahlung noch nicht bezahlt (warte auf async_payment_succeeded)' };
  }

  const vouchers = parseVouchersFromMetadata(session.metadata || {});
  if (vouchers.length === 0) {
    throw new Error(`Keine Gutscheincodes in Session ${session.id} gefunden.`);
  }

  const issueDateObj = session.created ? new Date(session.created * 1000) : new Date();
  const issuedDate = formatGermanDate(issueDateObj);
  const expiryDate = calculateExpiryDateString(issueDateObj);

  const quantity = vouchers.length;
  const defaultUnitCents = parseInt(process.env.VOUCHER_PRICE_CENTS || '6000', 10);
  const totalAmountCents = session.amount_total || quantity * defaultUnitCents;
  const unitAmountCents = Math.round(totalAmountCents / quantity);
  const totalAmountFormatted = formatEuroCents(totalAmountCents);
  const unitAmountFormatted = formatEuroCents(unitAmountCents);

  const customerDetails = session.customer_details || {};
  const buyerName = customerDetails.name || '';
  const buyerEmail = customerDetails.email || '';
  const buyerAddressLines = extractAddressLines(customerDetails.address);

  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id || '';

  // 1. ZUERST idempotent & race-sicher in Google Sheets speichern (vergibt eindeutige Belegnummer)
  const sheetResult = await recordMultipleVoucherSales({
    vouchers,
    issuedDate,
    expiryDate,
    buyerName,
    buyerEmail,
    unitAmountFormatted,
    stripeSessionId: session.id,
    paymentIntentId,
    issueDateObj,
  });

  if (sheetResult.alreadyRecorded && sheetResult.emailAlreadySent) {
    console.log(`[stripe-webhook] Session ${session.id} wurde bereits vollständig verarbeitet.`);
    return {
      alreadyProcessed: true,
      voucherCodes: vouchers.map((v) => v.voucherCode),
      receiptNumber: sheetResult.receiptNumber,
    };
  }

  const receiptNumber = sheetResult.receiptNumber;

  // 1b. Zusätzlich in der Übersicht "Buchungen-und-Anfragen" vermerken (idempotent, darf den Kauf nie blockieren)
  try {
    await appendBookingEntry({
      name: buyerName,
      origin: 'Webseite',
      status: 'Gutschein gekauft',
      note: `${quantity}× Gutschein (${totalAmountFormatted}) · ${vouchers
        .map((v) => v.voucherCode)
        .join(', ')} · Beleg ${receiptNumber}`,
      email: buyerEmail,
      reference: `stripe:${session.id}`,
      date: issueDateObj,
    });
  } catch (bookingErr) {
    console.warn('[stripe-webhook] Eintrag in "Buchungen-und-Anfragen" fehlgeschlagen:', bookingErr.message);
  }

  // 2. Einzelne Gutschein-PDFs (für E-Mail-Anhänge) + gemeinsamen Kaufbeleg generieren
  const [voucherPdfBuffers, invoicePdfBuffer] = await Promise.all([
    Promise.all(
      vouchers.map((v) =>
        generateVoucherPdf({
          voucherCode: v.voucherCode,
          issuedDate: issueDateObj,
          recipientName: v.recipientName,
          senderName: v.senderName,
        })
      )
    ),
    generateInvoicePdf({
      receiptNumber,
      voucherCodes: vouchers.map((v) => v.voucherCode),
      quantity,
      unitPriceCents: unitAmountCents,
      amountCents: totalAmountCents,
      issuedDate: issueDateObj,
      expiryDate,
      buyerName,
      buyerEmail,
      buyerAddressLines,
      paymentMethodLabel: 'Online-Zahlung',
    }),
  ]);

  const enrichedVouchers = vouchers.map((v, idx) => ({
    ...v,
    pdfBuffer: voucherPdfBuffers[idx],
  }));

  const rawBaseUrl =
    process.env.CONTEXT && process.env.CONTEXT !== 'production' && process.env.DEPLOY_PRIME_URL
      ? process.env.DEPLOY_PRIME_URL
      : process.env.URL || 'https://hall-escape.de';
  const baseUrl = rawBaseUrl.replace(/\/$/, '');
  const downloadUrl = `${baseUrl}/gutschein-erfolg.html?session_id=${encodeURIComponent(session.id)}`;

  // 3. E-Mail mit allen Einzel-Gutscheinen & Kaufbeleg versenden (schlägt SMTP fehl -> 500 -> Stripe Retry sendet nach)
  let emailStatusLabel = 'Übersprungen';
  if (buyerEmail && isSmtpConfigured()) {
    await sendVoucherEmails({
      buyerEmail,
      buyerName,
      vouchers: enrichedVouchers,
      issuedDate,
      expiryDate,
      amountFormatted: totalAmountFormatted,
      receiptNumber,
      downloadUrl,
      invoicePdfBuffer,
    });
    emailStatusLabel = '';
  } else if (buyerEmail && isProductionEnvironment()) {
    throw new Error('SMTP ist im Live-Betrieb nicht konfiguriert – E-Mail-Zustellung abgebrochen.');
  } else {
    console.warn('[stripe-webhook] E-Mail-Versand übersprungen (keine Käufer-Mail oder SMTP nicht konfiguriert).');
  }

  // 4. Erfolgreichen E-Mail-Versand in Spalte N vermerken
  try {
    await markVoucherEmailStatus({
      rowNumbers: sheetResult.rowNumbers,
      statusText: emailStatusLabel,
    });
  } catch (statusErr) {
    console.warn('[stripe-webhook] Konnte E-Mail-Status in Spalte N nicht aktualisieren:', statusErr.message);
  }

  return {
    fulfilled: true,
    retriedEmail: Boolean(sheetResult.alreadyRecorded),
    quantity,
    voucherCode: vouchers[0].voucherCode,
    voucherCodes: vouchers.map((v) => v.voucherCode),
    receiptNumber,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) {
    console.error('[stripe-webhook] STRIPE_SECRET_KEY oder STRIPE_WEBHOOK_SECRET fehlt.');
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Webhook ist noch nicht vollständig konfiguriert.' }),
    };
  }

  const signature = getHeaderCaseInsensitive(event.headers, 'stripe-signature');
  if (!signature) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Fehlende Stripe-Signatur.' }),
    };
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : event.body || '';

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('[stripe-webhook] Ungültige Webhook-Signatur:', err.message);
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Ungültige Signatur.' }),
    };
  }

  try {
    switch (stripeEvent.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = stripeEvent.data.object;
        const result = await handlePaidCheckoutSession(session);
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({ received: true, ...result }),
        };
      }

      case 'charge.refunded': {
        const charge = stripeEvent.data.object;
        const paymentIntentId =
          typeof charge.payment_intent === 'string'
            ? charge.payment_intent
            : charge.payment_intent?.id || '';

        const isFullRefund = Boolean(
          charge.refunded || (charge.amount > 0 && charge.amount_refunded >= charge.amount)
        );
        const refundAmountFormatted = charge.amount_refunded
          ? formatEuroCents(charge.amount_refunded)
          : '';

        const updateResult = await markVoucherRefunded({
          paymentIntentId,
          isFullRefund,
          refundAmountFormatted,
          refundReason: 'Rückerstattung',
        });

        if (!isFullRefund && updateResult.updated) {
          await sendAdminAlertEmail({
            category: 'HINWEIS',
            title: 'Teilerstattung – bitte stornierten Einzelgutschein in Google Sheets sperren',
            dedupeKey: `partial-refund:${paymentIntentId || charge.id || stripeEvent.id}`,
            lines: [
              'Für eine Gutschein-Bestellung wurde eine Teilerstattung in Stripe durchgeführt:',
              '',
              `PaymentIntent-ID:  ${paymentIntentId || '—'}`,
              `Erstatteter Betrag: ${refundAmountFormatted || '—'} (von ${
                charge.amount ? formatEuroCents(charge.amount) : '—'
              })`,
              `Betroffene Zeilen: ${updateResult.updatedCount} Gutschein-Einträge mit Prüfhinweis versehen`,
              '',
              'Nächster Schritt:',
              'Bitte öffne deine Google Tabelle ("Gutscheine") und setze genau den widerrufenen Einzelgutschein in Spalte B auf "Storniert / Erstattet", damit dieser nicht mehr eingelöst oder heruntergeladen werden kann.',
            ],
          });
        }

        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            received: true,
            refundUpdated: updateResult.updated,
            updatedCount: updateResult.updatedCount,
          }),
        };
      }

      default:
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({ received: true, ignored: stripeEvent.type }),
        };
    }
  } catch (err) {
    console.error(`[stripe-webhook] Fehler bei Verarbeitung von ${stripeEvent.type}:`, err);

    const obj = stripeEvent.data?.object || {};
    const buyerInfo = [obj.customer_details?.name, obj.customer_details?.email]
      .filter(Boolean)
      .join(' · ');
    const codesInfo = obj.metadata?.voucher_codes || obj.metadata?.voucher_code || '';
    const amountInfo = obj.amount_total ? formatEuroCents(obj.amount_total) : '';

    await sendAdminAlertEmail({
      category: 'FEHLER',
      title: `Webhook-Verarbeitung fehlgeschlagen (${stripeEvent.type})`,
      dedupeKey: `webhook-err:${obj.id || stripeEvent.id}`,
      lines: [
        `Bei der automatischen Verarbeitung eines Stripe-Events ist ein Fehler aufgetreten:`,
        '',
        `Event-Typ:        ${stripeEvent.type}`,
        `Event-ID:         ${stripeEvent.id || '—'}`,
        obj.id ? `Objekt-/Session:  ${obj.id}` : '',
        buyerInfo ? `Käufer:           ${buyerInfo}` : '',
        amountInfo ? `Betrag:           ${amountInfo}` : '',
        codesInfo ? `Gutscheincode(s): ${codesInfo}` : '',
        `Fehlergrund:      ${err.message || String(err)}`,
        '',
        'Hinweis: Stripe wiederholt den Webhook automatisch. Falls die Zustellung dauerhaft scheitert, prüfe bitte die Umgebungsvariablen (Google Sheets / SMTP) und die Netlify Function Logs.',
      ],
    });

    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Interner Verarbeitungsfehler.',
      }),
    };
  }
};
