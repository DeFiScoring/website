// trust/index.html: the status table and the log of corrections.
import { publicStatus, healthFromStatus, correctionsView } from "./pro/trust.js";
const LABEL = { site: "Website", price_feeds: "Price feeds", chain_reads: "Chain reads", scoring: "Scoring", report_exports: "Report exports (server)", issued_reports: "Issued reports" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const button = document.getElementById("tc-retry"), note = document.getElementById("tc-checked");
async function load() {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true"); // not `disabled`: that would drop keyboard focus
  note.textContent = "Checking…";
  // Each read is on its own: one that is off, refused, malformed or cut is no evidence → unknown.
  const read = async (path) => {
    try {
      const r = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };
  const [site, parts] = await Promise.all([read("/health"), read("/api/v1/status")]);
  const now = new Date().toISOString();
  const health = healthFromStatus(parts);
  if (site?.ok === true) health.site = { state: "ok", last_verified_at: now };
  const s = publicStatus(health, { now });
  document.getElementById("tc-rows").innerHTML = s.components.map((c) =>
    `<tr><th scope="row">${esc(LABEL[c.component])}</th><td><span class="st st--${esc(c.state)}">${esc(c.label)}</span></td><td>${c.last_verified_at ? esc(new Date(c.last_verified_at).toUTCString()) : c.state === "interrupted" ? "Not recorded" : "No evidence"}</td></tr>`).join("");
  document.getElementById("tc-banner").innerHTML = s.banner ? `<p class="banner">${esc(s.banner)}${s.cause === "interrupted" ? " Scores shown elsewhere are dated, not current." : ""}</p>` : "";
  note.textContent = health.site ? "Checked." : "Checked. The website's health check did not answer.";
  button.removeAttribute("aria-disabled");
}
const day = (iso) => iso ? `<time datetime="${esc(iso)}">${esc(iso.slice(0, 10))}</time>` : "Date not recorded";
async function loadCorrections() {
  const v = correctionsView(await window.DefiApi.create({ mode: "live", base: window.DEFI_API_BASE || "" }).correctionsLog());
  const box = document.getElementById("tc-corrections");
  box.dataset.state = v.state;
  box.innerHTML = `<p>${esc(v.text)}</p>`;
  document.getElementById("tc-corr-table").innerHTML = v.rows.length ? `<div class="tc-scroll" role="region" aria-labelledby="tc-corr-h" tabindex="0"><table aria-labelledby="tc-corr-h"><thead><tr><th scope="col">Decided</th><th scope="col">Record</th><th scope="col">Decision</th></tr></thead><tbody>${v.rows.map((r) =>
    `<tr><td>${day(r.decided_at)}</td><th scope="row">${esc(r.field)}<br><code>${esc(r.subject_id)}</code></th><td>${esc(r.decision)}${r.reason ? ` (${esc(r.reason)})` : ""}${
      r.before && r.after ? `<br><a href="${esc(r.before)}">Record before</a> · <a href="${esc(r.after)}">Record after</a> (JSON)` : ""}</td></tr>`).join("")}</tbody></table></div>` : "";
}
button.addEventListener("click", () => { load(); loadCorrections(); });
load();
loadCorrections();
