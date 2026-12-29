/** Pure helpers for naukri-profile-refresh.js — no browser, so they're testable. */

/** Full stop at the end? Remove it (all of them, if several). None? Add one. Nothing else changes. */
const toggleFullStop = (current) => {
  const cur = String(current).trim();
  return cur.endsWith('.') ? cur.replace(/[.\s]+$/, '') : cur + '.';
};

/**
 * True when the profile's resume was uploaded today.
 * Parses the date that directly follows "Uploaded on" instead of testing today's
 * date against the whole surrounding block — the block also carries the profile's
 * "last updated" date, which the hourly headline edit sets to today, so the old
 * check read "up-to-date" every run and the daily re-upload never fired.
 */
const uploadedToday = (text, now = new Date()) => {
  const m = /Uploaded on\s*:?\s*([A-Za-z]{3,9})\s+0?(\d{1,2}),?\s+(\d{4})/i.exec(String(text));
  if (!m) return false; // can't tell → re-upload and verify
  const d = new Date(`${m[1]} ${m[2]}, ${m[3]}`);
  return !isNaN(d) && d.toDateString() === now.toDateString();
};

module.exports = { toggleFullStop, uploadedToday };
