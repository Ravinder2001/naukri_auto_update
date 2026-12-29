/**
 * Did Naukri register a profile update? Reads only what the page itself shows or loads:
 *   - the "Profile last updated" text (usually a day, not a time)
 *   - last-modified / last-active fields in the page's own data responses, if it has any
 * It sends no requests of its own, and keeps only field names and dates.
 */
const fs = require('fs');
const path = require('path');
const { stamp } = require('./mac-schedule');

const UPDATED = /^(profile|resume|user)?(last)?(mod|modify|modified|modification|update|updated)(dt|date|time|timestamp|ts|on|at)$|^last(modified|updated?)$/;
const ACTIVE = /^(profile|user)?(last)?(active|activity|login)(dt|date|time|timestamp|ts|on|at)$|^last(active|login)$/;
// Dates belonging to one entry inside the profile say nothing about the whole profile.
const PART = /project|employ|educat|certif|skill|course|school|language|photo|cvinfo|job|notif/i;
const PAGE = 'page text';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Profile last updated - Today" / "28Dec, 2026" -> "YYYY-MM-DD", or null. */
function dayFromText(text, now, tz) {
  const date = '(today|yesterday|\\d{1,2}\\s*[a-z]{3,9}\\.?,?\\s*\\d{4}|[a-z]{3,9}\\.?\\s*\\d{1,2},?\\s*\\d{4})';
  const m = new RegExp(`profile last updated\\s*(?:on)?\\s*[:\\-–—]?\\s*${date}`, 'i').exec(text)
    || new RegExp(`last updated\\s*(?:on)?\\s*[:\\-–—]?\\s*${date}`, 'i').exec(text);
  if (!m) return null;
  const v = m[1].toLowerCase();
  if (v === 'today') return stamp(now, tz).slice(0, 10);
  if (v === 'yesterday') return stamp(new Date(now.getTime() - 86400000), tz).slice(0, 10);
  const month = MONTHS.indexOf(/[a-z]{3}/.exec(v)[0]) + 1;
  const year = /\d{4}$/.exec(v)[0];
  const day = Number(/\d{1,2}/.exec(v)[0]);
  if (!month || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A field value -> { day, ms }. `ms` is null when it holds only a day. */
function parseValue(v, tz) {
  if (typeof v === 'string' && /^\d{10}(\d{3})?$/.test(v)) v = Number(v);
  if (typeof v === 'number') {
    const ms = v >= 1e12 && v < 1e13 ? v : v >= 1e9 && v < 1e10 ? v * 1000 : 0;
    if (!ms) return null;
    const s = stamp(new Date(ms), tz, true);
    return { day: s.slice(0, 10), ms: s.endsWith('T00:00:00') ? null : ms };
  }
  const m = typeof v === 'string' && /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d)?)(\.\d+)?\s*(Z|[+-]\d\d:?\d\d)?)?$/.exec(v.trim());
  if (!m) return null;
  if (!m[2] || /^00:00(:00)?$/.test(m[2])) return { day: m[1], ms: null };
  const ms = Date.parse(`${m[1]}T${m[2]}${m[3] || ''}${m[4] || ''}`);
  if (Number.isNaN(ms)) return null;
  return { day: m[4] ? stamp(new Date(ms), tz).slice(0, 10) : m[1], ms };
}

function scan(value, tz, prefix, out = {}, trail = '', depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return out;
  for (const [k, v] of Object.entries(value).slice(0, 200)) {
    const at = Array.isArray(value) ? `${trail}[${k}]` : `${trail}${trail ? '.' : ''}${k}`;
    if (v && typeof v === 'object') { if (!PART.test(k)) scan(v, tz, prefix, out, at, depth + 1); continue; }
    const key = k.toLowerCase().replace(/[_-]/g, '');
    const kind = UPDATED.test(key) ? 'updated' : ACTIVE.test(key) ? 'active' : null;
    const parsed = kind && parseValue(v, tz);
    if (parsed) out[`${prefix} ${at}`] = { kind, ...parsed };
  }
  return out;
}

