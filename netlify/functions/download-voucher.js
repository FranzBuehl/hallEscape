const Stripe = require('stripe');
const {
  isValidVoucherCodeFormat,
  formatGermanDate,
  calculateExpiryDateString,
  parseVouchersFromMetadata,
  maskEmail,
} = require('./_lib/voucher-code');
const { generateVoucherPdf, generateMultiVoucherPdf } = require('./_lib/voucher-pdf');
const { generateInvoicePdf } = require('./_lib/invoice-pdf');
const { isSheetsConfigured, getVoucherStatusesByCodes } = require('./_lib/sheets');
const { checkRateLimit } = require('./_lib/rate-limit');
const { sendAdminAlertEmail } = require('./_lib/mailer');

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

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

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  const rl = await checkRateLimit(event, {
    namespace: 'download-voucher',
    maxRequests: 25,
    windowMs: 60 * 1000,
    maxGlobalRequests: 150,
  });
  if (!rl.allowed) {
    return {
      statusCode: 429,
      headers: {
        ...JSON_HEADERS,
        'Retry-After': String(rl.retryAfterSeconds),
      },
      body: JSON.stringify({
        error: 'Zu viele Abrufe in kurzer Zeit. Bitte versuche es in einer Minute erneut.',
      }),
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
  const wantInvoice = params.type === 'invoice';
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

    // Einzel-Stornos oder manuelle Sperrungen in Google Sheets abgleichen
    let sheetStatuses = new Map();
    if (isSheetsConfigured()) {
      try {
        sheetStatuses = await getVoucherStatusesByCodes(vouchers.map((v) => v.voucherCode));
      } catch (sheetErr) {
        console.warn('[download-voucher] Konnte Storno-Status in Sheets nicht prüfen:', sheetErr.message);
      }
    }

    let receiptNumber = '';
    const vouchersWithStatus = vouchers.map((v) => {
      const sheetEntry = sheetStatuses.get(String(v.voucherCode || '').toUpperCase());
      if (!receiptNumber && sheetEntry && sheetEntry.receiptNumber) {
        receiptNumber = sheetEntry.receiptNumber;
      }
      const isItemRefunded = Boolean(sheetEntry && sheetEntry.statusCategory === 'refunded');
      return {
        ...v,
        refunded: isItemRefunded,
      };
    });

    const activeVouchers = vouchersWithStatus.filter((v) => !v.refunded);
    if (activeVouchers.length === 0) {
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

    const issueDateObj = session.created ? new Date(session.created * 1000) : new Date();
    const issuedDate = formatGermanDate(issueDateObj);
    const expiryDate = calculateExpiryDateString(issueDateObj);
    const customerEmail = maskEmail(session.customer_details?.email || '');

    if (wantJson) {
      return {
        statusCode: 200,
        headers: JSON_HEADERS,
        body: JSON.stringify({
          paid: true,
          quantity: vouchersWithStatus.length,
          activeQuantity: activeVouchers.length,
          voucherCode: activeVouchers[0].voucherCode,
          vouchers: vouchersWithStatus,
          issuedDate,
          expiryDate,
          customerEmail,
          invoiceAvailable: Boolean(receiptNumber),
          receiptNumber: receiptNumber || null,
        }),
      };
    }

    // Kaufbeleg / Rechnung mit GoBD-konformer Belegnummer aus Google Sheets herunterladen
    if (wantInvoice) {
      if (!receiptNumber) {
        return {
          statusCode: 409,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            error: 'Dein Kaufbeleg wird gerade noch im Hintergrund erstellt. Bitte versuche es in wenigen Sekunden erneut.',
          }),
        };
      }

      const quantity = vouchersWithStatus.length;
      const defaultUnitCents = parseInt(process.env.VOUCHER_PRICE_CENTS || '6000', 10);
      const totalAmountCents = session.amount_total || quantity * defaultUnitCents;
      const unitAmountCents = Math.round(totalAmountCents / quantity);
      const customerDetails = session.customer_details || {};

      const refundedVoucherCodes = vouchersWithStatus
        .filter((v) => v.refunded)
        .map((v) => v.voucherCode);
      const chargeRefundedCents =
        latestCharge && typeof latestCharge === 'object' && Number(latestCharge.amount_refunded) > 0
          ? Number(latestCharge.amount_refunded)
          : 0;
      const refundedAmountCents =
        chargeRefundedCents > 0
          ? chargeRefundedCents
          : refundedVoucherCodes.length * unitAmountCents;

      const invoicePdf = await generateInvoicePdf({
        receiptNumber,
        voucherCodes: vouchersWithStatus.map((v) => v.voucherCode),
        quantity,
        unitPriceCents: unitAmountCents,
        amountCents: totalAmountCents,
        refundedAmountCents,
        refundedVoucherCodes,
        issuedDate: issueDateObj,
        expiryDate,
        buyerName: customerDetails.name || '',
        buyerEmail: customerDetails.email || '',
        buyerAddressLines: extractAddressLines(customerDetails.address),
        paymentMethodLabel: 'Online-Zahlung',
      });

      return {
        statusCode: 200,
        isBase64Encoded: true,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="Hall-Escape-Kaufbeleg-${receiptNumber}.pdf"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
        body: invoicePdf.toString('base64'),
      };
    }

    // Einzelnen Gutschein per ?index=0..4 herunterladen
    if (requestedIndex !== null) {
      if (
        Number.isNaN(requestedIndex) ||
        requestedIndex < 0 ||
        requestedIndex >= vouchersWithStatus.length
      ) {
        return {
          statusCode: 400,
          headers: JSON_HEADERS,
          body: JSON.stringify({ error: 'Ungültiger Gutschein-Index.' }),
        };
      }
      const target = vouchersWithStatus[requestedIndex];
      if (target.refunded) {
        return {
          statusCode: 410,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            paid: false,
            refunded: true,
            error: 'Dieser Gutschein wurde storniert bzw. erstattet und ist nicht mehr gültig.',
          }),
        };
      }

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
          'X-Content-Type-Options': 'nosniff',
        },
        body: singlePdf.toString('base64'),
      };
    }

    // Alle aktiven (nicht stornierten) Gutscheine der Bestellung in einem PDF herunterladen
    const combinedPdf = await generateMultiVoucherPdf(
      activeVouchers.map((v) => ({
        voucherCode: v.voucherCode,
        issuedDate: issueDateObj,
        recipientName: v.recipientName,
        senderName: v.senderName,
      }))
    );

    const filename =
      activeVouchers.length === 1
        ? `Hall-Escape-Gutschein-${activeVouchers[0].voucherCode}.pdf`
        : `Hall-Escape-Gutscheine-${activeVouchers.length}x.pdf`;

    return {
      statusCode: 200,
      isBase64Encoded: true,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
      body: combinedPdf.toString('base64'),
    };
  } catch (err) {
    if (err?.statusCode === 404 || err?.code === 'resource_missing') {
      return {
        statusCode: 404,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Gutschein-Bestellung nicht gefunden.' }),
      };
    }

    console.error('[download-voucher] Fehler:', err.message);

    await sendAdminAlertEmail({
      category: 'FEHLER',
      title: 'Gutschein-Download fehlgeschlagen',
      dedupeKey: `download-voucher-500:${sessionId}`,
      lines: [
        'Beim Abrufen oder Erstellen eines Gutschein-PDFs auf der Erfolgsseite ist ein Serverfehler aufgetreten:',
        '',
        `Session-ID:  ${sessionId}`,
        `Modus/Index: ${wantJson ? 'JSON-Status' : requestedIndex !== null ? `Einzel-PDF #${requestedIndex + 1}` : 'Sammel-PDF'}`,
        `Fehlergrund: ${err.message || String(err)}`,
      ],
    });

    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        error: 'Der Gutschein konnte gerade nicht geladen werden. Bitte prüfe dein E-Mail-Postfach oder versuche es erneut.',
      }),
    };
  }
};
