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
// bounds labelled; unknown status is an error that names no code;
// insufficient-input wording.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzePortfolio } from "../worker/lib/portfolio-analysis.js";
import { RELATIONS } from "../worker/lib/lookthrough.js";
import { concentrationData } from "../worker/lib/lookthrough-read.js";
import { runScenario } from "../worker/lib/scenarios.js";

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

const warned = [];
const sandbox = { window: { console: { warn: (...a) => warned.push(a.join(" ")) } } };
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
  const [one, many] = { underlying: ["asset", "assets"], issuer: ["issuer", "issuers"], chain: ["chain", "chains"] }[k] || [];
  if (d.index) ok(`concentration ${k}: the index says what 1 and 0 mean, with the payload's own figures`, text(block).includes(`Concentration index (HHI): ${P.round(d.index.value, 3)}, ` +
    `where 1 means everything is in one ${one} and near 0 means it is spread evenly over many ${many}. Value we cannot look through${k === "underlying" ? "" : `, or whose ${one} is not known,`} is left out: ${P.pct(d.index.excluded_share)} of the priced subtotal.`), text(block).slice(-420));
}
ok("concentration: no field name of the payload is printed", !/share_of_valued|identified rows|excluded and reported/.test(T), (T.match(/.{40}(share_of_valued|identified rows).{40}/) || [])[0]);
const cc = clone(G); cc.concentration.class = clone(cc.concentration.issuer); cc.concentration.custodian = clone(cc.concentration.chain); cc.concentration.class.index.excluded_share = "0.142167062113";
ok("concentration: asset class and custodian tables name their own unit, and what is left out", /everything is in one asset class and near 0 means it is spread evenly over many asset classes\. Value we cannot look through, or whose asset class is not known, is left out: 14\.2% of/.test(text(P.render(cc))) &&
  /everything is in one custodian and near 0 /.test(text(P.render(cc))));
const other = clone(G); Object.assign(other.concentration.chain.index, { name: "Top-1", formula: "largest share" });
ok("concentration: another index is not explained as if it were the HHI", /Concentration index \(Top-1\): 0\.756\. largest share\. Value we cannot look through/.test(text(P.render(other))));

