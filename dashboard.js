/**
 * A small page on this Mac to see the logs and manage the schedule.
 *
 *   npm run dashboard     opens http://127.0.0.1:4747 in your browser
 *
 * Only this computer can reach it. Started that way, it closes 10 minutes after the page was
 * last open. "npm run dashboard:always" keeps it on, so the address always works.
 * The schedule does not depend on it.
 */
const fs = require("fs");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const S = require("./mac-schedule");

const PORT = Number(process.env.DASHBOARD_PORT) || 4747;
const URL_ = `http://127.0.0.1:${PORT}`;
const ENV_FILE = path.join(__dirname, ".env");
const IDLE_MS = 10 * 60 * 1000;

const settings = () => { delete require.cache[require.resolve("./config")]; return require("./config"); };

function saveSetting(key, value) {
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
  const re = new RegExp(`^${key}=.*$`, "m");
  const line = `${key}=${value}`;
  fs.writeFileSync(ENV_FILE, re.test(text) ? text.replace(re, () => line) : `${text.replace(/\n?$/, "\n")}${line}\n`, { mode: 0o600 });
}

/** The log as one entry per run, newest first. */
function readRuns() {
  const text = ["naukri-refresh.old.log", "naukri-refresh.log"].map((f) => { try { return fs.readFileSync(path.join(__dirname, f), "utf8"); } catch { return ""; } }).join("");
  const runs = [];
  for (const line of text.split("\n")) {
    const m = /^\[(.+?)\] (HEADLINE SAVE|PROFILE REFRESH|ERROR|SCHEDULE|RESUME)(.*?): (.*)$/.exec(line);
    if (!m) continue;
    const [, at, type, extra, rest] = m;
    if (type === "HEADLINE SAVE") {
      const p = /^(.*?) \| scheduled (\S+) \| before "(.*)" \| now "(.*)"$/.exec(rest);
      if (p) runs.push({ at, kind: p[1].startsWith("SUCCESS") ? "ok" : "unsure", save: p[1], slot: p[2], before: p[3], now: p[4] });
    } else if (type === "PROFILE REFRESH") {
      const last = runs[runs.length - 1];
      if (last && last.save) last.refresh = rest;
    } else if (type === "ERROR") {
      runs.push({ at, kind: "failed", save: rest.replace(/ \(screenshots:.*$/, ""), slot: (/scheduled (\S+)/.exec(extra) || [])[1] });
    } else runs.push({ at, kind: "note", save: rest });
  }
  return runs.reverse().slice(0, 200);
}

function installed() {
  return spawnSync("launchctl", ["print", `gui/${process.getuid()}/com.naukri-update.refresh`], { stdio: "ignore" }).status === 0;
}

function state() {
  const cfg = settings();
  const s = S.readJson(S.STATE_FILE) || {}, last = S.readJson(S.LAST_RUN_FILE);
  const stopped = fs.existsSync(S.STOP_FILE);
  return {
    installed: installed(), stopped, running: S.isRunning(),
    paused: s.paused && !(last && last.ok && last.at > s.paused.at) ? s.paused.message : null,
    times: cfg.runTimes, days: cfg.runDays, timezone: cfg.timezone,
    next: S.nextSlot(new Date(), cfg), runs: readRuns(),
  };
}

const actions = {
  stop() { fs.writeFileSync(S.STOP_FILE, ""); },
  start() {
    S.skipToNow(settings(), new Date(), { unpause: true });
    fs.rmSync(S.STOP_FILE, { force: true });
  },
  run() {
    if (S.isRunning()) throw new Error("A run is already in progress.");
    spawn(process.execPath, [path.join(__dirname, "naukri-profile-refresh.js")], { cwd: __dirname, detached: true, stdio: "ignore" }).unref();
  },
  save({ times, days }) {
    if (S.isRunning()) throw new Error("A run is in progress. Try again in a minute.");
    const all = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    if (!Array.isArray(times) || !times.length) throw new Error("Add at least one time.");
    if (!Array.isArray(days) || !days.length) throw new Error("Choose at least one day. To pause everything, use Stop.");
    for (const t of times) if (!/^([01]\d|2[0-3]):[0-5][05]$/.test(t)) throw new Error("Each time needs minutes in steps of 5, such as 08:00 or 14:35.");
    if (!days.every((d) => all.includes(d))) throw new Error("Unknown day.");
    saveSetting("RUN_TIMES", [...new Set(times)].sort().join(","));
    saveSetting("RUN_DAYS", all.filter((d) => days.includes(d)).join(","));
    S.skipToNow(settings());
  },
};

function serve() {
  process.umask(0o077);
  const token = crypto.randomBytes(24).toString("hex");
  let seen = Date.now();
  const server = http.createServer((q, r) => {
    const send = (code, type, body) => {
      r.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
      r.end(body);
    };
    const json = (code, data) => send(code, "application/json", JSON.stringify(data));
    // Other websites open in your browser must not be able to use this page.
    if (q.headers.host !== `127.0.0.1:${PORT}`) return send(403, "text/plain", "Forbidden");
    seen = Date.now();
    if (q.method === "GET" && q.url === "/") return send(200, "text/html; charset=utf-8", fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8").replace("__TOKEN__", token));
    if (q.headers["x-token"] !== token) return json(403, { error: "This page is out of date. Reload it." });
    if (q.method === "GET" && q.url === "/api/state") { try { return json(200, state()); } catch (e) { return json(500, { error: e.message }); } }
    const action = q.method === "POST" && /^\/api\/(stop|start|run|save)$/.exec(q.url);
    if (!action) return json(404, { error: "Not found" });
    let body = "";
    q.on("data", (c) => { body += c; if (body.length > 10000) q.destroy(); });
    q.on("end", () => {
      try { actions[action[1]](body ? JSON.parse(body) : {}); json(200, state()); } catch (e) { json(400, { error: e.message }); }
    });
  });
  server.on("error", () => process.exit(0)); // already open
  server.listen(PORT, "127.0.0.1");
  if (!process.argv.includes("--always")) setInterval(() => { if (Date.now() - seen > IDLE_MS) process.exit(0); }, 30000);
}

async function open() {
  spawn(process.execPath, [__filename, "--serve"], { cwd: __dirname, detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await fetch(URL_).then((r) => r.ok, () => false)) {
      console.log(`Dashboard: ${URL_}\nYou can close this Terminal window.`);
      if (process.platform === "darwin") spawnSync("/usr/bin/open", [URL_]);
      return;
    }
  }
  console.error("The dashboard did not start.");
  process.exitCode = 1;
}

if (process.argv.includes("--serve")) serve(); else open();
