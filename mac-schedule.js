/**
 * macOS replacement for the Windows Task Scheduler setup.
 *
 * launchd starts this every 5 minutes, at login and on wake (see setup-schedule.sh).
 * It exits at once unless a RUN_TIMES slot is due, then runs naukri-profile-refresh.js.
 *
 *   node mac-schedule.js            what launchd runs
 *   node mac-schedule.js --status   next run, last run and any pause
 *
 * Rules:
 *   - only the latest missed time of the day runs, once; nothing carries past midnight
 *   - once Save has been pressed at or after a slot's time, that slot is never run again
 *   - page and network problems are tried up to 3 times, 10 minutes apart
 *   - an expired session, a verification page or a refusal pauses everything until a
 *     login, check or manual run works again
 */
const fs = require("fs");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

const STATE_FILE = path.join(__dirname, ".mac-schedule-state.json");
const LAST_RUN_FILE = path.join(__dirname, ".naukri-last-run.json");
const LOCK_FILE = path.join(__dirname, ".naukri-refresh.lock");
const STOP_FILE = path.join(__dirname, ".schedule-stopped"); // present = stopped from the dashboard
const MAX_ATTEMPTS = 3;
const RETRY_MS = 10 * 60 * 1000;
const EXIT_BUSY = 75;

/** "YYYY-MM-DDTHH:MM[:SS]" in the given timezone. These compare correctly as text. */
function stamp(date, timeZone, seconds = false) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}${seconds ? ":" + p.second : ""}`;
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
};
const writeJson = (file, data) => {
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Is "YYYY-MM-DD" a day the schedule runs on? */
const runsOn = (day, { runDays }) => !runDays || runDays.includes(DAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]);

function latestSlot(now, cfg) {
  const n = stamp(now, cfg.timezone), day = n.slice(0, 10);
  if (!runsOn(day, cfg)) return null;
  return cfg.runTimes.map((t) => `${day}T${t}`).filter((s) => s <= n).pop() || null;
}
function nextSlot(now, cfg) {
  const n = stamp(now, cfg.timezone);
  for (let i = 0; i < 8; i++) {
    const day = new Date(Date.parse(`${n.slice(0, 10)}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10);
    const slot = runsOn(day, cfg) && cfg.runTimes.map((t) => `${day}T${t}`).find((s) => s > n);
    if (slot) return slot;
  }
  return null;
}

/**
 * Pure decision. `last` is what naukri-profile-refresh.js recorded about its latest run.
 * @returns {{action: 'idle'|'covered'|'wait'|'giveup'|'paused'|'run', slot, attempt, missed}}
 */
function decide(now, state, last, cfg) {
  const slot = latestSlot(now, cfg);
  if (!slot || (state.lastSlot && slot <= state.lastSlot)) return { action: "idle" };
  // Also true after a crash, because the time is written just before Save is pressed.
  if (last && last.saveStartedAt && stamp(new Date(last.saveStartedAt), cfg.timezone) >= slot) return { action: "covered", slot };
  if (state.paused && !(last && last.ok && last.at > state.paused.at)) return { action: "paused", slot };
  const a = state.attempt && state.attempt.slot === slot ? state.attempt : { count: 0, at: 0 };
  if (a.count >= MAX_ATTEMPTS) return { action: "giveup", slot };
  const since = now.getTime() - a.at;
  if (a.count && since >= 0 && since < RETRY_MS) return { action: "wait", slot };
  const missed = a.count ? [] : cfg.runTimes.map((t) => `${slot.slice(0, 10)}T${t}`)
    .filter((s) => s < slot && (!state.lastSlot || s > state.lastSlot));
  return { action: "run", slot, attempt: a.count + 1, missed };
}

function processStart(pid) {
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return ""; }
}

/** Is a run or a login using the browser right now? */
function isRunning() {
  const owner = readJson(LOCK_FILE);
  return Boolean(owner && owner.started && processStart(owner.pid) === owner.started);
}

/** Forget times that have already passed, so a change never sets off a run by itself. */
function skipToNow(cfg, now = new Date(), { unpause = false } = {}) {
  const s = readJson(STATE_FILE) || {};
  const lastSlot = [s.lastSlot, latestSlot(now, cfg)].filter(Boolean).sort().pop() || null;
  writeJson(STATE_FILE, { lastSlot, ...(s.paused && !unpause ? { paused: s.paused } : {}) });
}

/** One browser per profile at a time. Returns false while another live run holds it. */
function acquireLock() {
  const mine = JSON.stringify({ pid: process.pid, started: processStart(process.pid) });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(LOCK_FILE, mine, { flag: "wx", mode: 0o600 });
      process.once("exit", () => {
        try { if (fs.readFileSync(LOCK_FILE, "utf8") === mine) fs.unlinkSync(LOCK_FILE); } catch {}
      });
      return true;
    } catch (e) { if (e.code !== "EEXIST") throw e; }
    const owner = readJson(LOCK_FILE);
    if (!owner) {
      try { if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs < 60000) return false; } catch {}
    } else if (owner.started && processStart(owner.pid) === owner.started) return false;
    try { fs.unlinkSync(LOCK_FILE); } catch {}
  }
  return false;
}

function notify(text) {
  if (process.platform !== "darwin") return;
  spawnSync("/usr/bin/osascript", ["-e", 'on run argv\ndisplay notification (item 1 of argv) with title "Naukri refresh"\nend run', text], { timeout: 10000 });
}

const runRefresh = (slot, attempt) =>
  // Minimised first; retries use a normal window in case minimising was the problem.
  spawnSync(process.execPath, [path.join(__dirname, "naukri-profile-refresh.js"), `--slot=${slot}`, ...(attempt > 1 ? ["--show"] : [])], { stdio: "ignore", timeout: 8 * 60 * 1000 }).status;

