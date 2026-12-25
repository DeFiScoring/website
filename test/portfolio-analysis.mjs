// Portfolio exposure view (#224, data #229/#230/#231): the renderer in
// assets/js/portfolio-analysis.js against session 11's frozen payload
// (test/fixtures/portfolio-analysis/peg-loss.golden.json, copied byte for
// byte from PR #426 at 601e682; contract 1.0.0).
//
// Checks: string-only decimal formatting; "priced subtotal" wording with its
// exclusions; a failed read never shows a value or zero; wrapped and bridged
// legs counted once; every concentration table has a denominator and an
// opaque row and its rows sum to `valued`; every scenario number has a range
// and basis (or "Range not available"); the engine disclaimer is shown as
// given and "forecast" / "expected loss" appear nowhere else; provisional
// bounds labelled; unknown status is an error; insufficient-input wording.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}

const GOLDEN = path.join(ROOT, "test/fixtures/portfolio-analysis/peg-loss.golden.json");
const raw = readFileSync(GOLDEN);
// Re-pinned for scenarios contract 2.0.0 (#567) and analysis contract 1.1.0 (#229): only analysis_id, the
// scenario run_id and the two contract_version fields changed; every figure is unchanged. Re-pinned for analysis
// contract 1.2.0 (#230): only its contract_version changed.
ok("golden payload is the byte-for-byte copy of the adapter's file (test/portfolio-adapter.mjs)",
  createHash("sha256").update(raw).digest("hex") === "2d290865200c0809124bdcad3928ef92643d0ac23260524ab6c29d933c961e62");
const G = JSON.parse(raw);
const clone = (x) => JSON.parse(JSON.stringify(x));

const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/data-table.js"), "utf8"), sandbox); // the page loads it first (#535)
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/table-money.js"), "utf8"), sandbox);
vm.runInContext(readFileSync(path.join(ROOT, "assets/js/portfolio-analysis.js"), "utf8"), sandbox);
const P = sandbox.window.DefiPortfolio;
ok("DefiPortfolio is exposed without a document", !!P && typeof P.render === "function");

// ---- formatting (strings only) ----
const M = "−";
ok("money: rounds half away from zero, separators", P.money("1760.2495", "USD") === "$1,760.25" && P.money("1234567.005", "USD") === "$1,234,567.01");
ok("money: negative uses a true minus", P.money("-88.012475", "USD") === M + "$88.01" && P.money("-176.02495", "USD") === M + "$176.02");
ok("money: rounding to zero drops the sign", P.money("-0.004", "USD") === "$0.00");
ok("money: no value is said, never $0.00", P.money(null, "USD") === "no value" && P.money("abc", "USD") === "no value");
ok("money: other currency is suffixed", P.money("12.5", "EUR") === "12.50 EUR");
ok("pct: shares as percent with one decimal", P.pct("0.857832937887") === "85.8%" && P.pct("1") === "100%" && P.pct("0") === "0%" && P.pct("0.142167062113") === "14.2%");
ok("round: index to 3 places", P.round("0.756088822874", 3) === "0.756" && P.round("1", 3) === "1.000");
ok("round: exact beyond float precision", P.round("90071992547409931.5", 0) === "90,071,992,547,409,932");

