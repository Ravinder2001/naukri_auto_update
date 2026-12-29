/**
 * Naukri Profile Refresh — keeps your resume headline, adds or removes the full stop at its end, and
 * reports separately whether Naukri registered a profile update.
 *
 *   npm run update                           save now; asks you to log in when needed
 *   node naukri-profile-refresh.js login     only log in, in the separate Brave profile
 *   node naukri-profile-refresh.js check     test the session; changes nothing
 *
 * On macOS, mac-schedule.js runs it at RUN_TIMES. The script stops if Naukri refuses access or asks for verification.
 *
 * With UPLOAD_RESUME=true it also re-uploads the resume PDF whenever the "Uploaded on"
 * date shown on the profile is not today's date.
 */
const { chromium } = require("playwright-core");
const path = require("path");
const fs = require("fs");
const dns = require("dns").promises;
const { spawn } = require("child_process");
const { naukriProfileUrl, resumePath, timezone, browserPath, uploadResume } = require("./config"); // all settings come from .env
const { uploadedToday, toggleFullStop } = require("./naukri-helpers");
const { watch, steady, judge, describe, appendLog } = require("./naukri-freshness");
const { stamp, acquireLock, readJson, writeJson, LAST_RUN_FILE, EXIT_BUSY } = require("./mac-schedule");

const STARTED = Date.now();
let headline = ""; // worked out from the headline already on Naukri
const PROFILE_URL = naukriProfileUrl;

const PROFILE_DIR = path.join(__dirname, ".naukri-chrome-profile");
const ERROR_SHOT = path.join(__dirname, "naukri-refresh-error.png");
const RESUME_PATH = resumePath; // set RESUME_FILE in .env to change which PDF is uploaded
const LOGIN_MODE = process.argv[2] === "login";
// Re-upload the CV even when the profile already shows today's date — needed when
// you swap in a different PDF, since the date check alone would skip it.
const FORCE_CV = process.argv.includes("--force-cv");

const log = (msg) => {
  if (!BY_HAND) console.log(msg);
  appendLog(msg);
};

const onProfile = (url) => url.pathname.startsWith("/mnjuser");

// Tests run without windows. This works only for the mock page on this computer.
const TEST_HEADLESS = process.env.REFRESH_TEST_HEADLESS === "1" && new URL(PROFILE_URL).hostname === "127.0.0.1";

const RUN_LIMIT_MS = 5 * 60 * 1000;
const slotArg = process.argv.find((a) => a.startsWith("--slot="));
const SLOT = slotArg ? slotArg.slice(7) : null; // set by mac-schedule.js
const CHECK_ONLY = process.argv[2] === "check";
const BY_HAND = !SLOT && !CHECK_ONLY && !LOGIN_MODE; // npm run update: visible, and may ask you to log in
const MODE = SLOT ? "scheduled" : CHECK_ONLY ? "check" : LOGIN_MODE ? "login" : "manual";

/**
 * kind: session | verification | blocked   needs you
 *       layout | network                   may pass on a retry
 *       verify | config                    this run failed
 */
class RefreshError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/** What happened, for mac-schedule.js. The time Save was last pressed is always kept. */
const record = (fields) => {
  const prev = readJson(LAST_RUN_FILE) || {};
  writeJson(LAST_RUN_FILE, { saveStartedAt: prev.saveStartedAt, at: Date.now(), mode: MODE, slot: SLOT, ...fields });
};

const sameText = (a, b) => {
  const n = (s) => String(s).normalize("NFC").replace(/\s+/g, " ").trim();
  return n(a) === n(b);
};
const cleanError = (e) =>
  String(e.message).split("\n")[0].replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, "$1").slice(0, 300);

/**
 * Brave reopens the tabs of its last session. Each run would then start with every
 * earlier run's tabs, plus one more. Forget the tab list; cookies are stored elsewhere.
 */
