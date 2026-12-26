// assets/js/pro/handoff.js
// ----------------------------------------------------------------------------
// Turn the portfolio page's response into a report hand-off (#743: "a
// permitted asset, wallet, position or portfolio review into a dated
// report"). Pure: no DOM, no network. The page writes the result to
// sessionStorage["defiscoring.pro.handoff"] and links to
// /dashboard/reports/?from=portfolio; reports-app.js reads it once.
//
// Honesty rules, the same as the revision's:
// - Values stay in the currency the API priced them in (`data.fiat`), not
//   the requested one (#73).
// - A holding no source priced is `missing` with reason `no_price`. It is
//   counted in coverage and never valued at 0.
// - A chain whose scan failed becomes one `excluded` row (reason
//   `scan_failed`, no asset, no value), so coverage counts it and the
//   report's exceptions table names it instead of omitting it.
// - The wallet address never appears in an id. The book id and the
//   position ids are digests.
// - A non-USD report carries the dated USD rate the API priced with
//   (`data.fx`, status "observed"). The API falls back to USD when it has
//   none; if a non-USD response arrives without one anyway, the rate is left
//   out and the revision is withheld as fx_unknown.
// - The API gives no per-row evidence digest. The one evidence record is
//   the digest of the snapshot the page received, labelled as such.
// ----------------------------------------------------------------------------

import { sha256Hex, digestOf } from "./canon.js";