// ---- render ----
const html = P.render(G);
ok("render is pure: same payload, same output", html === P.render(clone(G)));
const text = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(?:#39|amp|quot);/g, (entity) => ({ "&#39;": "'", "&amp;": "&", "&quot;": '"' })[entity]).replace(/\s+/g, " ");
const T = text(html);
ok("summary: priced subtotal, not a portfolio total", /\$1,760\.25 priced subtotal, not a portfolio total/.test(T), T.slice(0, 200));
ok("summary: never says 'portfolio total' or 'total value' on its own", !/(?<!not a )portfolio total|total value/i.test(T));
ok("summary: states what it leaves out", /Leaves out 1 unpriced position, 1 unrecognised contract, 1 failed read\./.test(T));
ok("summary: as-of, price snapshot and registry shown", /2026-06-02 00:00 UTC/.test(T) && /snapshot snap_1, 2026-06-01 23:00 UTC/.test(T) && /reg_2026_06_01/.test(T));

const rowOf = (pid) => (html.match(new RegExp('<tr data-position="' + pid + '"[\\s\\S]*?</tr>')) || [""])[0];
const fail = rowOf("pos_addrfail");
ok("failed read: no value, says not zero, no $ figure", /no value/.test(fail) && /Read failed: no value, not zero/.test(fail) && !/\$/.test(fail), fail);
ok("unpriced and unknown: no $ figure, status says left out", !/\$/.test(rowOf("pos_7e5418b5a38645f8da3fccd3")) && /left out of the subtotal/.test(rowOf("pos_7e5418b5a38645f8da3fccd3")) &&
  !/\$/.test(rowOf("pos_db97efcc86db98b3af2bea19")) && /Unrecognised contract/.test(rowOf("pos_db97efcc86db98b3af2bea19")));
const wrap = rowOf("pos_aa19440b8dceb753658141cd"), brg = rowOf("pos_7667a3c13bd67093a38d0595");
ok("wrapped leg: route named, counted once under the underlying", /Wrapped: ast_wstab1 → Stable One/.test(text(wrap)) && /Counted once, as Stable One/.test(text(wrap)), text(wrap));
ok("bridged leg: bridge named, counted once", /Bridged via Bridge One: ast_stabb1 → Stable One/.test(text(brg)) && /Counted once/.test(text(brg)), text(brg));
ok("direct leg: no counted-once note", !/data-counted-once/.test(rowOf("pos_5d95ea6f7304c8e7e15b58a4")));
ok("every leg rendered once", G.lookthrough.legs.every((l) => html.split('data-position="' + l.position_id + '"').length === 2));

// Concentration: a denominator and opaque row in each, and rows sum to valued.
const scale = (s) => { const [i, f = ""] = s.replace("-", "").split("."); const v = BigInt(i + f.padEnd(12, "0")); return s[0] === "-" ? -v : v; };
for (const [k, d] of Object.entries(G.concentration)) {
  const block = (html.match(new RegExp('data-dimension="' + k + '"[\\s\\S]*?(?=data-dimension=|data-section="scenario")')) || [""])[0];
  ok(`concentration ${k}: denominator line and opaque row present`, /data-denominator/.test(block) && /data-row="opaque"/.test(block));
  const sum = d.rows.reduce((a, r) => a + scale(r.value), 0n) + scale(d.denominator.opaque);
  ok(`concentration ${k}: rows plus opaque sum to valued (payload)`, sum === scale(G.totals.valued), [String(sum), G.totals.valued]);
  ok(`concentration ${k}: every row shown with its routes`, d.rows.every((r) => block.includes('data-row="' + r.key + '"')) && (block.match(/<details class="pf-paths">/g) || []).length === d.rows.length);
  ok(`concentration ${k}: index or 'no index' stated`, d.index ? block.includes('data-index="' + d.index.value + '"') : /No concentration index/.test(block));
}

// Scenario.
const scn = (html.match(/data-section="scenario"[\s\S]*$/) || [""])[0];
ok("scenario: engine disclaimer shown verbatim, before the numbers", scn.indexOf(G.scenario.disclaimer) > 0 && scn.indexOf(G.scenario.disclaimer) < scn.indexOf("data-metric="));
const noDisc = T.split(G.scenario.disclaimer).join(" ");
ok("copy: no 'forecast' or 'expected loss' outside the disclaimer", !/forecast|expected loss|probabilit/i.test(noDisc), (noDisc.match(/.{40}(forecast|expected loss|probabilit).{40}/i) || [])[0]);
ok("scenario: value change labelled as a scenario figure", /Scenario value change −\$88\.01 −\$176\.02 to −\$35\.20/.test(text(scn)), text(scn).slice(0, 600));
ok("scenario: every result has a range and its basis", G.scenario.results.every((r) => new RegExp('data-metric="' + r.metric + '"[\\s\\S]*?data-range="' + r.low + ".." + r.high + '"[\\s\\S]*?' + r.range_basis.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(scn)));
ok("scenario: provisional bounds labelled with their source", /data-provisional[^>]*>template:provisional \(until #113 parameters\)/.test(scn));
ok("scenario: partial status says how many were left out", /Partial: 1 position was left out/.test(text(scn)) && /Read failed: no value, not zero \(no value to shock\)/.test(text(scn)));
ok("scenario: not-modelled list shown", G.scenario.not_modelled.every((x) => scn.includes(x)));
ok("scenario: shares as percent", /Share of priced exposure in the shocked asset, before 100%/.test(text(scn)));

const nr = clone(G); nr.scenario.results[1] = { metric: "value_change", unit: "USD", value: null, low: null, high: null, range_basis: null, status: "range_not_available", reason: "no stated parameter range" };
ok("scenario: range not available says why, no figure", /Scenario value change no value Range not available: no stated parameter range/.test(text(P.render(nr))));
const nd = clone(G); nd.scenario.results[3] = { metric: "concentration_share_after", unit: "fraction of valued exposure", value: null, low: null, high: null, range_basis: null, status: "not_defined", reason: "zero_valued_exposure: nothing valued is left after the loss" };
const ndText = text(P.render(nd));
ok("scenario: a not_defined share says so with its reason and shows no 0%", /not defined Not defined: zero_valued_exposure/.test(ndText) && !/after 0(\.0)?%/.test(ndText), ndText.slice(ndText.indexOf("after"), ndText.indexOf("after") + 160));
const nb = clone(G); Object.assign(nb.scenario.results[3], { low: null, undefined_bounds: ["low"], reason: "zero_valued_exposure: nothing valued is left after the loss" });
const nbHtml = P.render(nb);
ok("scenario: one undefined bound is named, the other bound and the value stay", /data-undefined-bounds="low"/.test(nbHtml) && /not defined to /.test(text(nbHtml)), text(nbHtml).slice(text(nbHtml).indexOf("after"), text(nbHtml).indexOf("after") + 200));
const down = clone(G); down.totals.valued = null; down.totals.valued_status = "unavailable"; down.totals.valued_reason = "every source read failed: nothing was read, so there is no total"; down.totals.unavailable_count = 2;
const downText = text(P.render(down));
ok("summary: when nothing was read there is no subtotal and no $0, with the reason", /No subtotal every source read failed/.test(downText) && !/\$0(\.00)?\b/.test(downText.slice(0, downText.indexOf("Leaves out"))), downText.slice(0, 300));
const none = clone(G); none.scenario = null;
ok("scenario: none run is said", /No scenario was run/.test(P.render(none)));

// Vocabulary.
const odd = clone(G); odd.lookthrough.legs[0].status = "maybe_priced";
const oh = P.render(odd);
ok("unknown status: error state naming it, not a warning colour", /data-status="error" data-status-error="maybe_priced">Unrecognised status “maybe_priced”/.test(oh));
ok("statusView: every contract status has words", ["observed", "stale", "observed_zero", "unpriced", "unknown_asset", "unavailable"].every((s) => !P.statusView(s).error));
ok("render refuses a non-analysis payload", P.render({ kind: "scenario" }) === null && P.render(null) === null);
const empty = clone(G); empty.inputs.position_count = 0;
ok("empty portfolio is detected (page shows no rows, no sample)", P.isEmpty(empty) && !P.isEmpty(G));

// Insufficient inputs (422) wording: names the gap, no number.
const L = P.labelsOf(G);
ok("missing: exit depth for a named asset", P.missingText({ evidence: "depth", asset_id: "ast_stab1" }, L) === "exit depth for Stable One");
ok("missing: value for a failed read position", /^a value for position pos_addrfail \(read failed: no value, not zero\)$/.test(P.missingText({ evidence: "value", position_id: "pos_addrfail", status: "unavailable" }, L)));
ok("missing: lending input", P.missingText({ evidence: "lending.ltv", position_id: "pos_x" }, L) === "lending ltv for position pos_x");

// Escaping.
const x = clone(G); x.concentration.underlying.rows[0].label = '<img src=x onerror=alert(1)>';
ok("labels are escaped", !/<img/.test(P.render(x)));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
