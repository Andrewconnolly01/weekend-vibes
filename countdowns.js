/* Andrews Stuff — Countdowns, backup/restore, and import from the old Countdown app */
'use strict';
const CD_CAT = 'Andrews Stuff Countdown';
const CD_REPEATS = { none: 'Doesn’t repeat', weekly: 'Every week', monthly: 'Every month', yearly: 'Every year' };
const CD_COLOURS = [['#185FA5', 'Ocean'], ['#D85A30', 'Sunset'], ['#3B6D11', 'Bush'], ['#993556', 'Rose'], ['#534AB7', 'Grape'], ['#5F5E5A', 'Stone']];
const CD_THEMES = { ocean: 'Ocean', sunset: 'Sunset', bush: 'Bush', rose: 'Rose', night: 'Night' };
let cds = [];
let cdSettings = Object.assign({ theme: 'ocean' }, LS.get('cdSettings', {}));
ui.tab = 'tasks';
ui.cdTab = 'upcoming';

/* ---------- IndexedDB (pictures are too big for normal storage) ---------- */
const idb = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('andrews-stuff', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
  async set(k, v) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
};
let cdSaveTimer = null;
function cdSave() {
  LS.set('cdSettings', cdSettings);
  clearTimeout(cdSaveTimer);
  cdSaveTimer = setTimeout(() => idb.set('countdowns', cds).catch(() => toast('Couldn’t save countdowns. Is the phone’s storage full?')), 50);
}
async function cdInit() {
  try { cds = (await idb.get('countdowns')) || []; } catch { cds = []; }
  cdCheck();
  setInterval(() => { cdCheck(); if (ui.tab === 'countdowns') cdUpdateTimes(); }, 15000);
}

