// assets/js/pro/sample-portfolio.js — the signed-out sample on the Overview (#809).
// Draws shell.js SAMPLE_PORTFOLIO: simulated positions with their coverage and
// date. It reads no wallet, no storage and no network. dashboard-home.js hides
// the block it sits in once a wallet is present.

import { SAMPLE_PORTFOLIO } from "./shell.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const WHY = { no_price: "No price, so no value and no ratio", market_not_covered: "Market not covered, so not assessed" };
const usd = (v) => "$" + String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const pct = (v) => `${Math.round(Number(v) * 1000) / 10}%`;

export function samplePortfolioHtml(p = SAMPLE_PORTFOLIO) {
  // A list, not a table: four columns do not fit a 320px screen.
  const item = (x) => `<li><strong>${esc(x.label)}</strong><br>${x.status === "assessed"
    ? `Value ${esc(usd(x.value))} · Health factor ${esc(x.health_factor)} · Loan to value ${esc(pct(x.ltv))}`
    : `<span data-sample-state="${esc(x.status)}">${esc(WHY[x.reason] || "Not assessed")}</span>`}</li>`;
  return `<p><strong>${esc(p.label)}</strong><br>${esc(p.coverage)}, as of <time datetime="${esc(p.cutoff)}">${esc(p.cutoff.slice(0, 10))}</time>. The other positions are listed, not counted as zero.</p>
    <ul>${p.positions.map(item).join("")}</ul>`;
}

const box = typeof document === "undefined" ? null : document.getElementById("pp-sample");
if (box) box.innerHTML = samplePortfolioHtml();
