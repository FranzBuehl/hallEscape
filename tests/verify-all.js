// Hermetische Test-Isolierung: Verhindert, dass `npm test` während eines Netlify-Deploys
// versehentlich produktive Umgebungsvariablen (Live-Sheets, Live-SMTP, Live-Stripe) nutzt.
for (const envKey of [
  'CONTEXT',
  'URL',
  'DEPLOY_PRIME_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'GOOGLE_SHEETS_ID',
  'GOOGLE_SHEETS_TAB',
  'GOOGLE_SHEETS_BOOKINGS_TAB',
  'GOOGLE_SERVICE_ACCOUNT_EMAIL',
  'GOOGLE_PRIVATE_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'MAIL_FROM',
  'MAIL_NOTIFY_TO',
  'ADMIN_SECRET',
  'ADMIN_SESSION_VERSION',
  'VOUCHER_PRICE_CENTS',
  'TAX_MODE',
  'TAX_NUMBER',
  'NETLIFY_BLOBS_CONTEXT',
]) {
  delete process.env[envKey];
}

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
  sendVoucherEmails,
  sendAdminAlertEmail,
  resetAlertCooldownsForTests,
} = require('../netlify/functions/_lib/mailer');
const {
  BOOKING_HEADER_ROW,
  appendBookingEntry,
  isGermanDateExpired,
  recordMultipleVoucherSales,
  markVoucherEmailStatus,
  updateVoucherRedemptionStatus,
  resetSheetsCachesForTests,
  googleFetch,
  setGoogleSleepForTests,
} = require('../netlify/functions/_lib/sheets');
const {
  extractTrustedClientIp,
  recordFailedAttempt,
  setBlobStoreForTests,
  resetAllRateLimitsForTests,
} = require('../netlify/functions/_lib/rate-limit');
const createCheckout = require('../netlify/functions/create-checkout');
const downloadVoucher = require('../netlify/functions/download-voucher');
const stripeWebhook = require('../netlify/functions/stripe-webhook');
const adminVoucher = require('../netlify/functions/admin-voucher');
const voucherStatus = require('../netlify/functions/voucher-status');
const submissionCreated = require('../netlify/functions/submission-created');