/* ---------- Time maths ---------- */
const cdTarget = c => { const [y, m, d] = c.date.split('-').map(Number); const [h, mi] = (c.time || '00:00').split(':').map(Number); return new Date(y, m - 1, d, h, mi); };
function cdLeft(c) {
  let ms = cdTarget(c) - Date.now();
  if (ms <= 0) return { d: 0, h: 0, m: 0, past: true };
  const d = Math.floor(ms / 864e5); ms -= d * 864e5;
  const h = Math.floor(ms / 36e5); ms -= h * 36e5;
  return { d, h, m: Math.ceil(ms / 6e4) === 60 ? 59 : Math.ceil(ms / 6e4), past: false };
}
function cdAgo(c) {
  const days = Math.floor((Date.now() - cdTarget(c)) / 864e5);
  return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days} days ago`;
}
function cdAdvance(c) {
  const t = cdTarget(c);
  while (t <= new Date()) {
    if (c.repeat === 'weekly') t.setDate(t.getDate() + 7);
    else if (c.repeat === 'monthly') { const day = parseInt(c.date.slice(8, 10), 10); t.setDate(1); t.setMonth(t.getMonth() + 1); t.setDate(Math.min(day, new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate())); }
    else if (c.repeat === 'yearly') t.setFullYear(t.getFullYear() + 1);
    else break;
  }
  c.date = iso(t);
}
/* Roll repeating countdowns forward; move finished ones to Closed */
function cdCheck() {
  let changed = false;
  for (const c of cds) {
    if (c.closed || cdTarget(c) > new Date()) continue;
    const justNow = Date.now() - cdTarget(c) < 120000;
    if (justNow) cdFire(c);
    if (c.repeat && c.repeat !== 'none') { cdAdvance(c); c.dirty = true; }
    else { c.closed = true; c.closedAt = Date.now(); }
    changed = true;
  }
  if (changed) { cdSave(); if (ui.tab === 'countdowns') render(); if (ui.signedIn) cdSync(); }
  cdSchedule();
}
const cdTimers = new Map(); const cdFired = new Set();
function cdSchedule() {
  cdTimers.forEach(clearTimeout); cdTimers.clear();
  for (const c of cds) {
    if (c.closed) continue;
    const ms = cdTarget(c) - Date.now();
    if (ms > 0 && ms < 24 * 3600e3) cdTimers.set(c.id, setTimeout(() => { cdFire(c); cdCheck(); }, ms + 500));
  }
}
async function cdFire(c) {
  const key = c.id + '|' + c.date + c.time; if (cdFired.has(key)) return; cdFired.add(key);
  toast(`🎉 ${c.title} — it’s here!`);
  try {
    if ('Notification' in window && Notification.permission === 'granted' && navigator.serviceWorker) {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification('Andrews Stuff', { body: `${c.title} — it’s here!`, icon: 'icons/icon-192.png', tag: key });
    }
  } catch { /* in-app message still shows */ }
}

/* ---------- Calendar alert (one-way: app -> Hotmail calendar) ---------- */
function cdEventBody(c) {
  const time = c.time || '09:00'; const end = addMins(c.date, time, 30);
  const m = c.alert === undefined || c.alert === null ? 0 : +c.alert;
  return { subject: `⏳ ${c.title}`, categories: [CD_CAT], showAs: 'free',
    body: { contentType: 'text', content: 'Countdown from Andrews Stuff' },
    start: { dateTime: `${c.date}T${time}:00`, timeZone: TZ }, end: { dateTime: `${end.date}T${end.time}:00`, timeZone: TZ },
    isReminderOn: m >= 0, reminderMinutesBeforeStart: Math.max(0, m) };
}
async function cdPush(c) {
  if (!ui.signedIn) { c.dirty = true; return; }
  if (!c.cal || c.closed) {
    if (c.eventId) { try { await g(`/me/events/${c.eventId}`, { method: 'DELETE' }); } catch (e) { if (e.status !== 404) throw e; } c.eventId = null; }
    c.dirty = false; return;
  }
  const body = cdEventBody(c);
  if (c.eventId) { try { await g(`/me/events/${c.eventId}`, { method: 'PATCH', body }); c.dirty = false; return; } catch (e) { if (e.status !== 404) throw e; c.eventId = null; } }
  const ev = await g('/me/events', { method: 'POST', body }); c.eventId = ev.id; c.dirty = false;
}
async function cdSync() {
  if (!ui.signedIn) return;
  for (const c of cds.filter(x => x.dirty || (x.cal && !x.eventId && !x.closed))) { try { await cdPush(c); } catch { /* retry next sync */ } }
  cdSave();
}

/* ---------- Pictures ---------- */
function shrinkImage(file, max = 1100) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url);
      res(cv.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Couldn’t read that picture')); };
    img.src = url;
  });
}

/* ---------- Rendering ---------- */
function cdCard(c) {
  const L = cdLeft(c); const tint = c.color || '#185FA5';
  const bg = c.image ? `background-image:linear-gradient(90deg,rgba(3,27,51,.82),rgba(3,27,51,.25)),url('${c.image}');` : `background:linear-gradient(135deg,${tint},${tint}99);`;
  const when = `${fmtD(c.date)}${c.time ? ', ' + fmtT(c.time) : ''}`;
  return `<button class="cd" style="${bg}${c.image ? `border-color:${tint}` : ''}" data-act="cd-edit" data-id="${c.id}" aria-label="${esc(c.title)}, ${c.closed ? 'passed' : `${L.d} days ${L.h} hours ${L.m} minutes to go`}. Edit">
    <span class="cd-main"><span class="cd-title">${esc(c.title)}</span>
      <span class="cd-when">${when}${c.repeat && c.repeat !== 'none' ? ' · ↻ ' + c.repeat : ''}${c.cal ? ' · 📅' : ''}</span></span>
    ${c.closed ? `<span class="cd-left"><span class="cd-passed">${cdAgo(c)}</span></span>`
      : `<span class="cd-left" data-cdleft="${c.id}">${cdLeftHtml(L)}</span>`}
  </button>`;
}
const cdLeftHtml = L => `<span><b>${L.d}</b><i>d</i></span><span><b>${pad(L.h)}</b><i>h</i></span><span><b>${pad(L.m)}</b><i>m</i></span>`;
function cdUpdateTimes() {
  document.querySelectorAll('[data-cdleft]').forEach(el => { const c = cds.find(x => x.id === el.dataset.cdleft); if (c) el.innerHTML = cdLeftHtml(cdLeft(c)); });
}
function renderCountdowns() {
  document.body.dataset.cdtheme = cdSettings.theme;
  const up = cds.filter(c => !c.closed).sort((a, b) => cdTarget(a) - cdTarget(b));
  const closed = cds.filter(c => c.closed).sort((a, b) => cdTarget(b) - cdTarget(a));
  const list = ui.cdTab === 'closed' ? closed : up;
  document.getElementById('app').innerHTML = `
  <header class="top">
    <div class="brand"><div class="sunmark cd-mark" aria-hidden="true"></div><div><div class="overline">Andrews Stuff</div><h1>Countdowns</h1>
      <div class="sub">${up.length} upcoming${up[0] ? ` · next: ${esc(up[0].title)}` : ''}</div></div></div>
    <button class="iconbtn" data-act="cd-theme" aria-label="Change countdown theme">🎨</button>
  </header>
  <div class="actions" style="grid-template-columns:1fr"><button class="btn btn-foam" data-act="cd-new">＋ Add countdown</button></div>
  <div class="tabs" role="group" aria-label="Show countdowns" style="margin-top:14px">
    <button class="tab" aria-pressed="${ui.cdTab === 'upcoming'}" data-act="cd-tab" data-v="upcoming">Upcoming (${up.length})</button>
    <button class="tab" aria-pressed="${ui.cdTab === 'closed'}" data-act="cd-tab" data-v="closed">Closed (${closed.length})</button>
  </div>
  <div class="cd-list">${list.map(cdCard).join('') || `<p class="empty">${ui.cdTab === 'closed' ? 'Finished countdowns land here.' : 'No countdowns yet. Tap Add countdown, or restore your old ones from Settings → Restore from a file.'}</p>`}</div>
  <div class="foot"><button class="btn btn-ghost btn-sm" data-act="settings">Settings</button></div>`;
}
function updateTabbar() {
  if (ui.tab !== 'countdowns') delete document.body.dataset.cdtheme;
  document.querySelectorAll('.tabbar [data-act="tab"]').forEach(b => b.setAttribute('aria-current', b.dataset.v === ui.tab ? 'page' : 'false'));
  const n = typeof dueNowCount === 'function' ? dueNowCount() : 0;
  const badge = document.getElementById('tab-due'); if (badge) { badge.textContent = n; badge.hidden = !n; }
}

/* ---------- Sheets ---------- */
function cdSheet() {
  const f = ui.form; const L = f.date ? cdLeft(f) : null;
  return sheetWrap(f.isNew ? 'New countdown' : 'Edit countdown', `
    <div class="field"><label for="c-title">Counting down to</label><input id="c-title" class="in" data-k="title" value="${esc(f.title)}" placeholder="Summer holiday" autocomplete="off" ${f.isNew ? 'autofocus' : ''}><div class="err" id="f-err"></div></div>
    <div class="row"><div class="field"><label for="c-date">Date</label><input id="c-date" type="date" class="in" data-k="date" value="${esc(f.date)}"></div>
      <div class="field"><label for="c-time">Time</label><input id="c-time" type="time" class="in" data-k="time" value="${esc(f.time)}" step="300"></div></div>
    ${L && !L.past ? `<p class="hint">${L.d} days, ${L.h} hours and ${L.m} minutes to go.</p>` : f.date ? '<p class="hint warnc">That time has passed. It will go straight to Closed unless it repeats.</p>' : ''}
    <div class="field"><label for="c-repeat">When it’s reached</label><select id="c-repeat" class="in" data-k="repeat">${Object.entries(CD_REPEATS).map(([k, l]) => `<option value="${k}" ${f.repeat === k ? 'selected' : ''}>${k === 'none' ? 'Move it to Closed' : 'Start again — ' + l.toLowerCase()}</option>`).join('')}</select></div>
    <div class="field"><span class="lbl">Background picture</span>
      ${f.image ? `<div class="cd-preview" style="background-image:url('${f.image}')"></div>` : ''}
      <div class="sheet-actions" style="margin-top:8px"><label class="btn btn-ghost btn-sm" for="c-img" style="flex:1;cursor:pointer">${f.image ? 'Change picture' : 'Choose a picture'}</label>${f.image ? '<button class="btn btn-danger btn-sm" data-act="cd-noimg">Remove</button>' : ''}</div>
      <input id="c-img" type="file" accept="image/*" class="sr"></div>
    <div class="field"><span class="lbl">Colour</span><div class="seg">${CD_COLOURS.map(([v, l]) => `<button type="button" class="swatch" style="background:${v}" aria-pressed="${(f.color || '#185FA5') === v}" aria-label="${l}" data-act="seg" data-k="color" data-v="${v}"></button>`).join('')}</div></div>
    <div class="toggle"><span id="ccal-l">Alert me through my Hotmail calendar</span><button type="button" class="sw" role="switch" aria-labelledby="ccal-l" aria-checked="${!!f.cal}" data-act="cd-cal"><span></span></button></div>
    ${f.cal ? `<div class="field"><label for="c-alert">Alert</label><select id="c-alert" class="in" data-k="alert">${ALERTS_TIMED.map(([v, l]) => `<option value="${v}" ${+f.alert === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${!ui.signedIn ? '<p class="hint warnc">Goes into your calendar once Outlook is connected.</p>' : ''}${!f.time ? '<p class="hint">No time set, so the calendar entry uses 9:00 am.</p>' : ''}</div>` : '<p class="hint">The app also shows a message when a countdown reaches zero while it’s open.</p>'}
    <div class="sheet-actions">${f.isNew ? '<button class="btn btn-ghost" data-act="close">Cancel</button>' : '<button class="btn btn-danger" data-act="cd-delete">Delete</button>'}<button class="btn btn-foam" data-act="cd-save">${f.isNew ? 'Add countdown' : 'Save changes'}</button></div>`);
}
function cdThemeSheet() {
  return sheetWrap('Countdown theme', `<p class="hint" style="font-size:14px">Sets the background of the Countdowns page. Each countdown can still have its own colour and picture.</p>
    <div class="seg" style="margin-top:12px">${Object.entries(CD_THEMES).map(([k, l]) => `<button type="button" aria-pressed="${cdSettings.theme === k}" data-act="cd-settheme" data-v="${k}">${l}</button>`).join('')}</div>
    <div class="sheet-actions"><button class="btn btn-foam" data-act="close">Done</button></div>`);
}