const forgetTabs = () => fs.rmSync(path.join(PROFILE_DIR, "Default", "Sessions"), { recursive: true, force: true });

/** You log in, in the same window that then does the update. */
async function waitForLogin(page) {
  console.log("\nPlease log in to Naukri in the Brave window that just opened.");
  console.log("Use that window as it is: do not switch or add a Brave profile, and do not close it.");
  console.log("The update continues by itself after you log in.\n");
  try {
    await page.waitForURL((u) => (u.hostname === new URL(PROFILE_URL).hostname || u.hostname.endsWith(".naukri.com")) && onProfile(u), { timeout: 10 * 60 * 1000, waitUntil: "domcontentloaded" });
  } catch {
    throw new RefreshError("session", page.isClosed() ? "The window was closed before the login finished" : "No login within 10 minutes");
  }
  console.log("Logged in. Continuing...");
}

/** Stops on anything other than the signed-in profile. Nothing here tries to get past a check. */
async function assertUsable(page, response) {
  const at = new URL(page.url());
  const status = response ? response.status() : 0;
  if (status === 403 || status === 429 || /access denied/i.test(await page.title().catch(() => "")))
    throw new RefreshError("blocked", `Naukri refused access${status ? ` (HTTP ${status})` : ""}`);
  const challenge = page.locator('iframe[src*="captcha" i]:visible, iframe[src*="challenges.cloudflare.com"]:visible, iframe[title*="challenge" i]:visible');
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  if ((await challenge.count()) || /verify (that )?you are (a )?human|unusual (traffic|activity)|complete the captcha/i.test(text))
    throw new RefreshError("verification", "Naukri is asking for verification");
  if (at.hostname !== new URL(PROFILE_URL).hostname && !at.hostname.endsWith(".naukri.com"))
    throw new RefreshError("network", "Reached another site instead of Naukri (possibly a Wi-Fi sign-in page)");
  if (!onProfile(at)) throw new RefreshError("session", "Not logged in to Naukri");
  if (status >= 500) throw new RefreshError("network", `Naukri returned a server error (HTTP ${status})`);
}

