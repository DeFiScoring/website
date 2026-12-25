// One strict time parser for intelligence evidence, runs and approvals.
//
// Date.parse accepts far more than a timestamp: "Dec 10 2026", "2026-12", a
// time without a zone (read in the host's own zone) and 31 November (rolled
// into December). Evidence age, run order and approval expiry must not depend
// on any of those, so only a real UTC instant is accepted.

const UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

/** Milliseconds of `YYYY-MM-DDTHH:MM:SS[.mmm]Z`; NaN for anything else, impossible dates included. */
export function utcMs(value) {
  const m = typeof value === "string" ? UTC.exec(value) : null;
  if (!m) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === `${m[1]}.${(m[2] ?? "").padEnd(3, "0")}Z` ? ms : NaN;
}
