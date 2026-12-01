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
  prepareVoucherRecord,
  recordMultipleVoucherSales,
  markVoucherRefunded,
} = require('./_lib/sheets');
const { isSmtpConfigured, sendVoucherEmails } = require('./_lib/mailer');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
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

  // 1. Vorab-Prüfung auf Duplikate (Idempotenz) & Reservierung der gemeinsamen Belegnummer
  const prep = await prepareVoucherRecord({
    voucherCode: vouchers[0].voucherCode,
    stripeSessionId: session.id,
    issueDateObj,
  });

  if (prep.alreadyRecorded) {
    console.log(`[stripe-webhook] Session ${session.id} wurde bereits verarbeitet.`);
    return { alreadyProcessed: true, voucherCodes: vouchers.map((v) => v.voucherCode) };
  }

  const receiptNumber = prep.receiptNumber;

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

  // 3. E-Mail mit allen Einzel-Gutscheinen & Kaufbeleg versenden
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
  } else {
    console.warn('[stripe-webhook] E-Mail-Versand übersprungen (keine Käufer-Mail oder SMTP nicht konfiguriert).');
  }

  // 4. Alle 1..5 Gutscheine als eigene Zeilen in Google Sheets eintragen
  await recordMultipleVoucherSales({
    vouchers,
    issuedDate,
    expiryDate,
    buyerName,
    buyerEmail,
    unitAmountFormatted,
    receiptNumber,
    stripeSessionId: session.id,
    paymentIntentId,
    issueDateObj,
  });

  return {
    fulfilled: true,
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
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Interner Verarbeitungsfehler.',
        detail: err.message || String(err),
      }),
    };
  }
};