/** Load the profile, note its dates, and open the headline editor. */
async function openEditor(page, dates) {
  dates.reset();
  let response;
  try {
    response = await page.goto(PROFILE_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  } catch (e) {
    throw new RefreshError("network", `Could not load Naukri: ${cleanError(e)}`);
  }
  await assertUsable(page, response);
  const textarea = page.locator("#resumeHeadlineTxt");
  try {
    // Resume headline widget → pencil icon → textarea → save
    const editIcon = page.locator('#lazyResumeHead span.edit.icon, [data-ga-track*="resumeHeadline"] .edit');
    await editIcon.first().waitFor({ timeout: 30000 });
    await editIcon.first().click();
    await textarea.waitFor({ timeout: 15000 });
  } catch {
    await assertUsable(page, null); // it may have moved to a login or verification page
    throw new RefreshError("layout", "Could not find the headline editor. The page may have changed");
  }
  let value = await textarea.inputValue();
  for (let i = 0; !value.trim() && i < 10; i++) {
    await page.waitForTimeout(300);
    value = await textarea.inputValue();
  }
  return { textarea, value: value.trim(), dates: await dates.read() };
}

/** Did a request carrying the headline go out, and how did Naukri answer it? */
function watchSave(page) {
  const seen = { sent: false, status: null };
  const forms = [headline, JSON.stringify(headline).slice(1, -1), encodeURIComponent(headline), new URLSearchParams({ x: headline }).toString().slice(2)];
  const isSave = (req) => {
    const host = new URL(req.url()).hostname;
    if (req.method() === "GET" || (host !== new URL(PROFILE_URL).hostname && !host.endsWith(".naukri.com"))) return false;
    const body = (req.postData() || "").replace(/\\u([0-9a-f]{4})/gi, (_, x) => String.fromCharCode(parseInt(x, 16)));
    return forms.some((f) => body.includes(f));
  };
  page.on("request", (r) => { if (isSave(r)) seen.sent = true; });
  page.on("response", (r) => { if (isSave(r.request())) seen.status = r.status(); });
  seen.settle = async () => {
    for (let i = 0; seen.sent && seen.status === null && i < 40; i++) await page.waitForTimeout(250);
  };
  return seen;
}

/**
 * Takes the headline on Naukri, adds or removes its final full stop, and saves it.
 * The two answers are kept apart on purpose:
 *   save     what happened to the headline
 *   refresh  whether Naukri's own last-updated value moved: see judge() in naukri-freshness.js
 */
async function saveHeadline(page, dates) {
  const first = await openEditor(page, dates);
  if (CHECK_ONLY || LOGIN_MODE) return { headline: first.value, lastUpdated: describe(first.dates, Object.keys(first.dates), timezone) };

  if (!first.value) throw new RefreshError("config", "The headline on Naukri is empty. Write one there first");
  headline = toggleFullStop(first.value);
  const max = Number(await first.textarea.getAttribute("maxlength")) || 0;
  if (max > 0 && headline.length > max) throw new RefreshError("config", `The headline would have ${headline.length} characters, Naukri allows ${max}`);

  // Load once more without saving. A date that moves here moves from visiting, not saving.
  const before = await openEditor(page, dates);
  const trusted = steady(first.dates, before.dates);
  const result = (save, saveOk, judged, after) => ({
    save, saveOk, ...judged, previous: before.value,
    updatedBefore: describe(before.dates, trusted, timezone),
    updatedAfter: after ? describe(after.dates, trusted, timezone) : "no save made",
  });

  const { textarea } = before;
  const unchanged = sameText(before.value, headline);
  const sent = watchSave(page);
  let pressed = false;
  try {
    await textarea.fill(headline);
    const save = page.getByRole("button", { name: /^save$/i }).first();
    await save.waitFor({ timeout: 15000 });
    if (unchanged && !(await save.isEnabled()))
      return result("NOT MADE (Naukri keeps Save off while the text is unchanged)", false, { refresh: "NOT REGISTERED", note: "no save was possible" });
    record({ ok: false, kind: "crash", error: "Stopped after Save was pressed", saveStartedAt: Date.now() });
    pressed = true;
    await save.click({ timeout: 15000 });
    await textarea.waitFor({ state: "hidden", timeout: 15000 });
    await sent.settle();
  } catch {
    if (pressed) await sent.settle();
    if (!(sent.status >= 400)) {
      await assertUsable(page, null);
      throw new RefreshError("layout", "Could not save in the headline editor. The page may have changed");
    }
  }
  if (sent.status === 403 || sent.status === 429) throw new RefreshError("blocked", `Naukri refused the save (HTTP ${sent.status})`);
  if (sent.status === 401) throw new RefreshError("session", "The Naukri session expired during the save");
  if (sent.status >= 400) throw new RefreshError("verify", `Naukri rejected the save (HTTP ${sent.status})`);

  // modal closing isn't proof the save stuck — reload from the server and re-read
  const today = () => stamp(new Date(), timezone).slice(0, 10);
  let after = await openEditor(page, dates);
  if (!sameText(after.value, headline))
    throw new RefreshError("verify", "save did not stick, Naukri shows a different headline after reloading");
  let judged = judge(before.dates, after.dates, trusted, today());
  if (judged.refresh === "NOT REGISTERED") {
    await page.waitForTimeout(15000); // allow for a slow update before saying so
    after = await openEditor(page, dates);
    judged = judge(before.dates, after.dates, trusted, today());
  }
  // With unchanged text, reading it back proves nothing: only the accepted request does.
  if (!unchanged) return result("SUCCESS (text changed, read back after reload)", true, judged, after);
  if (sent.status) return result("SUCCESS (unchanged text, Naukri accepted the save)", true, judged, after);
  return result("NOT CONFIRMED (Save pressed with unchanged text, but no save request was seen)", false, judged, after);
}

async function waitForNetwork() {
  // Wi-Fi often needs a few seconds after waking.
  for (let i = 0; i < 12; i++) {
    try { return await dns.lookup(new URL(PROFILE_URL).hostname); } catch { await new Promise((r) => setTimeout(r, 5000)); }
  }
  throw new RefreshError("network", "No internet connection");
}

async function minimise(ctx, page) {
  try {
    const cdp = await ctx.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await cdp.detach();
  } catch { /* stays visible, which is harmless */ }
}

(async () => {
  process.umask(0o077);
  if (!acquireLock()) {
    console.error("Another refresh or login is in progress. Try again in a minute.");
    process.exit(EXIT_BUSY);
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.chmodSync(PROFILE_DIR, 0o700); // holds the logged-in session
  let ctx = null;
  let page = null;
  let watchdog = null;
  const pressedSave = () => ((readJson(LAST_RUN_FILE) || {}).saveStartedAt || 0) >= STARTED;

  /** One Brave window with one tab, on the separate profile. */
  const start = async () => {
    forgetTabs();
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...(browserPath ? { executablePath: browserPath } : { channel: "chrome" }),
      headless: TEST_HEADLESS, // naukri blocks headless; minimised headed instead
      chromiumSandbox: true,
      viewport: { width: 1280, height: 850 },
      args: ["--no-first-run", "--no-default-browser-check"],
    });
    page = ctx.pages()[0] || (await ctx.newPage());
    let loggingIn = false; // a login may need its own pop-up window
    ctx.on("page", (p) => { if (!loggingIn) p.close().catch(() => {}); });
    for (const p of ctx.pages()) if (p !== page) await p.close().catch(() => {});
    if (SLOT && !process.argv.includes("--show")) await minimise(ctx, page);
    const dates = watch(page, { naukriProfileUrl: PROFILE_URL, timezone });
    try {
      return await saveHeadline(page, dates);
    } catch (e) {
      if (!(BY_HAND || LOGIN_MODE) || !["session", "verification"].includes(e.kind) || pressedSave()) throw e;
      loggingIn = true;
      await waitForLogin(page);
      loggingIn = false;
      return saveHeadline(page, dates);
    }
  };

  try {
    await waitForNetwork();
    if (process.platform === "darwin") {
      // Holds off idle sleep only until this process ends. No power setting is changed.
      spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    }
    // Scheduled runs get a time limit. Runs by hand may be waiting for you.
    const limit = new Promise((_, no) => {
      if (SLOT) watchdog = setTimeout(() => no(new RefreshError("network", "The run took longer than 5 minutes")), RUN_LIMIT_MS);
    });
    const r = await Promise.race([start(), limit]);

    if (LOGIN_MODE || CHECK_ONLY) {
      const { save, refresh } = readJson(LAST_RUN_FILE) || {};
      record({ ok: true, save, refresh }); // keeps the result of the last save
      console.log(`Session works.\n  Current headline: ${r.headline}\n  Last updated:     ${r.lastUpdated}`);
      return;
    }
    // The save is recorded before anything else, so a later problem cannot hide it.
    const refresh = `${r.refresh} (${r.note})`;
    record({ ok: true, save: r.save, refresh, headline: r.saveOk ? headline : r.previous });
    if (BY_HAND) {
      console.log(`\n${r.saveOk ? "SUCCESS" : "NOT VERIFIED"}: ${r.save.replace(/^[A-Z ]+\((.*)\)$/, "$1")}`);
      console.log(`Headline on Naukri: ${r.saveOk ? headline : r.previous}`);
      console.log(`Naukri's last-updated date: ${refresh}\n`);
      if (!r.saveOk) process.exitCode = 1;
    }
    log(`HEADLINE SAVE: ${r.save} | scheduled ${SLOT || "manual"} | before "${r.previous}" | now "${r.saveOk ? headline : r.previous}"`);
    log(`PROFILE REFRESH: ${refresh} | last updated before ${r.updatedBefore}, after ${r.updatedAfter}`);
    if (!uploadResume && !FORCE_CV) return;

    // ---- resume re-upload: only when the profile's "Uploaded on" date isn't today ----
    let cvMsg = "cv up-to-date";
    // Read the whole page and parse the date right after "Uploaded on" — scoping to
    // one element was unreliable, and testing today's date against the surrounding
    // block matched the profile's "last updated" date (which this very script sets
    // to today), so the re-upload never fired.
    // The resume widget renders after domcontentloaded, so wait for it to appear
    // before reading — reading straight after the reload returned a page with no
    // "Uploaded on" text at all and failed verification on a good upload.
    const pageText = async () => {
      await page
        .getByText(/Uploaded on/i)
        .first()
        .waitFor({ timeout: 30000 })
        .catch(() => {});
      return page
        .locator("body")
        .innerText({ timeout: 30000 })
        .catch(() => "");
    };
    if (FORCE_CV || !uploadedToday(await pageText())) {
      if (!fs.existsSync(RESUME_PATH))
        throw new Error(`resume file missing: ${RESUME_PATH}`);
      await page
        .locator('#attachCV, input[type="file"]')
        .first()
        .setInputFiles(RESUME_PATH);
      // verify from the server: reload and re-read the uploaded-on date. With
      // --force-cv the date is already today, so check the FILENAME instead —
      // that's the only proof the new PDF actually replaced the old one.
      await page.waitForTimeout(10000);
      await page.goto(PROFILE_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      const after = await pageText();
      // Match the full filename, not the stem: "Ankit Baghel" alone also matches the
      // OLD "Ankit Baghel Resume-1.pdf", so a failed upload would verify clean.
      // Naukri may append "-1" before the extension on re-upload, so allow that.
      const base = path.basename(RESUME_PATH);
      const stem = path.basename(RESUME_PATH, path.extname(RESUME_PATH));
      const nameRe = new RegExp(
        `${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-\\d+)?\\${path.extname(RESUME_PATH)}`,
        "i",
      );
      const ok = FORCE_CV ? nameRe.test(after) : uploadedToday(after);
      if (!ok) {
        const shown = (/Uploaded on[^\n]*/i.exec(after) || [
          '(no "Uploaded on" text found)',
        ])[0];
        throw new Error(
          `cv upload did not stick — profile shows "${shown.slice(0, 80)}"`,
        );
      }
      cvMsg = `cv re-uploaded (verified: ${base})`;
    }

    log(`RESUME: ${cvMsg}`);
  } catch (err) {
    const pages = ctx ? ctx.pages() : [];
    for (let i = 0; i < pages.length; i++) {
      await pages[i]
        .screenshot({ path: ERROR_SHOT.replace(".png", `-${i}.png`) })
        .catch(() => {});
    }
    const kind = err.kind || "unknown";
    const last = readJson(LAST_RUN_FILE);
    // A resume problem after a finished headline save is logged, but the save stands.
    if (!(last && last.save && last.at >= STARTED)) record({ ok: false, kind, error: cleanError(err) });
    log(`ERROR (${kind}), scheduled ${SLOT || "manual"}: ${cleanError(err)}${pages.length ? " (screenshots: naukri-refresh-error-*.png)" : ""}`);
    if (BY_HAND) {
      const unsure = pressedSave() && ["layout", "network", "unknown"].includes(kind);
      console.log(`\n${unsure ? "NOT VERIFIED: Save was pressed, but the result could not be checked." : "FAILED:"} ${cleanError(err)}\n`);
    }
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    if (ctx) await Promise.race([ctx.close().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
    process.exit(process.exitCode || 0);
  }
})();
