/** Reads the settings in .env. Every setting has a default, so .env is optional. */
const fs = require('fs');
const os = require('os');
const path = require('path');

function loadEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const E = loadEnv(path.join(__dirname, '.env'));
const g = (k, d = '') => (E[k] != null && E[k] !== '' ? E[k] : (process.env[k] || d));

const naukriProfileUrl = g('NAUKRI_PROFILE_URL', 'https://www.naukri.com/mnjuser/profile');
const timezone = g('TIMEZONE', 'Asia/Kolkata');

const runTimes = [...new Set(g('RUN_TIMES', '08:00,11:00,14:00,16:00').split(',').map((t) => t.trim()).filter(Boolean))].sort();
for (const t of runTimes) {
  if (!/^([01]\d|2[0-3]):[0-5][05]$/.test(t)) throw new Error(`RUN_TIMES: "${t}" must be 24-hour HH:MM with minutes in multiples of 5`);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const runDays = g('RUN_DAYS', 'Mon,Tue,Wed,Thu,Fri').split(',').map((d) => d.trim()).filter(Boolean);
for (const d of runDays) if (!DAYS.includes(d)) throw new Error(`RUN_DAYS: "${d}" must be one of ${DAYS.join(', ')}`);

// Brave if it is installed, otherwise null and Google Chrome is used.
const browserPath = [
  g('BROWSER_PATH'),
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  path.join(os.homedir(), 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser'),
].find((p) => p && fs.existsSync(p)) || null;

// Optional daily resume upload. A relative name is looked up in this folder.
const uploadResume = /^(true|yes|1)$/i.test(g('UPLOAD_RESUME'));
const resumePath = g('RESUME_FILE') ? path.resolve(__dirname, g('RESUME_FILE')) : '';

module.exports = { naukriProfileUrl, timezone, runTimes, runDays, browserPath, uploadResume, resumePath };
