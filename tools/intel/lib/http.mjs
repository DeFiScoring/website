// Copies of isoTimeMs and classifyHttp from scripts/release-evidence.mjs.
// tools/intel may not import outside tools/intel (INT-003 isolation check,
// tools/intel isolation CLI), so the two helpers are copied here unchanged.
// test/intel-collector.mjs checks they still agree with the originals.
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

export function isoTimeMs(t) {
  if (typeof t !== "string") return null;
  const m = ISO_TIME.exec(t);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > days || h > 23 || mi > 59 || s > 59) return null;
  if (m[9] != null && (Number(m[9]) > 23 || Number(m[10]) > 59)) return null;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${(m[7] ?? "").slice(0, 4)}${m[8]}`);
  return Number.isFinite(ms) ? ms : null;
}

export function classifyHttp(r) {
  if (!r || r.error) return "fetch-failed";
  const s = r.status, h = r.headers || {};
  if (s >= 200 && s < 300) return "ok";
  if (s === 410) return "expired";
  if (s === 429) return "rate-limited";
  if (s === 403 && (h["x-ratelimit-remaining"] === "0" || h["retry-after"] != null)) return "rate-limited";
  if (s === 401 || s === 403) return "permission-denied";
  if (s === 404) return "not-found";
  return "fetch-failed";
}
