/**
 * Hall Escape – Schnelleintrag für WhatsApp / Get Your Guide / Telefon.
 *
 * Einrichtung (einmalig):
 *  1. Google Tabelle öffnen -> Erweiterungen -> Apps Script
 *  2. Inhalt dieser Datei einfügen, speichern, Tabelle neu laden.
 *  3. Neues Menü "Hall Escape" -> "Neue Anfrage eintragen" (beim ersten Mal Berechtigung bestätigen).
 *
 * Schreibt eine Zeile in den Tab "Buchungen-und-Anfragen" (Spalten A–H).
 */
var TAB = 'Buchungen-und-Anfragen';

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Hall Escape')
    .addItem('Neue Anfrage eintragen', 'showQuickEntry')
    .addToUi();
}

function showQuickEntry() {
  var html = HtmlService.createHtmlOutput(
    '<style>body{font:14px Arial;margin:12px}label{display:block;margin-top:10px;font-weight:bold;font-size:12px}' +
      'input,select,textarea{width:100%;box-sizing:border-box;padding:6px;margin-top:3px}' +
      'button{margin-top:14px;padding:8px 14px;font-weight:bold}.m{color:#0a7d2c;margin-top:10px}</style>' +
      '<label>Herkunft</label><select id="o"><option>WhatsApp</option><option>Get Your Guide</option>' +
      '<option>Telefon</option><option>Bekannte</option><option>Sonstiges</option></select>' +
      '<label>Name</label><input id="n" autofocus>' +
      '<label>Status</label><select id="s"><option>Offen</option><option>Reserviert</option><option>Geplant</option>' +
      '<option>Abgeschlossen</option><option>Gutschein gekauft</option></select>' +
      '<label>Termin / Anmerkung (z. B. "für 20.12.26 12 Uhr, 4 Personen")</label><textarea id="a" rows="3"></textarea>' +
      '<label>Telefon (optional)</label><input id="t"><label>E-Mail (optional)</label><input id="e">' +
      '<button onclick="go()">Eintragen</button><div id="m" class="m"></div>' +
      '<script>function go(){var v=function(i){return document.getElementById(i).value};' +
      'google.script.run.withSuccessHandler(function(){document.getElementById("m").textContent="Eingetragen \u2713";' +
      '["n","a","t","e"].forEach(function(i){document.getElementById(i).value=""});document.getElementById("n").focus()})' +
      '.addEntry({origin:v("o"),name:v("n"),status:v("s"),note:v("a"),phone:v("t"),email:v("e")})}</script>'
  )
    .setWidth(360)
    .setHeight(560);
  SpreadsheetApp.getUi().showModalDialog(html, 'Neue Anfrage');
}

function addEntry(d) {
  var sheet = SpreadsheetApp.getActive().getSheetByName(TAB);
  var today = Utilities.formatDate(new Date(), 'Europe/Berlin', 'dd.MM.yyyy');
  function safe(x) {
    x = String(x || '').trim();
    return /^[=+\-@]/.test(x) ? "'" + x : x;
  }
  sheet.appendRow([today, safe(d.name), d.origin, d.status, safe(d.note), safe(d.email), safe(d.phone), '']);
}
