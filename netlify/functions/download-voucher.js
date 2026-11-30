const Stripe = require('stripe');
const {
  isValidVoucherCodeFormat,
  formatGermanDate,
  calculateExpiryDateString,
  parseVouchersFromMetadata,
} = require('./_lib/voucher-code');
const { generateVoucherPdf, generateMultiVoucherPdf } = require('./_lib/voucher-pdf');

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
  const requestedIndex = params.index !== undefined && params.index !== '' ? parseInt(params.index, 10) : null;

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

    // Prüfen, ob die Bestellung vollständig erstattet / widerrufen wurde
    const latestCharge =
      session.payment_intent && typeof session.payment_intent === 'object'
        ? session.payment_intent.latest_charge
        : null;
    const isFullRefund = Boolean(
      latestCharge &&
      typeof latestCharge === 'object' &&
      (latestCharge.refunded ||
        (latestCharge.amount > 0 && latestCharge.amount_refunded >= latestCharge.amount))
    );

    if (isFullRefund) {
      return {
        statusCode: 410,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          paid: false,
          refunded: true,
          error: 'Diese Bestellung wurde erstattet bzw. widerrufen – die Gutscheine sind nicht mehr gültig.',
        }),
      };
    }

    const isPaid = session.payment_status === 'paid';
    const vouchers = parseVouchersFromMetadata(session.metadata || {});
    const allCodesValid =
      vouchers.length > 0 && vouchers.every((v) => isValidVoucherCodeFormat(v.voucherCode));

    if (!isPaid || !allCodesValid) {
      if (wantJson) {
        return {
          statusCode: 200,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            paid: false,
            paymentStatus: session.payment_status,
            message:
              'Deine Zahlung wird noch verarbeitet. Sobald sie bestätigt ist, erhältst du deine Gutscheine automatisch per E-Mail.',
          }),
        };
      }

      return {
        statusCode: 402,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          error: 'Die Zahlung für diese Bestellung ist noch nicht abgeschlossen.',
        }),
      };
    }

    const issueDateObj = session.created ? new Date(session.created * 1000) : new Date();
    const issuedDate = formatGermanDate(issueDateObj);
    const expiryDate = calculateExpiryDateString(issueDateObj);
    const customerEmail = session.customer_details?.email || '';

    if (wantJson) {
      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          paid: true,
          quantity: vouchers.length,
          voucherCode: vouchers[0].voucherCode,
          vouchers,
          issuedDate,
          expiryDate,
          customerEmail,
        }),
      };
    }

    // Einzelnen Gutschein per ?index=0..4 herunterladen
    if (requestedIndex !== null) {
      if (Number.isNaN(requestedIndex) || requestedIndex < 0 || requestedIndex >= vouchers.length) {
        return {
          statusCode: 400,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: 'Ungültiger Gutschein-Index.' }),
        };
      }
      const target = vouchers[requestedIndex];
      const singlePdf = await generateVoucherPdf({
        voucherCode: target.voucherCode,
        issuedDate: issueDateObj,
        recipientName: target.recipientName,
        senderName: target.senderName,
      });

      return {
        statusCode: 200,
        isBase64Encoded: true,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="Hall-Escape-Gutschein-${target.voucherCode}.pdf"`,
          'Cache-Control': 'private, no-store',
        },
        body: singlePdf.toString('base64'),
      };
    }

    // Alle Gutscheine der Bestellung in einem druckfertigen PDF herunterladen
    const combinedPdf = await generateMultiVoucherPdf(
      vouchers.map((v) => ({
        voucherCode: v.voucherCode,
        issuedDate: issueDateObj,
        recipientName: v.recipientName,
        senderName: v.senderName,
      }))
    );

    const filename =
      vouchers.length === 1
        ? `Hall-Escape-Gutschein-${vouchers[0].voucherCode}.pdf`
        : `Hall-Escape-Gutscheine-${vouchers.length}x.pdf`;

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
      },
      body: combinedPdf.toString('base64'),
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
