// Abrechnungsliste (3.27.0, Manuel 30.11.): Massblätter, die in die Dropbox hochgeladen werden, kommen auf Wunsch (Häkchen im
// Upload-Fenster) mit Datum + Adresse in eine Google-Tabelle „Massblatt Abrechnung“ – ein Blatt je Monat („2026-11“), fürs Abrechnen
// am Monatsende. Nur für Manuel gedacht: die Funktion ist aus, bis man sie in ⚙ einschaltet.
//
// Ablauf: Der Eintrag wird zuerst am Gerät gemerkt (geht ohne Netz und ohne Google-Anmeldung). In die Tabelle geschrieben wird er,
// sobald eine gültige Google-Anmeldung da ist. Das Schreiben ist wiederholbar: jede Zeile trägt in der ausgeblendeten Spalte C die
// Projekt-ID – steht sie schon im Monatsblatt, wird die Zeile aktualisiert statt doppelt angelegt.
// Zugriff: Google-Berechtigung „drive.file“ – die App sieht nur Dateien, die sie selbst angelegt hat, nicht das übrige Google Drive.
import { db } from './db.js';
import { gcal } from './gcal.js';

const KEY = 'bill';
export const BILL_TITLE = 'Massblatt Abrechnung';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const KEEP = 600; // so viele Einträge merkt sich das Gerät (ältere erledigte fallen heraus; in der Tabelle bleiben sie)

const load = async () => { const s = await db.setting(KEY); return s && Array.isArray(s.items) ? s : { sheetId: '', items: [] }; };
const store = s => db.setting(KEY, s);
const pad = n => String(n).padStart(2, '0');
export const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const deDay = iso => { const [y, m, d] = String(iso).split('-'); return `${d}.${m}.${y}`; };
const tabRange = (tab, a1) => encodeURIComponent(`'${tab}'!${a1}`);

