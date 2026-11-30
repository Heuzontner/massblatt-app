// Google Kalender: Termine lesen (nur lesen), um daraus Projekte mit Adresse anzulegen.
// Anmeldung über den „impliziten“ OAuth-Ablauf: Weiterleitung zu Google, zurück mit Zugangs-Token im #Hash
// (gültig ca. 1 Stunde; danach einfach neu anmelden – Google fragt dann nicht mehr nach).
const KEY = 'mb_gcal';
const SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';
// 3.27.0 Abrechnungsliste: „drive.file“ = die App darf nur Dateien sehen und ändern, die sie selbst angelegt hat (die eine Tabelle),
// nicht das übrige Google Drive. Wird nur angefragt, wenn die Abrechnungsliste eingeschaltet ist.
const SCOPE_FILE = 'https://www.googleapis.com/auth/drive.file';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } };
const save = o => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { } };

export const gcal = {
  get cfg() { return load(); },
  setClientId(id) { const c = load(); c.clientId = id.trim(); save(c); },
  get configured() { return !!load().clientId; },
  get connected() { const c = load(); return !!(c.token && c.exp > Date.now()); },
  get everConnected() { return !!load().ever; },
  logout() { const c = load(); delete c.token; delete c.exp; save(c); },
  // Tabellen-Berechtigung: schon einmal erteilt / jetzt nutzbar (gültige Anmeldung)
  get sheetsGranted() { return (load().scope || '').includes('drive.file'); },
  get canSheets() { return this.connected && this.sheetsGranted; },

  redirectUri() { return location.origin + location.pathname; },

  // o.sheets = auch die Tabellen-Berechtigung anfragen (Abrechnungsliste). Einmal erteilt, wird sie bei jeder Anmeldung mit angefragt,
  // damit die eine Anmeldung für Kalender und Tabelle reicht. Neue Berechtigung → Google muss einmal nachfragen (consent).
  login(o = {}) {
    const c = load(); if (!c.clientId) throw new Error('Keine Google Client-ID eingetragen');
    const sheets = !!o.sheets || this.sheetsGranted, ask = !c.ever || (!!o.sheets && !this.sheetsGranted);
    const state = Math.random().toString(36).slice(2); c.state = state; save(c);
    const u = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: c.clientId, redirect_uri: this.redirectUri(), response_type: 'token', scope: SCOPE + (sheets ? ' ' + SCOPE_FILE : ''),
      include_granted_scopes: 'true', state, prompt: ask ? 'consent' : 'none',
    });
    location.href = u;
  },

  // beim Start aufrufen: Token aus der Rücksprung-Adresse übernehmen
  handleRedirect() {
    const h = location.hash || '';
    if (!h.includes('access_token=')) {
      if (h.includes('error=')) { const p = new URLSearchParams(h.slice(1)); this._err = p.get('error'); history.replaceState(null, '', location.pathname + location.search); return 'error'; }
      return false;
    }
    const p = new URLSearchParams(h.slice(1));
    const c = load();
    if (c.state && p.get('state') && p.get('state') !== c.state) { history.replaceState(null, '', location.pathname + location.search); return 'error'; }
    c.token = p.get('access_token'); c.exp = Date.now() + (parseInt(p.get('expires_in') || '3600', 10) - 60) * 1000; c.ever = true; delete c.state;
    if (p.get('scope')) c.scope = p.get('scope'); // was Google wirklich erteilt hat (das Häkchen für die Tabelle kann man dort abwählen)
    save(c);
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  },

  async _get(url) {
    const c = load();
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + c.token } });
    if (r.status === 401) { this.logout(); throw new Error('Google-Anmeldung abgelaufen – bitte neu anmelden'); }
    if (!r.ok) throw new Error('Google: ' + r.status);
    return r.json();
  },

  // Allgemeiner Aufruf (Tabellen/Drive): JSON hin und zurück. Fehler tragen .status; ist ein Google-Dienst im Google-Projekt noch nicht
  // eingeschaltet, zusätzlich .enableUrl (die Adresse, unter der man ihn einschaltet).
  async api(method, url, body) {
    const c = load();
    const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + c.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { this.logout(); const e = new Error('Google-Anmeldung abgelaufen'); e.status = 401; throw e; }
    if (!r.ok) {
      let j = null; try { j = await r.json(); } catch (x) { }
      const er = (j && j.error) || {}, msg = er.message || ('Google: ' + r.status), e = new Error(msg); e.status = r.status;
      if (/SERVICE_DISABLED|has not been used|is disabled/i.test(JSON.stringify(er))) {
        const d = (er.details || []).find(x => x.metadata && x.metadata.activationUrl), m = msg.match(/https:\/\/console\.[a-z.]*google\.com\/\S+/);
        e.enableUrl = (d && d.metadata.activationUrl) || (m && m[0].replace(/[.,)]+$/, '')) || 'https://console.cloud.google.com/apis/library/sheets.googleapis.com';
      }
      throw e;
    }
    return r.status === 204 ? {} : r.json();
  },

  // Kalenderliste (für die Auswahl in ⚙); ausgewählte Kalender-IDs in cfg.cals (leer = alle in Google sichtbaren)
  async calendars() {
    const list = await this._get('https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader&maxResults=50');
    return (list.items || []).map(c => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary, selected: c.selected !== false, color: c.backgroundColor || '' }));
  },
  get chosenCals() { return load().cals || null; },
  setChosenCals(ids) { const c = load(); if (ids && ids.length) c.cals = ids; else delete c.cals; save(c); },
  // Termine von heute bis in `days` Tagen aus den gewählten Kalendern
  async events(days = 7) {
    const now = new Date(); const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const to = new Date(from.getTime() + days * 864e5);
    const all = await this.calendars(); const chosen = this.chosenCals;
    const cals = (chosen ? all.filter(c => chosen.includes(c.id)) : all.filter(c => c.selected)).slice(0, 12);
    const out = [];
    await Promise.all(cals.map(async cal => {
      const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '100' });
      const j = await this._get(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events?${q}`);
      for (const e of j.items || []) {
        if (e.status === 'cancelled') continue;
        const start = e.start && (e.start.dateTime || e.start.date);
        out.push({ id: e.id, cal: cal.name, summary: e.summary || '(ohne Titel)', location: e.location || '', description: e.description || '',
          start, allDay: !!(e.start && e.start.date && !e.start.dateTime) });
      }
    }));
    out.sort((a, b) => String(a.start).localeCompare(String(b.start)));
    return out;
  },
};

// „Kopernikusstraße 22, 4020 Linz, Österreich“ → { str: 'Kopernikusstrasse 22', plz: '4020', ort: 'Linz' }
// Adresse aus freiem Text (Ort-Feld, Titel oder Beschreibung eines Termins) herauslesen.
// Liefert { str, plz, ort } oder null. ß wird zu ss (wie überall in der App).
const STOP = /^(aufma(ß|ss)|aufnahme|ma(ß|ss)aufnahme|ma(ß|ss)blatt|termin|besichtigung|vermessung|messung|messen|übergabe|wohnungsübergabe|abnahme|objekt|adresse|wohnung|whg\.?|bei|mit|für|fuer|kunde|kundin|neu|alt|fenster|türen|tür|tueren|tuer|sanierung|tausch|fam\.?|familie|hr\.?|herr|fr\.?|frau|.*:)$/i;
const CAPS = /^[A-ZÄÖÜ]{2,6}$/; // Kundenkürzel wie WAG, GWG, LAWOG
const SUFFIX = /(stra(ß|ss)e|str\.?|gasse|weg|platz|allee|ring|zeile|promenade|ufer|steig|hof|markt|siedlung|gang|leiten|graben|damm|kai|lände|laende|au|berg|bühel|buehel|feld|wiese|park|dorf|rain|straßl|strassl|gstätten|gstaetten)$/i;
const SUFFIX_ALONE = /^(stra(ß|ss)e|str\.?|gasse|weg|platz|allee|ring|zeile|promenade|ufer|steig|hof|markt|siedlung|damm|kai|lände|laende|au|park|rain)$/i; // "Wiener Straße", "Neuer Markt"
const PREFIX = /^(am|an|im|in|auf|zur|zum|ober|unter|obere|oberer|untere|unterer|alte|alter|neue|neuer|hintere|hinterer|vordere|vorderer|gro(ß|ss)e|gro(ß|ss)er|kleine|kleiner|lange|langer|kurze|hohe|hoher|dr\.|st\.|sankt|linzer|wiener|welser|steyrer|grazer|salzburger|enns(er)?|urfahrer|leondinger|trauner|ansfeldner)$/i;
const HNR = /^\d{1,4}[a-zA-Z]?(?:\s*[\/\-]\s*\d+[a-zA-Z]?)*$/;
const UNIT = /^((\d+\.\s?)?(EG|OG|DG|KG|UG|Erdgeschoss|Erdgescho(ß|ss)|Dachgeschoss|Souterrain|Parterre)|(WG|Whg\.?|Wohnung|Top|Tür|Tuer|Stg\.?|Stiege|Haus|Block|Objekt|Nr\.?)\s*\d+[a-zA-Z]?)$/i;
export function parseAddress(text, stopWords = []) {
  let t = (text || '').replace(/\s+/g, ' ').replace(/ß/g, 'ss').trim();
  if (!t) return null;
  t = t.replace(/,?\s*(Österreich|Oesterreich|Austria|AT)\s*$/i, '').trim();
  t = t.replace(/^[*•·\-–\s]+/, ''); // Markierungen am Anfang („*Hertzstr. …“) haben keine Bedeutung
  { // Manuels Kalender-Schreibweise: „Hornikweg 6/EG/1, Name“ · „Kopernikusstr. 21/5/24“ · „Kopernikusstrasse 22 Top: G 08 - T 049“
    const xs = stopWords.map(x => String(x).toLowerCase());
    let u = t; for (let w = u.split(' '); w.length > 1 && (xs.includes(w[0].toLowerCase().replace(/[:,]$/, '')) || CAPS.test(w[0])); w = u.split(' ')) u = w.slice(1).join(' ');
    const m = u.match(/^([A-Za-zÄÖÜäöü][A-Za-zÄÖÜäöü.\- ]*?)\s+(\d+[a-zA-Z]?)\s*\/\s*(EG|DG|KG|UG|\d{1,2})\s*\/\s*(\d{1,4}[a-zA-Z]?)(?=$|[\s,;])/i)
      || u.match(/^([A-Za-zÄÖÜäöü][A-Za-zÄÖÜäöü.\- ]*?)\s+(\d+[a-zA-Z]?)\s+Top:?\s*G\s*(EG|DG|KG|UG|\d{1,2})\s*[-–]\s*T\s*(\d{1,4}[a-zA-Z]?)(?=$|[\s,;])/i);
    if (m) {
      const street = m[1].trim().replace(/(\S)str\.?$/i, '$1strasse').replace(/(^|\s)Str\.?$/i, '$1Strasse').replace(/\s+/g, ' ');
      const g0 = m[3].toUpperCase(), fl = /^\d+$/.test(g0) ? (+g0 === 0 ? 'EG' : `${+g0}.OG`) : g0;
      const wg = m[4].replace(/^0+(?=\d)/, '');
      const pm0 = t.match(/(?:^|[\s,])(?:A-)?(\d{4})\s+([A-ZÄÖÜ][A-Za-zÄÖÜäöü.\-]+)/);
      return { str: `${street} ${m[2]}, ${fl}, WG ${wg}`, plz: pm0 ? pm0[1] : '', ort: pm0 ? pm0[2] : '' };
    }
  }
  let str = '', plz = '', ort = '', before = t, after = '';
  // PLZ + Ort irgendwo im Text ("4020 Linz", "A-4400 Steyr", "4490 St. Florian", "4531 Kematen an der Krems")
  const pm = t.match(/(?:^|[\s,])(?:A-)?(\d{4})\s+([A-ZÄÖÜ][A-Za-zÄÖÜäöü.\-]*(?:\s(?:am|an|im|in|bei|ob|der|a\.d\.|i\.M\.)(?:\sder)?\s[A-ZÄÖÜ][A-Za-zÄÖÜäöü.\-]*|\s[A-ZÄÖÜ][A-Za-zÄÖÜäöü.\-]*){0,2})/);
  if (pm) {
    plz = pm[1]; ort = pm[2].replace(/[,.]+$/, '').trim(); before = t.slice(0, pm.index).trim(); after = t.slice(pm.index + pm[0].length).trim();
    // Geschoß/Wohnung, die am Ort kleben ("4020 Linz EG, WG 1", "4020 Linz WG 4") → gehören zur Einheit, nicht zum Ort
    const ow = ort.split(' ');
    while (ow.length > 1 && /^(\d+\.)?(EG|OG|DG|KG|UG|WG|Top|Whg\.?|Stg\.?|Stiege|Tür|Tuer|Haus|Block)$/i.test(ow[ow.length - 1])) after = ow.pop() + ' ' + after;
    ort = ow.join(' ');
  }
  const extra = stopWords.map(x => String(x).toLowerCase());
  const isStop = w0 => STOP.test(w0) || CAPS.test(w0) || extra.includes(w0.toLowerCase()) || /^\d{1,2}[:.]\d{2}$/.test(w0) || /^\d{1,2}\.\d{1,2}\.?(\d{2,4})?$/.test(w0) || /^[\d+\/ \-()]{6,}$/.test(w0);
  // Komma-Teile vor der PLZ: Straßen-Teil = erster Teil mit Straßen-Wort, sonst erster Teil mit Buchstaben + Hausnummer (keine Einheit wie "WG 1")
  const hasSuffix = p => p.split(' ').some(w => SUFFIX.test(w));
  const partsOf = x => x.split(',').map(y => y.trim()).filter(Boolean);
  const findCi = ps => { let i = ps.findIndex(p => /\d/.test(p) && hasSuffix(p)); if (i < 0) i = ps.findIndex(p => /\d/.test(p) && /[A-Za-zÄÖÜäöü]/.test(p) && !UNIT.test(p)); if (i < 0) i = ps.findIndex(p => hasSuffix(p)); return i; };
  let parts = partsOf(before), ci = findCi(parts);
  if (ci < 0 && after) { parts = partsOf(after); ci = findCi(parts); if (ci >= 0) after = ''; } // Straße erst nach PLZ/Ort ("4490 St. Florian, Hauptstraße 3")
  if (ci >= 0) {
    let w = parts[ci].replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
    while (w.length > 1 && isStop(w[0])) w.shift(); // führende Füllwörter / Kundenkürzel ("Aufmaß", "WAG", "Termin:") weg
    // Hausnummer: letzte Zahl, vor der ein Wort steht (nicht Telefonnummern wie "0664 123456")
    let end = -1;
    for (let i = 1; i < w.length; i++) if (HNR.test(w[i]) && /[A-Za-zÄÖÜäöü]/.test(w[i - 1])) end = i;
    if (end < 0) for (let i = 0; i < w.length; i++) if (SUFFIX.test(w[i])) end = i; // keine Hausnummer: bis zum Straßen-Wort
    // Anfang: letztes Wort mit Straßen-Endung vor der Hausnummer, davor gehörende Wörter ("Untere", "Wiener", "Am")
    let startI = 0;
    if (end > 0) { for (let i = end - 1; i >= 0; i--) if (SUFFIX.test(w[i])) { startI = i; break; } }
    if (startI > 0 && (SUFFIX_ALONE.test(w[startI]) || PREFIX.test(w[startI - 1]))) startI--;
    if (startI > 0 && PREFIX.test(w[startI - 1])) startI--;
    str = (end >= 0 ? w.slice(startI, end + 1) : w.slice(startI)).join(' ');
    str = str.replace(/\s*([\/\-])\s*/g, '$1').replace(/^[\-–:]+|[,;:\-–]+$/g, '').trim();
    // Geschoß / Wohnung aus den folgenden Teilen übernehmen ("Haydnstrasse 8, EG, WG 1")
    const units = []; for (let i = ci + 1; i < parts.length && UNIT.test(parts[i]); i++) units.push(parts[i]);
    // … auch nach PLZ/Ort ("Haydnstrasse 8, 4020 Linz, 1.OG, WG 4")
    for (const u of after.split(/[,;\n]/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean)) if (UNIT.test(u) && !units.includes(u)) units.push(u);
    if (units.length) str += ', ' + units.join(', ');
  }
  if (!str && !plz) return null;
  return { str, plz, ort };
}