/* ---------- Backup and restore ---------- */
async function shareOrDownload(text, name, mime) {
  try {
    const file = new File([text], name, { type: mime });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return true; }
  } catch (e) { if (e.name === 'AbortError') return false; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); return true;
}
async function backupAll() {
  const { lastLoc, ...s } = settings;
  const data = { app: 'andrews-stuff', version: 1, exportedAt: new Date().toISOString(), tasks, acts, settings: s, countdowns: cds, cdSettings };
  const ok = await shareOrDownload(JSON.stringify(data), `andrews-stuff-backup-${today()}.json`, 'application/json');
  if (ok) toast(`Backup ready: ${tasks.length} tasks, ${cds.length} countdowns. Save it to Files.`);
}
let pendingRestore = null;
async function readRestoreFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('That file isn’t a backup this app can read.'); return; }
  if (data && data.app === 'andrews-stuff') { pendingRestore = data; ui.sheet = 'restore'; renderSheet(); return; }
  const found = extractCountdowns(data);
  if (!found.length) { toast('No countdowns found in that file. Send me the file and I’ll take a look.'); return; }
  const have = new Set(cds.map(c => c.title.toLowerCase() + '|' + c.date));
  ui.importList = found.map(c => ({ ...c, pick: !have.has(c.title.toLowerCase() + '|' + c.date), dup: have.has(c.title.toLowerCase() + '|' + c.date) }));
  ui.sheet = 'cdimport'; renderSheet();
}
function restoreSheet() {
  const d = pendingRestore;
  return sheetWrap('Restore backup', `<p class="hint" style="font-size:14px">Backup from ${new Date(d.exportedAt).toLocaleString('en-NZ', { dateStyle: 'medium', timeStyle: 'short' })}: ${(d.tasks || []).length} tasks and ${(d.countdowns || []).length} countdowns.</p>
    <p class="hint warnc" style="font-size:14px">This replaces the tasks and countdowns on this phone with the ones in the backup.</p>
    <div class="sheet-actions"><button class="btn btn-ghost" data-act="close">Cancel</button><button class="btn btn-foam" data-act="restore-go">Restore</button></div>`);
}
function cdImportSheet() {
  const L = ui.importList;
  return sheetWrap('Import countdowns', `<p class="hint" style="font-size:14px">Found ${L.length} countdown${L.length === 1 ? '' : 's'} in your old app’s backup. Untick any you don’t want.</p>
    <div class="imp-list">${L.map((c, i) => `<label class="imp"><input type="checkbox" data-imp="${i}" ${c.pick ? 'checked' : ''}>
      ${c.image ? `<span class="imp-pic" style="background-image:url('${c.image}')"></span>` : `<span class="imp-pic" style="background:${c.color || '#185FA5'}"></span>`}
      <span><b>${esc(c.title)}</b><br><small>${fmtD(c.date)}${c.time ? ', ' + fmtT(c.time) : ''}${c.repeat !== 'none' ? ' · ' + CD_REPEATS[c.repeat] : ''}${cdTarget(c) < new Date() && c.repeat === 'none' ? ' · passed' : ''}${c.dup ? ' · already here' : ''}</small></span></label>`).join('')}</div>
    <div class="sheet-actions"><button class="btn btn-ghost" data-act="close">Cancel</button><button class="btn btn-foam" data-act="imp-go">Import selected</button></div>`);
}