function tick(cfg, { now = new Date(), run = runRefresh, log, tell = notify }) {
  if (fs.existsSync(STOP_FILE)) return "stopped";
  let state = readJson(STATE_FILE);
  if (!state) {
    // First tick after installing: begin with the next scheduled time.
    writeJson(STATE_FILE, { lastSlot: latestSlot(now, cfg) });
    return "initialised";
  }
  const latest = readJson(LAST_RUN_FILE);
  const plan = decide(now, state, latest, cfg);
  const { action, slot } = plan;
  if (action === "idle" || action === "wait") return action;
  if (action === "covered") {
    // A failed manual save must not clear a pause.
    writeJson(STATE_FILE, { lastSlot: slot, ...(state.paused && !latest.ok ? { paused: state.paused } : {}) });
    log(`SCHEDULE: ${slot} already covered, Save was pressed at or after that time. Not repeating it.`);
    return action;
  }
  if (action === "paused") {
    const today = slot.slice(0, 10);
    if (state.paused.reminded !== today) {
      writeJson(STATE_FILE, { ...state, paused: { ...state.paused, reminded: today } });
      tell(`Still paused. ${state.paused.message}`);
    }
    return action;
  }
  if (action === "giveup") {
    writeJson(STATE_FILE, { lastSlot: slot });
    log(`SCHEDULE: ${slot} given up after ${MAX_ATTEMPTS} attempts.`);
    tell(`The ${slot.slice(11)} run failed ${MAX_ATTEMPTS} times. Waiting for the next one.`);
    return action;
  }

  if (plan.missed.length) log(`SCHEDULE: missed ${plan.missed.map((s) => s.slice(11)).join(", ")} (Mac asleep, off or logged out). Running only ${slot.slice(11)}.`);
  state = { lastSlot: state.lastSlot, attempt: { slot, count: plan.attempt, at: now.getTime() } };
  writeJson(STATE_FILE, state); // before the run, so a crash still counts as an attempt
  const started = Date.now();
  const code = run(slot, plan.attempt);
  if (code === EXIT_BUSY) {
    // A login or manual run is using the browser: look again on the next tick.
    state.attempt.count--; state.attempt.at = 0;
    writeJson(STATE_FILE, state);
    return "busy";
  }
  const last = readJson(LAST_RUN_FILE);
  const fresh = last && last.at >= started ? last : { ok: false, kind: "crash", error: "The run stopped unexpectedly", saveStartedAt: last && last.saveStartedAt };
  const saved = fresh.saveStartedAt >= started;

  if (fresh.ok) { writeJson(STATE_FILE, { lastSlot: slot }); return "done"; }
  const fix = {
    session: "Log in again: node naukri-profile-refresh.js login",
    verification: "Naukri asks for verification. Complete it yourself: node naukri-profile-refresh.js login",
    blocked: "Naukri refused access. See the macOS section of README.md before trying again",
    layout: plan.attempt >= MAX_ATTEMPTS || saved ? "Naukri may have changed its page. Test it: node naukri-profile-refresh.js check" : null,
  }[fresh.kind];
  if (fix) {
    writeJson(STATE_FILE, { ...(saved ? { lastSlot: slot } : state), attempt: null, paused: { at: Date.now(), message: fix, reminded: slot.slice(0, 10) } });
    log(`SCHEDULE: paused. ${fix}`);
    tell(`Paused. ${fix}`);
    return "paused";
  }
  if (saved || fresh.kind === "config" || fresh.kind === "verify" || plan.attempt >= MAX_ATTEMPTS) {
    writeJson(STATE_FILE, { lastSlot: slot });
    tell(`The ${slot.slice(11)} run failed. ${fresh.error}`);
    return "failed";
  }
  return "retry";
}

function status(cfg) {
  const s = readJson(STATE_FILE), last = readJson(LAST_RUN_FILE);
  const paused = s && s.paused && !(last && last.ok && last.at > s.paused.at);
  console.log(`Run times:       ${cfg.runTimes.join(", ")} ${cfg.timezone}, ${cfg.runDays.join(" ")}`);
  console.log(`Next run:        ${fs.existsSync(STOP_FILE) ? "none, the schedule is stopped" : (nextSlot(new Date(), cfg) || "none").replace("T", " ")}`);
  console.log(`State:           ${paused ? `PAUSED. ${s.paused.message}` : "not paused"}`);
  if (!last) return console.log("Last run:        none yet");
  console.log(`Last run:        ${stamp(new Date(last.at), cfg.timezone, true).replace("T", " ")} (${last.mode})${last.error ? ` failed: ${last.error}` : ""}`);
  if (last.save) console.log(`Headline save:   ${last.save}\nProfile refresh: ${last.refresh}`);
}

module.exports = { stamp, decide, tick, latestSlot, nextSlot, isRunning, skipToNow, acquireLock, readJson, writeJson, STATE_FILE, LAST_RUN_FILE, STOP_FILE, EXIT_BUSY };

if (require.main === module) {
  process.umask(0o077);
  const cfg = require("./config");
  if (process.argv.includes("--status")) status(cfg);
  else if (process.argv.includes("--ready")) {
    // setup-schedule.sh asks this before installing: has a supervised save worked?
    const last = readJson(LAST_RUN_FILE);
    const ready = Boolean(last && last.ok && last.save && last.save.startsWith("SUCCESS"));
    console.log(last && last.save ? `Headline save:   ${last.save}\nProfile refresh: ${last.refresh}` : "No supervised save has been made yet.");
    process.exitCode = ready ? 0 : 1;
  }
  else {
    const { appendLog } = require("./naukri-freshness");
    tick(cfg, { log: appendLog });
  }
}
