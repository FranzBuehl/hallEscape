const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { sanitizeTextField, formatGermanDate } = require('./voucher-code');

// DIN A4 Maße in PDF-Punkten (210 mm × 297 mm)
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

// Dunkles Marineblau passend zur Überschrift "GUTSCHEIN" & Fußzeile der Vorlage (#082A3E / #0B253C)
const BRAND_NAVY = rgb(0.043, 0.145, 0.235);
const PURE_WHITE = rgb(1, 1, 1);

// Zwischenspeicher für Template & Fonts bei warmen Serverless-Aufrufen
let cachedTemplateBytes = null;
let cachedRegularFontBytes = null;
let cachedBoldFontBytes = null;

function resolveAssetPath(...segments) {
  const candidates = [
    path.join(__dirname, '..', '_assets', ...segments),
    path.join(process.cwd(), 'netlify', 'functions', '_assets', ...segments),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Backend-Asset nicht gefunden: ${segments.join('/')}`);
}

function loadAssets() {
  if (!cachedTemplateBytes) {
    cachedTemplateBytes = fs.readFileSync(resolveAssetPath('gutschein-blanko.pdf'));
  }
  if (!cachedRegularFontBytes) {
    cachedRegularFontBytes = fs.readFileSync(resolveAssetPath('fonts', 'DejaVuSans.ttf'));
  }
  if (!cachedBoldFontBytes) {
    cachedBoldFontBytes = fs.readFileSync(resolveAssetPath('fonts', 'DejaVuSans-Bold.ttf'));
  }
  return {
    templateBytes: cachedTemplateBytes,
    regularFontBytes: cachedRegularFontBytes,
    boldFontBytes: cachedBoldFontBytes,
  };
}

function fitFontSize(font, text, initialSize, maxWidth, minSize = 9) {
  let size = initialSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) {
    size -= 0.5;
  }
  return size;
}

/**
 * Erzeugt die Einlöse- & Prüf-URL für den individuellen QR-Code auf dem Gutschein.
 * Auf Vorschau-Branches (Deploy Preview) wird automatisch DEPLOY_PRIME_URL genutzt,
 * im Live-Betrieb auf main immer https://hall-escape.de.
 */
function buildVoucherQrUrl(voucherCode) {
  const rawBaseUrl =
    process.env.CONTEXT && process.env.CONTEXT !== 'production' && process.env.DEPLOY_PRIME_URL
      ? process.env.DEPLOY_PRIME_URL
      : process.env.URL || 'https://hall-escape.de';
  const baseUrl = rawBaseUrl.replace(/\/$/, '');
  return `${baseUrl}/?gutschein=${encodeURIComponent(voucherCode)}#anfrage`;
}

/**
 * Erstellt ein ein- oder mehrseitiges druckfertiges DIN-A4-PDF für 1 bis 5 Gutscheine.
 * Die Blanko-Vorlage und Schriften werden nur einmal eingebettet, sodass auch ein
 * 5-seitiges Sammel-PDF schlank bleibt (~1,4 MB).
 *
 * @param {Array<{voucherCode: string, issuedDate?: Date|string, recipientName?: string, senderName?: string}>} items
 * @returns {Promise<Buffer>}
 */
async function generateMultiVoucherPdf(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Mindestens ein Gutschein muss übergeben werden.');
  }

  const { templateBytes, regularFontBytes, boldFontBytes } = loadAssets();

  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);
  outDoc.setTitle(
    items.length === 1
      ? `Hall Escape Gutschein ${items[0].voucherCode}`
      : `Hall Escape Gutscheine (${items.length} Stück)`
  );
  outDoc.setAuthor('Hall Escape – Schwäbisch Hall');
  outDoc.setSubject('Gutschein für ein Stadträtsel-Abenteuer in Schwäbisch Hall');
  outDoc.setCreator('hall-escape.de');

  const srcDoc = await PDFDocument.load(templateBytes);
  const [embeddedTemplatePage] = await outDoc.embedPages([srcDoc.getPages()[0]]);

  const fontRegular = await outDoc.embedFont(regularFontBytes, { subset: true });
  const fontBold = await outDoc.embedFont(boldFontBytes, { subset: true });

  const leftX = 72.5;
  const rightColX = 334.0;
  const fullLineMaxWidth = 448;
  const codeMaxWidth = 230;
  const dateMaxWidth = 185;

  const yRecipient = 272.5;
  const ySender = 216.0;
  const yBottomRow = 154.5;

  for (const item of items) {
    const page = outDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    page.drawPage(embeddedTemplatePage, {
      x: 0,
      y: 0,
      width: A4_WIDTH,
      height: A4_HEIGHT,
    });

    const cleanRecipient = sanitizeTextField(item.recipientName || '', 45);
    const cleanSender = sanitizeTextField(item.senderName || '', 45);
    const cleanCode = sanitizeTextField(item.voucherCode || '', 24);
    const rawDate = item.issuedDate || new Date();
    const formattedDate =
      typeof rawDate === 'string' && /^\d{2}\.\d{2}\.\d{4}$/.test(rawDate)
        ? rawDate
        : formatGermanDate(rawDate);

    if (cleanRecipient) {
      const size = fitFontSize(fontRegular, cleanRecipient, 14.5, fullLineMaxWidth);
      page.drawText(cleanRecipient, {
        x: leftX,
        y: yRecipient,
        size,
        font: fontRegular,
        color: BRAND_NAVY,
      });
    }

    if (cleanSender) {
      const size = fitFontSize(fontRegular, cleanSender, 14.5, fullLineMaxWidth);
      page.drawText(cleanSender, {
        x: leftX,
        y: ySender,
        size,
        font: fontRegular,
        color: BRAND_NAVY,
      });
    }

    if (cleanCode) {
      const size = fitFontSize(fontBold, cleanCode, 14, codeMaxWidth);
      page.drawText(cleanCode, {
        x: leftX,
        y: yBottomRow,
        size,
        font: fontBold,
        color: BRAND_NAVY,
      });
    }

    if (formattedDate) {
      const size = fitFontSize(fontRegular, formattedDate, 14, dateMaxWidth);
      page.drawText(formattedDate, {
        x: rightColX,
        y: yBottomRow,
        size,
        font: fontRegular,
        color: BRAND_NAVY,
      });
    }

    if (cleanCode) {
      const qrUrl = buildVoucherQrUrl(cleanCode);
      const qrPngBuffer = await QRCode.toBuffer(qrUrl, {
        type: 'png',
        width: 420,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#082A3E',
          light: '#FFFFFF',
        },
      });
      const qrImage = await outDoc.embedPng(qrPngBuffer);

      page.drawRectangle({
        x: 458.3,
        y: 9.6,
        width: 89.6,
        height: 89.5,
        color: PURE_WHITE,
      });

      page.drawImage(qrImage, {
        x: 458.83,
        y: 10.07,
        width: 88.55,
        height: 88.45,
      });
    }
  }

  const pdfUint8 = await outDoc.save();
  return Buffer.from(pdfUint8);
}

/**
 * Erstellt ein einzelnes einseitiges DIN-A4-Gutschein-PDF.
 */
async function generateVoucherPdf(options) {
  return generateMultiVoucherPdf([options]);
}

module.exports = {
  generateVoucherPdf,
  generateMultiVoucherPdf,
  buildVoucherQrUrl,
  loadAssets,
};
