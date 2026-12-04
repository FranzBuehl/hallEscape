const Stripe = require('stripe');
const {
  generateVoucherCode,
  sanitizeTextField,
} = require('./_lib/voucher-code');
const { checkRateLimit } = require('./_lib/rate-limit');
const { sendAdminAlertEmail } = require('./_lib/mailer');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_VOUCHERS_PER_ORDER = 5;

function extractOriginFromHeaders(headers = {}) {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'origin' && v) {
      return String(v).trim().replace(/\/$/, '');
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'referer' && v) {
      try {
        return new URL(String(v).trim()).origin;
      } catch (_) {
        return 'invalid-origin';
      }
    }
  }
  return '';
}

function isAllowedCheckoutOrigin(headers = {}) {
  const origin = extractOriginFromHeaders(headers);
  const isProd = process.env.CONTEXT === 'production';

  if (!origin) {
    // Im Live-Betrieb muss ein Browser-Origin/Referer mitgesendet werden
    return !isProd;
  }

  if (!isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }

  const allowed = new Set(['https://hall-escape.de', 'https://www.hall-escape.de']);
  for (const envUrl of [process.env.URL, process.env.DEPLOY_PRIME_URL]) {
    if (envUrl) {
      try {
        allowed.add(new URL(envUrl).origin);
      } catch (_) {}
    }
  }

  return allowed.has(origin.toLowerCase());
}

function resolveTrustedBaseUrl(headers = {}) {
  const origin = headers.origin || headers.Origin || '';
  if (
    process.env.CONTEXT !== 'production' &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  ) {
    return origin.replace(/\/$/, '');
  }
  if (process.env.CONTEXT && process.env.CONTEXT !== 'production' && process.env.DEPLOY_PRIME_URL) {
    return process.env.DEPLOY_PRIME_URL.replace(/\/$/, '');
  }
  if (process.env.URL) {
    return process.env.URL.replace(/\/$/, '');
  }
  if (process.env.DEPLOY_PRIME_URL) {
    return process.env.DEPLOY_PRIME_URL.replace(/\/$/, '');
  }
  return 'https://hall-escape.de';
}

function generateDistinctCodes(count) {
  const set = new Set();
  while (set.size < count) {
    set.add(generateVoucherCode());
  }
  return Array.from(set);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  if (!isAllowedCheckoutOrigin(event.headers)) {
    return {
      statusCode: 403,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Unzulässige Anfrage-Herkunft.' }),
    };
  }

  const rl = await checkRateLimit(event, {
    namespace: 'create-checkout',
    maxRequests: 10,
    windowMs: 10 * 60 * 1000,
    maxGlobalRequests: 80,
  });
  if (!rl.allowed) {
    return {
      statusCode: 429,
      headers: {
        ...JSON_HEADERS,
        'Retry-After': String(rl.retryAfterSeconds),
      },
      body: JSON.stringify({
        error: 'Zu viele Bestellversuche in kurzer Zeit. Bitte warte einen Moment und versuche es erneut.',
      }),
    };
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    console.error('[create-checkout] STRIPE_SECRET_KEY fehlt.');
    return {
      statusCode: 503,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Der Gutschein-Shop wird gerade eingerichtet. Bitte versuche es später erneut oder schreibe uns kurz per WhatsApp.',
      }),
    };
  }

  let payload = {};
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Ungültige Anfrage.' }),
    };
  }

  if (payload.acceptedTerms !== true) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Bitte bestätige die AGB und die Widerrufsbelehrung, um fortzufahren.',
      }),
    };
  }

  // Anzahl validieren (1 bis maximal 5 Gutscheine pro Bestellung)
  const rawQty = payload.quantity !== undefined ? Number(payload.quantity) : 1;
  if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > MAX_VOUCHERS_PER_ORDER) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: `Bitte wähle zwischen 1 und maximal ${MAX_VOUCHERS_PER_ORDER} Gutscheinen pro Bestellung.`,
      }),
    };
  }

  const quantity = rawQty;
  const rawItems = Array.isArray(payload.vouchers) ? payload.vouchers : [];
  const codes = generateDistinctCodes(quantity);

  const voucherItems = codes.map((code, idx) => {
    const itemInput = rawItems[idx] || (idx === 0 ? payload : {});
    return {
      voucherCode: code,
      recipientName: sanitizeTextField(itemInput.recipientName, 45),
      senderName: sanitizeTextField(itemInput.senderName, 45),
    };
  });

  const priceCents = parseInt(process.env.VOUCHER_PRICE_CENTS || '6000', 10);
  if (Number.isNaN(priceCents) || priceCents < 100) {
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Ungültige Preiskonfiguration.' }),
    };
  }

  const taxMode = (process.env.TAX_MODE || 'kleinunternehmer').toLowerCase();
  const taxNote =
    taxMode === 'ust_19'
      ? 'inkl. 19 % MwSt.'
      : 'Endpreis gem. § 19 UStG (umsatzsteuerfrei)';

  const descriptionParts = [
    quantity === 1
      ? 'Erlebnisgutschein für 1 Rätseltour (2–5 Personen) in Schwäbisch Hall · Sofort-Download & E-Mail-Versand (PDF)'
      : `Je Gutschein gültig für 1 Rätseltour (2–5 Personen) in Schwäbisch Hall · ${quantity} separate DIN-A4-PDFs per Download & E-Mail`,
    taxNote,
  ];

  const metadata = {
    product_type: 'hall_escape_voucher',
    quantity: String(quantity),
    voucher_code: voucherItems[0].voucherCode,
    voucher_codes: voucherItems.map((v) => v.voucherCode).join(','),
  };

  voucherItems.forEach((v, idx) => {
    const n = idx + 1;
    if (v.recipientName) metadata[`recipient_${n}`] = v.recipientName;
    if (v.senderName) metadata[`sender_${n}`] = v.senderName;
  });

  const baseUrl = resolveTrustedBaseUrl(event.headers);
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      locale: 'de',
      billing_address_collection: 'required',
      line_items: [
        {
          quantity,
          price_data: {
            currency: 'eur',
            unit_amount: priceCents,
            product_data: {
              name: 'Gutschein: Hall Escape – Das Stadträtsel-Abenteuer',
              description: descriptionParts.join(' · '),
              images: ['https://hall-escape.de/assets/images/logo.jpg'],
            },
          },
        },
      ],
      metadata,
      payment_intent_data: {
        metadata,
        description:
          quantity === 1
            ? `Hall Escape Gutschein ${voucherItems[0].voucherCode}`
            : `Hall Escape Gutscheine (${quantity}x): ${metadata.voucher_codes}`,
      },
      success_url: `${baseUrl}/gutschein-erfolg.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/gutschein.html`,
    });

    return {
      statusCode: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ url: session.url }),
    };
  } catch (err) {
    console.error('[create-checkout] Stripe Fehler:', err.message);

    await sendAdminAlertEmail({
      category: 'FEHLER',
      title: 'Gutschein-Checkout konnte nicht gestartet werden',
      dedupeKey: 'create-checkout-500',
      lines: [
        'Ein Kunde wollte im Gutschein-Shop bezahlen, aber die Stripe-Checkout-Session konnte nicht erstellt werden:',
        '',
        `Gewählte Anzahl: ${quantity}`,
        `Fehlergrund:     ${err.message || String(err)}`,
      ],
    });

    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Die Bezahlseite konnte gerade nicht gestartet werden. Bitte versuche es in einem Moment erneut.',
      }),
    };
  }
};
