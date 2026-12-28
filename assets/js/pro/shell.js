// assets/js/pro/shell.js
// ----------------------------------------------------------------------------
// Responsive product shell (#809): primary destinations, role- and flag-aware
// deep links, safe return paths and the signed-out sample journey. The shell
// is behind `pro_shell` (off by default); with it off, every legacy entry path
// is untouched.
//
//   navFor({ signedIn, role, flags })     → primary items (phone bottom bar = desktop rail)
//   safeReturn(raw, { origin })           → a same-origin permitted path, or "/dashboard/"
//   returnState(location, focusId)        → { path, query, focus } to restore after an interruption
//   SAMPLE_PORTFOLIO                      simulated, labelled, with coverage
//   watchVsOwn(entry)                     a typed address watch is never ownership
// ----------------------------------------------------------------------------

/** Every label with a path is the title of the page it opens (test/pro-product.mjs). */
export const PRIMARY = Object.freeze([
  { id: "overview",  label: "Overview",  path: "/dashboard/",          icon: "layout-dashboard" },
  { id: "positions", label: "Portfolio Heatmap", path: "/dashboard/portfolio/", icon: "grid-2x2" },
  { id: "alerts",    label: "Alerts",    path: "/dashboard/alerts/",    icon: "bell" },
  { id: "reports",   label: "Reports",   path: "/dashboard/reports/",   icon: "file-text", flag: "pro_reports" },
  { id: "more",      label: "More",      opens: "defi-sidebar",         icon: "menu" }, // the sidebar drawer, not a page
]);

/** Existing destinations kept reachable from More (ten RWA tools, wallet tools, methodology). */
export const RETAINED = Object.freeze([
  "/dashboard/rwa-asset-score/", "/dashboard/issuer-due-diligence/", "/dashboard/custody-por/", "/dashboard/oracle-integrity/",
  "/dashboard/liquidity-redemption/", "/dashboard/legal-compliance/", "/dashboard/yield-risk-adjusted/", "/dashboard/portfolio-rwa-exposure/",
  "/dashboard/audit-toolkit/", "/dashboard/rwa-chatbot/",
  "/dashboard/inbox/", "/dashboard/workspace/", "/dashboard/scanner/", "/dashboard/approvals/", "/dashboard/watchlist/", "/dashboard/score/", "/methodology/",
]);

export function navFor({ signedIn = false, role = "member", flags = {} } = {}) {
  return PRIMARY.filter((i) => !i.flag || flags[i.flag]).map((i) => {
    if (i.id === "reports" && !signedIn) return { ...i, path: "/pricing/#reports", note: "Sign in or see what Pro reports include" };
    if (i.id === "more" && role === "admin") return { ...i, extra: ["/admin/"] };
    return i;
  });
}

const ALLOWED_PREFIX = ["/dashboard/", "/research/", "/account/", "/pricing/", "/methodology/", "/audits/", "/trust/"];

/** Only same-origin paths under known sections; never a scheme, host, //, backslash or admin path. */
export function safeReturn(raw, { origin = "https://defiscoring.com", fallback = "/dashboard/" } = {}) {
  if (typeof raw !== "string" || !raw || raw.length > 512) return fallback;
  if (/^\s*[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("\\")) return fallback;
  let u;
  try { u = new URL(raw, origin); } catch { return fallback; }
  if (u.origin !== new URL(origin).origin) return fallback;
  if (!ALLOWED_PREFIX.some((p) => u.pathname === p.slice(0, -1) || u.pathname.startsWith(p))) return fallback;
  return u.pathname + u.search + u.hash;
}

export function returnState(location, focusId) {
  const path = safeReturn(location.pathname + (location.search || ""));
  return { path, focus: focusId && /^[A-Za-z][\w-]{0,63}$/.test(focusId) ? focusId : null };
}

/** Signed-out sample: simulated data, labelled as such, coverage shown. */
export const SAMPLE_PORTFOLIO = Object.freeze({
  simulated: true,
  label: "Sample portfolio — simulated data, not a real wallet",
  cutoff: "2026-12-01T00:00:00Z",
  positions: [
    { id: "sample-loan", label: "Lending position (sample)", status: "assessed", health_factor: "1.25", ltv: "0.64", value: "12500" },
    { id: "sample-unknown", label: "Token without a price (sample)", status: "missing", reason: "no_price" },
    { id: "sample-unsupported", label: "Unsupported market (sample)", status: "unsupported", reason: "market_not_covered" },
  ],
  coverage: "1 of 3 assessed",
});

export function watchVsOwn(entry) {
  return entry.verified_link
    ? { kind: "linked", label: "Linked wallet (ownership verified by signature)" }
    : { kind: "watch", label: "Watched address — not verified as yours" };
}
