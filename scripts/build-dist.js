const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

// Explizite Whitelist aller öffentlich auslieferbaren Einzeldateien im Projekt-Root
const PUBLIC_FILES = [
  'index.html',
  'gutschein.html',
  'gutschein-erfolg.html',
  'check.html',
  'impressum.html',
  'datenschutz.html',
  'agb.html',
  'danke.html',
  '404.html',
  'robots.txt',
  'sitemap.xml',
];

// Dateien, in denen Preis- und Steuerangaben zur Build-Zeit synchronisiert werden
const CONFIG_SYNCED_FILES = new Set(['index.html', 'gutschein.html', 'agb.html']);

// Explizite Whitelist öffentlicher statischer Asset-Ordner
const PUBLIC_DIRS = ['assets'];

function injectVoucherConfigIntoHtml(htmlContent) {
  const rawPrice = parseInt(process.env.VOUCHER_PRICE_CENTS || '6000', 10);
  const priceCents = !Number.isNaN(rawPrice) && rawPrice >= 100 ? rawPrice : 6000;
  const taxMode =
    String(process.env.TAX_MODE || 'kleinunternehmer').trim().toLowerCase() === 'ust_19'
      ? 'ust_19'
      : 'kleinunternehmer';

  const isWholeEuro = priceCents % 100 === 0;
  const shortEuro = isWholeEuro
    ? `${priceCents / 100} €`
    : `${(priceCents / 100).toFixed(2).replace('.', ',')} €`;
  const formatFullEuro = (qty = 1) =>
    `${((priceCents * qty) / 100).toFixed(2).replace('.', ',')} €`;
  const schemaPrice = (priceCents / 100).toFixed(2);
  const priceValidUntilYear = Math.max(2027, new Date().getFullYear() + 1);
  const perPersonMin = Math.round(priceCents / 100 / 5);
  const perPersonMax = Math.round(priceCents / 100 / 4);

  const shortTaxNote =
    taxMode === 'ust_19'
      ? 'Endpreis inkl. 19 % MwSt.'
      : 'Endpreis gem. § 19 UStG (umsatzsteuerfrei)';

  const shopSummaryTaxNote =
    taxMode === 'ust_19'
      ? 'Endpreis inkl. 19 % gesetzlicher MwSt.'
      : 'Endpreis gemäß § 19 UStG (keine Ausweisung von Umsatzsteuer).';

  const agbTaxClause =
    taxMode === 'ust_19'
      ? '(1) Alle angegebenen Preise sind Endpreise in Euro inklusive der gesetzlichen Umsatzsteuer (19 % MwSt.).'
      : '(1) Alle angegebenen Preise sind Endpreise in Euro. Gemäß § 19 UStG (Kleinunternehmerregelung) wird keine Umsatzsteuer erhoben und nicht ausgewiesen.';

  return htmlContent
    .replace(/data-unit-price-cents="[^"]*"/, `data-unit-price-cents="${priceCents}"`)
    .replace(/data-tax-mode="[^"]*"/, `data-tax-mode="${taxMode}"`)
    .replace(/\(60 € pro Team\)/g, `(${shortEuro} pro Team)`)
    .replace(/60 € Festpreis/g, `${shortEuro} Festpreis`)
    .replace(/"priceRange":\s*"60 €"/g, `"priceRange": "${shortEuro}"`)
    .replace(/"price":\s*"60\.00"/g, `"price": "${schemaPrice}"`)
    .replace(
      /"priceValidUntil":\s*"\d{4}-12-31"/g,
      `"priceValidUntil": "${priceValidUntilYear}-12-31"`
    )
    .replace(
      />([1-5]) (Gutschein(?:e)?) \(\d+,\d{2} €\)</g,
      (_, q, word) => `>${q} ${word} (${formatFullEuro(Number(q))})<`
    )
    .replace(/>60,00 €<\/span>/g, `>${formatFullEuro(1)}</span>`)
    .replace(
      /Endpreis gemäß § 19 UStG \(keine Ausweisung von Umsatzsteuer\)\./g,
      shopSummaryTaxNote
    )
    .replace(
      />60 € <span class="text-xs font-normal text-slate-300">pro Gruppe<\/span>/g,
      `>${shortEuro} <span class="text-xs font-normal text-slate-300">pro Gruppe</span>`
    )
    .replace(/>60 €<\/span>/g, `>${shortEuro}</span>`)
    .replace(
      /12 bis 15 € pro Person bei vier bis fünf Spielern/g,
      `${perPersonMin} bis ${perPersonMax} € pro Person bei vier bis fünf Spielern`
    )
    .replace(/Endpreis gem\. § 19 UStG \(umsatzsteuerfrei\)/g, shortTaxNote)
    .replace(
      /\(1\) Alle angegebenen Preise sind Endpreise in Euro\. Gemäß § 19 UStG \(Kleinunternehmerregelung\) wird keine Umsatzsteuer erhoben und nicht ausgewiesen\./g,
      agbTaxClause
    );
}

function buildDist() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  for (const file of PUBLIC_FILES) {
    const src = path.join(ROOT_DIR, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Öffentliche Pflichtdatei fehlt beim Build: ${file}`);
    }
    const dest = path.join(DIST_DIR, file);
    if (CONFIG_SYNCED_FILES.has(file)) {
      const syncedHtml = injectVoucherConfigIntoHtml(fs.readFileSync(src, 'utf8'));
      fs.writeFileSync(dest, syncedHtml, 'utf8');
    } else {
      fs.copyFileSync(src, dest);
    }
  }

  for (const dir of PUBLIC_DIRS) {
    const srcDir = path.join(ROOT_DIR, dir);
    if (!fs.existsSync(srcDir)) {
      throw new Error(`Öffentliches Asset-Verzeichnis fehlt beim Build: ${dir}`);
    }
    fs.cpSync(srcDir, path.join(DIST_DIR, dir), { recursive: true });
  }

  console.log(`[build-dist] ${PUBLIC_FILES.length} Dateien + ${PUBLIC_DIRS.join(', ')} sauber nach dist/ kopiert.`);
}

if (require.main === module) {
  buildDist();
}

module.exports = { buildDist, injectVoucherConfigIntoHtml };
