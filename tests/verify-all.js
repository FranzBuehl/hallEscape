const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const Stripe = require('stripe');
const nodemailer = require('nodemailer');
const { PDFDocument } = require('pdf-lib');

const {
  generateVoucherCode,
  isValidVoucherCodeFormat,
  sanitizeTextField,
  sanitizeForSheet,
  calculateExpiryDateString,
  parseVouchersFromMetadata,
  maskEmail,
} = require('../netlify/functions/_lib/voucher-code');
const {
  generateVoucherPdf,
  generateMultiVoucherPdf,
  buildVoucherQrUrl,
} = require('../netlify/functions/_lib/voucher-pdf');
const { generateInvoicePdf } = require('../netlify/functions/_lib/invoice-pdf');
const {
  sendAdminAlertEmail,
  resetAlertCooldownsForTests,
} = require('../netlify/functions/_lib/mailer');
const {
  isGermanDateExpired,
  recordMultipleVoucherSales,
  markVoucherEmailStatus,
  resetSheetsCachesForTests,
} = require('../netlify/functions/_lib/sheets');
const { extractTrustedClientIp, resetAllRateLimitsForTests } = require('../netlify/functions/_lib/rate-limit');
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
  assert.strictEqual(maskEmail('erika@example.de'), 'e***a@example.de');
  assert.strictEqual(maskEmail('ab@example.de'), 'a***@example.de');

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

  // Prüfe Kaufbeleg auch im USt-Modus (19 %) mit sehr langem Firmennamen & Steuernummer
  process.env.TAX_MODE = 'ust_19';
  process.env.TAX_NUMBER = 'DE123456789 / 84090/12345';
  const invoiceVatBuf = await generateInvoicePdf({
    receiptNumber: 'HE-B-2026-0099',
    voucherCodes: ['HE-2A3B-4C5D'],
    quantity: 1,
    unitPriceCents: 6000,
    amountCents: 6000,
    issuedDate: new Date('2026-11-30T15:00:00Z'),
    expiryDate: '31.12.2029',
    buyerName: 'Sehr lange Beispiel-Unternehmensberatung Schwäbisch Hall GmbH & Co. KG',
    buyerEmail: 'zentrale-rechnungspruefung@beispiel-unternehmensberatung-hall.de',
    buyerAddressLines: ['Lange Beispielstraße 123a – Gebäude Südost', '74523 Schwäbisch Hall'],
  });
  assert(invoiceVatBuf.length > 5000, 'USt-Kaufbeleg konnte nicht generiert werden');
  delete process.env.TAX_MODE;
  delete process.env.TAX_NUMBER;

  console.log('3/6 Prüfe Seitenstruktur (index.html schlank + eigene gutschein.html) ...');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const jsonLdMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert(jsonLdMatch, 'JSON-LD Script-Block in index.html fehlt');
  JSON.parse(jsonLdMatch[1]);
  assert(!indexHtml.includes('id="gutschein"'), 'id="gutschein" sollte aus index.html ausgelagert sein');
  assert(indexHtml.includes('href="gutschein.html"'), 'Verlinkung auf gutschein.html in index.html fehlt');
  assert(indexHtml.includes('name="gutscheinnummer"'), 'Gutscheinnummer-Feld im Buchungsformular fehlt');
  assert(fs.existsSync(path.join(__dirname, '..', 'gutschein.html')), 'gutschein.html fehlt');
  const erfolgHtml = fs.readFileSync(path.join(__dirname, '..', 'gutschein-erfolg.html'), 'utf8');
  assert(
    erfolgHtml.includes('name="referrer" content="no-referrer"'),
    'no-referrer Meta-Tag in gutschein-erfolg.html fehlt'
  );
  assert(fs.existsSync(path.join(__dirname, '..', 'agb.html')), 'agb.html fehlt');

  // Prüfe in allen HTML-Seiten (+ eingebundenen lokalen Skripten):
  // 1. Keine ausführbaren Inline-<script>-Blöcke (strikte CSP ohne 'unsafe-inline')
  // 2. Jede getElementById-Referenz existiert im zugehörigen HTML-Dokument
  const rootDir = path.join(__dirname, '..');
  const htmlFiles = fs.readdirSync(rootDir).filter((f) => f.endsWith('.html'));
  for (const file of htmlFiles) {
    const content = fs.readFileSync(path.join(rootDir, file), 'utf8');
    const definedIds = new Set([...content.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));

    for (const tagMatch of content.matchAll(/<script\b([^>]*)>/gi)) {
      const attrs = tagMatch[1] || '';
      const hasSrc = /\bsrc=["'][^"']+["']/i.test(attrs);
      const isJsonLd = /\btype=["']application\/ld\+json["']/i.test(attrs);
      assert(hasSrc || isJsonLd, `Unerlaubter Inline-<script>-Block in ${file} (verletzt CSP)`);
    }

    let combinedJs = content;
    for (const srcMatch of content.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
      const relSrc = srcMatch[1].replace(/^\//, '');
      if (relSrc.endsWith('jsQR.js')) continue;
      const scriptPath = path.join(rootDir, relSrc);
      assert(fs.existsSync(scriptPath), `Eingebundenes Skript fehlt: ${relSrc} in ${file}`);
      combinedJs += '\n' + fs.readFileSync(scriptPath, 'utf8');
    }

    for (const match of combinedJs.matchAll(/getElementById\(["']([^"']+)["']\)/g)) {
      assert(definedIds.has(match[1]), `Fehlende DOM-ID "${match[1]}" für ${file}`);
    }
  }

  const netlifyToml = fs.readFileSync(path.join(rootDir, 'netlify.toml'), 'utf8');
  assert(
    netlifyToml.includes("script-src 'self';") && !/script-src[^;]*unsafe-inline/.test(netlifyToml),
    "CSP script-src darf kein 'unsafe-inline' mehr enthalten"
  );

  // Prüfe Whitelist-Build nach dist/ (keine internen Dateien im CDN-Verzeichnis)
  const { buildDist, injectVoucherConfigIntoHtml } = require('../scripts/build-dist');
  buildDist();
  process.env.VOUCHER_PRICE_CENTS = '7500';
  process.env.TAX_MODE = 'ust_19';
  const syncedSample = injectVoucherConfigIntoHtml(
    '<form data-unit-price-cents="6000" data-tax-mode="kleinunternehmer">'
  );
  assert(
    syncedSample.includes('data-unit-price-cents="7500"') &&
      syncedSample.includes('data-tax-mode="ust_19"'),
    'Build-Zeit-Synchronisation für Gutschein-Preis/Steuermodus fehlgeschlagen'
  );
  delete process.env.VOUCHER_PRICE_CENTS;
  delete process.env.TAX_MODE;

  const checkHtml = fs.readFileSync(path.join(rootDir, 'check.html'), 'utf8');
  assert(!checkHtml.includes('user-scalable=no'), 'Zoom-Sperre in check.html sollte entfernt sein');
  assert(!checkHtml.includes('src="assets/js/jsQR.js"'), 'jsQR.js sollte in check.html lazy geladen werden');

  const datenschutzHtml = fs.readFileSync(path.join(rootDir, 'datenschutz.html'), 'utf8');
  assert(
    datenschutzHtml.includes('EU-US Data Privacy Framework') &&
      datenschutzHtml.includes('Content Delivery Network'),
    'Hosting-/CDN-Hinweis in datenschutz.html fehlt'
  );
  const distDir = path.join(rootDir, 'dist');
  assert(fs.existsSync(path.join(distDir, 'index.html')), 'dist/index.html fehlt');
  assert(fs.existsSync(path.join(distDir, 'gutschein.html')), 'dist/gutschein.html fehlt');
  assert(fs.existsSync(path.join(distDir, 'assets', 'css', 'styles.css')), 'dist/assets/css/styles.css fehlt');
  assert(!fs.existsSync(path.join(distDir, '.env.example')), '.env.example darf nicht in dist/ liegen');
  assert(!fs.existsSync(path.join(distDir, 'README.md')), 'README.md darf nicht in dist/ liegen');
  assert(!fs.existsSync(path.join(distDir, 'package.json')), 'package.json darf nicht in dist/ liegen');
  assert(!fs.existsSync(path.join(distDir, 'netlify')), 'netlify/ darf nicht in dist/ liegen');
  assert(!fs.existsSync(path.join(distDir, 'node_modules')), 'node_modules/ darf nicht in dist/ liegen');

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

  // Fremder Origin auf create-checkout muss mit 403 abgewiesen werden
  const resEvilOrigin = await createCheckout.handler({
    httpMethod: 'POST',
    headers: { Origin: 'https://evil-attacker.example' },
    body: JSON.stringify({ quantity: 1, acceptedTerms: true }),
  });
  assert.strictEqual(resEvilOrigin.statusCode, 403, 'Fremder Origin muss 403 liefern');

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

  // IP-Spoofing-Schutz prüfen (letzter X-Forwarded-For Eintrag statt gefälschtem erstem)
  assert.strictEqual(
    extractTrustedClientIp({ headers: { 'X-Forwarded-For': '1.2.3.4, 198.51.100.42' } }),
    '198.51.100.42'
  );
  assert.strictEqual(
    extractTrustedClientIp({
      headers: { 'x-nf-client-connection-ip': '198.51.100.99', 'X-Forwarded-For': '1.2.3.4' },
    }),
    '198.51.100.99'
  );

  // Zu kurzes ADMIN_SECRET (< 8 Zeichen) muss mit 503 abgewiesen werden
  process.env.ADMIN_SECRET = '1234';
  const resShortSecret = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { 'x-admin-secret': '1234', 'x-nf-client-connection-ip': '198.51.100.8' },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resShortSecret.statusCode, 503, 'Zu kurzes ADMIN_SECRET muss abgelehnt werden');
  process.env.ADMIN_SECRET = 'super_secret_scanner_pin_2026';

  // HttpOnly-Session-Cookie + CSRF-Header (X-Requested-With) prüfen
  const setCookie = resRightAdmin.headers['Set-Cookie'] || '';
  assert(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'), 'HttpOnly/SameSite Cookie fehlt');
  const cookiePair = setCookie.split(';')[0];

  const resCookieNoCsrf = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: { Cookie: cookiePair, 'x-nf-client-connection-ip': '198.51.100.7' },
    queryStringParameters: { code: '__session__' },
  });
  assert.strictEqual(JSON.parse(resCookieNoCsrf.body).authenticated, false, 'Cookie ohne CSRF-Header darf nicht gelten');

  const resCookieWithCsrf = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: {
      Cookie: cookiePair,
      'X-Requested-With': 'HallEscapeAdmin',
      'x-nf-client-connection-ip': '198.51.100.7',
    },
    queryStringParameters: { code: '__ping__' },
  });
  assert.strictEqual(resCookieWithCsrf.statusCode, 200, 'Gültiges Session-Cookie mit CSRF-Header muss akzeptiert werden');
  resetAllRateLimitsForTests();

  // Öffentlicher Status-Check: ungültiges Format -> 400
  const resBadFormat = await voucherStatus.handler({
    httpMethod: 'GET',
    queryStringParameters: { code: 'INVALID-123' },
  });
  assert.strictEqual(resBadFormat.statusCode, 400);

  // Öffentliches Rate-Limiting auf voucher-status (max 15 Requests/Minute pro IP)
  const floodIp = '192.0.2.77';
  for (let i = 0; i < 15; i++) {
    const resOk = await voucherStatus.handler({
      httpMethod: 'GET',
      headers: { 'x-nf-client-connection-ip': floodIp },
      queryStringParameters: { code: 'HE-2222-3333' },
    });
    assert.notStrictEqual(resOk.statusCode, 429);
  }
  const resFloodBlocked = await voucherStatus.handler({
    httpMethod: 'GET',
    headers: { 'x-nf-client-connection-ip': floodIp },
    queryStringParameters: { code: 'HE-2222-3333' },
  });
  assert.strictEqual(resFloodBlocked.statusCode, 429, '16. Anfrage innerhalb 1 Min muss 429 liefern');
  resetAllRateLimitsForTests();

  console.log('7/7 Prüfe Produktions-Guard, Belegnummer-Race-Schutz, Webhook-Retry & Einzel-Storno ...');

  // 7a. Produktions-Guard: Ohne Google Sheets muss stripe-webhook in Produktion mit 500 abbrechen
  process.env.CONTEXT = 'production';
  const resProdMissingSheets = await stripeWebhook.handler({
    httpMethod: 'POST',
    headers: { 'Stripe-Signature': validSigHeader },
    body: webhookPayload,
  });
  assert.strictEqual(
    resProdMissingSheets.statusCode,
    500,
    'In Produktion darf ein Kauf ohne Google Sheets nicht stillschweigend mit 200 durchgehen'
  );
  delete process.env.CONTEXT;

  // 7b. In-Memory Google-Sheets-Mock für Race-Tests, 2-Phasen-Mailstatus & Einzel-Stornos
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pemKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.env.GOOGLE_SHEETS_ID = 'mock_sheet_id_123';
  process.env.GOOGLE_SHEETS_TAB = 'Gutscheine';
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'test@mock-project.iam.gserviceaccount.com';
  process.env.GOOGLE_PRIVATE_KEY = pemKey;
  resetSheetsCachesForTests();

  const mockSheetRows = [
    [
      'Gutscheinnummer',
      'Status',
      'Ausgestellt am',
      'Gültig bis',
      'Für',
      'Von',
      'Käufer Name',
      'Käufer E-Mail',
      'Betrag',
      'Belegnummer',
      'Stripe Session ID',
      'Stripe PaymentIntent ID',
      'Eingelöst am / Notiz',
      'E-Mail-Status',
    ],
  ];

  function colLetterToIndex(col) {
    return col.toUpperCase().charCodeAt(0) - 65;
  }

  const originalFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'mock_google_token', expires_in: 3600 }),
      };
    }

    if (urlStr.includes(':append')) {
      const parsed = JSON.parse(init.body || '{}');
      const incoming = parsed.values || [];
      const startRow = mockSheetRows.length + 1;
      for (const r of incoming) {
        mockSheetRows.push([...r]);
      }
      const endRow = mockSheetRows.length;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          updates: { updatedRange: `Gutscheine!A${startRow}:N${endRow}` },
        }),
      };
    }

    if (urlStr.endsWith('/values:batchUpdate')) {
      const parsed = JSON.parse(init.body || '{}');
      for (const entry of parsed.data || []) {
        const m = /!([A-Z])(\d+)(?::([A-Z])(\d+))?$/i.exec(entry.range);
        if (!m) continue;
        const startCol = colLetterToIndex(m[1]);
        const startRow = parseInt(m[2], 10);
        const vals = entry.values || [];
        for (let r = 0; r < vals.length; r++) {
          const targetRowIdx = startRow - 1 + r;
          if (!mockSheetRows[targetRowIdx]) mockSheetRows[targetRowIdx] = [];
          for (let c = 0; c < vals[r].length; c++) {
            mockSheetRows[targetRowIdx][startCol + c] = vals[r][c];
          }
        }
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }

    if (urlStr.includes('/values/')) {
      const decoded = decodeURIComponent(urlStr.split('/values/')[1].split('?')[0]);
      const rangePart = decoded.split('!')[1] || 'A:N';
      const m = /^([A-Z])(\d+)?:([A-Z])(\d+)?$/i.exec(rangePart);
      const cStart = m ? colLetterToIndex(m[1]) : 0;
      const rStart = m && m[2] ? parseInt(m[2], 10) - 1 : 0;
      const cEnd = m ? colLetterToIndex(m[3]) : 13;
      const rEnd = m && m[4] ? parseInt(m[4], 10) - 1 : mockSheetRows.length - 1;

      const sliced = [];
      for (let r = rStart; r <= Math.min(rEnd, mockSheetRows.length - 1); r++) {
        const row = mockSheetRows[r] || [];
        sliced.push(row.slice(cStart, cEnd + 1));
      }
      return { ok: true, status: 200, json: async () => ({ values: sliced }) };
    }

    throw new Error(`Unerwarteter Fetch im Test: ${urlStr}`);
  };

  try {
    // Zwei exakt parallele Bestellungen dürfen NIEMALS dieselbe Belegnummer erhalten
    const [orderA, orderB] = await Promise.all([
      recordMultipleVoucherSales({
        vouchers: [{ voucherCode: 'HE-2A2A-3B3B', recipientName: 'Anna', senderName: 'Tom' }],
        issuedDate: '03.12.2026',
        expiryDate: '31.12.2029',
        buyerName: 'Käufer A',
        buyerEmail: 'a@example.de',
        unitAmountFormatted: '60,00 €',
        stripeSessionId: 'cs_test_race_A',
        paymentIntentId: 'pi_race_A',
        issueDateObj: new Date('2026-12-03T12:00:00Z'),
      }),
      recordMultipleVoucherSales({
        vouchers: [
          { voucherCode: 'HE-4C4C-5D5D', recipientName: 'Mia', senderName: 'Leo' },
          { voucherCode: 'HE-6E6E-7F7F', recipientName: 'Ben', senderName: 'Leo' },
          { voucherCode: 'HE-8G8G-9H9H', recipientName: 'Eva', senderName: 'Leo' },
        ],
        issuedDate: '03.12.2026',
        expiryDate: '31.12.2029',
        buyerName: 'Käufer B',
        buyerEmail: 'b@example.de',
        unitAmountFormatted: '60,00 €',
        stripeSessionId: 'cs_test_race_B',
        paymentIntentId: 'pi_race_B',
        issueDateObj: new Date('2026-12-03T12:00:00Z'),
      }),
    ]);

    const receipts = [orderA.receiptNumber, orderB.receiptNumber].sort();
    assert.deepStrictEqual(
      receipts,
      ['HE-B-2026-0001', 'HE-B-2026-0002'],
      `Kollision bei parallelen Belegnummern: ${receipts.join(', ')}`
    );

    // 7c. Solange E-Mail noch "Ausstehend" ist, meldet ein Retry emailAlreadySent: false (kein Zeilen-Duplikat!)
    const rowCountBeforeRetry = mockSheetRows.length;
    const retryBeforeMail = await recordMultipleVoucherSales({
      vouchers: [{ voucherCode: 'HE-2A2A-3B3B' }],
      issuedDate: '03.12.2026',
      expiryDate: '31.12.2029',
      buyerName: 'Käufer A',
      buyerEmail: 'a@example.de',
      unitAmountFormatted: '60,00 €',
      stripeSessionId: 'cs_test_race_A',
      paymentIntentId: 'pi_race_A',
      issueDateObj: new Date('2026-12-03T12:00:00Z'),
    });
    assert.strictEqual(mockSheetRows.length, rowCountBeforeRetry, 'Retry darf keine neue Zeile anlegen');
    assert.strictEqual(retryBeforeMail.alreadyRecorded, true);
    assert.strictEqual(retryBeforeMail.emailAlreadySent, false, 'Ausstehende E-Mail muss nachholbar sein');

    await markVoucherEmailStatus({ rowNumbers: orderA.rowNumbers, statusText: 'Versendet am 03.12.2026' });
    const retryAfterMail = await recordMultipleVoucherSales({
      vouchers: [{ voucherCode: 'HE-2A2A-3B3B' }],
      issuedDate: '03.12.2026',
      expiryDate: '31.12.2029',
      buyerName: 'Käufer A',
      buyerEmail: 'a@example.de',
      unitAmountFormatted: '60,00 €',
      stripeSessionId: 'cs_test_race_A',
      paymentIntentId: 'pi_race_A',
      issueDateObj: new Date('2026-12-03T12:00:00Z'),
    });
    assert.strictEqual(retryAfterMail.emailAlreadySent, true, 'Versendete E-Mail darf nicht doppelt rausgehen');

    // 7d. Einzel-Storno: Gutschein #2 (HE-6E6E-7F7F) der 3er-Bestellung B wird in Google Sheets storniert
    const secondVoucherRow = mockSheetRows.find((r) => r[0] === 'HE-6E6E-7F7F');
    assert(secondVoucherRow, 'Gutschein #2 in Mock-Sheet nicht gefunden');
    secondVoucherRow[1] = 'Storniert / Erstattet';

    const sessionProto = Object.getPrototypeOf(new Stripe('sk_test_dummy').checkout.sessions);
    const origRetrieve = sessionProto.retrieve;
    sessionProto.retrieve = async () => ({
      id: 'cs_test_race_B',
      payment_status: 'paid',
      created: Math.floor(new Date('2026-12-03T12:00:00Z').getTime() / 1000),
      customer_details: { email: 'kaeufer@example.de' },
      payment_intent: { latest_charge: { refunded: false, amount: 18000, amount_refunded: 6000 } },
      metadata: {
        product_type: 'hall_escape_voucher',
        quantity: '3',
        voucher_code: 'HE-4C4C-5D5D',
        voucher_codes: 'HE-4C4C-5D5D,HE-6E6E-7F7F,HE-8G8G-9H9H',
        recipient_1: 'Mia',
        recipient_2: 'Ben',
        recipient_3: 'Eva',
      },
    });

    try {
      const resJsonPartial = await downloadVoucher.handler({
        httpMethod: 'GET',
        queryStringParameters: { session_id: 'cs_test_raceB12345', format: 'json' },
      });
      assert.strictEqual(resJsonPartial.statusCode, 200);
      const parsedJsonPartial = JSON.parse(resJsonPartial.body);
      assert.strictEqual(parsedJsonPartial.quantity, 3);
      assert.strictEqual(parsedJsonPartial.activeQuantity, 2);
      assert.strictEqual(parsedJsonPartial.vouchers[1].refunded, true);
      assert.strictEqual(parsedJsonPartial.customerEmail, 'k***r@example.de');

      // Einzel-Download des stornierten Gutscheins (#2 -> index=1) muss 410 Gone liefern
      const resCancelledSingle = await downloadVoucher.handler({
        httpMethod: 'GET',
        queryStringParameters: { session_id: 'cs_test_raceB12345', index: '1' },
      });
      assert.strictEqual(resCancelledSingle.statusCode, 410, 'Stornierter Einzelgutschein muss 410 liefern');

      // Sammel-PDF darf nur noch die 2 aktiven Gutscheine enthalten (2 Seiten statt 3)
      const resActiveCombined = await downloadVoucher.handler({
        httpMethod: 'GET',
        queryStringParameters: { session_id: 'cs_test_raceB12345' },
      });
      assert.strictEqual(resActiveCombined.statusCode, 200);
      const combinedDoc = await PDFDocument.load(Buffer.from(resActiveCombined.body, 'base64'));
      assert.strictEqual(combinedDoc.getPageCount(), 2, 'Sammel-PDF darf nur die 2 aktiven Gutscheine enthalten');
      // Unbekannte Stripe-Session (resource_missing) liefert 404 ohne Fehlalarm-Mail
      sessionProto.retrieve = async () => {
        const notFoundErr = new Error('No such checkout.session');
        notFoundErr.statusCode = 404;
        notFoundErr.code = 'resource_missing';
        throw notFoundErr;
      };
      const resMissingSession = await downloadVoucher.handler({
        httpMethod: 'GET',
        queryStringParameters: { session_id: 'cs_test_missing99999', format: 'json' },
      });
      assert.strictEqual(resMissingSession.statusCode, 404, 'Unbekannte Session muss 404 liefern');
    } finally {
      sessionProto.retrieve = origRetrieve;
    }

    // 7e. Admin-Benachrichtigungen (Cooldown, Teilerstattungs-Hinweis & Webhook-Fehleralarm) prüfen
    const capturedMails = [];
    const origCreateTransport = nodemailer.createTransport;
    nodemailer.createTransport = () => ({
      sendMail: async (mailOpts) => {
        capturedMails.push(mailOpts);
        return { messageId: 'mock-msg-id' };
      },
    });
    process.env.SMTP_HOST = 'smtp.mock.local';
    process.env.SMTP_USER = 'info@hall-escape.de';
    process.env.SMTP_PASS = 'mock_smtp_pass';
    process.env.MAIL_NOTIFY_TO = 'info@hall-escape.de';
    resetAlertCooldownsForTests();

    try {
      const firstAlert = await sendAdminAlertEmail({
        category: 'WARNUNG',
        title: 'Test-Warnung',
        dedupeKey: 'test-key-1',
        lines: ['Zeile 1'],
      });
      const secondAlert = await sendAdminAlertEmail({
        category: 'WARNUNG',
        title: 'Test-Warnung',
        dedupeKey: 'test-key-1',
        lines: ['Zeile 1'],
      });
      assert.strictEqual(firstAlert.sent, true, 'Erste Warnmail muss gesendet werden');
      assert.strictEqual(secondAlert.sent, false, 'Zweite identische Warnmail muss gedrosselt werden');
      assert.strictEqual(secondAlert.reason, 'throttled');

      // Teilerstattungs-Webhook muss [HINWEIS Hall Escape]-Mail auslösen
      const partialRefundPayload = JSON.stringify({
        id: 'evt_test_partial_refund',
        object: 'event',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_test_partial_1',
            object: 'charge',
            payment_intent: 'pi_race_B',
            refunded: false,
            amount: 18000,
            amount_refunded: 6000,
          },
        },
      });
      const partialSig = stripe.webhooks.generateTestHeaderString({
        payload: partialRefundPayload,
        secret: process.env.STRIPE_WEBHOOK_SECRET,
      });
      const resPartialWebhook = await stripeWebhook.handler({
        httpMethod: 'POST',
        headers: { 'Stripe-Signature': partialSig },
        body: partialRefundPayload,
      });
      assert.strictEqual(resPartialWebhook.statusCode, 200);
      assert(
        capturedMails.some(
          (m) => m.subject.includes('[HINWEIS Hall Escape]') && m.text.includes('pi_race_B')
        ),
        'Teilerstattungs-Hinweismail fehlt'
      );

      // Webhook-Fehler muss [FEHLER Hall Escape]-Mail inkl. Käufer- und Gutscheindaten senden
      delete process.env.GOOGLE_SHEETS_ID;
      process.env.CONTEXT = 'production';
      const resErrAlertWebhook = await stripeWebhook.handler({
        httpMethod: 'POST',
        headers: { 'Stripe-Signature': validSigHeader },
        body: webhookPayload,
      });
      assert.strictEqual(resErrAlertWebhook.statusCode, 500);
      assert(
        capturedMails.some(
          (m) =>
            m.subject.includes('[FEHLER Hall Escape]') &&
            m.text.includes('erika@example.de') &&
            m.text.includes('HE-9R4W-2K8P')
        ),
        'Fehler-Alarmmail bei Webhook-Abbruch fehlt'
      );
    } finally {
      nodemailer.createTransport = origCreateTransport;
      delete process.env.CONTEXT;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.MAIL_NOTIFY_TO;
      resetAlertCooldownsForTests();
    }
  } finally {
    global.fetch = originalFetch;
    delete process.env.GOOGLE_SHEETS_ID;
    delete process.env.GOOGLE_SHEETS_TAB;
    delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    delete process.env.GOOGLE_PRIVATE_KEY;
    resetSheetsCachesForTests();
    resetAllRateLimitsForTests();
  }

  console.log('\nALLE 7 TESTSUITEN (INKL. RACE-SCHUTZ, WEBHOOK-RETRY & EINZEL-STORNO) ERFOLGREICH BESTANDEN!');
}

run().catch((err) => {
  console.error('Verifikation fehlgeschlagen:', err);
  process.exit(1);
});
