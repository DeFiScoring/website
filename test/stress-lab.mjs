// Stress lab view model (#231): assets/js/pro/stress-lab-view.js over answers
// from the real handler and engines. The page itself: test/stress-lab-browser.mjs.
// Standalone: node --import ./test/lib/net-guard.mjs test/stress-lab.mjs
import fs from "node:fs";
import { STRESS_SAMPLE } from "../assets/js/pro/stress-lab-sample.js";
import * as V from "../assets/js/pro/stress-lab-view.js";
import { render } from "../scripts/stress-lab-sample.mjs";
import { runScenario, SCENARIO_DISCLAIMER } from "../worker/lib/scenarios.js";
import { world, A, PF, BARE, THEIRS, RISK_ONLY } from "./lib/stress-lab-world.mjs";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const text = (h) => h.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- figures ---------- */
check("the sample is the current output of the engine", fs.readFileSync(new URL("../assets/js/pro/stress-lab-sample.js", import.meta.url), "utf8") === render());
check("money: separators, half away from zero, true minus, exact beyond 2^53",
  eq(["1234567.005", "-75.5", "0", "9007199254740993.01"].map((x) => V.figure(x, "USD")), ["$1,234,567.01", "−$75.50", "$0.00", "$9,007,199,254,740,993.01"]), ["1234567.005", "-75.5"].map((x) => V.figure(x, "USD")));
check("a small non-zero amount is not shown as zero", V.figure("0.001", "USD") === "under $0.01" && V.figure("-0.001", "USD") === "a loss under $0.01");
check("shares as percentages", eq(["0.980519480519", "1", "0", "0.0004"].map((x) => V.figure(x, "fraction of valued exposure")), ["98.05%", "100.00%", "0.00%", "0.04%"]), ["0.980519480519", "1", "0", "0.0004"].map((x) => V.figure(x, "fraction of valued exposure")));
check("a missing value is not a number", V.figure(null, "USD") === "no value");

/* ---------- the real answers ---------- */
const w = await world();
const cat = (await w.api("GET", "/api/v1/scenarios/templates", null, { sid: null })).body;
const T = Object.fromEntries(cat.templates.map((t) => [t.id, t]));
const lt = (await w.api("GET", `/api/v1/portfolios/${PF}/lookthrough`)).body;
const { labels, assets } = V.holdingsOf(lt.data);
check("assets come from the look-through: each underlying once, by label, unpriced last", eq(assets.map((a) => a.label), ["Gov <b>Token</b>", "Stable One", "Dark (no price)"]), assets);
const fields = (o) => (key) => o[key];
const PEG = { "sl-horizon": "7", "sl-p-asset_id": A.STB, "sl-p-discount": "5", "sl-p-discount-low": "2", "sl-p-discount-high": "10" };
const send = async (built, opts) => w.api("POST", "/api/v1/scenarios/run", JSON.stringify(built.body), opts);

for (const t of cat.templates) {
  const html = V.formHtml(t, assets);
  check(`${t.id}: every parameter and the horizon has a labelled field, with no raw markup from labels`,
    ["sl-horizon", ...t.parameters.map((p) => `sl-p-${p.key}`)].every((id) => html.includes(`id="${id}"`) && html.includes(`for="${id}"`)) && !html.includes("<b>Token"), html.slice(0, 400));
}
const built = V.buildRequest(T.peg_loss, PF, fields(PEG));
check("untouched defaults are left out, so the run credits them to the template", eq(built.body.parameters, { asset_id: A.STB }), built);
const first = await send(built);
const html = V.resultHtml(first.body.run, { labels, input_run: first.body.input_run, portfolio: PF }), words = text(html);
check("peg loss: 1,510 affected, −75.50, range −151.00 to −30.20 with its basis (hand-worked)",
  first.status === 201 && /Affected exposure \$1,510\.00/.test(words) && /Change in value −\$75\.50 −\$151\.00 to −\$30\.20\. Basis: discount 2% to 10%/.test(words), words.slice(0, 1500));
check("the wrapped holding is listed once, with its route", (words.match(/Wrapped One → Stable One/g) || []).length === 1 && /Through another asset/.test(words));
check("horizon, assumptions with sources, inputs, what is not modelled, and the disclaimer are all printed",
  /Horizon: 7 days/.test(words) && /Source: template default, provisional/.test(words) && /snap_1/.test(words) && /reg_1/.test(words) && first.body.run.not_modelled.length > 0 && (html.match(/data-not-modelled>.*?<\/ul>/s)[0].match(/<li>/g) || []).length === first.body.run.not_modelled.length && words.includes(SCENARIO_DISCLAIMER));