/* Find countdowns inside a backup from the old Countdown app, whatever shape it saved them in */
function extractCountdowns(dump) {
  const roots = [];
  const tryParse = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
  if (dump && dump.localStorage) Object.values(dump.localStorage).forEach(v => roots.push(tryParse(v)));
  if (dump && dump.indexedDB) Object.values(dump.indexedDB).forEach(db => Object.values(db || {}).forEach(store => roots.push(store)));
  if (!roots.length) roots.push(dump);
  const objs = []; const seenObj = new Set();
  const walk = (n, depth) => {
    if (!n || depth > 8 || typeof n !== 'object' || seenObj.has(n)) return; seenObj.add(n);
    if (Array.isArray(n)) { n.forEach(x => walk(tryParse(x), depth + 1)); return; }
    objs.push(n); Object.values(n).forEach(x => walk(tryParse(x), depth + 1));
  };
  roots.forEach(r => walk(r, 0));
  // pictures that might be stored separately, keyed by id
  const picById = {};
  objs.forEach(o => { const id = o.id ?? o.key ?? o.imageId; const pic = Object.values(o).find(v => typeof v === 'string' && v.startsWith('data:image')); if (id != null && pic) picById[id] = pic; });
  const key = (o, re) => Object.keys(o).find(k => re.test(k));
  const out = [];
  for (const o of objs) {
    const tk = key(o, /^(title|name|label|event|eventname|text|description)$/i);
    if (!tk || typeof o[tk] !== 'string' || !o[tk].trim()) continue;
    let when = null;
    for (const k of Object.keys(o).filter(k => /(date|target|when|time|deadline|end|at)$/i.test(k) || /^(date|target|when|datetime|deadline)/i.test(k))) {
      const v = o[k];
      if (typeof v === 'number') { const ms = v > 1e11 ? v : v > 1e9 ? v * 1000 : NaN; if (!isNaN(ms)) { when = new Date(ms); break; } }
      if (typeof v === 'string' && /\d{4}-\d{2}-\d{2}/.test(v)) {
        const tKey = key(o, /^(time|eventtime|targettime|hour)$/i);
        const s = /T\d/.test(v) || v.length > 10 ? v : (tKey && /^\d{1,2}:\d{2}/.test(o[tKey]) ? `${v}T${o[tKey].slice(0, 5)}` : `${v}T00:00`);
        const d = new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T'));
        if (!isNaN(d)) { when = d; break; }
      }
    }
    if (!when || when.getFullYear() < 1990 || when.getFullYear() > 2200) continue;
    const ik = key(o, /(image|img|photo|picture|background|bg)(url|src|data)?$/i);
    let image = ik && typeof o[ik] === 'string' && (o[ik].startsWith('data:image') || /^https?:/.test(o[ik])) ? o[ik] : null;
    if (!image) { const idk = key(o, /(image|photo|picture|img|bg)(id|key)$/i); if (idk && picById[o[idk]]) image = picById[o[idk]]; }
    if (!image) image = Object.values(o).find(v => typeof v === 'string' && v.startsWith('data:image')) || null;
    const rk = key(o, /(repeat|recur|roll|frequency|interval|rollover)/i); const rv = rk ? String(o[rk]).toLowerCase() : '';
    const repeat = /week/.test(rv) ? 'weekly' : /month/.test(rv) ? 'monthly' : /year|annual/.test(rv) ? 'yearly' : 'none';
    const ck = key(o, /(colou?r|accent|tint|theme)/i); const color = ck && /^#[0-9a-f]{3,8}$/i.test(o[ck]) ? o[ck] : null;
    const closedK = key(o, /^(closed|done|archived|complete|completed|passed)$/i);
    const hasTime = when.getHours() || when.getMinutes();
    out.push({ title: o[tk].trim(), date: iso(when), time: hasTime ? `${pad(when.getHours())}:${pad(when.getMinutes())}` : '', image, repeat, color,
      closed: closedK ? !!o[closedK] : false });
  }
  const uniq = new Map(); out.forEach(c => { const k = c.title.toLowerCase() + '|' + c.date + '|' + c.time; if (!uniq.has(k) || (c.image && !uniq.get(k).image)) uniq.set(k, c); });
  return [...uniq.values()].sort((a, b) => cdTarget(a) - cdTarget(b));
}

