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
  formatGermanDate,
} = require('../netlify/functions/_lib/voucher-code');
const { generateVoucherPdf } = require('../netlify/functions/_lib/voucher-pdf');
const { generateInvoicePdf } = require('../netlify/functions/_lib/invoice-pdf');
const createCheckout = require('../netlify/functions/create-checkout');
const downloadVoucher = require('../netlify/functions/download-voucher');
const stripeWebhook = require('../netlify/functions/stripe-webhook');
const adminVoucher = require('../netlify/functions/admin-voucher');
const { isGermanDateExpired } = require('../netlify/functions/_lib/sheets');
const { buildVoucherQrUrl } = require('../netlify/functions/_lib/voucher-pdf');

async function run() {
  console.log('1/5 Prüfe Code-Generierung, Sanitizer & Formula-Injection-Schutz ...');
  for (let i = 0; i < 100; i++) {
    const code = generateVoucherCode();
    assert(isValidVoucherCodeFormat(code), `Ungültiges Format: ${code}`);
    assert(!/[0O1IL]/.test(code.slice(3)), `Verwechselbares Zeichen enthalten: ${code}`);
  }
  assert.strictEqual(sanitizeForSheet('=IMPORTXML("http://evil")'), '\'=IMPORTXML("http://evil")');
  assert.strictEqual(sanitizeTextField('  ÄÖÜäöüß & Co. 🎉  ', 45), 'ÄÖÜäöüß & Co.');
  assert.strictEqual(calculateExpiryDateString(new Date('2026-11-28T12:00:00Z')), '31.12.2029');

  console.log('2/5 Prüfe Gutschein-PDF & Kaufbeleg-PDF (DIN A4) ...');
  const outDir = path.join(__dirname, 'output');
  fs.mkdirSync(outDir, { recursive: true });

  const voucherBuf = await generateVoucherPdf({
    voucherCode: 'HE-7K4M-9P2X',
    issuedDate: new Date('2026-11-28T15:00:00Z'),
    recipientName: 'Lisa & Jürgen Müller',
    senderName: 'Familie Schönbein & Freunde',
  });
  fs.writeFileSync(path.join(outDir, 'test-gutschein-ausgefuellt.pdf'), voucherBuf);

  const voucherDoc = await PDFDocument.load(voucherBuf);
  const { width, height } = voucherDoc.getPages()[0].getSize();
  assert(Math.abs(width - 595.28) < 0.5 && Math.abs(height - 841.89) < 0.5, 'Gutschein ist nicht exakt DIN A4');

  const invoiceBuf = await generateInvoicePdf({
    receiptNumber: 'HE-B-2026-0001',
    voucherCode: 'HE-7K4M-9P2X',
    issuedDate: new Date('2026-11-28T15:00:00Z'),
    expiryDate: '31.12.2029',
    buyerName: 'Max Mustermann',
    buyerEmail: 'max.mustermann@example.de',
    buyerAddressLines: ['Musterstraße 12', '74523 Schwäbisch Hall'],
    amountCents: 6000,
  });
  fs.writeFileSync(path.join(outDir, 'test-kaufbeleg.pdf'), invoiceBuf);

  console.log('3/5 Prüfe JSON-LD & HTML-Struktur in index.html, gutschein-erfolg.html & agb.html ...');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const jsonLdMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert(jsonLdMatch, 'JSON-LD Script-Block in index.html fehlt');
  const parsedLd = JSON.parse(jsonLdMatch[1]);
  assert(Array.isArray(parsedLd['@graph']), 'JSON-LD @graph fehlt');
  assert(indexHtml.includes('id="gutschein"'), 'Gutschein-Sektion in index.html fehlt');
  assert(indexHtml.includes('name="gutscheinnummer"'), 'Gutscheinnummer-Feld im Buchungsformular fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'gutschein-erfolg.html')), 'gutschein-erfolg.html fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'agb.html')), 'agb.html fehlt');

  console.log('4/5 Prüfe Sicherheits-Validierungen der Serverless-Endpunkte ...');
  // GET auf create-checkout -> 405
  const resMethod = await createCheckout.handler({ httpMethod: 'GET' });
  assert.strictEqual(resMethod.statusCode, 405);

  // Mit gesetztem Test-Key, aber ohne AGB-Zustimmung -> 400
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_key_for_validation';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_for_signature_verification';

  const resNoTerms = await createCheckout.handler({
    httpMethod: 'POST',
    body: JSON.stringify({ recipientName: 'Max', acceptedTerms: false }),
  });
  assert.strictEqual(resNoTerms.statusCode, 400);

  // Ungültige Session-ID bei download-voucher -> 400
  const resBadSession = await downloadVoucher.handler({
    httpMethod: 'GET',
    queryStringParameters: { session_id: '../../etc/passwd' },
  });
  assert.strictEqual(resBadSession.statusCode, 400);

  console.log('5/5 Prüfe kryptografische Stripe-Webhook-Signaturprüfung & Fulfillment ...');
  // Fehlende Signatur -> 400
  const resNoSig = await stripeWebhook.handler({
    httpMethod: 'POST',
    headers: {},
    body: '{}',
  });
  assert.strictEqual(resNoSig.statusCode, 400);

  // Manipulierte Signatur -> 400
  const resBadSig = await stripeWebhook.handler({
    httpMethod: 'POST',
    headers: { 'stripe-signature': 't=12345,v1=deadbeef' },
    body: '{"id":"evt_1"}',
  });
  assert.strictEqual(resBadSig.statusCode, 400);

  // Gültig signierter Stripe-Webhook-Durchlauf
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const webhookPayload = JSON.stringify({
    id: 'evt_test_webhook_1',
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_a1b2c3d4e5f6',
        object: 'checkout.session',
        payment_status: 'paid',
        amount_total: 6000,
        created: Math.floor(Date.now() / 1000),
        payment_intent: 'pi_test_123456',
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
          voucher_code: 'HE-9R4W-2K8P',
          recipient_name: 'Jan & Mia',
          sender_name: 'Erika',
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
  assert.strictEqual(parsedWebhookBody.voucherCode, 'HE-9R4W-2K8P');

  console.log('6/6 Prüfe Admin-Scanner-Endpunkt, QR-URL & Ablaufdatum-Logik ...');
  assert.strictEqual(isGermanDateExpired('31.12.2020'), true);
  assert.strictEqual(isGermanDateExpired('31.12.2099'), false);
  assert.strictEqual(
    buildVoucherQrUrl('HE-7K4M-9P2X'),
    'https://hall-escape.de/?gutschein=HE-7K4M-9P2X#anfrage'
  );
  assert(fs.existsSync(path.join(__dirname, '..', 'check.html')), 'check.html fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'assets', 'js', 'jsQR.js')), 'assets/js/jsQR.js fehlt');

  process.env.ADMIN_SECRET = 'super_secret_scanner_pin_2026';

  // Falscher Admin-Code -> 401
  const resWrongAdmin = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'wrong_pin' },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resWrongAdmin.statusCode, 401);

  // Richtiger Admin-Code -> 200
  const resRightAdmin = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': 'super_secret_scanner_pin_2026' },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resRightAdmin.statusCode, 200);

  console.log('\nALLE 6 TESTSUITEN ERFOLGREICH BESTANDEN!');
}

run().catch((err) => {
  console.error('Verifikation fehlgeschlagen:', err);
  process.exit(1);
});
