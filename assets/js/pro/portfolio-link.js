// #743: hand this portfolio to the Reports page. The snapshot goes into
// this tab's sessionStorage only; the Reports page reads it once.
import { portfolioHandoff, writeHandoff, readRefresh } from "./handoff.js";
const box = document.getElementById("port-report");
const link = document.getElementById("port-report-link");
const note = document.getElementById("port-report-note");
let current = null, store = null;
try { store = sessionStorage; } catch (_) { /* storage blocked: said on click */ }
document.addEventListener("defi:portfolio-loaded", (e) => {
  // A late response for a wallet that is no longer selected is not offered.
  const now = String(window.DefiState?.wallet || "").toLowerCase();
  const of = String(e.detail?.address || e.detail?.wallet || "").toLowerCase();
  const r = e.detail && now && of === now ? portfolioHandoff(e.detail) : { ok: false };
  current = r.ok ? r.handoff : null;
  box.hidden = !current;
  if (current) {
    const missing = current.input.positions.filter((p) => p.status === "missing").length;
    const failed = current.input.positions.filter((p) => p.status === "excluded").length;
    // Set when a saved report asked for newer data (#777).
    const refresh = readRefresh(store), same = refresh?.book_id === current.input.book_id;
    link.textContent = same ? "Refresh your report from this portfolio" : "Create a report from this portfolio";
    note.textContent = [refresh && !same ? "You came here to refresh a report for another wallet. Select that wallet to link the two reports." : "",
      missing ? `${missing} unpriced holding(s) will be listed as not assessed.` : "",
      failed ? `${failed} chain(s) could not be scanned and will be listed as excluded.` : ""].filter(Boolean).join(" ");
  }
});
link.addEventListener("click", (e) => {
  if (!current || !writeHandoff(store, current)) {
    e.preventDefault();
    note.textContent = "This browser blocked session storage, so the portfolio cannot be handed to Reports. Open Reports and start from a template instead.";
  }
});
