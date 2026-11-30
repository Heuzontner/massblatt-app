/**
 * Massblatt-App → Abrechnungsliste
 * Dieses Skript gehört in die Google-Tabelle „Massblatt Abrechnung“ (Menü Erweiterungen → Apps Script).
 * Die Massblatt-App schickt bei jedem Dropbox-Upload Datum + Adresse hierher; das Skript trägt sie ein:
 * ein Blatt je Monat (z. B. „2026-11“), eine Zeile je Massblatt. Dieselbe Wohnung kommt nie doppelt
 * (Spalte C trägt eine ausgeblendete Kennung).
 *
 * Das Skript darf nur diese eine Tabelle bearbeiten:
 * @OnlyCurrentDoc
 */
var KOPF = ['Datum', 'Adresse', 'ID'];

// Aufruf im Browser / „Verbindung prüfen“ in der App
function doGet() {
  return antwort_({ ok: true, app: 'massblatt-abrechnung', url: SpreadsheetApp.getActiveSpreadsheet().getUrl() });
}

// Die App schickt: { rows: [ { id, date: 'JJJJ-MM-TT', addr } ] }
function doPost(e) {
  var sperre = LockService.getScriptLock();
  try {
    sperre.waitLock(25000);
    var daten = JSON.parse(e.postData.contents), rows = daten.rows || [], fertig = [];
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i], m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r.date || ''));
      if (!m || !r.id) continue;
      var blatt = blatt_(ss, m[1] + '-' + m[2]);
      var datum = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12); // mittags: kein Tagessprung durch Zeitzonen
      var letzte = blatt.getLastRow(), zeile = 0;
      if (letzte > 1) {
        var ids = blatt.getRange(2, 3, letzte - 1, 1).getValues();
        for (var k = 0; k < ids.length; k++) if (String(ids[k][0]) === String(r.id)) { zeile = k + 2; break; }
      }
      if (!zeile) zeile = letzte + 1; // neu: unten anhängen – sonst die vorhandene Zeile überschreiben
      blatt.getRange(zeile, 1, 1, 3).setValues([[datum, String(r.addr || '').slice(0, 300), String(r.id)]]);
      blatt.getRange(zeile, 1).setNumberFormat('dd.mm.yyyy');
      fertig.push(String(r.id));
    }
    return antwort_({ ok: true, done: fertig, url: ss.getUrl() });
  } catch (err) {
    return antwort_({ ok: false, error: String((err && err.message) || err) });
  } finally {
    try { sperre.releaseLock(); } catch (x) { }
  }
}

// Monatsblatt holen oder neu anlegen (neuester Monat vorne): Kopfzeile fett und fixiert, Spalte C ausgeblendet
function blatt_(ss, name) {
  var blatt = ss.getSheetByName(name);
  if (blatt) return blatt;
  blatt = ss.insertSheet(name, 0);
  blatt.getRange(1, 1, 1, 3).setValues([KOPF]).setFontWeight('bold');
  blatt.setFrozenRows(1);
  blatt.setColumnWidth(1, 110);
  blatt.setColumnWidth(2, 460);
  blatt.hideColumns(3);
  // das leere Start-Blatt („Tabellenblatt1“) wegräumen
  var alle = ss.getSheets();
  for (var i = 0; i < alle.length; i++) {
    var s = alle[i];
    if (alle.length > 1 && s.getName() !== name && !/^\d{4}-\d{2}$/.test(s.getName()) && s.getLastRow() === 0) { ss.deleteSheet(s); break; }
  }
  return blatt;
}

function antwort_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