async function run() {
  console.log('1/6 Prüfe Code-Generierung, Metadaten-Parser & Sanitizer ...');
  for (let i = 0; i < 100; i++) {
    const code = generateVoucherCode();
    assert(isValidVoucherCodeFormat(code), `Ungültiges Format: ${code}`);
    assert(!/[0O1IL]/.test(code.slice(3)), `Verwechselbares Zeichen enthalten: ${code}`);
  }
  assert.strictEqual(sanitizeForSheet('=IMPORTXML("http://evil")'), '\'=IMPORTXML("http://evil")');
  assert.strictEqual(sanitizeForSheet('+SUM(A1:A2)'), '\'+SUM(A1:A2)');
  assert.strictEqual(sanitizeForSheet('+49 15565 956297'), '+49 15565 956297');
  assert.strictEqual(sanitizeForSheet('Zeile 1\n=CMD()'), 'Zeile 1 =CMD()');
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
  assert(
    voucherBuf.length < 400 * 1024,
    `Einzel-Gutschein-PDF zu groß (unkomprimierter Bildstrom?): ${voucherBuf.length} Bytes`
  );
  assert(
    multiBuf.length < 450 * 1024,
    `5er-Sammel-PDF zu groß: ${multiBuf.length} Bytes`
  );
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

  // 404.html muss ausschließlich Root-relative (oder absolute) Asset-/Link-Pfade verwenden,
  // damit das Styling auch auf verschachtelten Unterpfaden (z. B. /unterordner/xyz) geladen wird.
  const html404 = fs.readFileSync(path.join(rootDir, '404.html'), 'utf8');
  for (const attrMatch of html404.matchAll(/\b(?:href|src)=["']([^"']+)["']/gi)) {
    const val = attrMatch[1];
    assert(
      /^(\/|https?:|mailto:|tel:|#|data:)/i.test(val),
      `Relativer Pfad ohne führenden "/" in 404.html gefunden (bricht Styling auf Unterpfaden): ${val}`
    );
  }

  // main.js muss Tippfehler mit verwechselbaren Zeichen (0, O, 1, I, L) & HTTP 400 explizit abfangen
  const mainJsContent = fs.readFileSync(path.join(rootDir, 'assets', 'js', 'main.js'), 'utf8');
  assert(
    mainJsContent.includes('showVoucherTypoWarning') &&
      mainJsContent.includes('0, O, 1, I oder L') &&
      mainJsContent.includes('res.status === 400'),
    'Tippfehler-Hinweis für verwechselbare Zeichen (0, O, 1, I, L) in main.js fehlt'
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

  // Prüfe Synchronisation von Preis & Steuermodus auch auf index.html & agb.html
  const syncedIndexSample = injectVoucherConfigIntoHtml(indexHtml);
  assert(
    syncedIndexSample.includes('"price": "75.00"') &&
      syncedIndexSample.includes('>75 €</span>') &&
      syncedIndexSample.includes('15 bis 19 € pro Person') &&
      syncedIndexSample.includes('Endpreis inkl. 19 % MwSt.'),
    'Build-Zeit-Synchronisation auf index.html fehlgeschlagen'
  );
  const rawAgbHtml = fs.readFileSync(path.join(rootDir, 'agb.html'), 'utf8');
  const syncedAgbSample = injectVoucherConfigIntoHtml(rawAgbHtml);
  assert(
    syncedAgbSample.includes('inklusive der gesetzlichen Umsatzsteuer (19 % MwSt.)') &&
      !syncedAgbSample.includes('Kleinunternehmerregelung'),
    'Build-Zeit-Synchronisation auf agb.html fehlgeschlagen'
  );
  const rawGutscheinForSync = fs.readFileSync(path.join(rootDir, 'gutschein.html'), 'utf8');
  const syncedGutscheinSample = injectVoucherConfigIntoHtml(rawGutscheinForSync);
  assert(
    syncedGutscheinSample.includes('"price": "75.00"') &&
      syncedGutscheinSample.includes('1 Gutschein (75,00 €)') &&
      syncedGutscheinSample.includes('5 Gutscheine (375,00 €)') &&
      syncedGutscheinSample.includes('>75,00 €</span>') &&
      syncedGutscheinSample.includes('Endpreis inkl. 19 % gesetzlicher MwSt.'),
    'Build-Zeit-Synchronisation auf gutschein.html fehlgeschlagen'
  );
  delete process.env.VOUCHER_PRICE_CENTS;
  delete process.env.TAX_MODE;

  // Prüfe SEO, Semantik, Barrierefreiheit, Favicon & UX-Details
  const gutscheinHtml = fs.readFileSync(path.join(rootDir, 'gutschein.html'), 'utf8');
  const gutscheinJsonLdMatch = gutscheinHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert(gutscheinJsonLdMatch, 'JSON-LD Script-Block in gutschein.html fehlt');
  JSON.parse(gutscheinJsonLdMatch[1]);
  assert(
    gutscheinHtml.includes('property="og:title"') &&
      gutscheinHtml.includes('property="og:image"') &&
      gutscheinHtml.includes('name="twitter:card"'),
    'Open-Graph- / Twitter-Vorschautags in gutschein.html fehlen'
  );
  assert(
    indexHtml.includes('<main id="mainContent">') &&
      indexHtml.includes('href="#mainContent"') &&
      gutscheinHtml.includes('<main id="mainContent"') &&
      gutscheinHtml.includes('href="#mainContent"'),
    '<main id="mainContent"> oder Skip-Link in index.html / gutschein.html fehlt'
  );

  const mobileNavJs = fs.readFileSync(path.join(rootDir, 'assets', 'js', 'mobile-nav.js'), 'utf8');
  const gutscheinJsContent = fs.readFileSync(path.join(rootDir, 'assets', 'js', 'gutschein.js'), 'utf8');
  const erfolgJsContent = fs.readFileSync(path.join(rootDir, 'assets', 'js', 'gutschein-erfolg.js'), 'utf8');
  assert(
    mobileNavJs.includes("e.key === 'Escape'"),
    'Escape-Tasten-Schließung im gemeinsamen mobile-nav.js fehlt'
  );
  assert(
    !mainJsContent.includes('mobileMenuBtn') && !gutscheinJsContent.includes('mobileMenuBtn'),
    'Duplizierte Mobile-Nav-Logik sollte aus main.js & gutschein.js ausgelagert sein'
  );
  assert(
    mainJsContent.includes('isBookingSubmitting'),
    'Doppel-Submit-Schutz im Buchungsformular (main.js) fehlt'
  );
  assert(
    gutscheinJsContent.includes("timeZone: 'Europe/Berlin'"),
    "timeZone: 'Europe/Berlin' in gutschein.js fehlt"
  );
  assert(
    erfolgJsContent.includes('MAX_PENDING_AUTO_RETRIES') &&
      erfolgJsContent.includes('downloadInvoicePdfBtn'),
    'Auto-Retry bei Pending oder Kaufbeleg-Button in gutschein-erfolg.js fehlt'
  );

  const faviconStat = fs.statSync(path.join(rootDir, 'assets', 'images', 'favicon.png'));
  assert(faviconStat.size < 10 * 1024, `favicon.png zu groß: ${faviconStat.size} Bytes`);

  const checkHtml = fs.readFileSync(path.join(rootDir, 'check.html'), 'utf8');
  const checkJsContent = fs.readFileSync(path.join(rootDir, 'assets', 'js', 'check.js'), 'utf8');
  assert(!checkHtml.includes('user-scalable=no'), 'Zoom-Sperre in check.html sollte entfernt sein');
  assert(!checkHtml.includes('src="assets/js/jsQR.js"'), 'jsQR.js sollte in check.html lazy geladen werden');
  assert(
    checkHtml.includes('/.netlify/images?url=/assets/images/logo.webp'),
    'check.html sollte das Logo über Netlify Image CDN einbinden'
  );
  assert(
    checkJsContent.includes('isScanningFrame') && checkJsContent.includes('visibilitychange'),
    'Scanner-Reentrancy-Schutz oder visibilitychange-Auto-Stop in check.js fehlt'
  );
  assert(
    netlifyToml.includes('Permissions-Policy = "geolocation=(), microphone=(), camera=()"') &&
      netlifyToml.includes('for = "/check.html"') &&
      netlifyToml.includes('camera=(self)'),
    'Permissions-Policy sollte Kamera global sperren und nur auf /check.html erlauben'
  );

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

  // Zu kurzes ADMIN_SECRET (< 12 Zeichen) muss mit 503 abgewiesen werden
  for (const shortSecret of ['1234', '12345678901']) {
    process.env.ADMIN_SECRET = shortSecret;
    const resShortSecret = await adminVoucher.handler({
      httpMethod: 'GET',
      headers: { 'x-admin-secret': shortSecret, 'x-nf-client-connection-ip': '198.51.100.8' },
      queryStringParameters: { code: '__ping__' },
    });
    assert.strictEqual(resShortSecret.statusCode, 503, `Zu kurzes ADMIN_SECRET (${shortSecret.length} Zeichen) muss abgelehnt werden`);
  }
  process.env.ADMIN_SECRET = 'super_secret_scanner_pin_2026';

  // HttpOnly-Session-Cookie + CSRF-Header (X-Requested-With) prüfen
  const setCookie = resRightAdmin.headers['Set-Cookie'] || '';
  assert(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'), 'HttpOnly/SameSite Cookie fehlt');
  assert(setCookie.includes(`Max-Age=${7 * 24 * 60 * 60}`), 'Session-Cookie muss nach 7 Tagen ablaufen');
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

  // Änderung von ADMIN_SESSION_VERSION muss alle bestehenden Sessions sofort ungültig machen
  process.env.ADMIN_SESSION_VERSION = '2';
  const resRevokedSession = await adminVoucher.handler({
    httpMethod: 'GET',
    headers: {
      Cookie: cookiePair,
      'X-Requested-With': 'HallEscapeAdmin',
      'x-nf-client-connection-ip': '198.51.100.7',
    },
    queryStringParameters: { code: '__session__' },
  });
  assert.strictEqual(JSON.parse(resRevokedSession.body).authenticated, false, 'Session muss nach Versionswechsel ungültig sein');
  delete process.env.ADMIN_SESSION_VERSION;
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
      assert.strictEqual(parsedJsonPartial.invoiceAvailable, true);
      assert.strictEqual(parsedJsonPartial.receiptNumber, orderB.receiptNumber);

      // GoBD-konformen Kaufbeleg direkt über download-voucher (?type=invoice) abrufen
      const resInvoiceDownload = await downloadVoucher.handler({
        httpMethod: 'GET',
        queryStringParameters: { session_id: 'cs_test_raceB12345', type: 'invoice' },
      });
      assert.strictEqual(resInvoiceDownload.statusCode, 200);
      assert(
        String(resInvoiceDownload.headers['Content-Disposition'] || '').includes(
          `Hall-Escape-Kaufbeleg-${orderB.receiptNumber}.pdf`
        ),
        'Kaufbeleg-Download-Dateiname enthält nicht die Belegnummer aus Google Sheets'
      );
      const downloadedInvDoc = await PDFDocument.load(Buffer.from(resInvoiceDownload.body, 'base64'));
      assert.strictEqual(downloadedInvDoc.getPageCount(), 1, 'Heruntergeladener Kaufbeleg muss 1 Seite haben');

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

  console.log('8/8 Prüfe Timeout & Retry der Google-API-Aufrufe ...');
  {
    const originalFetch8 = global.fetch;
    const sleeps = [];
    setGoogleSleepForTests(async (ms) => {
      sleeps.push(ms);
    });

    const mkRes = (status, retryAfter) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null) },
      text: async () => `status ${status}`,
    });

    try {
      // 429 (Quota) -> Retry mit Retry-After, danach Erfolg
      let calls = 0;
      let sawSignal = false;
      global.fetch = async (_url, init = {}) => {
        calls++;
        sawSignal = sawSignal || Boolean(init.signal);
        return calls === 1 ? mkRes(429, '1') : mkRes(200);
      };
      const r1 = await googleFetch('https://sheets.googleapis.com/x');
      assert.strictEqual(r1.status, 200, '429 muss wiederholt werden');
      assert.strictEqual(calls, 2);
      assert(sawSignal, 'fetch muss mit Timeout-Signal (AbortSignal) aufgerufen werden');
      assert.strictEqual(sleeps[0], 1000, 'Retry-After-Header muss berücksichtigt werden');

      // 503 bei idempotentem Lesen -> bis zu 3 Versuche, danach letzte Fehlerantwort zurückgeben
      calls = 0;
      global.fetch = async () => {
        calls++;
        return mkRes(503);
      };
      const r2 = await googleFetch('https://sheets.googleapis.com/x');
      assert.strictEqual(r2.status, 503);
      assert.strictEqual(calls, 3, 'Idempotente Aufrufe: maximal 3 Versuche');

      // 503 bei append (nicht idempotent) -> KEIN Retry (sonst doppelte Zeilen)
      calls = 0;
      const r3 = await googleFetch('https://sheets.googleapis.com/x:append', {}, { idempotent: false });
      assert.strictEqual(r3.status, 503);
      assert.strictEqual(calls, 1, 'Nicht-idempotente Aufrufe dürfen bei 5xx nicht wiederholt werden');

      // 429 bei append -> Retry erlaubt (Google hat nichts verarbeitet)
      calls = 0;
      global.fetch = async () => {
        calls++;
        return calls === 1 ? mkRes(429) : mkRes(200);
      };
      const r4 = await googleFetch('https://sheets.googleapis.com/x:append', {}, { idempotent: false });
      assert.strictEqual(r4.status, 200);
      assert.strictEqual(calls, 2, 'append muss bei 429 wiederholt werden');

      // 400 (Client-Fehler) -> kein Retry
      calls = 0;
      global.fetch = async () => {
        calls++;
        return mkRes(400);
      };
      const r5 = await googleFetch('https://sheets.googleapis.com/x');
      assert.strictEqual(r5.status, 400);
      assert.strictEqual(calls, 1, '4xx (außer 429) darf nicht wiederholt werden');

      // Netzwerkfehler bei append -> sofortiger Fehler ohne Retry
      calls = 0;
      global.fetch = async () => {
        calls++;
        throw new TypeError('fetch failed');
      };
      await assert.rejects(
        googleFetch('https://sheets.googleapis.com/x:append', {}, { idempotent: false }),
        /Netzwerkfehler/
      );
      assert.strictEqual(calls, 1);

      // Echter Timeout: hängender Request wird nach 4 s abgebrochen (statt bis zum Netlify-Limit zu hängen)
      // Hinweis: AbortSignal.timeout nutzt einen unref'd Timer -> Keep-Alive, damit Node nicht vorzeitig beendet.
      const keepAlive = setInterval(() => {}, 1000);
      global.fetch = (_url, init = {}) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        });
      const t0 = Date.now();
      try {
        await assert.rejects(googleFetch('https://sheets.googleapis.com/x'), /Timeout/);
      } finally {
        clearInterval(keepAlive);
      }
      const elapsed = Date.now() - t0;
      assert(elapsed >= 3900 && elapsed < 6000, `Timeout muss nach ca. 4 s greifen (war ${elapsed} ms)`);
    } finally {
      global.fetch = originalFetch8;
      setGoogleSleepForTests(null);
    }
  }

  console.log('9/9 Prüfe Blobs-Persistenz, Tarpit-DoS-Schutz, SMTP-Härtung, A:D-Cache & TOCTOU-Lock ...');
  {
    // 9a. CSP img-src & Security-Header prüfen
    const currentToml = fs.readFileSync(path.join(rootDir, 'netlify.toml'), 'utf8');
    assert(
      currentToml.includes("img-src 'self' data:;") && !/img-src[^;]*https:/.test(currentToml),
      "CSP img-src sollte auf 'self' data: begrenzt sein"
    );
    assert(
      currentToml.includes('npm test'),
      'netlify.toml Build-Befehl sollte npm test vor dem Deploy ausführen'
    );

    // 9b. Netlify-Blobs-Persistenz über Cold Starts / mehrere Container hinweg
    const blobData = new Map();
    const mockBlobStore = {
      async get(key, opts = {}) {
        if (!blobData.has(key)) return null;
        const raw = blobData.get(key);
        return opts.type === 'json' ? JSON.parse(raw) : raw;
      },
      async set(key, val, opts = {}) {
        if (opts.onlyIfNew && blobData.has(key)) return { modified: false };
        blobData.set(key, String(val));
        return { modified: true };
      },
      async setJSON(key, val, opts = {}) {
        if (opts.onlyIfNew && blobData.has(key)) return { modified: false };
        blobData.set(key, JSON.stringify(val));
        return { modified: true };
      },
      async delete(key) {
        blobData.delete(key);
      },
      async list({ prefix = '' } = {}) {
        const blobs = [];
        for (const k of blobData.keys()) {
          if (k.startsWith(prefix)) blobs.push({ key: k, etag: 'mock-etag' });
        }
        return { blobs };
      },
    };

    process.env.ADMIN_SECRET = 'super_secret_scanner_pin_2026';
    resetAllRateLimitsForTests();
    setBlobStoreForTests(mockBlobStore);

    try {
      const persistentAttackerIp = '198.51.100.201';
      for (let i = 0; i < 5; i++) {
        // Simuliere bei jedem Versuch einen frischen Container (leerer In-Memory-Speicher!)
        resetAllRateLimitsForTests();
        const failState = await recordFailedAttempt({
          headers: { 'x-nf-client-connection-ip': persistentAttackerIp },
        });
        if (i === 4) {
          assert.strictEqual(failState.locked, true, '5. verteilter Fehlversuch muss Blob-Lockout auslösen');
        }
      }

      // Cold-Start simulieren: In-Memory leer, aber Blob-Store hält die Sperre aufrecht!
      resetAllRateLimitsForTests();
      const resBlockedAfterColdStart = await adminVoucher.handler({
        httpMethod: 'GET',
        headers: {
          'x-admin-secret': 'super_secret_scanner_pin_2026',
          'x-nf-client-connection-ip': persistentAttackerIp,
        },
        queryStringParameters: { code: '__ping__' },
      });
      assert.strictEqual(
        resBlockedAfterColdStart.statusCode,
        429,
        'Blob-Sperre muss auch nach Cold-Start / auf neuem Container greifen'
      );
      assert.strictEqual(resBlockedAfterColdStart.headers['X-Content-Type-Options'], 'nosniff');

      // 9c. Globaler Tarpit-Schutz sperrt den echten Admin vor Ort NICHT aus (kein globales DoS)
      resetAllRateLimitsForTests();
      let lastBotFail = null;
      for (let bot = 1; bot <= 25; bot++) {
        lastBotFail = await recordFailedAttempt({
          headers: { 'x-nf-client-connection-ip': `203.0.113.${bot}` },
        });
      }
      assert.strictEqual(lastBotFail.globalPressure, true, 'Globaler Tarpit-Druck muss ab 20 Fehlversuchen aktiv sein');
      assert.strictEqual(lastBotFail.tarpitDelayMs, 2000, 'Tarpit-Verzögerung muss erhöht sein');

      const resLegitAdminDuringAttack = await adminVoucher.handler({
        httpMethod: 'GET',
        headers: {
          'x-admin-secret': 'super_secret_scanner_pin_2026',
          'x-nf-client-connection-ip': '192.0.2.250',
        },
        queryStringParameters: { code: '__ping__' },
      });
      assert.strictEqual(
        resLegitAdminDuringAttack.statusCode,
        200,
        'Echter Admin darf durch fremde Bot-Fehlversuche nicht ausgesperrt werden'
      );

      // 9d. Logout erfordert X-Requested-With CSRF-Header & Produktion erzwingt Secure-Cookie
      const resLogoutNoCsrf = await adminVoucher.handler({
        httpMethod: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'logout' }),
      });
      assert.strictEqual(resLogoutNoCsrf.statusCode, 403, 'Logout ohne CSRF-Header muss 403 liefern');

      process.env.CONTEXT = 'production';
      const resLogoutWithCsrf = await adminVoucher.handler({
        httpMethod: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'HallEscapeAdmin',
          'X-Forwarded-Proto': 'http',
        },
        body: JSON.stringify({ action: 'logout' }),
      });
      assert.strictEqual(resLogoutWithCsrf.statusCode, 200);
      assert(
        String(resLogoutWithCsrf.headers['Set-Cookie'] || '').includes('; Secure'),
        'In Produktion muss das Cookie selbst bei X-Forwarded-Proto: http immer Secure sein'
      );
      delete process.env.CONTEXT;

      // 9e. SMTP-Timeouts beim Gutscheinversand & schlanke interne Admin-Benachrichtigung
      let capturedTransportConfig = null;
      const sentVoucherMails = [];
      const origCreateTransport9 = nodemailer.createTransport;
      nodemailer.createTransport = (cfg) => {
        capturedTransportConfig = cfg;
        return {
          sendMail: async (opts) => {
            sentVoucherMails.push(opts);
            return { messageId: 'test-id' };
          },
        };
      };
      process.env.SMTP_HOST = 'smtp.mock.local';
      process.env.SMTP_USER = 'info@hall-escape.de';
      process.env.SMTP_PASS = 'secret';
      process.env.MAIL_NOTIFY_TO = 'info@hall-escape.de';

      try {
        await sendVoucherEmails({
          buyerEmail: 'kunde@example.de',
          buyerName: 'Max Mustermann',
          vouchers: [
            { voucherCode: 'HE-2222-3333', pdfBuffer: Buffer.from('pdf1') },
            { voucherCode: 'HE-4444-5555', pdfBuffer: Buffer.from('pdf2') },
          ],
          issuedDate: '04.12.2026',
          expiryDate: '31.12.2029',
          amountFormatted: '120,00 €',
          receiptNumber: 'HE-B-2026-0042',
          downloadUrl: 'https://hall-escape.de/gutschein-erfolg.html?session_id=cs_test_1',
          invoicePdfBuffer: Buffer.from('invoice-pdf'),
        });

        assert.strictEqual(capturedTransportConfig.pool, true, 'SMTP Connection-Pooling sollte für Gutschein-Versand aktiv sein');
        assert.strictEqual(capturedTransportConfig.connectionTimeout, 8000, 'SMTP connectionTimeout fehlt');
        assert.strictEqual(capturedTransportConfig.socketTimeout, 18000, 'SMTP socketTimeout fehlt');
        assert.strictEqual(sentVoucherMails.length, 2);
        assert.strictEqual(sentVoucherMails[0].attachments.length, 3, 'Kunde muss 2 Gutscheine + 1 Beleg erhalten');
        assert.strictEqual(sentVoucherMails[1].attachments.length, 1, 'Admin-Mail soll nur den schlanken Kaufbeleg anhängen');
        assert(sentVoucherMails[1].attachments[0].filename.includes('Kaufbeleg'));
      } finally {
        nodemailer.createTransport = origCreateTransport9;
        delete process.env.SMTP_HOST;
        delete process.env.SMTP_USER;
        delete process.env.SMTP_PASS;
        delete process.env.MAIL_NOTIFY_TO;
      }

      // 9f. Datenminimierung (A:D), 15-s-Request-Coalescing-Cache & atomarer TOCTOU-Einlöseschutz
      const { privateKey: pk9 } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      process.env.GOOGLE_SHEETS_ID = 'mock_sheet_9';
      process.env.GOOGLE_SHEETS_TAB = 'Gutscheine';
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'test@mock.iam.gserviceaccount.com';
      process.env.GOOGLE_PRIVATE_KEY = pk9.export({ type: 'pkcs8', format: 'pem' });
      resetSheetsCachesForTests();
      resetAllRateLimitsForTests();
      blobData.clear();

      const sheet9 = [
        ['Gutscheinnummer', 'Status', 'Ausgestellt am', 'Gültig bis', 'Für', 'Von', 'Käufer Name', 'Käufer E-Mail', 'Betrag', 'Belegnummer', 'Stripe Session ID', 'Stripe PaymentIntent ID', 'Eingelöst am / Notiz', 'E-Mail-Status'],
        ['HE-7K4M-9P2X', 'Offen', '04.12.2026', '31.12.2029', 'Lisa', 'Tom', 'Geheimer Käufer', 'geheim@example.de', '60,00 €', 'HE-B-2026-0001', 'cs_1', 'pi_1', '', 'Versendet'],
      ];

      const requestedRanges = [];
      const origFetch9 = global.fetch;
      global.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u === 'https://oauth2.googleapis.com/token') {
          return { ok: true, status: 200, json: async () => ({ access_token: 'tok9', expires_in: 3600 }) };
        }
        if (u.endsWith('/values:batchUpdate')) {
          const parsed = JSON.parse(init.body || '{}');
          for (const entry of parsed.data || []) {
            const m = /!([A-Z])(\d+)$/i.exec(entry.range);
            if (m) {
              const colIdx = m[1].toUpperCase().charCodeAt(0) - 65;
              const rowIdx = parseInt(m[2], 10) - 1;
              sheet9[rowIdx][colIdx] = entry.values[0][0];
            }
          }
          return { ok: true, status: 200, json: async () => ({}) };
        }
        if (u.includes('/values/')) {
          const decoded = decodeURIComponent(u.split('/values/')[1].split('?')[0]);
          const rangePart = decoded.split('!')[1] || 'A:N';
          requestedRanges.push(rangePart);
          const m = /^([A-Z])(\d+)?:([A-Z])(\d+)?$/i.exec(rangePart);
          const cStart = m ? m[1].toUpperCase().charCodeAt(0) - 65 : 0;
          const rStart = m && m[2] ? parseInt(m[2], 10) - 1 : 0;
          const cEnd = m ? m[3].toUpperCase().charCodeAt(0) - 65 : 13;
          const rEnd = m && m[4] ? parseInt(m[4], 10) - 1 : sheet9.length - 1;
          const sliced = [];
          for (let r = rStart; r <= Math.min(rEnd, sheet9.length - 1); r++) {
            sliced.push((sheet9[r] || []).slice(cStart, cEnd + 1));
          }
          return { ok: true, status: 200, json: async () => ({ values: sliced }) };
        }
        throw new Error(`Unerwarteter Fetch in Suite 9: ${u}`);
      };

      try {
        const parallelChecks = await Promise.all(
          Array.from({ length: 5 }, (_, idx) =>
            voucherStatus.handler({
              httpMethod: 'GET',
              headers: { 'x-nf-client-connection-ip': `198.51.100.${50 + idx}` },
              queryStringParameters: { code: 'HE-7K4M-9P2X' },
            })
          )
        );
        for (const r of parallelChecks) {
          assert.strictEqual(r.statusCode, 200);
          assert.strictEqual(r.headers['X-Content-Type-Options'], 'nosniff');
          const body = JSON.parse(r.body);
          assert.strictEqual(body.found, true);
          assert.strictEqual(body.statusCategory, 'valid');
          assert.strictEqual(body.buyerEmail, undefined, 'Öffentlicher Check darf keine E-Mail enthalten');
        }
        assert.deepStrictEqual(
          requestedRanges,
          ['A:D'],
          `5 parallele Status-Checks dürfen nur 1x A:D lesen (gelesen: ${requestedRanges.join(', ')})`
        );

        // Zwei exakt gleichzeitige Einlöse-Aufrufe für denselben Code -> nur einer darf gewinnen!
        const [redeem1, redeem2] = await Promise.all([
          updateVoucherRedemptionStatus({ voucherCode: 'HE-7K4M-9P2X', action: 'redeem' }),
          updateVoucherRedemptionStatus({ voucherCode: 'HE-7K4M-9P2X', action: 'redeem' }),
        ]);
        const successes = [redeem1, redeem2].filter((x) => x.updated).length;
        const conflicts = [redeem1, redeem2].filter((x) => !x.updated).length;
        assert.strictEqual(successes, 1, 'Genau 1 paralleler Einlöseversuch darf erfolgreich sein');
        assert.strictEqual(conflicts, 1, 'Zweiter paralleler Einlöseversuch muss abgewiesen werden');

        // Nach dem Einlösen muss der öffentliche Status-Cache invalidiert sein -> meldet sofort "redeemed"
        const afterRedeemCheck = await voucherStatus.handler({
          httpMethod: 'GET',
          headers: { 'x-nf-client-connection-ip': '198.51.100.60' },
          queryStringParameters: { code: 'HE-7K4M-9P2X' },
        });
        assert.strictEqual(
          JSON.parse(afterRedeemCheck.body).statusCategory,
          'redeemed',
          'Cache muss nach Einlösung sofort invalidiert sein'
        );
      } finally {
        global.fetch = origFetch9;
        delete process.env.GOOGLE_SHEETS_ID;
        delete process.env.GOOGLE_SHEETS_TAB;
        delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
        delete process.env.GOOGLE_PRIVATE_KEY;
        resetSheetsCachesForTests();
      }
    } finally {
      setBlobStoreForTests(null);
      resetAllRateLimitsForTests();
      delete process.env.ADMIN_SECRET;
    }
  }

  console.log('10/10 Prüfe Buchungen-und-Anfragen (Kopfzeile, Duplikatschutz, Telefonnummer & Fehleralarm) ...');
  {
    const { privateKey: pk10 } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.GOOGLE_SHEETS_ID = 'mock_sheet_10';
    process.env.GOOGLE_SHEETS_BOOKINGS_TAB = 'Buchungen-und-Anfragen';
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'test@mock.iam.gserviceaccount.com';
    process.env.GOOGLE_PRIVATE_KEY = pk10.export({ type: 'pkcs8', format: 'pem' });
    resetSheetsCachesForTests();

    const bookingRows = [];
    let failBookingsApi = false;
    const origFetch10 = global.fetch;
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://oauth2.googleapis.com/token') {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok10', expires_in: 3600 }) };
      }
      if (failBookingsApi) {
        return { ok: false, status: 400, text: async () => 'Unable to parse range' };
      }
      if (u.includes(':append')) {
        const parsed = JSON.parse(init.body || '{}');
        for (const r of parsed.values || []) {
          bookingRows.push([...r]);
        }
        return { ok: true, status: 200, json: async () => ({ updates: {} }) };
      }
      if (u.includes('/values/')) {
        const decoded = decodeURIComponent(u.split('/values/')[1].split('?')[0]);
        assert(
          decoded.startsWith("'Buchungen-und-Anfragen'!"),
          `Tab-Name mit Bindestrichen muss gequotet sein: ${decoded}`
        );
        const rangePart = decoded.split('!')[1];
        if (rangePart === 'H:H') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ values: bookingRows.map((r) => [r[7] || '']) }),
          };
        }
        if (rangePart === 'A1:H1') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ values: bookingRows.length > 0 ? [bookingRows[0]] : [] }),
          };
        }
      }
      throw new Error(`Unerwarteter Fetch in Suite 10: ${u}`);
    };

    try {
      const formEvent = {
        body: JSON.stringify({
          payload: {
            id: 'sub_12345',
            form_name: 'buchungsanfrage',
            created_at: '2026-12-16T14:30:00Z',
            data: {
              vorname: 'Max 🎉',
              nachname: 'Mustermann',
              email: 'max@example.de',
              phone: '+49 15565 956297',
              participants: '4 Personen',
              gutscheinnummer: 'he-7k4m-9p2x',
              date: '2026-12-20',
              time: '14:00',
              message: 'Kinderwagen\ndabei',
            },
          },
        }),
      };

      // Erster Eintrag in ein komplett leeres Blatt muss automatisch BOOKING_HEADER_ROW + Datenzeile schreiben
      const resSub1 = await submissionCreated.handler(formEvent);
      assert.strictEqual(resSub1.statusCode, 200);
      assert.strictEqual(bookingRows.length, 2, 'Leeres Blatt muss Kopfzeile + 1 Buchungszeile erhalten');
      assert.deepStrictEqual(bookingRows[0], BOOKING_HEADER_ROW);
      assert.strictEqual(bookingRows[1][1], 'Max Mustermann');
      assert.strictEqual(bookingRows[1][6], '+49 15565 956297', 'Telefonnummer darf kein führendes Apostroph erhalten');
      assert.strictEqual(bookingRows[1][7], 'form:sub_12345');
      assert(
        bookingRows[1][4].includes('Wunschtermin 20.12.2026 14:00 Uhr') &&
          bookingRows[1][4].includes('Gutschein HE-7K4M-9P2X') &&
          bookingRows[1][4].includes('Kinderwagen dabei'),
        `Unerwartete Notizspalte: ${bookingRows[1][4]}`
      );

      // Zweiter Aufruf mit derselben Form-ID muss idempotent als Duplikat übersprungen werden
      const resSubDup = await submissionCreated.handler(formEvent);
      assert.strictEqual(resSubDup.statusCode, 200);
      assert.strictEqual(JSON.parse(resSubDup.body).reason, 'duplicate');
      assert.strictEqual(bookingRows.length, 2, 'Duplikat darf keine weitere Zeile anlegen');

      // Fehlerfall: Sheets-Fehler liefert 500 (für Netlify-Retry) und sendet Admin-Warnmail
      failBookingsApi = true;
      const formAlerts = [];
      const origTransport10 = nodemailer.createTransport;
      nodemailer.createTransport = () => ({
        sendMail: async (opts) => {
          formAlerts.push(opts);
          return { messageId: 'alert-10' };
        },
      });
      process.env.SMTP_HOST = 'smtp.mock.local';
      process.env.SMTP_USER = 'info@hall-escape.de';
      process.env.SMTP_PASS = 'secret';
      resetAlertCooldownsForTests();

      try {
        const resSubFail = await submissionCreated.handler({
          body: JSON.stringify({
            payload: {
              id: 'sub_fail_99',
              form_name: 'buchungsanfrage',
              data: { vorname: 'Anna', date: '2026-12-24', time: '11:00' },
            },
          }),
        });
        assert.strictEqual(resSubFail.statusCode, 500);
        assert.strictEqual(formAlerts.length, 1, 'Sheets-Ausfall bei Formulareingang muss Warnmail senden');
        assert(formAlerts[0].subject.includes('[WARNUNG Hall Escape]'));
      } finally {
        nodemailer.createTransport = origTransport10;
        delete process.env.SMTP_HOST;
        delete process.env.SMTP_USER;
        delete process.env.SMTP_PASS;
        resetAlertCooldownsForTests();
      }
    } finally {
      global.fetch = origFetch10;
      delete process.env.GOOGLE_SHEETS_ID;
      delete process.env.GOOGLE_SHEETS_BOOKINGS_TAB;
      delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
      delete process.env.GOOGLE_PRIVATE_KEY;
      resetSheetsCachesForTests();
    }
  }

  console.log('\nALLE 10 TESTSUITEN (INKL. BUCHUNGEN-UND-ANFRAGEN, BLOBS-LOCKOUT, TARPIT-SCHUTZ & TOCTOU-LOCK) ERFOLGREICH BESTANDEN!');
}

run().catch((err) => {
  console.error('Verifikation fehlgeschlagen:', err);
  process.exit(1);
});
