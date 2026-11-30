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

/**
 * Passt die Schriftgröße automatisch nach unten an, falls ein sehr langer Name
 * die verfügbare Linienbreite überschreiten würde.
 */
function fitFontSize(font, text, initialSize, maxWidth, minSize = 9) {
  let size = initialSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) {
    size -= 0.5;
  }
  return size;
}

/**
 * Erzeugt die Einlöse- & Prüf-URL für den individuellen QR-Code auf dem Gutschein.
 */
function buildVoucherQrUrl(voucherCode) {
  const baseUrl = (process.env.URL || 'https://hall-escape.de').replace(/\/$/, '');
  return `${baseUrl}/?gutschein=${encodeURIComponent(voucherCode)}#anfrage`;
}

/**
 * Erstellt ein druckfertiges DIN-A4-Gutschein-PDF auf Basis der Hall-Escape-Vorlage,
 * inklusive individuellem QR-Code unten rechts zum Abscannen & Einlösen.
 *
 * @param {Object} options
 * @param {string} options.voucherCode - z. B. "HE-7K4M-9P2X"
 * @param {string|Date} [options.issuedDate] - Datum oder bereits formatierter String "TT.MM.JJJJ"
 * @param {string} [options.recipientName] - Optionales Feld "FÜR"
 * @param {string} [options.senderName] - Optionales Feld "VON"
 * @returns {Promise<Buffer>} PDF als Buffer
 */
async function generateVoucherPdf({
  voucherCode,
  issuedDate = new Date(),
  recipientName = '',
  senderName = '',
}) {
  const { templateBytes, regularFontBytes, boldFontBytes } = loadAssets();

  // Neues DIN-A4-Zieldokument anlegen und Vorlagenseite verlustfrei einbetten & auf A4 skalieren
  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);
  outDoc.setTitle(`Hall Escape Gutschein ${voucherCode}`);
  outDoc.setAuthor('Hall Escape – Schwäbisch Hall');
  outDoc.setSubject('Gutschein für ein Stadträtsel-Abenteuer in Schwäbisch Hall');
  outDoc.setCreator('hall-escape.de');

  const srcDoc = await PDFDocument.load(templateBytes);
  const [embeddedTemplatePage] = await outDoc.embedPages([srcDoc.getPages()[0]]);

  const page = outDoc.addPage([A4_WIDTH, A4_HEIGHT]);
  page.drawPage(embeddedTemplatePage, {
    x: 0,
    y: 0,
    width: A4_WIDTH,
    height: A4_HEIGHT,
  });

  const fontRegular = await outDoc.embedFont(regularFontBytes, { subset: true });
  const fontBold = await outDoc.embedFont(boldFontBytes, { subset: true });

  const cleanRecipient = sanitizeTextField(recipientName, 45);
  const cleanSender = sanitizeTextField(senderName, 45);
  const cleanCode = sanitizeTextField(voucherCode, 24);
  const formattedDate =
    typeof issuedDate === 'string' && /^\d{2}\.\d{2}\.\d{4}$/.test(issuedDate)
      ? issuedDate
      : formatGermanDate(issuedDate);

  // Exakte Koordinaten auf der DIN-A4-Seite (passend zu den goldenen Linien der Vorlage)
  const leftX = 72.5; // bündig mit Label "FÜR", "VON", "GUTSCHEINNUMMER"
  const rightColX = 334.0; // bündig mit Label "AUSGESTELLT AM"
  const fullLineMaxWidth = 448; // Breite der durchgehenden Linien ("FÜR" & "VON")
  const codeMaxWidth = 230; // Breite der linken Linie ("GUTSCHEINNUMMER")
  const dateMaxWidth = 185; // Breite der rechten Linie ("AUSGESTELLT AM")

  // Y-Positionen (in PDF-Punkten von unten gemessen, jeweils ca. 5 pt über der goldenen Linie)
  const yRecipient = 272.5;
  const ySender = 216.0;
  const yBottomRow = 154.5;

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

  // Individuellen QR-Code erzeugen und passgenau über das QR-Feld unten rechts setzen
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

    // Exakte Position von "Group 14" (hall_escape_gutschein_qr.png) aus der PPTX-Vorlage, umgerechnet auf DIN A4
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

  const pdfUint8 = await outDoc.save();
  return Buffer.from(pdfUint8);
}

module.exports = {
  generateVoucherPdf,
  buildVoucherQrUrl,
  loadAssets,
};
