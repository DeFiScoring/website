// assets/js/pro/readable.js
// ----------------------------------------------------------------------------
// Stored values as a person reads them: dates, codes, shares and amounts.
// Pure functions, no DOM. The files a program reads (CSV and JSON exports)
// keep the stored values and do not use this module.
// ----------------------------------------------------------------------------

import { dec, fixed, fixedHealth, isDecimal } from "./canon.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?Z)?$/;

/** "2026-12-10T11:58:00Z" → "10 Dec 2026, 11:58 UTC"; a day alone has no time. Other text comes back as it is. */
export function dateText(iso) {
  const m = ISO.exec(String(iso ?? "")), month = m && MONTHS[Number(m[2]) - 1];
  if (!month) return String(iso ?? "");
  return `${Number(m[3])} ${month} ${m[1]}` + (m[4] ? `, ${m[4]}:${m[5]} UTC` : "");
}

const CODE = {
  no_price: "No price available", no_value: "No value available", missing: "No value available", unsupported: "Not covered yet",
  market_not_covered: "This market is not covered yet", market_not_supported: "This market is not covered yet",
  deployment_not_admitted: "This version is not covered yet", source_outage: "The source did not answer",
  excluded_by_owner: "Left out by the owner", leg_not_assessed: "Part of it has no value", restricted: "Hidden from this audience",
  stale_source: "The source was out of date", reorg: "The network replaced the block it was in",
  not_scanned: "Not read yet", partial_scan: "Only partly read", scan_failed: "Could not be read", borrowing_not_scanned: "Borrowing not read yet",
  later_read_partial: "A later read was only partly complete", later_read_failed: "A later read failed",
};
export const knownCode = (code) => Object.hasOwn(CODE, String(code ?? ""));
/** A stored code in words. A code without its own words loses its underscores, so nothing is hidden. */
export function codeText(code) {
  const c = String(code ?? "");
  if (Object.hasOwn(CODE, c)) return CODE[c];
  return /^[a-z][a-z0-9_]*$/.test(c) ? capital(c.replace(/_/g, " ")) : c;
}
export const capital = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
export const uncapital = (t) => (t ? t[0].toLowerCase() + t.slice(1) : t);

/** "0.7529" → "75.3%" */
export const percentText = (fraction) => fixed(dec.mul(String(fraction), "100"), 1).replace(/\.0$/, "") + "%";
/** "12500" → "12,500.00 USD" */
export const moneyText = (value, currency = "USD") => `${isDecimal(String(value)) ? fixed(String(value), 2).replace(/\B(?=(\d{3})+\.)/g, ",") : value} ${currency}`;
/** Two places, and never rounded up to 1: "1.0625" → "1.06". */
export const healthText = (hf) => fixedHealth(hf, 2);

const NAME = { "aave-v3": "Aave V3", "compound-v3": "Compound V3", spark: "Spark", "morpho-blue": "Morpho Blue" };
export const protocolText = (id) => NAME[id] || codeText(id);
/** "aave-v3:base" → "Aave V3 on Base" */
export const marketText = (id) => { const [p, chain] = String(id).split(":"); return protocolText(p) + (chain ? ` on ${capital(chain)}` : ""); };

/** Controls that switch a sample page between its sample states are for reviewers: they show with ?review=1. */
export const isReview = (search = globalThis.location?.search) => new URLSearchParams(search || "").get("review") === "1";
