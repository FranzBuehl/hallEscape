const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Stripe = require('stripe');
const { PDFDocument } = require('pdf-lib');

const {
  generateVoucherCode,
  isValidVoucherCodeFormat,
  sanitizeTextField,
  sanitizeForSheet,
  calculateExpiryDateString,
  parseVouchersFromMetadata,
} = require('../netlify/functions/_lib/voucher-code');
const {
  generateVoucherPdf,
  generateMultiVoucherPdf,
  buildVoucherQrUrl,
} = require('../netlify/functions/_lib/voucher-pdf');
const { generateInvoicePdf } = require('../netlify/functions/_lib/invoice-pdf');
const { isGermanDateExpired } = require('../netlify/functions/_lib/sheets');
const createCheckout = require('../netlify/functions/create-checkout');
const downloadVoucher = require('../netlify/functions/download-voucher');
const stripeWebhook = require('../netlify/functions/stripe-webhook');
const adminVoucher = require('../netlify/functions/admin-voucher');
const voucherStatus = require('../netlify/functions/voucher-status');

async function run() {
  console.log('1/6 Prüfe Code-Generierung, Metadaten-Parser & Sanitizer ...');
  for (let i = 0; i < 100; i++) {
    const code = generateVoucherCode();
    assert(isValidVoucherCodeFormat(code), `Ungültiges Format: ${code}`);
    assert(!/[0O1IL]/.test(code.slice(3)), `Verwechselbares Zeichen enthalten: ${code}`);
  }
  assert.strictEqual(sanitizeForSheet('=IMPORTXML("http://evil")'), '\'=IMPORTXML("http://evil")');
  assert.strictEqual(sanitizeTextField('  ÄÖÜäöüß & Co. 🎉  ', 45), 'ÄÖÜäöüß & Co.');
  assert.strictEqual(calculateExpiryDateString(new Date('2026-11-30T12:00:00Z')), '31.12.2029');

  const parsedMeta = parseVouchersFromMetadata({
    voucher_codes: 'HE-2222-3333,HE-4444-5555,HE-6666-7777',
    recipient_1: 'Anna',
    sender_1: 'Ben',
    recipient_3: 'Clara',
  });
  assert.strictEqual(parsedMeta.length, 3);
  assert.strictEqual(parsedMeta[0].recipientName, 'Anna');
  assert.strictEqual(parsedMeta[1].recipientName, '');
  assert.strictEqual(parsedMeta[2].recipientName, 'Clara');

  console.log('2/6 Prüfe Einzel- & 5er-Sammel-Gutschein-PDF + 5er-Kaufbeleg (DIN A4) ...');
  const outDir = path.join(__dirname, 'output');
  fs.mkdirSync(outDir, { recursive: true });

  const voucherBuf = await generateVoucherPdf({
    voucherCode: 'HE-7K4M-9P2X',
    issuedDate: new Date('2026-11-30T15:00:00Z'),
    recipientName: 'Lisa & Jürgen Müller',
    senderName: 'Familie Schönbein & Freunde',
  });
  fs.writeFileSync(path.join(outDir, 'test-gutschein-ausgefuellt.pdf'), voucherBuf);

  // 5 Gutscheine in einem Sammel-PDF
  const fiveCodes = ['HE-2A3B-4C5D', 'HE-6E7F-8G9H', 'HE-2J3K-4M5N', 'HE-6P7Q-8R9S', 'HE-2T3U-4V5W'];
  const multiBuf = await generateMultiVoucherPdf(
    fiveCodes.map((code, i) => ({
      voucherCode: code,
      issuedDate: new Date('2026-11-30T15:00:00Z'),
      recipientName: `Team #${i + 1}`,
      senderName: 'Firma Muster GmbH',
    }))
  );
  fs.writeFileSync(path.join(outDir, 'test-gutschein-5x.pdf'), multiBuf);

  const multiDoc = await PDFDocument.load(multiBuf);
  assert.strictEqual(multiDoc.getPageCount(), 5, '5er-Sammel-PDF muss 5 Seiten haben');
  assert(multiBuf.length < 2.5 * 1024 * 1024, `5er-PDF zu groß: ${multiBuf.length} Bytes`);
  const { width, height } = multiDoc.getPages()[0].getSize();
  assert(Math.abs(width - 595.28) < 0.5 && Math.abs(height - 841.89) < 0.5, 'Gutschein ist nicht exakt DIN A4');

  const invoice5Buf = await generateInvoicePdf({
    receiptNumber: 'HE-B-2026-0002',
    voucherCodes: fiveCodes,
    quantity: 5,
    unitPriceCents: 6000,
    amountCents: 30000,
    issuedDate: new Date('2026-11-30T15:00:00Z'),
    expiryDate: '31.12.2029',
    buyerName: 'Muster GmbH – Max Mustermann',
    buyerEmail: 'buchhaltung@muster.de',
    buyerAddressLines: ['Industriestraße 5', '74523 Schwäbisch Hall'],
  });
  fs.writeFileSync(path.join(outDir, 'test-kaufbeleg-5x.pdf'), invoice5Buf);

  console.log('3/6 Prüfe Seitenstruktur (index.html schlank + eigene gutschein.html) ...');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const jsonLdMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert(jsonLdMatch, 'JSON-LD Script-Block in index.html fehlt');
  JSON.parse(jsonLdMatch[1]);
  assert(!indexHtml.includes('id="gutschein"'), 'id="gutschein" sollte aus index.html ausgelagert sein');
  assert(indexHtml.includes('href="gutschein.html"'), 'Verlinkung auf gutschein.html in index.html fehlt');
  assert(indexHtml.includes('name="gutscheinnummer"'), 'Gutscheinnummer-Feld im Buchungsformular fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'gutschein.html')), 'gutschein.html fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'gutschein-erfolg.html')), 'gutschein-erfolg.html fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'agb.html')), 'agb.html fehlt');

  console.log('4/6 Prüfe Mengen- & Sicherheits-Validierungen der Serverless-Endpunkte ...');
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_key_for_validation';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_for_signature_verification';

  const resQtyZero = await createCheckout.handler({
    httpMethod: 'POST',
    body: JSON.stringify({ quantity: 0, acceptedTerms: true }),
  });
  assert.strictEqual(resQtyZero.statusCode, 400);

  const resQtySix = await createCheckout.handler({
    httpMethod: 'POST',
    body: JSON.stringify({ quantity: 6, acceptedTerms: true }),
  });
  assert.strictEqual(resQtySix.statusCode, 400);

  const resBadSession = await downloadVoucher.handler({
    httpMethod: 'GET',
    queryStringParameters: { session_id: '../../etc/passwd' },
  });
  assert.strictEqual(resBadSession.statusCode, 400);

  console.log('5/6 Prüfe Stripe-Webhook-Fulfillment für eine 3er-Gutscheinbestellung (180 €) ...');
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const webhookPayload = JSON.stringify({
    id: 'evt_test_multi_webhook',
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_multi123456',
        object: 'checkout.session',
        payment_status: 'paid',
        amount_total: 18000,
        created: Math.floor(Date.now() / 1000),
        payment_intent: 'pi_test_multi_123',
        customer_details: {
          name: 'Erika Musterfrau',
          email: 'erika@example.de',
          address: {
            line1: 'Marktplatz 1',
            postal_code: '74523',
            city: 'Schwäbisch Hall',
            country: 'DE',
          },
        },
        metadata: {
          product_type: 'hall_escape_voucher',
          quantity: '3',
          voucher_code: 'HE-9R4W-2K8P',
          voucher_codes: 'HE-9R4W-2K8P,HE-3M7N-5Q2T,HE-8V4X-6Z9B',
          recipient_1: 'Jan & Mia',
          sender_1: 'Erika',
          recipient_2: 'Oma & Opa',
          sender_2: 'Erika',
          recipient_3: '',
          sender_3: 'Erika',
        },
      },
    },
  });

  const validSigHeader = stripe.webhooks.generateTestHeaderString({
    payload: webhookPayload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });

  const resValidWebhook = await stripeWebhook.handler({
    httpMethod: 'POST',
    headers: { 'Stripe-Signature': validSigHeader },
    body: webhookPayload,
  });
  assert.strictEqual(resValidWebhook.statusCode, 200);
  const parsedWebhookBody = JSON.parse(resValidWebhook.body);
  assert.strictEqual(parsedWebhookBody.fulfilled, true);
  assert.strictEqual(parsedWebhookBody.quantity, 3);
  assert.strictEqual(parsedWebhookBody.voucherCodes.length, 3);

  console.log('6/6 Prüfe Admin-Scanner-Endpunkt, QR-URL & Ablaufdatum-Logik ...');
  assert.strictEqual(isGermanDateExpired('31.12.2020'), true);
  assert.strictEqual(isGermanDateExpired('31.12.2099'), false);
  assert.strictEqual(
    buildVoucherQrUrl('HE-7K4M-9P2X'),
    'https://hall-escape.de/?gutschein=HE-7K4M-9P2X#anfrage'
  );

  process.env.ADMIN_SECRET = 'super_secret_scanner_pin_2026';
  const resWrongAdmin = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'wrong_pin' },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resWrongAdmin.statusCode, 401);

  const resRightAdmin = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'super_secret_scanner_pin_2026', 'x-nf-client-connection-ip': '198.51.100.7' },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resRightAdmin.statusCode, 200);

  // Brute-Force-Sperre prüfen (5 Fehlversuche von einer Angreifer-IP -> 429 Sperre)
  const attackerIp = '203.0.113.99';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const resFail = await adminVoucher.handler({
      httpMethod: 'GET',
      headers: { 'x-admin-secret': 'wrong_attempt_' + attempt, 'x-nf-client-connection-ip': attackerIp },
      queryStringParameters: { code: '__ping__' },
    });
    assert.strictEqual(resFail.statusCode, 401);
  }
  const resFifthFail = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'wrong_attempt_5', 'x-nf-client-connection-ip': attackerIp },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resFifthFail.statusCode, 429, '5. Fehlversuch muss 429 Sperre auslösen');

  // Selbst das richtige Passwort wird während aktiver Sperre dieser IP abgewiesen
  const resWhileLocked = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'super_secret_scanner_pin_2026', 'x-nf-client-connection-ip': attackerIp },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resWhileLocked.statusCode, 429, 'Gesperrte IP muss gesperrt bleiben');

  // Öffentlicher Status-Check: ungültiges Format -> 400
  const resBadFormat = await voucherStatus.handler({
    httpMethod: 'GET',
    queryStringParameters: { code: 'INVALID-123' },
  });
  assert.strictEqual(resBadFormat.statusCode, 400);

  console.log('\nALLE 6 TESTSUITEN (INKL. 5x GUTSCHEIN-KAUF) ERFOLGREICH BESTANDEN!');
}

run().catch((err) => {
  console.error('Verifikation fehlgeschlagen:', err);
  process.exit(1);
});