/* ---------- Clicks and inputs (called from app.js) ---------- */
async function cdClick(act, el) {
  switch (act) {
    case 'tab': ui.tab = el.dataset.v; closeSheet(); render(); window.scrollTo(0, 0); return true;
    case 'cd-tab': ui.cdTab = el.dataset.v; render(); return true;
    case 'cd-theme': ui.sheet = 'cdtheme'; renderSheet(); return true;
    case 'cd-settheme': cdSettings.theme = el.dataset.v; cdSave(); render(); renderSheet(); return true;
    case 'cd-new': {
      const d = new Date(); d.setDate(d.getDate() + 30);
      ui.form = { id: uid(), title: '', date: iso(d), time: '09:00', repeat: 'none', image: null, color: '#185FA5', cal: false, alert: 0, isNew: true };
      ui.sheet = 'cd'; renderSheet(); setTimeout(() => document.getElementById('c-title')?.focus(), 30); return true;
    }
    case 'cd-edit': { const c = cds.find(x => x.id === el.dataset.id); if (!c) return true; ui.form = { ...c, isNew: false }; ui.sheet = 'cd'; renderSheet(); return true; }
    case 'cd-noimg': ui.form.image = null; renderSheet(); return true;
    case 'cd-cal': ui.form.cal = !ui.form.cal; renderSheet(); return true;
    case 'cd-save': {
      const f = ui.form; f.title = (f.title || '').trim();
      if (!f.title) { document.getElementById('f-err').textContent = 'Give the countdown a name.'; document.getElementById('c-title').focus(); return true; }
      if (!f.date) { document.getElementById('f-err').textContent = 'Pick a date.'; return true; }
      const { isNew, ...data } = f; data.alert = +data.alert || 0;
      data.closed = cdTarget(data) <= new Date() && data.repeat === 'none';
      if (data.repeat !== 'none' && cdTarget(data) <= new Date()) cdAdvance(data);
      data.dirty = true;
      const i = cds.findIndex(x => x.id === data.id); if (i >= 0) cds[i] = data; else cds.push(data);
      cdSave(); closeSheet(); render(); cdSchedule();
      toast(`${isNew ? 'Countdown added' : 'Saved'}${data.closed ? ' — it’s in Closed because that date has passed' : ''}${data.cal && ui.signedIn ? ' — alert added to your calendar' : ''}`);
      if (ui.signedIn) { try { await cdPush(data); cdSave(); } catch { toast('Saved. The calendar alert will be added at the next sync.'); } }
      return true;
    }
    case 'cd-delete': {
      const c = cds.find(x => x.id === ui.form.id); cds = cds.filter(x => x !== c);
      if (c && c.eventId && ui.signedIn) { try { await g(`/me/events/${c.eventId}`, { method: 'DELETE' }); } catch { syncMeta.pendingDeletes.push(c.eventId); save(); } }
      else if (c && c.eventId) { syncMeta.pendingDeletes.push(c.eventId); save(); }
      cdSave(); closeSheet(); render(); cdSchedule(); toast('Countdown deleted'); return true;
    }
    case 'backup-all': backupAll(); return true;
    case 'restore-go': {
      const d = pendingRestore; pendingRestore = null;
      tasks = d.tasks || []; acts = d.acts || []; cds = d.countdowns || [];
      settings = Object.assign(settings, d.settings || {}); cdSettings = Object.assign(cdSettings, d.cdSettings || {});
      tasks.forEach(t => { t.dirty = !!t.cal; }); cds.forEach(c => { c.dirty = !!c.cal; });
      save(); cdSave(); closeSheet(); cdCheck(); render();
      toast(`Restored ${tasks.length} tasks and ${cds.length} countdowns`);
      if (ui.signedIn) syncAll(false);
      return true;
    }
    case 'imp-go': {
      const picked = ui.importList.filter(c => c.pick);
      picked.forEach(c => { const { pick, dup, ...data } = c; cds.push({ id: uid(), cal: false, alert: 0, color: data.color || '#185FA5', ...data, closed: data.closed || (cdTarget(data) <= new Date() && data.repeat === 'none') }); });
      cds.forEach(c => { if (!c.closed && c.repeat !== 'none' && cdTarget(c) <= new Date()) cdAdvance(c); });
      cdSave(); closeSheet(); ui.tab = 'countdowns'; render(); cdSchedule();
      toast(`Imported ${picked.length} countdown${picked.length === 1 ? '' : 's'}`); return true;
    }
  }
  return false;
}
function cdInput(e) {
  const el = e.target;
  if (el.id === 'restore-file' && e.type === 'change') { const f = el.files[0]; el.value = ''; if (f) readRestoreFile(f); return true; }
  if (el.dataset.imp !== undefined) { ui.importList[+el.dataset.imp].pick = el.checked; return true; }
  if (ui.sheet !== 'cd') return false;
  if (el.id === 'c-img' && e.type === 'change') {
    const f = el.files[0]; if (!f) return true;
    shrinkImage(f).then(img => { ui.form.image = img; renderSheet(); }).catch(err => toast(err.message));
    return true;
  }
  if (el.dataset.k) {
    ui.form[el.dataset.k] = el.dataset.k === 'alert' ? +el.value : el.value;
    if (el.dataset.k === 'title') { const er = document.getElementById('f-err'); if (er) er.textContent = ''; }
    if (e.type === 'change' && ['date', 'time', 'repeat', 'alert'].includes(el.dataset.k)) renderSheet();
    return true;
  }
  return false;
}