check("the disclaimer and horizon come before the first figure", html.indexOf("data-disclaimer") < html.indexOf("data-metric") && html.indexOf("Horizon") < html.indexOf("data-metric"));
const again = await send(built);
check("the same request again prints the same result and says it was already stored", again.status === 200 && again.body.run.run_id === first.body.run.run_id && /did not use your daily limit/.test(V.resultHtml(again.body.run, again.body)) && w.runs() === 1);
const one = await send(V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-p-discount-low": "", "sl-p-discount-high": "" })));
check("one value and no range: says the range is not available", /Change in value −\$75\.50 Range not available: the scenario was given one value/.test(text(V.resultHtml(one.body.run, { labels }))));
const unpriced = await send(V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-p-asset_id": A.DARK })));
const no = V.refusalHtml(V.refusal(unpriced, labels));
check("an unpriced asset: 422, names what is missing, prints no figure", unpriced.status === 422 && /a value for Dark \(no price\)/.test(text(no)) && !/\d/.test(text(no)), text(no));
const depth = await send(V.buildRequest(T.liquidity_withdrawal, PF, fields({ "sl-horizon": "7", "sl-p-asset_id": A.STB, "sl-p-withdrawal_fraction": "50" })));
check("liquidity withdrawal without depth evidence: names market depth, prints no figure", depth.status === 422 && /market depth for Stable One/.test(text(V.refusalHtml(V.refusal(depth, labels)))) && !/\d/.test(text(V.refusalHtml(V.refusal(depth, labels)))), depth.body);
const shock = await send(V.buildRequest(T.price_shock, PF, fields({ "sl-horizon": "7", "sl-p-direction": "down", "sl-p-magnitude": "20", "sl-p-asset_ids": `${A.GOV}, ${A.STB}` })));
check("price shock over two listed assets: 1,540 × 0.2 = −308.00", shock.status === 201 && /Change in value −\$308\.00/.test(text(V.resultHtml(shock.body.run, { labels }))), shock.body);
w.addHolding();
const changed = await send(built);
check("holdings changed since the look-through: labelled out of date", /data-stale/.test(V.resultHtml(changed.body.run, changed.body)));

/* ---------- refusals ---------- */
const states = [];
for (const [r, expected] of [
  [await w.api("GET", `/api/v1/portfolios/${PF}/lookthrough`, null, { sid: null }), "signed-out"],
  [await send({ body: { ...built.body, subject: { type: "portfolio", id: w.FREE } } }, { sid: "ses_f" }), "upgrade"],
  [await w.api("GET", `/api/v1/portfolios/${THEIRS}/lookthrough`), "not-found"],
  [await send({ body: { ...built.body, subject: { type: "portfolio", id: BARE } } }), "insufficient"],
  [await send({ body: { ...built.body, parameters: { asset_id: A.STB, discount: "2" } } }), "invalid"],
  [{ status: 409, body: { error: "template_version_retired" } }, "retired"], [{ status: 0 }, "error"], [{ status: 503, body: {} }, "error"], [{ status: 429, body: { error: { code: "rate_limited" } } }, "busy"],
]) states.push([V.refusal(r, labels).state, expected]);
check("each refusal has its own state", states.every(([a, b]) => a === b), states);
check("an out-of-bounds answer names the field to correct", V.refusal({ status: 400, body: { error: "parameter_out_of_bounds", parameter: "discount", min: "0", max: "1" } }).field === "sl-p-discount");
w.useQuota(1e6);
const quota = V.refusal(await send(V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-horizon": "8" }))));
check("quota reached: used, limit and when it returns", quota.state === "quota" && /1000000 of \d+ scenario runs.*UTC/.test(quota.detail), quota);

/* ---------- form checks ---------- */
for (const [name, change, field] of [
  ["horizon below the minimum", { "sl-horizon": "0.99" }, "sl-horizon"], ["horizon above the maximum", { "sl-horizon": "90.01" }, "sl-horizon"], ["horizon that is not a number", { "sl-horizon": "1e1" }, "sl-horizon"],
  ["discount above 100%", { "sl-p-discount": "100.0000000000000001", "sl-p-discount-low": "", "sl-p-discount-high": "" }, "sl-p-discount"], ["negative low", { "sl-p-discount-low": "-10" }, "sl-p-discount-low"],
  ["half a range", { "sl-p-discount-high": "" }, "sl-p-discount-high"], ["value outside its range", { "sl-p-discount": "20" }, "sl-p-discount"], ["no asset", { "sl-p-asset_id": "" }, "sl-p-asset_id"],
]) { const r = V.buildRequest(T.peg_loss, PF, fields({ ...PEG, ...change })); check(`form: ${name} is refused at its field`, !r.ok && r.field === field, r); }
check("form: the bounds themselves are accepted", ["1", "90"].every((h) => V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-horizon": h })).ok) && V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-p-discount": "100", "sl-p-discount-low": "0", "sl-p-discount-high": "100" })).ok);
const bridge = (mode, markdown) => V.buildRequest(T.bridge_failure, PF, fields({ "sl-horizon": "7", "sl-p-bridge_id": "ent_x", "sl-p-mode": mode, "sl-p-markdown": markdown }));
check("form: a markdown is required in markdown mode and left out when transfers stop", bridge("markdown", "").field === "sl-p-markdown" && !("markdown" in bridge("non_transferable", "50").body.parameters), bridge("non_transferable", "50"));
check("form: an optional range without its value is not dropped in silence", V.buildRequest(T.price_shock, PF, fields({ "sl-horizon": "7", "sl-p-direction": "down", "sl-p-magnitude": "20", "sl-p-asset_ids": A.STB, "sl-p-recovery-low": "10", "sl-p-recovery-high": "20" })).field === "sl-p-recovery");

const sent = (discount) => V.buildRequest(T.peg_loss, PF, fields({ ...PEG, "sl-p-discount": discount, "sl-p-discount-low": "", "sl-p-discount-high": "" })).body?.parameters.discount;
check("form: a share is entered in percent and sent as an exact fraction", eq(["7.5", "0.5", "7.5 %", "0", "100", "12.3456789"].map(sent), ["0.075", "0.005", "0.075", "0", "1", "0.123456789"]), ["7.5", "0.5", "7.5 %", "0", "100", "12.3456789"].map(sent));
check("form: percent is said in the labels, the defaults and the bounds", /Value, %/.test(V.formHtml(T.peg_loss, assets)) && /value="5"/.test(V.formHtml(T.peg_loss, assets)) && /Allowed from 0 to 100%/.test(V.formHtml(T.peg_loss, assets)) && !/value="0\.05"/.test(V.formHtml(T.peg_loss, assets)));
check("form: a figure that is not a share keeps its unit", /In hours\. Allowed from 1 to 2160\./.test(V.formHtml(T.network_halt, assets)) && V.buildRequest(T.network_halt, PF, fields({ "sl-horizon": "7", "sl-p-network_id": "col_x", "sl-p-halt_hours": "24" })).body.parameters.halt_hours === "24");
check("result: assumptions in percent", /Discount: 5% \(2% to 10%\) of peg/.test(words), words);
check("a refused bound is stated in percent too", /from 0 to 100%/.test(V.refusal({ status: 400, body: { error: "parameter_out_of_bounds", parameter: "discount", min: "0", max: "1" } }, labels, T.peg_loss).detail));

/* ---------- choosing a portfolio ---------- */
const opts = { page: "/dashboard/portfolios/", signIn: "/account/?next=x" };
const choose = async (o, extra = {}) => V.chooserHtml(await w.api("GET", "/api/v1/portfolios", null, o), { ...opts, ...extra });
const listed = await choose({}, { chosen: PF });
check("chooser: the account's portfolios by name, as text, with the open one selected", /selected>Main &lt;b&gt;book/.test(listed) && /No look-through/.test(listed) && !listed.includes(THEIRS) && !listed.includes("<b>book"), listed);
check("chooser: signed out asks to sign in and names no portfolio", /Sign in/.test(text(await choose({ sid: null }))) && /next=x/.test(await choose({ sid: null })) && !/<select/.test(await choose({ sid: null })));
check("chooser: the list switched off is not 'you have none'", /not available yet/.test(text(await choose({ env: RISK_ONLY }))) && !/You have no portfolio/.test(await choose({ env: RISK_ONLY })) && (await choose({ env: RISK_ONLY }, { chosen: PF })) === "");
const none0 = { status: 200, body: { ok: true, portfolios: [] } };
check("chooser: none yet offers to create one only where that page is built", /href="\/dashboard\/portfolios\/"/.test(V.chooserHtml(none0, opts)) && !/<a/.test(V.chooserHtml(none0, { ...opts, page: "" })) && /no portfolio yet/.test(V.chooserHtml(none0, opts)));
check("chooser: a failed read says so, never 'none'", [0, 429, 500, 503].every((status) => /could not be read/.test(V.chooserHtml({ status, body: {} }, opts)) && !/no portfolio yet/.test(V.chooserHtml({ status, body: {} }, opts))) && /could not be read/.test(V.chooserHtml({ status: 200, body: {} }, opts)));
const twins = V.chooserHtml({ status: 200, body: { portfolios: ["2026-06-01T00:00:00Z", "2026-07-02T00:00:00Z"].map((created_at, i) => ({ portfolio_id: "prt_" + i, name: "Book", created_at })) } }, opts);
check("chooser: two portfolios with one name are told apart by date", /Book, created 1 Jun 2026/.test(twins) && /Book, created 2 Jul 2026/.test(twins), twins);

/* ---------- engine results no route can produce yet ---------- */
const direct = (template_id, parameters, evidence, legs) => runScenario({ template_id, template_version: 1, subject: { type: "portfolio", id: PF }, as_of: "2026-06-01T00:00:00Z", parameters }, { legs: legs || lt.data.legs, snapshot_ids: [], registry_version: null, evidence });
const liq = direct("liquidity_withdrawal", { asset_id: A.STB }, { depth: { [A.STB]: { value: "1200", as_of: "2026-06-01T00:00:00Z", source: "fixture" } } });
const loan = (debt) => [{ position_id: "loan", path: [A.STB], underlying_id: A.STB, direct: true, value: "1000", status: "observed", oracle_feeds: ["feed-1"], lending: { collateral_value: "2000", debt_value: debt, liquidation_threshold: "0.8" } }];
const oracle = direct("oracle_interruption", { feed_id: "feed-1", deviation: "0.4" }, {}, loan("1000"));
const none = direct("peg_loss", { asset_id: A.GOV }, {}, lt.data.legs.filter((l) => l.underlying_id === A.STB));
check("liquidity withdrawal prints capacity, never a price loss", liq.ok && /Can be sold within the horizon, before \$1,200\.00/.test(text(V.resultHtml(liq.run))), liq);
check("oracle interruption: a health factor past the threshold is listed (2000 × 0.6 × 0.8 / 1000 = 0.96)", oracle.ok && /0\.9600/.test(text(V.resultHtml(oracle.run))) && /data-breaches/.test(V.resultHtml(oracle.run)), oracle);
check("nothing affected: says so, shows zero, not an error", none.ok && /No holding is affected/.test(V.resultHtml(none.run)) && /Affected exposure \$0\.00/.test(text(V.resultHtml(none.run))), none);

/* ---------- every figure and all copy ---------- */
const runs = [first.body.run, one.body.run, shock.body.run, liq.run, oracle.run, none.run, STRESS_SAMPLE.run];
check("every figure has a range with its basis, or says it has none", runs.every((r) => r.results.every((x) => /^(Exact: |Range not available: .|Not defined: .)|Basis: ./.test(V.rangeText(x)))));
const all = [...runs.map((r) => V.resultHtml(r, { labels, sample: r === STRESS_SAMPLE.run })), no, ...cat.templates.map((t) => V.formHtml(t, assets)), fs.readFileSync(new URL("../dashboard/stress-lab.html", import.meta.url), "utf8")]
  .map((h) => text(h).split(SCENARIO_DISCLAIMER).join(" ")).join("\n");
check("no forecast, prediction, expected loss or probability outside the disclaimer", !/forecast|predict|expected loss|probabilit|likelihood|likely/i.test(all), all.match(/.{40}(forecast|predict|expected loss|probabilit|likel).{40}/i)?.[0]);
check("the sample is labelled as a sample", /Sample scenario/.test(V.resultHtml(STRESS_SAMPLE.run, { labels: STRESS_SAMPLE.labels, sample: true })));
check("labels are escaped", !V.resultHtml(shock.body.run, { labels }).includes("<b>Token"));
check("off by default: the flag is false in _config.yml", /^stress_lab: false$/m.test(fs.readFileSync(new URL("../_config.yml", import.meta.url), "utf8")));

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
