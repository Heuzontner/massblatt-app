// Abrechnungsliste (3.27.0 / 3.28.0, Manuel 30.11.): Massblätter, die in die Dropbox hochgeladen werden, kommen auf Wunsch (Häkchen im
// Upload-Fenster) mit Datum + Adresse in die Google-Tabelle „Massblatt Abrechnung“ – ein Blatt je Monat („2026-11“), fürs Abrechnen
// am Monatsende. Nur für Manuel gedacht: die Funktion ist aus, bis man sie in ⚙ einschaltet.
//
// 3.28.0 – „ohne API“: Die erste Fassung schrieb über die Google-Anmeldung (Sheets-API). Die hält im Browser nur eine Stunde, Manuel hätte
// sich laufend neu anmelden müssen („ich muss mich also alle Stunden einloggen?“). Jetzt schreibt die App über eine feste Adresse:
// In der Tabelle liegt ein kleines Skript (abrechnung-skript.js, als Web-App bereitgestellt), die App schickt ihm die Zeilen.
// Keine Anmeldung, kein Ablaufen – auch nachträgliche Uploads nach einem Funkloch gehen von selbst durch.
//
// Ablauf: Der Eintrag wird zuerst am Gerät gemerkt (geht ohne Netz). Geschickt wird, sobald Netz da ist. Das Schicken ist wiederholbar:
// jede Zeile trägt die Projekt-ID; steht sie schon im Monatsblatt, überschreibt das Skript die Zeile statt eine zweite anzulegen.
import { db } from './db.js';

const KEY = 'bill';
export const BILL_TITLE = 'Massblatt Abrechnung';
const KEEP = 600; // so viele Einträge merkt sich das Gerät (ältere erledigte fallen heraus; in der Tabelle bleiben sie)
const HOOK = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/;

const load = async () => { const s = await db.setting(KEY); return s && Array.isArray(s.items) ? s : { hook: '', sheetUrl: '', items: [] }; };
const store = s => db.setting(KEY, s);
// Alle Änderungen am gemerkten Stand laufen nacheinander durch diese eine Schlange (lesen → ändern → speichern am Stück).
// Sonst kann ein Eintrag verloren gehen, wenn z. B. gerade ein Nachtragen fertig wird, während ein neuer Upload seinen Eintrag merkt:
// beide lesen den alten Stand, der spätere Speichervorgang überschreibt den früheren. Im Test einmal so passiert (Eintrag fehlte in der Tabelle).
let chain = Promise.resolve();
function mutate(fn) {
  const run = chain.then(async () => { const s = await load(); const r = await fn(s); await store(s); return r; });
  chain = run.catch(() => { }); return run;
}
const pad = n => String(n).padStart(2, '0');
export const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const deDay = iso => { const [y, m, d] = String(iso).split('-'); return `${d}.${m}.${y}`; };

// Aufruf der Tabellen-Adresse. Bewusst ohne eigene Kopfzeilen (Text als Inhalt): so fragt der Browser nicht vorab nach (das kann das
// Skript nicht beantworten). Fehler tragen .unreachable (kein Netz / kein Zugriff) oder .bad (Adresse antwortet, aber nicht das Skript).
async function call(url, body) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 30000);
  let res;
  try { res = await fetch(url, body ? { method: 'POST', body: JSON.stringify(body), redirect: 'follow', signal: ac.signal } : { redirect: 'follow', signal: ac.signal }); }
  catch (e) { const er = new Error('Tabelle nicht erreichbar'); er.unreachable = true; throw er; }
  finally { clearTimeout(timer); }
  let j = null; try { j = JSON.parse(await res.text()); } catch (e) { }
  if (!j || typeof j.ok !== 'boolean') { const er = new Error(res.status === 404 ? 'Unter dieser Adresse gibt es nichts (404)' : 'Die Adresse antwortet nicht wie die Abrechnungs-Tabelle'); er.bad = true; throw er; }
  return j;
}

