// Trailer for in-app issue reports (POST /api/report-issue → a GitHub issue).
//
// The issue is public. Only the page path goes into it: no wallet address,
// no User-Agent, no query string or fragment (either can carry an address).
// A client that still sends `wallet` or `userAgent` has them ignored
// (owner decision 2026-12-17, #541).

// "https://x/dashboard/?address=0x…#y" → "/dashboard/"; "" when unusable.
export function reportPagePath(page) {
  if (!page) return "";
  let p;
  try { p = new URL(String(page), "https://report.invalid").pathname; } catch { return ""; }
  return p.replace(/[`\s]/g, "").slice(0, 200);
}

export function reportTrailer(data, now = new Date()) {
  const page = reportPagePath(data && data.page);
  return [
    "",
    "---",
    "**Reported via DeFi Scoring in-app form**",
    "Page: " + (page ? "`" + page + "`" : "(unknown)"),
    "Submitted: " + now.toISOString(),
  ].join("\n");
}
