// assets/js/pro/periods.js
// ----------------------------------------------------------------------------
// Reporting periods for recurring reviews (#782). One calculation for the
// Worker's schedules (worker/lib/pro/schedules.js) and for the reminders this
// device keeps, so both name the same period and cutoff across time zones and
// clock changes.
// ----------------------------------------------------------------------------

export const CADENCES = Object.freeze(["weekly", "monthly", "quarterly"]);
export const PERIOD_KEY = /^\d{4}-(?:W\d{2}|Q[1-4]|\d{2})$/;

const formats = new Map();   // making a formatter is slow, and a long history asks for many periods
function localParts(ms, tz) {
  if (!formats.has(tz)) formats.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }));
  const f = formats.get(tz);
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
  return p;
}
function offsetMs(ms, tz) {
  const p = localParts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** UTC time of local midnight on y-m-d in tz (exact across DST changes). */
export function localMidnight(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);
  return t;
}

function isoWeek(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const wy = t.getUTCFullYear();
  const first = new Date(Date.UTC(wy, 0, 4));
  const wk = 1 + Math.round(((t - first) / 864e5 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return { wy, wk };
}

/** The most recently closed period at `now`; its cutoff is the local start of the current period. */
export function periodOf(now, cadence, tz) {
  const ms = typeof now === "string" ? Date.parse(now) : now;
  const p = localParts(ms, tz);
  let cur, prevKey;
  if (cadence === "monthly") {
    cur = [p.year, p.month, 1];
    const py = p.month === 1 ? p.year - 1 : p.year, pm = p.month === 1 ? 12 : p.month - 1;
    prevKey = `${py}-${String(pm).padStart(2, "0")}`;
  } else if (cadence === "quarterly") {
    const q = Math.floor((p.month - 1) / 3);
    cur = [p.year, q * 3 + 1, 1];
    prevKey = q === 0 ? `${p.year - 1}-Q4` : `${p.year}-Q${q}`;
  } else if (cadence === "weekly") {
    const dow = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7; // Monday = 0
    const mon = new Date(Date.UTC(p.year, p.month - 1, p.day - dow));
    cur = [mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate()];
    const prev = new Date(Date.UTC(cur[0], cur[1] - 1, cur[2] - 7));
    const { wy, wk } = isoWeek(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate());
    prevKey = `${wy}-W${String(wk).padStart(2, "0")}`;
  } else throw new RangeError(`unknown cadence ${cadence}`);
  const cutoff = new Date(localMidnight(cur[0], cur[1], cur[2], tz)).toISOString();
  return { key: prevKey, cutoff };
}

/** The periods that closed after `since` and not after `now`, newest first; at most ten years of weeks. */
export function closedPeriods(since, now, cadence, tz) {
  const out = [], from = Date.parse(since);
  for (let p = periodOf(now, cadence, tz); Date.parse(p.cutoff) > from && out.length < 530; p = periodOf(Date.parse(p.cutoff) - 1, cadence, tz)) out.push(p);
  return out;
}

/** The period after the one that has just closed: still running, so it can be skipped before it is due. */
export function nextPeriodOf(now, cadence, tz) {
  const start = typeof now === "string" ? Date.parse(now) : now;
  const due = periodOf(start, cadence, tz).key;
  for (let day = 1; day <= 100; day++) {
    const p = periodOf(start + day * 864e5, cadence, tz);
    if (p.key !== due) return p;
  }
  return null;
}
