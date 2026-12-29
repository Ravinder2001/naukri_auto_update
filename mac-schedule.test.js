/** Schedule and date rules only. No browser. Runs in a temporary copy. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "naukri-test-")));
for (const f of ["mac-schedule.js", "naukri-freshness.js"]) {
  fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
}
const cleanUp = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
test.after(cleanUp);
process.once("SIGINT", () => { try { cleanUp(); } catch {} process.exit(130); });

const S = require(path.join(dir, "mac-schedule.js"));
const F = require(path.join(dir, "naukri-freshness.js"));
const cfg = { runTimes: ["08:00", "11:00", "14:00", "16:00"], timezone: "Asia/Kolkata" };
const D = "2026-12-30";
const ist = (t, d = D) => new Date(`${d}T${t}:00+05:30`);

// ------------------------------------------------------------------ schedule rules
let runs, lines, told;
const reset = (state = { lastSlot: "2026-12-29T16:00" }, last = null) => {
  runs = []; lines = []; told = [];
  fs.rmSync(S.LAST_RUN_FILE, { force: true });
  if (state) S.writeJson(S.STATE_FILE, state); else fs.rmSync(S.STATE_FILE, { force: true });
  if (last) S.writeJson(S.LAST_RUN_FILE, last);
};
/** `outcome` stands in for the refresh script; at() is the simulated clock. */
const at = (now, outcome = { ok: true }, pressed = true) => S.tick(cfg, {
  now, log: (l) => lines.push(l), tell: (t) => told.push(t),
  run: (slot) => {
    runs.push(slot.slice(11));
    if (outcome === "busy") return S.EXIT_BUSY;
    if (outcome === "crash") return null;
    const prev = S.readJson(S.LAST_RUN_FILE) || {};
    S.writeJson(S.LAST_RUN_FILE, { saveStartedAt: prev.saveStartedAt, ...(pressed ? { saveStartedAt: Date.now() } : {}), at: Date.now(), error: "x", ...outcome });
    return outcome.ok ? 0 : 1;
  },
});
// The mock writes real clock times, so drop them where the simulated clock moves on.
const forget = () => fs.rmSync(S.LAST_RUN_FILE, { force: true });

test("a whole day of 5-minute checks gives exactly four runs", () => {
  reset();
  for (let m = 0; m < 1440; m += 5) { at(new Date(ist("00:00").getTime() + m * 60000)); forget(); }
  assert.deepEqual(runs, cfg.runTimes);
});
test("asleep from 07:00 to 12:00: only 11:00 runs, once, then 14:00 as normal", () => {
  reset();
  at(ist("12:00")); forget(); at(ist("12:05")); at(ist("12:10"));
  assert.deepEqual(runs, ["11:00"]);
  assert.match(lines[0], /missed 08:00/);
  at(ist("14:00"));
  assert.deepEqual(runs, ["11:00", "14:00"]);
});
test("nothing carries past midnight", () => { reset({ lastSlot: "2026-12-29T11:00" }); assert.equal(at(ist("00:30")), "idle"); });
test("turning the schedule on does not run an earlier time", () => { reset(null); assert.equal(at(ist("15:00")), "initialised"); assert.equal(at(ist("15:05")), "idle"); assert.deepEqual(runs, []); });
test("network problems: three attempts, 10 minutes apart", () => {
  reset();
  const no = { ok: false, kind: "network" };
  assert.deepEqual(["08:00", "08:05", "08:10", "08:20", "08:30"].map((t) => at(ist(t), no, false)), ["retry", "wait", "retry", "failed", "idle"]);
});
test("an error after Save was pressed is not retried", () => { reset(); assert.equal(at(ist("08:00"), { ok: false, kind: "network" }), "failed"); forget(); assert.equal(at(ist("08:20")), "idle"); assert.equal(runs.length, 1); });
test("a crash after Save was pressed is not repeated", () => {
  reset({ lastSlot: "2026-12-29T16:00", attempt: { slot: `${D}T08:00`, count: 1, at: ist("08:00").getTime() } }, { ok: false, kind: "crash", at: ist("08:01").getTime(), saveStartedAt: ist("08:01").getTime() });
  assert.equal(at(ist("08:15")), "covered"); assert.equal(at(ist("08:20")), "idle"); assert.deepEqual(runs, []);
});
test("a manual save at 08:03 covers a pending 08:00", () => { reset(undefined, { ok: true, at: ist("08:03").getTime(), saveStartedAt: ist("08:03").getTime() }); assert.equal(at(ist("08:05")), "covered"); assert.deepEqual(runs, []); });
test("a manual save before 08:00 does not cancel 08:00", () => { reset(undefined, { ok: true, at: 1, saveStartedAt: ist("07:50").getTime() }); at(ist("08:00")); assert.deepEqual(runs, ["08:00"]); });
test("repeated crashes stop after three attempts", () => { reset(); for (const t of ["08:00", "08:10", "08:20", "08:30", "08:40"]) at(ist(t), "crash"); assert.equal(runs.length, 3); });
test("a login in progress does not use up an attempt", () => { reset(); assert.equal(at(ist("08:00"), "busy"), "busy"); at(ist("08:05")); assert.equal(runs.length, 2); });
for (const kind of ["session", "verification", "blocked"]) {
  test(`${kind}: pauses at once, continues only after something works`, () => {
    reset();
    assert.equal(at(ist("08:00"), { ok: false, kind }, false), "paused");
    assert.equal(at(ist("11:00")), "paused");
    assert.equal(runs.length, 1); assert.equal(told.length, 1);
    S.writeJson(S.LAST_RUN_FILE, { ok: true, mode: "login", at: Date.now() + 1000 });
    at(ist("11:05"));
    assert.deepEqual(runs, ["08:00", "11:00"]);
  });
}
test("a failed manual save does not clear a pause", () => {
  reset({ lastSlot: null, paused: { at: 1, message: "m", reminded: D } }, { ok: false, kind: "blocked", at: 2, saveStartedAt: ist("08:02").getTime() });
  assert.equal(at(ist("08:05")), "covered"); assert.equal(at(ist("11:00")), "paused");
});

