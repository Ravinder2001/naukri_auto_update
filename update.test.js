/**
 * The whole "npm run update" flow against a mock page on this computer: Brave starts, a
 * manual login lasts, the headline field is found, only the final full stop changes, the save works and is read back.
 * Temporary profile, no windows, never contacts Naukri.
 */
const test = require("node:test");
const assert = require("node:assert");
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");
const { spawn } = require("child_process");

const real = require("./config").browserPath;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "naukri-test-")));
for (const f of ["config.js", "mac-schedule.js", "naukri-freshness.js", "naukri-helpers.js", "naukri-profile-refresh.js"]) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
fs.symlinkSync(path.join(__dirname, "node_modules"), path.join(dir, "node_modules"));

let onNaukri = "Old headline", updated = "05Jan, 2026", logins = 0, sticks = true;
const server = http.createServer((q, r) => {
  const html = (b, h = {}) => { r.writeHead(200, { "content-type": "text/html; charset=utf-8", ...h }); r.end(b); };
  if (q.method === "POST") {
    let b = "";
    q.on("data", (c) => (b += c));
    return q.on("end", () => { if (sticks) { onNaukri = JSON.parse(b).headline; updated = "Today"; } r.end(); });
  }
  if (q.url.startsWith("/nlogin/done")) { logins++; r.writeHead(302, { location: "/mnjuser/homepage", "set-cookie": "sess=ok; Max-Age=99999; Path=/" }); return r.end(); }
  if (q.url.startsWith("/nlogin")) return html('Login<script>setTimeout(()=>location="/nlogin/done",1500)</script>'); // stands in for you logging in
  if (!/sess=ok/.test(q.headers.cookie || "")) { r.writeHead(302, { location: "/nlogin/login" }); return r.end(); }
  html(`<p>Profile last updated - ${updated}</p><div id="lazyResumeHead"><span class="edit icon" onclick="m.hidden=false">edit</span></div>
<div id="m" hidden><textarea id="resumeHeadlineTxt">${onNaukri}</textarea><button onclick="fetch('/save',{method:'POST',body:JSON.stringify({headline:resumeHeadlineTxt.value})}).then(()=>m.hidden=true)">Save</button></div>`);
});

/** Runs the script; `answers` are [prompt, text] in order. */
const update = (answers = []) => new Promise((done) => {
  const p = spawn(process.execPath, ["naukri-profile-refresh.js"], { cwd: dir, env: { ...process.env, REFRESH_TEST_HEADLESS: "1" } });
  let out = "";
  const on = (x) => {
    out += x;
    if (answers.length && out.includes(answers[0][0])) { p.stdin.write(answers.shift()[1] + "\n"); }
  };
  p.stdout.on("data", on); p.stderr.on("data", on);
  p.on("exit", (code) => done({ code, out }));
});

test("npm run update", { timeout: 180000 }, async (t) => {
  assert.ok(real, "Brave was not found");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  let browser = real;
  if (process.getuid() === 0) { // only on test machines: the browser sandbox does not work as root
    browser = path.join(dir, "browser.sh");
    fs.writeFileSync(browser, `#!/bin/sh\nexec "${real}" --no-sandbox "$@"\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, ".env"), `BROWSER_PATH=${browser}\nNAUKRI_PROFILE_URL=http://127.0.0.1:${server.address().port}/mnjuser/profile\n`);
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const text = 'Data Engineer | Node.js & SQL – "5 yrs"';
  onNaukri = text + "...";

  await t.test("first run: log in, remove the full stops, save, read it back", async () => {
    const r = await update();
    assert.match(r.out, /^SUCCESS: text changed/m, r.out);
    assert.equal(onNaukri, text);
  });
  await t.test("second run: the login lasted, and one full stop is added", async () => {
    const r = await update();
    assert.match(r.out, /^SUCCESS: text changed/m, r.out);
    assert.equal(onNaukri, text + ".");
    assert.doesNotMatch(r.out, /Please log in/);
    assert.equal(logins, 1);
  });
  await t.test("a save that does not stick is reported as FAILED", async () => {
    onNaukri = "Old headline"; sticks = false;
    const r = await update();
    assert.match(r.out, /^FAILED: save did not stick/m, r.out);
    assert.equal(r.code, 1);
  });
  await t.test("only one tab was open each time", () => {
    const log = JSON.parse(fs.readFileSync(path.join(dir, ".naukri-chrome-profile/Default/Preferences"), "utf8")).sessions.event_log;
    assert.deepEqual([...new Set(log.filter((e) => e.type === 2).map((e) => e.tab_count))], [1]);
  });
});