/** Watches one page. Call reset() before each load and read() once it has rendered. */
function watch(page, cfg, wait = 5000) {
  const host = new URL(cfg.naukriProfileUrl).hostname;
  let found = {}, pending = [], round = 0;
  page.on('response', (res) => {
    const u = new URL(res.url());
    if (u.hostname !== host && !u.hostname.endsWith('.naukri.com')) return;
    if (!/json/i.test(res.headers()['content-type'] || '')) return;
    const mine = round;
    // Numbers in the path could be account ids, so they are masked.
    const name = u.pathname.replace(/[\w-]*\d{4,}[\w-]*/g, '*').slice(0, 100);
    pending.push(res.json().then((j) => { if (mine === round) scan(j, cfg.timezone, name, found); }).catch(() => {}));
  });
  return {
    reset() { found = {}; pending = []; round++; },
    async read() {
      await page.getByText(/last updated/i).first().waitFor({ state: 'attached', timeout: wait }).catch(() => {});
      await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, wait))]);
      const text = await page.locator('body').innerText({ timeout: wait }).catch(() => '');
      const day = dayFromText(text, new Date(), cfg.timezone);
      return { ...found, ...(day ? { [PAGE]: { kind: 'updated', day, ms: null } } : {}) };
    },
  };
}

const value = (s) => (s.ms == null ? s.day : s.ms);

/**
 * Fields that stayed the same across two loads with no save in between. Only these can
 * show that a save counted; anything else moves just because the page was opened.
 */
function steady(a, b) {
  return Object.keys(b).filter((id) => b[id].kind === 'updated' && a[id] && value(a[id]) === value(b[id]));
}

/**
 * VERIFIED        the profile's own last-updated value moved after the save
 * NOT REGISTERED  it could be read, and it did not move
 * NOT VERIFIED    there is no evidence either way. Never to be read as success
 */
function judge(before, after, trusted, today) {
  const ids = trusted.filter((id) => before[id] && after[id]);
  const exact = ids.filter((id) => before[id].ms != null && after[id].ms != null);
  const days = ids.filter((id) => !exact.includes(id));
  if (exact.some((id) => after[id].ms > before[id].ms)) return { refresh: 'VERIFIED', note: 'the last-updated time moved after the save' };
  if (days.some((id) => after[id].day > before[id].day)) return { refresh: 'VERIFIED', note: 'the last-updated date moved after the save' };
  if (exact.length) return { refresh: 'NOT REGISTERED', note: 'the last-updated time did not move after the save' };
  if (days.some((id) => after[id].day < today)) return { refresh: 'NOT REGISTERED', note: 'an older last-updated date is still shown after the save' };
  if (days.length) return { refresh: 'NOT VERIFIED', note: "today's date was already shown before the save, with no time" };
  return { refresh: 'NOT VERIFIED', note: 'no usable last-updated information on the page' };
}

/** Short text for the log: the most precise last-updated value among `ids`. */
function describe(signals, ids, tz) {
  const list = ids.map((id) => signals[id]).filter((s) => s && s.kind === 'updated');
  const exact = list.filter((s) => s.ms != null).sort((a, b) => b.ms - a.ms)[0];
  if (exact) return stamp(new Date(exact.ms), tz, true).replace('T', ' ');
  return list.map((s) => s.day).sort().pop() || 'not shown';
}

const LOG_FILE = path.join(__dirname, 'naukri-refresh.log');

/** Same log and line format as before, now with rotation: one older file is kept. */
function appendLog(msg) {
  try { if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, path.join(__dirname, 'naukri-refresh.old.log')); } catch {}
  fs.appendFileSync(LOG_FILE, `[${new Date().toLocaleString()}] ${msg}\n`, { mode: 0o600 });
}

module.exports = { watch, judge, steady, describe, appendLog, dayFromText, parseValue, scan };
