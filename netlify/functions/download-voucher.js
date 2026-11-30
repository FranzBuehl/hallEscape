const Stripe = require('stripe');
const {
  isValidVoucherCodeFormat,
  formatGermanDate,
  calculateExpiryDateString,
} = require('./_lib/voucher-code');
const { generateVoucherPdf } = require('./_lib/voucher-pdf');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
};

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    return {
      statusCode: 503,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Zahlungsdienst nicht konfiguriert.' }),
    };
  }

  const params = event.queryStringParameters || {};
  const sessionId = (params.session_id || '').trim();
  const wantJson = params.format === 'json';

  if (!/^cs_(test|live)_[a-zA-Z0-9]+$/.test(sessionId) || sessionId.length > 200) {
    return {
      statusCode: 400,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Ungültige Sitzungs-ID.' }),
    };
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent', 'payment_intent.latest_charge'],
    });

    if (!session || session.metadata?.product_type !== 'hall_escape_voucher') {
      return {
        statusCode: 404,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Gutschein-Bestellung nicht gefunden.' }),
      };
    }

    // Prüfen, ob die Zahlung inzwischen erstattet / widerrufen wurde
    const latestCharge =
      session.payment_intent && typeof session.payment_intent === 'object'
        ? session.payment_intent.latest_charge
        : null;
    const isRefunded = Boolean(
      latestCharge &&
      typeof latestCharge === 'object' &&
      (latestCharge.refunded || latestCharge.amount_refunded > 0)
    );

    if (isRefunded) {
      return {
        statusCode: 410,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          paid: false,
          refunded: true,
          error: 'Dieser Gutschein wurde erstattet bzw. widerrufen und ist nicht mehr gültig.',
        }),
      };
    }

    const isPaid = session.payment_status === 'paid';
    const voucherCode = session.metadata?.voucher_code || '';

    if (!isPaid || !isValidVoucherCodeFormat(voucherCode)) {
      if (wantJson) {
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            paid: false,
            paymentStatus: session.payment_status,
            message:
              'Deine Zahlung wird noch verarbeitet. Sobald sie bestätigt ist, erhältst du deinen Gutschein automatisch per E-Mail.',
          }),
        };
      }

      return {
        statusCode: 402,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          error: 'Die Zahlung für diesen Gutschein ist noch nicht abgeschlossen.',
        }),
      };
    }

    const issueDateObj = session.created ? new Date(session.created * 1000) : new Date();
    const issuedDate = formatGermanDate(issueDateObj);
    const expiryDate = calculateExpiryDateString(issueDateObj);
    const recipientName = session.metadata?.recipient_name || '';
    const senderName = session.metadata?.sender_name || '';
    const customerEmail = session.customer_details?.email || '';

    if (wantJson) {
      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          paid: true,
          voucherCode,
          issuedDate,
          expiryDate,
          recipientName,
          senderName,
          customerEmail,
        }),
      };
    }

    const pdfBuffer = await generateVoucherPdf({
      voucherCode,
      issuedDate: issueDateObj,
      recipientName,
      senderName,
    });

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="Hall-Escape-Gutschein-${voucherCode}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
      body: pdfBuffer.toString('base64'),
    };
  } catch (err) {
    console.error('[download-voucher] Fehler:', err.message);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Der Gutschein konnte gerade nicht geladen werden. Bitte prüfe dein E-Mail-Postfach oder versuche es erneut.',
      }),
    };
  }
};