// Scenario.
const scn = (html.match(/data-section="scenario"[\s\S]*$/) || [""])[0];
ok("scenario: engine disclaimer shown verbatim, before the numbers", scn.indexOf(G.scenario.disclaimer) > 0 && scn.indexOf(G.scenario.disclaimer) < scn.indexOf("data-metric="));
const noDisc = T.split(G.scenario.disclaimer).join(" ");
ok("copy: no 'forecast' or 'expected loss' outside the disclaimer", !/forecast|expected loss|probabilit/i.test(noDisc), (noDisc.match(/.{40}(forecast|expected loss|probabilit).{40}/i) || [])[0]);
ok("scenario: value change labelled as a scenario figure", /Scenario value change −\$88\.01 −\$176\.02 to −\$35\.20/.test(text(scn)), text(scn).slice(0, 600));
ok("scenario: every result has a range and its basis", G.scenario.results.every((r) => new RegExp('data-metric="' + r.metric + '"[\\s\\S]*?data-range="' + r.low + ".." + r.high + '"[\\s\\S]*?' + r.range_basis.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(scn)));
ok("scenario: provisional bounds labelled as a provisional default", /<tr data-assumption="discount">(?:(?!<\/tr>)[\s\S])*<td data-label="Source"[^>]* data-provisional[^>]*>Provisional default<\/td>/.test(scn) &&
  /<tr data-assumption="asset_id">(?:(?!<\/tr>)[\s\S])*>Chosen for this run<\/td>/.test(scn), scn.match(/<tr data-assumption[\s\S]*?<\/tr>/g));
ok("scenario: partial status says how many were left out", /Partial: 1 position was left out/.test(text(scn)) && /Read failed: no value, not zero \(no value to shock\)/.test(text(scn)));
ok("scenario: not-modelled list shown", G.scenario.not_modelled.every((x) => scn.includes(x)));
ok("scenario: shares as percent", /Share of priced exposure in the shocked asset, before 100%/.test(text(scn)));

const nr = clone(G); nr.scenario.results[1] = { metric: "value_change", unit: "USD", value: null, low: null, high: null, range_basis: null, status: "range_not_available", reason: "no stated parameter range" };
ok("scenario: range not available says why, no figure", /Scenario value change no value Range not available: no stated parameter range/.test(text(P.render(nr))));
const nd = clone(G); nd.scenario.results[3] = { metric: "concentration_share_after", unit: "fraction of valued exposure", value: null, low: null, high: null, range_basis: null, status: "not_defined", reason: "zero_valued_exposure: nothing valued is left after the loss" };
const ndText = text(P.render(nd));
ok("scenario: a not_defined share says so with its reason in words and shows no 0%", /not defined Not defined: nothing valued is left after the loss/.test(ndText) && !/zero_valued_exposure/.test(ndText) && !/after 0(\.0)?%/.test(ndText), ndText.slice(ndText.indexOf("after"), ndText.indexOf("after") + 160));
const nb = clone(G); Object.assign(nb.scenario.results[3], { low: null, undefined_bounds: ["low"], reason: "zero_valued_exposure: nothing valued is left after the loss" });
const nbHtml = P.render(nb);
ok("scenario: one undefined bound is named, the other bound and the value stay", /data-undefined-bounds="low"/.test(nbHtml) && /not defined to /.test(text(nbHtml)) && /\(nothing valued is left after the loss\)/.test(text(nbHtml)) && !/zero_valued_exposure/.test(nbHtml), text(nbHtml).slice(text(nbHtml).indexOf("after"), text(nbHtml).indexOf("after") + 200));

// Codes and sources in words. The lists are read from the engine, so a new one
// fails here instead of reaching the page.
const engine = (f) => readFileSync(path.join(ROOT, "worker/lib", f), "utf8");
const said = (part) => { warned.length = 0; const x = clone(G); part(x); return text(P.render(x)); };
const sources = [...new Set([...engine("scenarios.js").matchAll(/(?:const PROVISIONAL = |source: [^"\n]*)"([^"]+)"/g)].map((m) => m[1]).concat("template default", "template"))];
const sourceCells = (list) => { const x = clone(G); x.scenario.assumptions = list.map((source, i) => ({ key: "a" + i, value: "1", unit: "", source })); return [...P.render(x).matchAll(/<td data-label="Source"[^>]*>([^<]*)<\/td>/g)].map((m) => text(m[1])); };
ok("scenario: every source the engine writes is in words", sources.length >= 6 && sourceCells(sources).length === sources.length && sourceCells(sources).every((c) => c && !/template|request|provisional \(|#\d/.test(c)), sources.map((s, i) => [s, sourceCells(sources)[i]]));
ok("scenario: a depth source keeps its own name, and a missing source is said", JSON.stringify(sourceCells(["Recorded pool depth, 1 June", null])) === JSON.stringify(["Recorded pool depth, 1 June", "Not stated"]), sourceCells(["Recorded pool depth, 1 June", null]));
const noteCodes = [...engine("portfolio-analysis.js").matchAll(/note\("([a-z_]+)"/g)].map((m) => m[1]);
const unc = (x) => { const m = text((P.render({ ...clone(G), uncertainty: [x] }).match(/<ul class="pf-unc">[\s\S]*?<\/ul>/) || [""])[0]).trim(); return m; };
const GENERAL = "These figures have one more limit that this page cannot describe";
ok("uncertainty: every code the engine writes is a sentence of its own", noteCodes.length >= 12 && noteCodes.every((code) => [undefined, 1, 2].every((count) => { const t = unc({ code, count, requested: "EUR", amounts_in: "USD", reason: "no_fx_rate" }); return t && t !== GENERAL && !/_|undefined/.test(t) && /^[A-Z0-9]/.test(t); })),
  noteCodes.map((code) => unc({ code, count: 2, requested: "EUR", amounts_in: "USD" })));
ok("uncertainty: one and several read as sentences, with what it means for the figures", unc({ code: "unknown_assets", count: 1, effect: "excluded from valued totals" }) === "1 position is a contract we do not recognise and is left out of the subtotal" &&
  unc({ code: "unknown_assets", count: 3 }) === "3 positions are contracts we do not recognise and are left out of the subtotal", unc({ code: "unknown_assets", count: 1, effect: "excluded from valued totals" }));
const effects = [...engine("portfolio-analysis.js").matchAll(/effect: "([^"]+)"/g)].map((m) => m[1]);
ok("uncertainty: the engine's own shorthand is not printed for a limit this page describes", effects.length >= 5 && noteCodes.every((code) => effects.every((effect) => !unc({ code, count: 1, effect, requested: "EUR", amounts_in: "USD" }).includes(effect))), effects);
ok("uncertainty: a currency that could not be converted names both currencies", unc({ code: "base_currency_not_converted", requested: "EUR", amounts_in: "USD", reason: "stale_fx_rate" }) === "Amounts stay in USD: there is no usable exchange rate to EUR", unc({ code: "base_currency_not_converted", requested: "EUR", amounts_in: "USD" }));
const reasonCodes = [...new Set([...engine("scenarios.js").matchAll(/reason: [^"\n]*"([a-z_]+)"(?: : "([a-z_]+)")?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean))];
const leftOut = (reason) => said((x) => { x.scenario.excluded[0].reason = reason; }).match(/Left out of the scenario (.*?) Not modelled/)[1];
ok("scenario: every reason a holding is left out for is in words", reasonCodes.length === 3 && reasonCodes.every((r) => /not zero \([a-z ]+\)$/.test(leftOut(r))), reasonCodes.map((r) => [r, leftOut(r)]));
const unknownText = said((x) => { x.uncertainty[0].code = "brand_new_limit"; x.scenario.excluded[0].reason = "brand_new_reason"; Object.assign(x.scenario.results[1], { status: "range_not_available", value: null, reason: "brand_new_gap" }); });
ok("unknown codes: a true general sentence on the page, the code in the console only", unknownText.includes(GENERAL) && /Range not available: no explanation is available/.test(unknownText) && !/brand.new/.test(unknownText) &&
  ["brand_new_limit", "brand_new_reason", "brand_new_gap"].every((c) => warned.some((w) => w.endsWith(c))), [unknownText.slice(0, 700), warned]);
// Every template of the engine, on holdings it affects: its parameters and
// results have names on the page, and the engine's own words for them do not.
{
  const [pid, other] = Object.keys(G.provenance), id = "ast_stab1", feed = "feed:fixture";
  const legs = [{ position_id: other, path: [id], underlying_id: id, direct: true, value: "1000", status: "observed" },
    { position_id: pid, path: [id], underlying_id: id, direct: true, value: "1000", status: "observed", oracle_feeds: [feed], lending: { collateral_value: "3000", debt_value: "2000", liquidation_threshold: "0.8" } }];
  const evidence = { depth: { [id]: { value: "1500", as_of: "2026-06-01T00:00:00Z", source: "fixture" } } };
  const seen = (template_id, parameters) => {
    const r = runScenario({ template_id, template_version: 1, subject: { type: "portfolio", id: "prt_x" }, as_of: "2026-06-01T00:00:00Z", parameters }, { snapshot_ids: ["px_1"], registry_version: "reg_1", legs, evidence });
    return r.ok ? { run: r.run, text: said((x) => { x.scenario = r.run; }), warned: [...warned] } : { run: r, text: "", warned: [] };
  };
  const all = [seen("peg_loss", { asset_id: id }), seen("liquidity_withdrawal", { asset_id: id }), seen("oracle_interruption", { feed_id: feed }), seen("oracle_interruption", { feed_id: feed, mode: "stale" })];
  const engineWord = (s) => (s.text.slice(s.text.indexOf("Scenario:"), s.text.indexOf("Not modelled")).replaceAll(id, "").match(/.{20}(_|\benum\b|\bflag\b|\bcount\b|canonical asset id|feed id).{20}/) || [])[0];
  ok("scenario: every template's assumptions and results have names, no engine word is left", all.every((s) => s.text && !engineWord(s) && !s.warned.length), all.map((s) => (s.text ? [engineWord(s), s.warned] : s.run)));
  ok("scenario: values that are switches read as words", /Interruption the feed reads below the market/.test(all[2].text) && /Interruption the feed stops updating/.test(all[3].text) && /Debt value held constant/.test(all[0].text) &&
    /Use of the exit depth all of it is available to this portfolio/.test(all[1].text), all[3].text.slice(all[3].text.indexOf("Assumptions")));
  const ref = said((x) => { x.scenario = all[2].run; }).match(/Health factor, before: (.+?) 1\.2000 /);
  ok("scenario: a result about one position names the position, not its id", ref && !ref[1].includes(pid) && /\(row \d+\)|address-scan/.test(ref[1]), [pid, ref && ref[1]]);
}
const down = clone(G); down.totals.valued = null; down.totals.valued_status = "unavailable"; down.totals.valued_reason = "every source read failed: nothing was read, so there is no total"; down.totals.unavailable_count = 2;
const downText = text(P.render(down));
ok("summary: when nothing was read there is no subtotal and no $0, with the reason", /No subtotal every source read failed/.test(downText) && !/\$0(\.00)?\b/.test(downText.slice(0, downText.indexOf("Leaves out"))), downText.slice(0, 300));
const none = clone(G); none.scenario = null;
ok("scenario: none run is said", /No scenario was run/.test(P.render(none)));

// Vocabulary.
const odd = clone(G); odd.lookthrough.legs[0].status = "maybe_priced";
const oh = P.render(odd);
ok("unknown status: error state, not a warning colour; the code is for the console, not the reader", /data-status="error" data-status-error="maybe_priced">Status not recognised<\/span>/.test(oh) && !/maybe.priced/.test(text(oh)) && warned.some((w) => w.endsWith("maybe_priced")), [text(oh).match(/.{60}not recognised.{20}/), warned]);
ok("statusView: every contract status has words", ["observed", "stale", "observed_zero", "unpriced", "unknown_asset", "unavailable", "opaque"].every((s) => !P.statusView(s).error));

// Value that cannot be looked through, from the engine itself: 40% of a wrapped
// holding has no recorded underlying, and a receipt token's relationship could
// not be read. It is shown once, in words, and every table still adds up.
{
  const day = "2026-06-01T00:00:00Z", relate = (relation, share, status) => ({ relation, to: [{ asset_id: "ast_a", share, as_of: day, source: "src:fixture", status }] });
  const graph = { ast_a: { label: "Aurelia", issuer_id: "ent_a" }, ast_w: relate("wraps", "0.6", "observed"), ast_v: relate("receipt_for", "1", "unavailable") };
  const held = [["pos_1", "ast_a", "10", "ethereum"], ["pos_2", "ast_w", "10", "arbitrum"], ["pos_3", "ast_v", "5", "ethereum"]];
  const reader = { getPortfolio: async () => ({ base_currency: "USD" }), getGraph: async () => ({ registry_version: "reg_1", graph }),
    getPrices: async () => ({ snapshot_id: "px_1", as_of: day, currency: "USD", prices: { ast_a: { price: "10", as_of: day }, ast_w: { price: "9", as_of: day }, ast_v: { price: "11", as_of: day } } }),
    listPositions: async () => held.map(([position_id, asset_id, quantity, chain]) => ({ position_id, asset_id, quantity, chain, source_id: "src_1", holder_ref: "0x" + "11".repeat(20) })) };
  const run = await analyzePortfolio(reader, { portfolio_id: "prt_x", as_of: "2026-06-01T12:00:00Z", price_snapshot_id: "px_1", registry_version: "reg_1" });
  const cut = clone(run.analysis), h = P.render(cut), t = text(h);
  const tables = (page) => [...page.matchAll(/data-dimension="(\w+)"[\s\S]*?<\/table>/g)].map((m) => ({ k: m[1], rows: [...m[0].matchAll(/<tr data-row="([^"]+)" data-value="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g)].map((r) => ({ key: r[1], value: r[2], said: text(r[3]) })) }));
  const once = (list, valued) => list.every((d) => d.rows.filter((r) => r.key === "opaque").length === 1 && d.rows[d.rows.length - 1].key === "opaque" &&
    d.rows.reduce((sum, r) => sum + scale(r.value), 0n) === scale(valued) && /^ ?Cannot look through .*\$91\.00 +37\.1% +2 ?$/.test(d.rows[d.rows.length - 1].said));
  ok("cannot look through: one row in every table, with its share, and the rows add up to the subtotal", run.ok && cut.totals.opaque === "91" && tables(h).length === 4 && once(tables(h), cut.totals.valued), tables(h));
  const legs = [...h.matchAll(/<tr data-position="([^"]+)" data-leg-status="opaque">([\s\S]*?)<\/tr>/g)].map((m) => text(m[2]).trim());
  ok("cannot look through: a position says so and where it stops, never 'held directly', 'counted once' or an error", legs.length === 2 && legs.every((l) => /not known +Stops at ast_[wv] +\$(36|55)\.00 +Cannot look through$/.test(l)) &&
    !/data-status-error/.test(h), legs);
  ok("cannot look through: the engine's word for it is not on the page", !/opaque/i.test(t), (t.match(/.{40}opaque.{20}/i) || [])[0]);
  const stored = { kind: "portfolio_analysis", inputs: cut.inputs, totals: cut.totals, lookthrough: cut.lookthrough, concentration: { underlying: clone(concentrationData({ ...cut.lookthrough, totals: cut.totals, inputs: {} }, "underlying", { graph })) } };
  ok("cannot look through: a stored run shows it once too", once(tables(P.render(stored)), cut.totals.valued), tables(P.render(stored)));
  const via = (relation) => P.routeText({ direct: false, lineage: [{ from: "ast_w", to: "ast_a", relation }], bridges: [] }, {});
  ok("routes: every relation of the engine is in words; one without words, or none recorded, is still a route", RELATIONS.every((r) => /^[A-Z][a-z ]+: ast_w → ast_a$/.test(via(r)) && !/^Held through/.test(via(r))) &&
    via("new_kind") === "Held through: ast_w → ast_a" && via(null) === "Held through: ast_w → ast_a", RELATIONS.map(via));
}
ok("render refuses a non-analysis payload", P.render({ kind: "scenario" }) === null && P.render(null) === null);
const empty = clone(G); empty.inputs.position_count = 0;
ok("empty portfolio is detected (page shows no rows, no sample)", P.isEmpty(empty) && !P.isEmpty(G));

// Insufficient inputs (422) wording: names the gap, no number.
const L = P.labelsOf(G);
ok("missing: exit depth for a named asset", P.missingText({ evidence: "depth", asset_id: "ast_stab1" }, L) === "exit depth for Stable One");
ok("missing: value for a failed read position", /^a value for position pos_addrfail \(read failed: no value, not zero\)$/.test(P.missingText({ evidence: "value", position_id: "pos_addrfail", status: "unavailable" }, L)));
ok("missing: a price snapshot or the registry is named, never an empty line", P.missingText({ input: "price_snapshot", id: null }, L) === "a price snapshot" && P.missingText({ input: "registry", id: "reg_1" }, L) === "the asset registry" &&
  P.missingText({ input: "new_input" }, L) === "an input this page cannot name");
ok("missing: a status without words is left out, not printed", P.missingText({ evidence: "value", position_id: "pos_x", status: "maybe_priced" }, L) === "a value for position pos_x");
ok("missing: lending input", P.missingText({ evidence: "lending.ltv", position_id: "pos_x" }, L) === "lending ltv for position pos_x");

// Escaping.
const x = clone(G); x.concentration.underlying.rows[0].label = '<img src=x onerror=alert(1)>';
ok("labels are escaped", !/<img/.test(P.render(x)));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