let busy = null;
export const bill = {
  async state() { return load(); },
  async items() { return (await load()).items; },
  async get(id) { return (await load()).items.find(x => x.id === id) || null; },
  async pending() { return (await load()).items.filter(x => !x.synced); },
  async url() { const s = await load(); return s.sheetId ? `https://docs.google.com/spreadsheets/d/${s.sheetId}/edit` : ''; },

  // Eintrag merken. Gibt es das Projekt schon: Datum bleibt (das erste Hochladen zählt), nur eine geänderte Adresse wird nachgezogen.
  async add({ id, addr, date }) {
    if (!id) return null;
    const s = await load(); addr = String(addr || '').trim();
    let it = s.items.find(x => x.id === id);
    if (it) { if (it.addr !== addr) { it.addr = addr; it.synced = false; } }
    else { it = { id, date: date || isoDay(), addr, t: Date.now(), synced: false }; s.items.push(it); }
    if (s.items.length > KEEP) { const drop = s.items.length - KEEP; let n = 0; s.items = s.items.filter(x => x.synced && n < drop ? (n++, false) : true); }
    await store(s); return it;
  },
  async remove(id) { const s = await load(); s.items = s.items.filter(x => x.id !== id); await store(s); },

  // Wartende Einträge in die Tabelle schreiben. Ergebnis: { ok: geschrieben, pending: noch offen, err, enableUrl, need }
  //  need = 'login' → keine gültige Google-Anmeldung mit Tabellen-Berechtigung
  //  enableUrl → Google Tabellen ist im Google-Projekt noch nicht eingeschaltet (Adresse zum Einschalten)
  sync() { if (!busy) busy = this._sync().finally(() => { busy = null; }); return busy; },
  async _sync() {
    let s = await load(); const todo = s.items.filter(x => !x.synced);
    if (!todo.length) return { ok: 0, pending: 0 };
    if (!navigator.onLine) return { ok: 0, pending: todo.length, err: 'kein Netz' };
    if (!gcal.canSheets) return { ok: 0, pending: todo.length, need: 'login' };
    let ok = 0;
    try {
      const months = [...new Set(todo.map(x => x.date.slice(0, 7)))].sort();
      let meta = await this._file(s, months[0]); s = await load();
      for (const m of months) {
        let tab = meta.sheets.find(x => x.title === m);
        if (!tab) { tab = await this._addTab(s.sheetId, m); meta.sheets.push(tab); }
        const got = await gcal.api('GET', `${SHEETS}/${s.sheetId}/values/${tabRange(m, 'C2:C')}`);
        const ids = (got.values || []).map(r => (r && r[0]) || '');
        for (const it of todo.filter(x => x.date.slice(0, 7) === m)) {
          const row = [deDay(it.date), it.addr, it.id], i = ids.indexOf(it.id);
          if (i >= 0) await gcal.api('PUT', `${SHEETS}/${s.sheetId}/values/${tabRange(m, `A${i + 2}:C${i + 2}`)}?valueInputOption=USER_ENTERED`, { values: [row] });
          else { await gcal.api('POST', `${SHEETS}/${s.sheetId}/values/${tabRange(m, 'A:C')}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, { values: [row] }); ids.push(it.id); }
          // gleich festhalten (frisch lesen: inzwischen kann ein weiterer Eintrag dazugekommen sein)
          const cur = await load(); const c = cur.items.find(x => x.id === it.id); if (c && c.addr === it.addr) { c.synced = Date.now(); await store(cur); } ok++;
        }
      }
    } catch (e) {
      const left = (await load()).items.filter(x => !x.synced).length;
      return { ok, pending: left, err: e.message, enableUrl: e.enableUrl || '', need: e.status === 401 ? 'login' : '' };
    }
    return { ok, pending: (await load()).items.filter(x => !x.synced).length };
  },

  // Tabelle holen: gemerkte ID prüfen → sonst unter den selbst angelegten Dateien suchen (z. B. vom anderen Gerät) → sonst neu anlegen
  async _file(s, firstTab) {
    if (s.sheetId) {
      try { const m = await gcal.api('GET', `${SHEETS}/${s.sheetId}?fields=sheets.properties(sheetId,title)`); return { sheets: (m.sheets || []).map(x => x.properties) }; }
      catch (e) { if (e.status !== 404 && e.status !== 403 || e.enableUrl) throw e; s.sheetId = ''; }
    }
    let id = '';
    try {
      const q = `name='${BILL_TITLE}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
      const r = await gcal.api('GET', `${DRIVE}?${new URLSearchParams({ q, fields: 'files(id)', orderBy: 'createdTime', pageSize: '1' })}`);
      if (r.files && r.files[0]) id = r.files[0].id;
    } catch (e) { if (e.status === 401) throw e; } // Google Drive nicht eingeschaltet → dann eben eine eigene Tabelle je Gerät
    let meta;
    if (id) { const m = await gcal.api('GET', `${SHEETS}/${id}?fields=sheets.properties(sheetId,title)`); meta = { sheets: (m.sheets || []).map(x => x.properties) }; }
    else {
      const m = await gcal.api('POST', SHEETS, { properties: { title: BILL_TITLE, locale: 'de_AT', timeZone: 'Europe/Vienna' }, sheets: [{ properties: { title: firstTab } }] });
      id = m.spreadsheetId; meta = { sheets: (m.sheets || []).map(x => x.properties) };
      await this._initTab(id, meta.sheets[0].sheetId);
    }
    const cur = await load(); cur.sheetId = id; await store(cur); s.sheetId = id;
    return meta;
  },
  async _addTab(id, title) {
    const r = await gcal.api('POST', `${SHEETS}/${id}:batchUpdate`, { requests: [{ addSheet: { properties: { title, index: 0 } } }] });
    const p = r.replies[0].addSheet.properties; await this._initTab(id, p.sheetId); return { sheetId: p.sheetId, title };
  },
  // Kopfzeile „Datum | Adresse | ID“ (fett, fixiert), Spaltenbreiten, Spalte C (ID) ausblenden
  async _initTab(id, gid) {
    const cell = t => ({ userEnteredValue: { stringValue: t }, userEnteredFormat: { textFormat: { bold: true } } });
    const col = (a, b, props, fields) => ({ updateDimensionProperties: { range: { sheetId: gid, dimension: 'COLUMNS', startIndex: a, endIndex: b }, properties: props, fields } });
    await gcal.api('POST', `${SHEETS}/${id}:batchUpdate`, { requests: [
      { updateCells: { rows: [{ values: [cell('Datum'), cell('Adresse'), cell('ID')] }], fields: 'userEnteredValue,userEnteredFormat.textFormat.bold', start: { sheetId: gid, rowIndex: 0, columnIndex: 0 } } },
      { updateSheetProperties: { properties: { sheetId: gid, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
      col(0, 1, { pixelSize: 110 }, 'pixelSize'), col(1, 2, { pixelSize: 460 }, 'pixelSize'), col(2, 3, { hiddenByUser: true }, 'hiddenByUser'),
    ] });
  },
};