export const HANDOFF_KEY = "defiscoring.pro.handoff";
export const HANDOFF_SCHEMA = "report-handoff/1";
/** The one invented book behind the Risk inbox, Flows and Dossiers pages. A report on it is always labelled simulated. */
export const SAMPLE_BOOK_ID = "bk_sample";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A finite, non-negative JS number as a plain decimal string, else null. */
export function numberToDecimal(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
  let s = String(n);
  if (/e/i.test(s)) {
    if (n >= 1e21) return null;
    s = n.toFixed(20);
  }
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

const short = (s) => sha256Hex(s).slice(0, 16);

// The snapshot digest covers what was received, in an order that does not
// depend on how the API sorted it.
function snapshotRows(rows) {
  return rows
    .map((p) => JSON.stringify([String(p.chainId ?? p.chain ?? ""), p.contract ?? null, p.symbol ?? null,
      p.amount ?? null, p.value_usd ?? null, p.price_status ?? null]))
    .sort()
    .map((s) => JSON.parse(s));
}

/**
 * data: the /api/portfolio response ({ address|wallet, fiat, positions[],
 *       chains[], chainSummaries[], updatedAt }).
 * Returns { ok: true, handoff: { schema, view, input } } or
 *         { ok: false, reason } (no_wallet, no_positions, invalid_time).
 */
export function portfolioHandoff(data, { now = new Date().toISOString() } = {}) {
  const address = String(data?.address || data?.wallet || "").toLowerCase();
  if (!address) return { ok: false, reason: "no_wallet" };
  const rows = Array.isArray(data.positions) ? data.positions : [];
  const failed = (data.chainSummaries || []).filter((c) => c && c.error);
  if (!rows.length && !failed.length) return { ok: false, reason: "no_positions" };
  let at = data.updatedAt || now;
  if (!ISO.test(at)) {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return { ok: false, reason: "invalid_time" };
    at = d.toISOString();
  }
  const currency = /^[A-Z]{3}$/.test(String(data.fiat || "").toUpperCase()) ? String(data.fiat).toUpperCase() : "USD";
  const book_id = "bk_w_" + short("wallet:" + address);
  const snapshot = {
    id: "ev_snapshot_" + short(address + "|" + at),
    digest: digestOf({ address, at, currency, positions: snapshotRows(rows) }),
    status: "current",
    observed_at: at,
  };

  const fx = {};
  const evidence = [snapshot];
  const rate = numberToDecimal(Number(data.fx?.rate));
  if (currency !== "USD" && data.fx?.status === "observed" && rate && rate !== "0") {
    const asOf = ISO.test(String(data.fx.as_of || "")) ? data.fx.as_of : at;
    const fxEv = { id: "ev_fx_" + currency.toLowerCase(), digest: digestOf({ base: "USD", quote: currency, rate, as_of: asOf, source: data.fx.source || null }), status: "current", observed_at: asOf };
    evidence.push(fxEv);
    fx[currency] = { rate, as_of: asOf, evidence_id: fxEv.id };
  }

  const seen = new Map();
  const positions = rows.map((p) => {
    const key = `${p.chainId ?? p.chain ?? "?"}:${p.contract ?? p.symbol ?? p.name ?? "?"}`;
    const n = (seen.get(key) || 0) + 1; seen.set(key, n);
    const id = "h_" + short(key + (n > 1 ? "#" + n : ""));
    const value = numberToDecimal(p.value_usd);
    const quantity = numberToDecimal(p.amount);
    const unpriced = p.price_status === "unpriced" || p.value_usd == null;
    const base = {
      id, kind: "holding", section: null, chain: String(p.chainId || p.chain || "") || null,
      asset: String(p.symbol || p.name || "Token"), quantity, unit_scale: null,
      evidence_ids: [snapshot.id], observed_at: at,
    };
    if (unpriced) return { ...base, status: "missing", reason: "no_price" };
    if (value == null) return { ...base, status: "missing", reason: "value_unreadable" };
    return { ...base, status: "assessed", value };
  });
  for (const c of failed) {
    positions.push({
      id: "x_" + short("chain:" + String(c.chain)), kind: "holding", section: null, chain: String(c.chain),
      asset: null, quantity: null, unit_scale: null, status: "excluded", reason: "scan_failed",
      evidence_ids: [snapshot.id], observed_at: at,
    });
  }

  const chainName = new Map(failed.map((c) => [String(c.chain), String(c.chainName || c.chain)]));
  const label = (p) => p.status === "excluded" ? `${chainName.get(p.chain)}: not scanned` : `${p.asset}${p.chain ? " · " + p.chain : ""}`;
  const view = {
    source: "portfolio",
    route: "/dashboard/portfolio/",
    book_id,
    cutoff: at,
    selected: positions.map((p) => ({ id: p.id, kind: "position", label: label(p) })),
    excluded: [],
  };
  const input = {
    book_id, audience: "owner", currency, cutoff: at, observed_at: at, mode: "current",
    fx, evidence,
    model: { id: "portfolio-holdings", version: "1.0.0" },
    methods: [{ id: "provider-valuation", version: "1.0.0" }],
    policy_versions: { source_policy: "portfolio-api", field_permissions: "owner-only" },
    positions, scenarios: [], notes: [],
  };
  return { ok: true, handoff: { schema: HANDOFF_SCHEMA, view, input } };
}

/* A report that asks for newer data leaves a small record for this tab: which
 * saved draft, which book and which revision. No figures. The portfolio page
 * names it on its button; the Reports page reads it once and links the two. */
export const REFRESH_KEY = "defiscoring.pro.refresh";
export const REFRESH_SCHEMA = "report-refresh/1";
export function writeRefresh(storage, { draft_id, book_id, parent_revision }) {
  try { storage.setItem(REFRESH_KEY, JSON.stringify({ schema: REFRESH_SCHEMA, draft_id, book_id, parent_revision })); return true; } catch { return false; }
}
export function readRefresh(storage, { clear = false } = {}) {
  try {
    const r = JSON.parse(storage.getItem(REFRESH_KEY) || "null");
    if (clear) storage.removeItem(REFRESH_KEY);
    return r?.schema === REFRESH_SCHEMA && r.draft_id && r.book_id && r.parent_revision ? r : null;
  } catch { return null; }
}
/** Only a single-wallet report made by portfolioHandoff can be read again on the portfolio page. */
export const canRefresh = (draft) => draft?.origin?.source === "portfolio" && /^bk_w_/.test(draft.input?.book_id || "");

/** Write the hand-off. Returns false when session storage is unavailable. */
export function writeHandoff(storage, handoff) {
  try { storage.setItem(HANDOFF_KEY, JSON.stringify(handoff)); return true; } catch { return false; }
}
