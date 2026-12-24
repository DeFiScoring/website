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
  const row = (x) => `<tr><th scope="row">${esc(x.label)}</th>${x.status === "assessed"
    ? `<td>${esc(usd(x.value))}</td><td>${esc(x.health_factor)}</td><td>${esc(pct(x.ltv))}</td>`
    : `<td colspan="3" data-sample-state="${esc(x.status)}">${esc(WHY[x.reason] || "Not assessed")}</td>`}</tr>`;
  return `<p><strong>${esc(p.label)}</strong><br>${esc(p.coverage)}, as of <time datetime="${esc(p.cutoff)}">${esc(p.cutoff.slice(0, 10))}</time>. The other positions are listed, not counted as zero.</p>
    <div class="pp-scroll" role="region" aria-labelledby="pp-h" tabindex="0"><table class="defi-table" aria-labelledby="pp-h"><thead><tr><th scope="col">Position</th><th scope="col">Value</th><th scope="col">Health factor</th><th scope="col">Loan to value</th></tr></thead>
    <tbody>${p.positions.map(row).join("")}</tbody></table></div>`;
}

const box = typeof document === "undefined" ? null : document.getElementById("pp-sample");
if (box) box.innerHTML = samplePortfolioHtml();