let busy = null;
export const bill = {
  async state() { return load(); },
  async items() { return (await load()).items; },
  async get(id) { return (await load()).items.find(x => x.id === id) || null; },
  async pending() { return (await load()).items.filter(x => !x.synced); },
  async hook() { return (await load()).hook || ''; },
  async url() { return (await load()).sheetUrl || ''; },
  validHook(u) { return HOOK.test(String(u || '').trim()); },
  // Adresse der Tabelle merken ('' = entfernen). Liefert false, wenn sie nicht nach einer Web-App-Adresse aussieht.
  async setHook(u) {
    u = String(u || '').trim(); if (u && !HOOK.test(u)) return false;
    await mutate(s => { if (s.hook !== u) { s.hook = u; s.sheetUrl = ''; } }); return true;
  },
  // Verbindung prüfen: antwortet unter der Adresse das Skript? Merkt sich dabei den Link zur Tabelle.
  async check() {
    const s = await load(); if (!s.hook) return { ok: false, need: 'hook' };
    try { const j = await call(s.hook); if (j.url) await mutate(c => { if (c.hook === s.hook) c.sheetUrl = j.url; }); return { ok: !!j.ok, url: j.url || '', err: j.ok ? '' : (j.error || 'Fehler im Skript') }; }
    catch (e) { return { ok: false, err: e.message, unreachable: !!e.unreachable, bad: !!e.bad }; }
  },

  // Eintrag merken. Gibt es das Projekt schon: Datum bleibt (das erste Hochladen zählt), nur eine geänderte Adresse wird nachgezogen.
  async add({ id, addr, date }) {
    if (!id) return null;
    addr = String(addr || '').trim();
    return mutate(s => {
      let it = s.items.find(x => x.id === id);
      if (it) { if (it.addr !== addr) { it.addr = addr; it.synced = false; } }
      else { it = { id, date: date || isoDay(), addr, t: Date.now(), synced: false }; s.items.push(it); }
      if (s.items.length > KEEP) { const drop = s.items.length - KEEP; let n = 0; s.items = s.items.filter(x => x.synced && n < drop ? (n++, false) : true); }
      return it;
    });
  },
  async remove(id) { await mutate(s => { s.items = s.items.filter(x => x.id !== id); }); },

  // Wartende Einträge an die Tabelle schicken. Ergebnis: { ok: eingetragen, pending: noch offen, err, need, unreachable, bad }
  //  need = 'hook' → die Adresse der Tabelle fehlt noch (⚙ Cloud)
  // Läuft schon ein Nachtragen, wird danach noch einmal nachgesehen – ein Eintrag, der währenddessen dazukam, bleibt so nicht liegen.
  sync() {
    if (busy) return busy.then(() => this.sync());
    busy = this._sync().finally(() => { busy = null; }); return busy;
  },
  async _sync() {
    await chain; // laufende Änderungen zuerst fertig werden lassen
    const s = await load(), todo = s.items.filter(x => !x.synced);
    if (!todo.length) return { ok: 0, pending: 0 };
    if (!s.hook) return { ok: 0, pending: todo.length, need: 'hook' };
    if (!navigator.onLine) return { ok: 0, pending: todo.length, err: 'kein Netz', unreachable: true };
    let j;
    try { j = await call(s.hook, { rows: todo.map(x => ({ id: x.id, date: x.date, addr: x.addr })) }); }
    catch (e) { return { ok: 0, pending: todo.length, err: e.message, unreachable: !!e.unreachable, bad: !!e.bad }; }
    if (!j.ok) return { ok: 0, pending: todo.length, err: j.error || 'Fehler im Skript der Tabelle' };
    // festhalten – frisch lesen: inzwischen kann ein Eintrag dazugekommen oder seine Adresse geändert worden sein
    const done = new Set(j.done || []), sent = new Map(todo.map(x => [x.id, x.addr]));
    return mutate(cur => {
      let ok = 0;
      for (const it of cur.items) if (!it.synced && done.has(it.id) && sent.get(it.id) === it.addr) { it.synced = Date.now(); ok++; }
      if (j.url && cur.hook === s.hook) cur.sheetUrl = j.url;
      return { ok, pending: cur.items.filter(x => !x.synced).length };
    });
  },
};
