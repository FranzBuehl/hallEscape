const Stripe = require('stripe');
const {
  generateVoucherCode,
  sanitizeTextField,
} = require('./_lib/voucher-code');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

const MAX_VOUCHERS_PER_ORDER = 5;

function resolveTrustedBaseUrl(headers = {}) {
  const origin = headers.origin || headers.Origin || '';
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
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
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Die Bezahlseite konnte gerade nicht gestartet werden. Bitte versuche es in einem Moment erneut.',
      }),
    };
  }
};
