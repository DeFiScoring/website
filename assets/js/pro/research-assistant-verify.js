// assets/js/pro/research-assistant-verify.js
// ----------------------------------------------------------------------------
// The last check before an answer is shown (#806). Pure and exact: no DOM, no
// network, no floating point. It does not write wording and shares no claim
// code with research-assistant-view.js, so a fault there cannot pass here.
//
//   verifyRun     the stored run agrees with itself and with the portfolio
//                 evidence frozen when the person allowed the page to read it
//   verifyClaims  every amount and percentage in the wording is the cited one
//
// Both return a list of problems. Any problem means no figure is shown.
// ----------------------------------------------------------------------------
import { cmp, figure } from "./stress-lab-view.js";

const DEC = /^-?\d+(\.\d+)?$/;
const split = (v) => { const [, neg, i, f = ""] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v); return { n: BigInt(neg + i + f), s: f.length }; };
const show = ({ n, s }) => { const t = String(n < 0n ? -n : n).padStart(s + 1, "0"); return (n < 0n ? "-" : "") + t.slice(0, t.length - s) + (s ? "." + t.slice(t.length - s) : ""); };
const add = (a, b) => { const x = split(a), y = split(b), s = Math.max(x.s, y.s); return show({ n: x.n * 10n ** BigInt(s - x.s) + y.n * 10n ** BigInt(s - y.s), s }); };
const mul = (a, b) => { const x = split(a), y = split(b); return show({ n: x.n * y.n, s: x.s + y.s }); };
const sum = (list) => list.reduce(add, "0");
const same = (a, b) => cmp(a, b) === 0;
const key = (l) => `${l.position_id}|${(l.path || []).join(">")}`;

/** The valued rows of a look-through, kept as they were when it was read. */
export function freeze(legs) {
  const rows = legs.filter((l) => l.value != null).map((l) => [key(l), String(l.value), l.underlying_id ?? null, l.lending ? String(l.lending.collateral_value) : null]);
  return { total: rows.every(([, v]) => DEC.test(v)) ? sum(rows.map(([, v]) => v)) : null, rows };
}

export function verifyRun(run, frozen) {
  const by = Object.fromEntries((run?.results || []).map((r) => [r.metric, r])), out = [];
  const [before, affected, change, after] = ["total_exposure_before", "affected_exposure", "value_change", "total_exposure_after"].map((m) => by[m]?.value);
  const fall = run?.shocks?.[0]?.parameters?.magnitude?.value, rows = run?.affected;
  if (![before, affected, change, after, fall].every((v) => typeof v === "string" && DEC.test(v))) return ["figure_unreadable"];
  if (!Array.isArray(rows) || !rows.every((r) => DEC.test(String(r.value)) && (r.shocked_value == null || DEC.test(String(r.shocked_value))))) return ["rows_unreadable"];
  if (["total_exposure_before", "affected_exposure", "value_change", "total_exposure_after"].some((m) => by[m].unit !== "USD")) out.push("unit_not_usd");
  if (!same(add(before, change), after)) out.push("total_does_not_add_up");
  if (!same(sum(rows.map((r) => String(r.value))), affected)) out.push("affected_does_not_add_up");
  if (!same(mul("-" + fall, sum(rows.map((r) => String(r.shocked_value ?? r.value)))), change)) out.push("change_is_not_the_stated_fall");
  if (frozen?.total == null || !same(frozen.total, before)) out.push("total_is_not_the_portfolio_read");
  // Each affected row must be one that was read, at the value that was read, and counted once.
  // It must hold an asset that was asked about, and a loan must move by the collateral that was read.
  const left = [...(frozen?.rows || [])], asked = new Set(run.shocks[0].parameters.asset_ids);
  for (const r of rows) {
    const i = left.findIndex(([k, v]) => k === key(r) && DEC.test(v) && same(v, String(r.value)));
    if (i < 0) { out.push("row_is_not_in_the_portfolio_read"); break; }
    const [, value, asset, collateral] = left.splice(i, 1)[0];
    if (!asked.has(asset)) out.push("row_was_not_asked_about");
    const moves = String(r.shocked_value ?? r.value), read = collateral ?? value;
    if (!DEC.test(read) || !same(moves, read)) out.push("collateral_is_not_the_one_read");
  }
  // And every row that was asked about must be there, affected or named as left out.
  const named = (Array.isArray(run.excluded) ? run.excluded : []).map(key);
  for (const [k] of left.filter(([, , asset]) => asked.has(asset))) {
    const i = named.indexOf(k);
    if (i < 0) { out.push("asked_row_is_missing"); break; }
    named.splice(i, 1);
  }
  return out;
}

const AMOUNT = /−?\$\d[\d,]*(?:\.\d+)?/g, PERCENT = /−?\d+(?:\.\d+)?%/g;

export function verifyClaims({ evidence, claims }, run, labels = {}) {
  const results = Object.fromEntries((run.results || []).map((r) => [r.metric, r])), out = [];
  const fall = figure(run.shocks[0].parameters.magnitude.value, "fraction").replace(/\.00%$/, "%");
  // A token may have "$5" or "10%" in its name. Names are not figures, so they are taken out first.
  const names = Object.values(labels).filter(Boolean).map(String).sort((a, b) => b.length - a.length)
    .map((n) => new RegExp(`(?<![\\w$.,])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w%])`, "g")); // whole names only: a token called "5" is not part of "$15"
  for (const c of claims) {
    const cited = (c.cites || []).map((id) => evidence.passages[id]);
    if (!cited.length || cited.some((p) => !p)) { out.push(`${c.id}:no_evidence`); continue; }
    const words = names.reduce((t, n) => t.replace(n, " "), c.text), amounts = words.match(AMOUNT) || [];
    if ((words.match(PERCENT) || []).some((p) => p !== fall)) out.push(`${c.id}:percentage_not_in_evidence`);
    if (c.kind === "qualitative") {
      if (amounts.length) out.push(`${c.id}:amount_without_evidence`);
      if (!cited.some((p) => p.supports?.includes(c.assertion))) out.push(`${c.id}:statement_not_in_evidence`);
      continue;
    }
    const r = results[c.cites[0]], q = cited[0].quantity;
    if (!r || r.value == null || !q || q.value !== r.value || c.value !== r.value || q.unit !== r.unit || c.unit !== r.unit || q.timestamp !== run.as_of || c.timestamp !== run.as_of) { out.push(`${c.id}:figure_differs_from_evidence`); continue; }
    const want = figure(r.value, r.unit);
    // Only "nothing is affected" may leave the figure out, and only when it is zero.
    if (amounts.length ? !words.includes(want) || amounts.join() !== (want.match(AMOUNT) || []).join() : !same(r.value, "0")) out.push(`${c.id}:amount_differs_from_evidence`);
  }
  return out;
}
