const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { loadAssets } = require('./voucher-pdf');
const { sanitizeTextField, formatGermanDate, formatEuroCents } = require('./voucher-code');

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

const COLOR_DARK = rgb(0.059, 0.090, 0.165); // slate-900
const COLOR_MUTED = rgb(0.392, 0.455, 0.545); // slate-500
const COLOR_AMBER = rgb(0.847, 0.537, 0.086); // amber-600
const COLOR_BORDER = rgb(0.886, 0.910, 0.941); // slate-200
const COLOR_BG_BOX = rgb(0.973, 0.980, 0.988); // slate-50
const COLOR_ROSE = rgb(0.745, 0.071, 0.235); // rose-700

function fitTextSize(font, text, initialSize, maxWidth, minSize = 6.5) {
  let size = initialSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) {
    size -= 0.25;
  }
  return size;
}

/**
 * Erstellt einen einseitigen DIN-A4-Kaufbeleg / Rechnung als PDF für 1 bis 5 Gutscheine.
 */
async function generateInvoicePdf({
  receiptNumber,
  voucherCode = '',
  voucherCodes = [],
  quantity = 1,
  unitPriceCents = 6000,
  issuedDate = new Date(),
  expiryDate = '',
  buyerName = '',
  buyerEmail = '',
  buyerAddressLines = [],
  amountCents,
  refundedAmountCents = 0,
  refundedVoucherCodes = [],
  paymentMethodLabel = 'Online-Zahlung',
}) {
  const { regularFontBytes, boldFontBytes } = loadAssets();

  const codesList =
    Array.isArray(voucherCodes) && voucherCodes.length > 0
      ? voucherCodes.map((c) => sanitizeTextField(c, 24)).filter(Boolean)
      : [sanitizeTextField(voucherCode, 24)].filter(Boolean);

  const refundedCodesSet = new Set(
    (Array.isArray(refundedVoucherCodes) ? refundedVoucherCodes : [])
      .map((c) => sanitizeTextField(c, 24))
      .filter(Boolean)
  );
  const activeCodesList = codesList.filter((c) => !refundedCodesSet.has(c));
  const cancelledCodesList = Array.from(refundedCodesSet);

  const qty = Math.max(1, Number(quantity) || codesList.length || 1);
  const totalCents = amountCents !== undefined ? Number(amountCents) : qty * Number(unitPriceCents);
  const singleCents = qty > 0 ? Math.round(totalCents / qty) : Number(unitPriceCents);
  const cleanRefundCents = Math.max(0, Math.min(totalCents, Math.round(Number(refundedAmountCents) || 0)));
  const hasPartialRefund = cleanRefundCents > 0 || cancelledCodesList.length > 0;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(`Kaufbeleg ${receiptNumber} – Hall Escape`);
  doc.setAuthor('Hall Escape – Franz Bühler');

  const page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
  const fontRegular = await doc.embedFont(regularFontBytes, { subset: true });
  const fontBold = await doc.embedFont(boldFontBytes, { subset: true });

  const dateStr =
    typeof issuedDate === 'string' && /^\d{2}\.\d{2}\.\d{4}$/.test(issuedDate)
      ? issuedDate
      : formatGermanDate(issuedDate);

  const taxMode = (process.env.TAX_MODE || 'kleinunternehmer').toLowerCase();
  const taxNumber = (process.env.TAX_NUMBER || '').trim();

  const marginX = 55;
  const contentWidth = A4_WIDTH - marginX * 2;
  let y = A4_HEIGHT - 60;

  page.drawText('HALL ESCAPE', {
    x: marginX,
    y,
    size: 20,
    font: fontBold,
    color: COLOR_DARK,
  });
  page.drawText('Das Stadträtsel-Abenteuer in Schwäbisch Hall', {
    x: marginX,
    y: y - 16,
    size: 9.5,
    font: fontRegular,
    color: COLOR_AMBER,
  });

  page.drawRectangle({
    x: marginX,
    y: y - 30,
    width: contentWidth,
    height: 2,
    color: COLOR_AMBER,
  });

  y -= 62;

  page.drawText('Franz Bühler · Hall Escape · Friedrichstraße 19 · 74523 Schwäbisch Hall', {
    x: marginX,
    y,
    size: 7.5,
    font: fontRegular,
    color: COLOR_MUTED,
  });

  const metaX = 355;
  const metaMaxWidth = A4_WIDTH - marginX - metaX;
  const addrMaxWidth = metaX - marginX - 14;

  page.drawText('Beleg- / Rechnungs-Nr.:', { x: metaX, y, size: 8.5, font: fontRegular, color: COLOR_MUTED });
  const cleanReceipt = sanitizeTextField(receiptNumber, 32);
  page.drawText(cleanReceipt, {
    x: metaX,
    y: y - 13,
    size: fitTextSize(fontBold, cleanReceipt, 10, metaMaxWidth, 7.5),
    font: fontBold,
    color: COLOR_DARK,
  });

  page.drawText('Ausstellungs- / Leistungsdatum:', { x: metaX, y: y - 34, size: 8.5, font: fontRegular, color: COLOR_MUTED });
  page.drawText(dateStr, { x: metaX, y: y - 47, size: 10, font: fontRegular, color: COLOR_DARK });

  page.drawText('Zahlungsstatus:', { x: metaX, y: y - 68, size: 8.5, font: fontRegular, color: COLOR_MUTED });
  page.drawText(`Bezahlt am ${dateStr}`, { x: metaX, y: y - 81, size: 10, font: fontBold, color: COLOR_DARK });

  let addrY = y - 18;
  page.drawText('Käufer / Rechnungsempfänger:', {
    x: marginX,
    y: addrY,
    size: 8.5,
    font: fontBold,
    color: COLOR_MUTED,
  });
  addrY -= 15;

  const cleanBuyerName = sanitizeTextField(buyerName, 60) || 'Privatkunde';
  page.drawText(cleanBuyerName, {
    x: marginX,
    y: addrY,
    size: fitTextSize(fontBold, cleanBuyerName, 10.5, addrMaxWidth, 7.5),
    font: fontBold,
    color: COLOR_DARK,
  });
  addrY -= 14;

  for (const line of buyerAddressLines.slice(0, 4)) {
    const cleanLine = sanitizeTextField(line, 65);
    if (cleanLine) {
      page.drawText(cleanLine, {
        x: marginX,
        y: addrY,
        size: fitTextSize(fontRegular, cleanLine, 9.5, addrMaxWidth, 7),
        font: fontRegular,
        color: COLOR_DARK,
      });
      addrY -= 13;
    }
  }

  if (buyerEmail) {
    const cleanMail = sanitizeTextField(buyerEmail, 65);
    page.drawText(cleanMail, {
      x: marginX,
      y: addrY,
      size: fitTextSize(fontRegular, cleanMail, 9, addrMaxWidth, 7),
      font: fontRegular,
      color: COLOR_MUTED,
    });
  }

  y -= 130;

  page.drawText('Rechnung / Kaufbeleg', {
    x: marginX,
    y,
    size: 16,
    font: fontBold,
    color: COLOR_DARK,
  });

  y -= 28;

  // Tabellenkopf
  page.drawRectangle({
    x: marginX,
    y: y - 6,
    width: contentWidth,
    height: 24,
    color: COLOR_BG_BOX,
  });

  page.drawText('Pos.', { x: marginX + 10, y: y + 2, size: 9, font: fontBold, color: COLOR_DARK });
  page.drawText('Beschreibung', { x: marginX + 42, y: y + 2, size: 9, font: fontBold, color: COLOR_DARK });
  page.drawText('Menge', { x: marginX + 285, y: y + 2, size: 9, font: fontBold, color: COLOR_DARK });
  page.drawText('Einzelpreis', { x: marginX + 340, y: y + 2, size: 9, font: fontBold, color: COLOR_DARK });
  page.drawText('Gesamt', { x: marginX + 418, y: y + 2, size: 9, font: fontBold, color: COLOR_DARK });

  y -= 28;

  const grossFormatted = formatEuroCents(totalCents);
  const singleFormatted = formatEuroCents(singleCents);

  page.drawText('1', { x: marginX + 10, y, size: 9.5, font: fontRegular, color: COLOR_DARK });
  page.drawText('Gutschein: Hall Escape – Stadträtsel-Tour', {
    x: marginX + 42,
    y,
    size: 9.5,
    font: fontBold,
    color: COLOR_DARK,
  });
  page.drawText(`${qty} Stk.`, { x: marginX + 285, y, size: 9.5, font: fontRegular, color: COLOR_DARK });
  page.drawText(singleFormatted, { x: marginX + 340, y, size: 9.5, font: fontRegular, color: COLOR_DARK });
  page.drawText(grossFormatted, { x: marginX + 418, y, size: 9.5, font: fontBold, color: COLOR_DARK });

  y -= 15;
  page.drawText('Je Gutschein gültig für 1 Team (2–5 Personen) in Schwäbisch Hall', {
    x: marginX + 42,
    y,
    size: 8.5,
    font: fontRegular,
    color: COLOR_MUTED,
  });

  // Gutscheinnummer(n) übersichtlich auflisten (bis zu 3 pro Zeile)
  const displayCodes = hasPartialRefund ? activeCodesList : codesList;
  if (displayCodes.length > 0) {
    const label = hasPartialRefund
      ? displayCodes.length === 1
        ? 'Gültige Gutscheinnummer:'
        : 'Gültige Gutscheinnummern:'
      : displayCodes.length === 1
      ? 'Gutscheinnummer:'
      : 'Gutscheinnummern:';
    const chunks = [];
    for (let i = 0; i < displayCodes.length; i += 3) {
      chunks.push(displayCodes.slice(i, i + 3).join(', '));
    }
    y -= 14;
    page.drawText(`${label} ${chunks[0]}`, {
      x: marginX + 42,
      y,
      size: 8.5,
      font: fontBold,
      color: COLOR_DARK,
    });
    for (let c = 1; c < chunks.length; c++) {
      y -= 12;
      page.drawText(chunks[c], {
        x: marginX + 42,
        y,
        size: 8.5,
        font: fontBold,
        color: COLOR_DARK,
      });
    }
  }

  if (cancelledCodesList.length > 0) {
    y -= 13;
    const cancelText = `Storniert / Erstattet: ${cancelledCodesList.join(', ')}`;
    page.drawText(cancelText, {
      x: marginX + 42,
      y,
      size: fitTextSize(fontRegular, cancelText, 8.5, contentWidth - 42, 7),
      font: fontRegular,
      color: COLOR_ROSE,
    });
  }

  if (expiryDate) {
    y -= 14;
    page.drawText(`Gültig bis: ${sanitizeTextField(expiryDate, 20)} · Digitale Zustellung per PDF / E-Mail`, {
      x: marginX + 42,
      y,
      size: 8.5,
      font: fontRegular,
      color: COLOR_MUTED,
    });
  }

  y -= 16;
  page.drawRectangle({
    x: marginX,
    y,
    width: contentWidth,
    height: 1,
    color: COLOR_BORDER,
  });

  y -= 22;

  if (taxMode === 'ust_19') {
    const netCents = Math.round(totalCents / 1.19);
    const vatCents = totalCents - netCents;

    page.drawText('Nettobetrag:', { x: marginX + 290, y, size: 9.5, font: fontRegular, color: COLOR_MUTED });
    page.drawText(formatEuroCents(netCents), { x: marginX + 418, y, size: 9.5, font: fontRegular, color: COLOR_DARK });
    y -= 16;

    page.drawText('zzgl. 19 % Umsatzsteuer:', { x: marginX + 290, y, size: 9.5, font: fontRegular, color: COLOR_MUTED });
    page.drawText(formatEuroCents(vatCents), { x: marginX + 418, y, size: 9.5, font: fontRegular, color: COLOR_DARK });
    y -= 20;

    page.drawText('Gesamtbetrag (Brutto):', { x: marginX + 290, y, size: 11, font: fontBold, color: COLOR_DARK });
    page.drawText(grossFormatted, { x: marginX + 418, y, size: 11, font: fontBold, color: COLOR_DARK });
    y -= 20;

    page.drawText(
      'Ausstellungsdatum entspricht dem Leistungsdatum (Ausgabe Einzweck-Gutschein gem. § 3 Abs. 14 UStG).',
      {
        x: marginX,
        y,
        size: 8.5,
        font: fontRegular,
        color: COLOR_MUTED,
      }
    );
  } else {
    page.drawText('Gesamtbetrag:', { x: marginX + 290, y, size: 11, font: fontBold, color: COLOR_DARK });
    page.drawText(grossFormatted, { x: marginX + 418, y, size: 11, font: fontBold, color: COLOR_DARK });
    y -= 22;

    page.drawText('Gemäß § 19 UStG wird keine Umsatzsteuer berechnet (Kleinunternehmerregelung).', {
      x: marginX,
      y,
      size: 9,
      font: fontRegular,
      color: COLOR_MUTED,
    });
  }

  if (cleanRefundCents > 0) {
    const remainingCents = Math.max(0, totalCents - cleanRefundCents);
    y -= 20;
    page.drawText('Abzgl. Teilerstattung / Storno:', {
      x: marginX + 250,
      y,
      size: 9.5,
      font: fontRegular,
      color: COLOR_ROSE,
    });
    page.drawText(`-${formatEuroCents(cleanRefundCents)}`, {
      x: marginX + 418,
      y,
      size: 9.5,
      font: fontRegular,
      color: COLOR_ROSE,
    });
    y -= 17;
    page.drawText('Verbleibender Gesamtbetrag:', {
      x: marginX + 250,
      y,
      size: 10.5,
      font: fontBold,
      color: COLOR_DARK,
    });
    page.drawText(formatEuroCents(remainingCents), {
      x: marginX + 418,
      y,
      size: 10.5,
      font: fontBold,
      color: COLOR_DARK,
    });
  }

  y -= 32;

  page.drawRectangle({
    x: marginX,
    y: y - 34,
    width: contentWidth,
    height: 48,
    color: COLOR_BG_BOX,
  });

  const paidNote =
    cleanRefundCents > 0
      ? `Ursprungsbetrag ${grossFormatted} per ${paymentMethodLabel} bezahlt · Teilerstattung: ${formatEuroCents(cleanRefundCents)} (verbleibend: ${formatEuroCents(Math.max(0, totalCents - cleanRefundCents))}).`
      : `Der Gesamtbetrag von ${grossFormatted} wurde vollständig per ${paymentMethodLabel} bezahlt.`;
  const paidNoteSize = fitTextSize(fontBold, paidNote, 8.5, contentWidth - 28, 7);
  page.drawText(paidNote, {
    x: marginX + 14,
    y: y - 6,
    size: paidNoteSize,
    font: fontBold,
    color: COLOR_DARK,
  });
  page.drawText('Vielen Dank für deinen Kauf und viel Freude beim Verschenken & Rätseln in Schwäbisch Hall!', {
    x: marginX + 14,
    y: y - 22,
    size: 8.5,
    font: fontRegular,
    color: COLOR_MUTED,
  });

  const footerY = 62;
  page.drawRectangle({
    x: marginX,
    y: footerY + 22,
    width: contentWidth,
    height: 1,
    color: COLOR_BORDER,
  });

  const footerLine1 = 'Hall Escape · Inhaber: Franz Bühler · Friedrichstraße 19 · 74523 Schwäbisch Hall';
  const cleanTaxNumber = sanitizeTextField(taxNumber, 35);
  const footerLine2 = `E-Mail: info@hall-escape.de · Tel. / WhatsApp: +49 15565 956297 · Web: https://hall-escape.de${
    cleanTaxNumber ? ` · St.-Nr./USt-IdNr.: ${cleanTaxNumber}` : ''
  }`;

  page.drawText(footerLine1, {
    x: marginX,
    y: footerY + 6,
    size: fitTextSize(fontRegular, footerLine1, 8, contentWidth, 6.5),
    font: fontRegular,
    color: COLOR_MUTED,
  });
  page.drawText(footerLine2, {
    x: marginX,
    y: footerY - 7,
    size: fitTextSize(fontRegular, footerLine2, 8, contentWidth, 6.5),
    font: fontRegular,
    color: COLOR_MUTED,
  });

  const pdfUint8 = await doc.save();
  return Buffer.from(pdfUint8);
}

module.exports = {
  generateInvoicePdf,
};