const weekdays = { ...cfg, runDays: ["Mon", "Tue", "Wed", "Thu", "Fri"] };
test("nothing runs on Saturday or Sunday; Friday 16:00 is followed by Monday 08:00", () => {
  const seen = [];
  for (let m = 0; m < 7 * 1440; m += 5) { // Thu 31 Dec 2026 to Wed 6 Jan 2027
    const now = new Date(ist("00:00", "2026-12-31").getTime() + m * 60000);
    const p = S.decide(now, { lastSlot: seen[seen.length - 1] || null }, null, weekdays);
    if (p.action === "run") seen.push(p.slot);
  }
  assert.equal(seen.length, 20);
  assert.ok(!seen.some((s) => /2027-01-0[23]/.test(s)));
  assert.equal(S.nextSlot(ist("16:30", "2027-01-01"), weekdays), "2027-01-04T08:00");
});
test("stopped: nothing runs, and starting again does not run a time that has passed", () => {
  reset();
  fs.writeFileSync(S.STOP_FILE, "");
  assert.equal(at(ist("08:00")), "stopped");
  fs.unlinkSync(S.STOP_FILE);
  S.skipToNow(cfg, ist("11:30"), { unpause: true });
  assert.equal(at(ist("11:35")), "idle"); at(ist("14:00"));
  assert.deepEqual(runs, ["14:00"]);
});

// ------------------------------------------------------------ last-updated evidence
test("reads the last-updated text", () => {
  const day = (t) => F.dayFromText(t, ist("00:30"), cfg.timezone);
  assert.deepEqual(["Profile last updated - Today", "Profile last updated - Yesterday", "Profile last updated - 05Dec, 2026", "Uploaded on Dec 7, 2026"].map(day), [D, "2026-12-29", "2026-12-05", null]);
});
test("a refresh is VERIFIED only when a trusted value moved", () => {
  const t = (ms) => ({ kind: "updated", day: D, ms }), d = (day) => ({ kind: "updated", day, ms: null });
  const j = (b, a, ids = ["x"]) => F.judge(b, a, ids, D).refresh;
  assert.equal(j({ x: t(1) }, { x: t(2) }), "VERIFIED");
  assert.equal(j({ x: t(1) }, { x: t(1) }), "NOT REGISTERED");
  assert.equal(j({ x: d("2026-12-01") }, { x: d(D) }), "VERIFIED");
  assert.equal(j({ x: d("2026-12-01") }, { x: d("2026-12-01") }), "NOT REGISTERED");
  assert.equal(j({ x: d(D) }, { x: d(D) }), "NOT VERIFIED");
  assert.equal(j({ x: t(1) }, { x: t(2) }, []), "NOT VERIFIED");
});
