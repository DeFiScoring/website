// Research assistant view model (#806): assets/js/pro/research-assistant-view.js
// over answers from the real handler and engine, checked with the real claim
// checker. The page itself: test/research-assistant-browser.mjs.
// Standalone: node --import ./test/lib/net-guard.mjs test/research-assistant-page.mjs
import fs from "node:fs";
import { ASSISTANT_SAMPLE as SAMPLE } from "../assets/js/pro/research-assistant-sample.js";
import * as V from "../assets/js/pro/research-assistant-view.js";
import { freeze, verifyClaims, verifyRun } from "../assets/js/pro/research-assistant-verify.js";
import { render } from "../scripts/research-assistant-sample.mjs";
import { accepted, checkDraft } from "../worker/lib/risk/explanation-eval.js";
import { figure } from "../assets/js/pro/stress-lab-view.js";
import { lookThrough } from "../worker/lib/lookthrough.js";
import { runShockScenario } from "../worker/lib/scenario-shocks.js";
import { SCENARIO_DISCLAIMER } from "../worker/lib/scenarios.js";
import { world, A, PF } from "./lib/stress-lab-world.mjs";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const file = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const text = (h) => h.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const copy = (x) => JSON.parse(JSON.stringify(x));

const w = await world();
const held = V.askable((await w.api("GET", `/api/v1/portfolios/${PF}/lookthrough`)).body.data);
const send = async (q) => w.api("POST", "/api/v1/scenarios/run", JSON.stringify(V.requestFor(q, PF, held)));
const Q = (o = {}) => ({ ...V.DEFAULTS, ...o });

/* ---------- the question ---------- */
check("the sample is the current output of the engine", file("assets/js/pro/research-assistant-sample.js") === render());
check("only holdings with a value can be asked about; the others are still sent, so the server lists them", held.assets.length === 2 && !held.assets.some((a) => a.id === A.DARK) && V.requestFor(Q(), PF, held).parameters.asset_ids.includes(A.DARK), held);
check("the default question is 15%, every holding, a short answer", V.DEFAULTS.fall === "0.15" && V.DEFAULTS.asset === "all" && V.DEFAULTS.detail === "short");
check("three questions, and none about income, goals or risk tolerance", (V.questionsHtml(Q(), held).match(/<legend|for="ra-asset"/g) || []).length === 3 && !/income|goal|toleran|horizon|email/i.test(V.questionsHtml(Q(), held)));

/* ---------- the answer ---------- */
const r = await send(Q()), html = V.answerHtml(r.body.run, held, Q(), r.body), words = text(html);
check("15% over 1,540: −231 and 1,309 (hand-worked), limited to what could be valued",
  r.status === 201 && /change in value would be −\$231\.00 among the holdings that could be valued/.test(words) && /total would go to \$1,309\.00/.test(words) && /total before the fall is \$1,540\.00/.test(words), words);
check("the unpriced holding is named as left out, and the answer is marked partial", /1 holding is left out/.test(words) && /a value for Dark \(no price\)/.test(words) && /data-answer="partial"/.test(html), words);
check("says it is fixed wording and that no AI wrote it", /Fixed wording from a stored calculation\. No AI wrote this\./.test(words));
check("holdings date, disclaimer and limits are shown without opening anything", ["data-disclaimer", "data-limits", "Holdings as of:"].every((s) => html.replace(/<details>.*?<\/details>/gs, "").includes(s)));
check("every claim has its evidence: the exact figure, the run and its inputs", (html.match(/data-claim=/g) || []).length === (html.match(/<details>/g) || []).length && /-231 USD/.test(words) && words.includes(r.body.run.run_id) && /snap_1/.test(words) && /reg_1/.test(words));
check("every limit the server states is printed in plain words, with no issue number", r.body.run.not_modelled.filter((t) => !/^pegged assets, unless named/.test(t)).length === (html.match(/data-limits>(.*?)<\/ul>/s)[1].match(/<li>/g).length - 1) && !/#\d/.test(words), r.body.run.not_modelled);
check("every step: shown only when asked for", !/data-steps/.test(html) && /data-steps/.test(V.answerHtml(r.body.run, held, Q({ detail: "steps" }), { detail: "steps" })));
const gov = await send(Q({ asset: A.GOV, fall: "0.25" }));
const govText = text(V.answerHtml(gov.body.run, held, Q({ asset: A.GOV, fall: "0.25" })));
check("one holding at 25%: 30 × 0.25 = −7.50, 1,532.50 after", /−\$7\.50/.test(govText) && /\$1,532\.50/.test(govText) && /\$30\.00 is exposed to the fall, in 1 holding\./.test(govText), govText);
check("asking about one holding does not call the total complete: the unpriced holding is not in it", /−\$7\.50 among the holdings that could be valued/.test(govText) && /1 holding is left out/.test(govText) && /a value for Dark \(no price\)/.test(govText), govText);
check("a token name is escaped", !V.answerHtml(gov.body.run, held, Q({ asset: A.GOV })).includes("<b>Token") && !V.questionsHtml(Q(), held).includes("<b>Token"));

/* ---------- the claim checker ---------- */
const kase = (x) => ({ id: "page", evidence: x.evidence, required_facts: x.required_facts, expect: "answer" });
const x = V.explain(r.body.run, held), good = checkDraft(kase(x), { claims: x.claims });
check("the checker accepts the answer: every claim cited, every fact and caveat covered", accepted(good, kase(x)) && good.coverage === 1, good);
const broken = (change) => { const c = copy(x); change(c); return checkDraft(kase({ ...x, evidence: c.evidence }), { claims: c.claims }); };
check("the checker blocks a changed figure", broken((c) => { c.claims.find((k) => k.cites[0] === "value_change").value = "-230"; }).blocked);
check("the checker blocks a changed sign", broken((c) => { c.claims.find((k) => k.cites[0] === "value_change").value = "231"; }).blocked);
check("the checker blocks a claim with no citation", broken((c) => { c.claims[0].cites = []; }).blocked);
check("the checker blocks a superseded citation", broken((c) => { c.evidence.passages.value_change.superseded_by = "x"; }).blocked);
check("the checker notices a dropped gap", broken((c) => { c.claims = c.claims.filter((k) => k.cites[0] !== "excluded"); }).coverage < 1);
check("each printed figure is the cited figure, formatted", x.claims.filter((c) => c.value != null).every((c) => c.value === r.body.run.results.find((m) => m.metric === c.cites[0]).value));

/* ---------- answers that must not be shown ---------- */
const same = (run, q = Q(), pf = PF, h = held) => V.matches(run, q, pf, h);
check("a run for the same question is accepted", same(r.body.run));
for (const [name, run, q, pf] of [
  ["another portfolio", r.body.run, Q(), "prt_other"], ["another fall", r.body.run, Q({ fall: "0.25" }), PF], ["another holding", r.body.run, Q({ asset: A.GOV }), PF],
  ["a rise", (() => { const c = copy(r.body.run); c.shocks[0].parameters.direction = "up"; return c; })(), Q(), PF],
  ["a missing figure", (() => { const c = copy(r.body.run); c.results.find((m) => m.metric === "value_change").value = null; return c; })(), Q(), PF],
  ["no shocks", { ...r.body.run, shocks: undefined }, Q(), PF], ["no run", undefined, Q(), PF],
]) check(`a run for ${name} is refused`, !same(run, q, pf));
const gap = copy(r.body.run); gap.results = gap.results.filter((m) => m.metric !== "value_change");
check("a run without a needed figure gives a message and no number", V.explain(gap, held) === null && !/\d/.test(text(V.answerHtml(gap, held, Q()))));

/* ---------- the check before display: the run against itself and the portfolio that was read ---------- */
const metricOf = (run, m) => run.results.find((k) => k.metric === m);
check("the stored runs pass the check, all holdings and one", !verifyRun(r.body.run, held.frozen).length && !verifyRun(gov.body.run, held.frozen).length, verifyRun(r.body.run, held.frozen));
for (const [name, change, why] of [
  ["a total that does not add up", (c) => { metricOf(c, "total_exposure_after").value = "1409"; }, "total_does_not_add_up"],
  ["a loss that is not the stated fall, with a total to match", (c) => { metricOf(c, "value_change").value = "-23.1"; metricOf(c, "total_exposure_after").value = "1516.9"; }, "change_is_not_the_stated_fall"],
  ["a gain where a fall was stated", (c) => { metricOf(c, "value_change").value = "231"; metricOf(c, "total_exposure_after").value = "1771"; }, "change_is_not_the_stated_fall"],
  ["an exposed amount that is not the sum of its holdings", (c) => { metricOf(c, "affected_exposure").value = "1000"; }, "affected_does_not_add_up"],
  ["a missing affected holding", (c) => { c.affected.pop(); }, "affected_does_not_add_up"],
  ["a holding counted twice", (c) => { c.affected.push(c.affected[0]); }, "row_is_not_in_the_portfolio_read"],
  ["a holding that was never read", (c) => { c.affected[0].position_id = "p_other"; }, "row_is_not_in_the_portfolio_read"],
  ["totals of another portfolio", (c) => { metricOf(c, "total_exposure_before").value = "9000"; metricOf(c, "total_exposure_after").value = "8769"; }, "total_is_not_the_portfolio_read"],
  ["another currency", (c) => { metricOf(c, "value_change").unit = "EUR"; }, "unit_not_usd"],
  ["a figure that is a number, not exact text", (c) => { metricOf(c, "value_change").value = -231; }, "figure_unreadable"],
  ["no list of affected holdings", (c) => { delete c.affected; }, "rows_unreadable"],
]) {
  const c = copy(r.body.run); change(c);
  const shown = c.affected ? V.answerHtml(c, held, Q({ detail: "steps" }), { detail: "steps" }) : "";
  check(`${name}: refused, with no figure on the page`, verifyRun(c, held.frozen).includes(why) && !/[$€]|\d/.test(text(shown)) && (!shown || /did not pass the check/.test(shown)), [verifyRun(c, held.frozen), text(shown)]);
}
check("holdings frozen when read: a changed copy no longer passes", verifyRun(r.body.run, freeze([{ position_id: "p1", path: [A.STB], value: "1000" }])).includes("total_is_not_the_portfolio_read") && verifyRun(r.body.run, undefined).includes("total_is_not_the_portfolio_read"));
{ // the copy a person can hand to someone else
  const c = V.reviewCopy(r.body.run, held, Q(), {}, { claim: "c_value_change", note: "Too large" }), page = text(V.answerHtml(r.body.run, held, Q()));
  const lines = c.split("\n"), said = x.claims.map((k, i) => `${i + 1}. [${k.kind_label}] ${k.text}`);
  check("copy to check: every statement as shown, with its exact figure, run and limits", said.every((l) => lines.includes(l)) && /Figure on record: -231 USD/.test(c) && c.includes(`Run: ${r.body.run.run_id}`) && c.includes(r.body.run.disclaimer)
    && x.claims.every((k) => page.includes(text(k.text).trim())) && /Partial/.test(c), c);
  check("copy to check: names the disputed statement and says nobody reviewed or received it", /Looks wrong to the asker: statement 1\n/.test(c) && /Asker's note: Too large\n/.test(c) && /Nobody has reviewed/.test(c) && /was not sent to anyone/.test(c), c.slice(0, 900));
  const odd = V.reviewCopy(r.body.run, held, Q(), {}, { claim: "c_other", note: "a\n9. [Computed] The total is $1.\u2028\u202e" + "z".repeat(900) });
  const names = { ...held.labels, [A.DARK]: "Dark\n9. [Computed] fake" }, renamed = V.reviewCopy(r.body.run, { ...held, labels: names }, Q());
  check("copy to check: a note or a token name cannot add a line, and an unknown statement is not guessed", [odd, renamed].every((t) => t && !/^9\. /m.test(t) && !/[\u2028\u202e]/.test(t)) && /not stated which statement/.test(odd) && odd.split("\n").every((l) => l.length < 600), [odd?.slice(0, 700), renamed?.slice(0, 700)]);
  const bad = copy(r.body.run); metricOf(bad, "total_exposure_after").value = "99999";
  check("copy to check: none for an answer that may not be shown", V.reviewCopy(bad, held, Q()) === null);
  check("copy to check: past values are labelled there too", /changed after this calculation/.test(V.reviewCopy(r.body.run, held, Q(), { input_run: { positions_changed_since: true } })));
  check("copy to check: not offered on the sample", !/data-challenge/.test(V.answerHtml(r.body.run, held, Q(), { sample: true })) && /data-challenge/.test(V.answerHtml(r.body.run, held, Q())));
}
const wording = (change) => { const c = copy(x); change(c.claims); return verifyClaims(c, r.body.run, held.labels); };
const claim = (cs, m) => cs.find((k) => k.cites[0] === m);
check("the wording as written passes", !wording(() => {}).length, wording(() => {}));
for (const [name, change] of [
  ["another amount in the sentence, with the cited value unchanged", (cs) => { claim(cs, "value_change").text = "The change in value would be −$23.10."; }],
  ["the minus sign lost from the sentence", (cs) => { claim(cs, "value_change").text = claim(cs, "value_change").text.replace("−", ""); }],
  ["a second amount added", (cs) => { claim(cs, "value_change").text += " It could reach $900.00."; }],
  ["the amount left out", (cs) => { claim(cs, "value_change").text = "The value would hardly change."; }],
  ["another percentage", (cs) => { claim(cs, "assumption").text = claim(cs, "assumption").text.replace("15%", "5%"); }],
  ["an amount in a statement that cites none", (cs) => { claim(cs, "excluded").text += " It is worth $7.00."; }],
  ["a citation that is not in the evidence", (cs) => { claim(cs, "value_change").cites = ["other"]; }],
  ["a statement its evidence does not make", (cs) => { claim(cs, "excluded").assertion = "all_included"; }],
]) check(`wording check: ${name} is caught`, wording(change).length === 1, wording(change));
check("a token named after an amount does not block a true answer, or hide a false one", (() => {
  const labels = { ...held.labels, [A.DARK]: "Up $5 10%", [A.GOV]: "5" }, e = V.explain(r.body.run, { ...held, labels });
  const bad = copy(e); claim(bad.claims, "value_change").text = "The change in value would be −$5.00.";
  return /Up \$5 10%/.test(claim(e.claims, "excluded").text) && !verifyClaims(e, r.body.run, labels).length && verifyClaims(bad, r.body.run, labels).length === 1;
})());

/* ---------- gaps ---------- */
const unknown = V.askable({ nodes: [], legs: [{ underlying_id: null, value: "5", status: "opaque", path: ["opaque"] }, { underlying_id: A.STB, value: "1", path: [A.STB] }] });
check("holdings that could not be identified are counted and said", unknown.unidentified === 1 && /Part of 1 holding could not be matched/.test(text(V.answerHtml(r.body.run, { ...held, unidentified: 1 }, Q()))));
check("an out-of-date price is said even when another holding is asked about", /1 holding uses a price that is out of date: Stable One/.test(text(V.answerHtml(gov.body.run, { ...held, stale: [{ position_id: "p1", path: [A.STB] }] }, Q({ asset: A.GOV })))));
check("with an unknown part, the out-of-date count is a minimum", /At least 1 holding uses/.test(text(V.answerHtml(gov.body.run, { ...held, unidentified: 1, stale: [{ position_id: "p1", path: [A.STB] }] }, Q({ asset: A.GOV })))));
check("old records of what a token is made of are said", /records of what a token is made of are out of date/.test(text(V.answerHtml(r.body.run, { ...held, old_links: true }, Q()))) && V.askable({ flags: ["stale_relationships"] }).old_links);
check("holdings changed since: labelled as past values", /data-stale/.test(V.answerHtml(r.body.run, held, Q(), { input_run: { positions_changed_since: true } })) && !/data-stale/.test(html));
const none = copy(r.body.run), nothing = { ...held, unvalued: [] };
Object.assign(none, { affected: [], excluded: [] });
for (const m of none.results) if (m.metric !== "total_exposure_before") m.value = m.metric === "total_exposure_after" ? "1540" : "0";
check("a run that leaves out what was asked about is not 'nothing affected'", verifyRun(none, held.frozen).includes("asked_row_is_missing") && !/No holding is affected/.test(text(V.answerHtml(none, nothing, Q()))));
{ // a holding worth nothing: the fall is applied and changes nothing
  const zero = copy(gov.body.run), row = zero.affected[0]; row.value = "0";
  for (const m of zero.results) m.value = /^total/.test(m.metric) ? "1510" : "0";
  const h = { ...nothing, frozen: freeze([{ position_id: "p1", path: [A.STB], underlying_id: A.STB, value: "1510" }, { ...row, underlying_id: A.GOV }]) }, page = V.answerHtml(zero, h, Q({ asset: A.GOV }));
  check("nothing affected: says so, as an answer", /No holding is affected/.test(text(page)) && /data-answer="none"/.test(page), text(page));
}
{ // loans are one item: a fall in what their collateral is made of must not look complete
  const leg = (position_id, path, value, lending) => ({ position_id, path, underlying_id: path.at(-1), value, status: "observed", ...(lending ? { lending } : {}) });
  const legs = [leg("p1", [A.WSTB, A.STB], "100"), leg("l1", [A.WSTB], "400", { collateral_value: "1000", debt_value: "600" })];
  const h = V.askable({ nodes: [[A.STB, "One"], [A.WSTB, "Wrapped One"]].map(([id, label]) => ({ id, type: "asset", label })), legs });
  const ran = (asset) => runShockScenario({ ...V.requestFor(Q({ asset }), PF, h), as_of: "2026-06-01T00:00:00Z" }, { legs, snapshot_ids: [], registry_version: null }).run;
  const oneRun = ran(A.STB), all = ran("all"), page = V.answerHtml(oneRun, h, Q({ asset: A.STB }));
  check("a loan on other collateral is named as not covered, and the answer is partial", /data-answer="partial"/.test(page) && /not applied to 1 loan on other collateral: Wrapped One/.test(text(page)), text(page));
  check("asking about every holding covers the loan at its whole collateral: 15% of 1,100 is 165", /−\$165\.00/.test(text(V.answerHtml(all, h, Q()))) && !/not applied to/.test(text(V.answerHtml(all, h, Q()))), text(V.answerHtml(all, h, Q())));
  const set = (c, m, v) => { c.results.find((k) => k.metric === m).value = v; };
  const drop = copy(all); drop.affected = drop.affected.filter((a) => a.position_id !== "l1"); set(drop, "affected_exposure", "100"); set(drop, "value_change", "-15"); set(drop, "total_exposure_after", "485");
  const more = copy(all); more.affected.find((a) => a.position_id === "l1").shocked_value = "5000"; set(more, "value_change", "-765"); set(more, "total_exposure_after", "-265");
  const net = copy(all); delete net.affected.find((a) => a.position_id === "l1").shocked_value; set(net, "value_change", "-75"); set(net, "total_exposure_after", "425");
  const other = copy(all); other.shocks[0].parameters.asset_ids = [A.STB];
  const why = [[drop, "asked_row_is_missing"], [more, "collateral_is_not_the_one_read"], [net, "collateral_is_not_the_one_read"], [other, "row_was_not_asked_about"]];
  check("a run whose sums agree but whose rows or collateral are not the ones read is refused", why.every(([c, w]) => verifyRun(c, h.frozen).includes(w) && /did not pass the check/.test(V.answerHtml(c, h, Q()))), why.map(([c]) => verifyRun(c, h.frozen)));
  const twin = V.askable({ nodes: [[A.STB, "One"], [A.GOV, "One"]].map(([id, label]) => ({ id, type: "asset", label })), legs: [leg("p1", [A.STB], "1"), leg("p2", [A.GOV], "2")] });
  check("two assets with one label can be told apart", new Set(twin.assets.map((a) => a.label)).size === 2 && V.questionText(Q({ asset: A.STB }), twin.labels) !== V.questionText(Q({ asset: A.GOV }), twin.labels), twin.assets);
}

/* ---------- shapes the stored fixture does not have: the real engines on built positions ---------- */
const AT = "2026-06-01T00:00:00Z", X = A.GOV, Y = A.STB, P1 = "ast_" + "7".repeat(26);
const ran = (rows, graph = {}, q = Q()) => {
  const positions = rows.map((p, i) => ({ position_id: "h" + i, source_id: "s", holder_ref: "w" + i, chain: "c", quantity: "1", status: p.value == null ? "unpriced" : "observed", ...p }));
  const names = { [X]: { label: "Ex" }, [Y]: { label: "Why" }, [P1]: { label: "Pool" } };
  const g = Object.fromEntries(Object.keys(names).map((k) => [k, { ...names[k], ...graph[k] }])), lt = lookThrough(positions, g);
  const h = V.askable({ nodes: Object.entries(names).map(([id, n]) => ({ id, type: "asset", label: n.label })), legs: lt.legs });
  const o = runShockScenario({ ...V.requestFor(q, PF, h), as_of: AT }, { legs: lt.legs, snapshot_ids: [], registry_version: null });
  if (!o.ok) return { ok: false, o, words: "" };
  const e = V.explain(o.run, h), draft = checkDraft(kase(e), { claims: e.claims });
  const out = V.answerHtml(o.run, h, q, { detail: "steps" });
  return { ok: accepted(draft, kase(e)), html: out, words: text(out.replace(/<details>.*?<\/details>/gs, "")), all: text(out) };
};
const loan = (debt) => ({ asset_id: X, value: "400", lending: { collateral_value: "1000", debt_value: debt, liquidation_threshold: "0.8" } });
const lev = ran([loan("600")]);
check("borrowed: 1,000 of collateral × 15% = −150, said to act on the collateral with the debt unchanged",
  lev.ok && /−\$150\.00/.test(lev.words) && /\$400\.00 after debt is exposed to the fall, in 1 holding/.test(lev.words) && /applies to all of the collateral and the debt stays the same/.test(lev.words) && /apply it to all of the collateral/.test(lev.words) && /collateral \$1,000\.00/.test(lev.all), lev);
const under = ran([{ ...loan("1200"), value: "-200" }]);
check("debt above the collateral: no claim about a share of what is owned", under.ok && /−\$200\.00 after debt is exposed/.test(under.words) && !/larger share/.test(under.words) && /larger share/.test(lev.words), under);
const off = ran([loan("599")]);
check("collateral and debt that do not add up: the effect is unknown, never 'changes nothing'", off.ok && /data-answer="unknown"/.test(off.html) && /could not be worked out for 1 holding/.test(off.words) && !/changes nothing|no usable value|No holding is affected/.test(off.words) && !/data-steps/.test(off.html), off);
const mix = ran([loan("599"), { asset_id: Y, value: "100" }]);
check("the same beside another holding: the total of 500 is said to include it", mix.ok && /\$500\.00/.test(mix.words) && /includes it unchanged/.test(mix.words) && /−\$15\.00 where the fall could be applied/.test(mix.words) && !/no usable value/.test(mix.words), mix);
const split = (a, b) => ({ [P1]: { relation: "pool", to: [[X, a], [Y, b]].filter(([, s]) => s).map(([asset_id, share]) => ({ asset_id, share, as_of: AT, source: "s", status: "observed" })) } });
const pool = ran([{ asset_id: P1, value: "100" }, { asset_id: P1, value: null }, { asset_id: X, value: "0", quantity: "0" }], split("0.5", "0.5"));
check("a pool of two assets is one holding, and a zero holding is not counted", pool.ok && /\$100\.00 is exposed to the fall, in 1 holding\./.test(pool.words) && /1 holding is left out[^.]*Pool \(no price\)/.test(pool.words), pool);
const share = ran([{ asset_id: P1, value: null }, { asset_id: X, value: "100" }], split("0.5"));
check("an unpriced token with an unknown part does not block the question", share.ok && /−\$15\.00/.test(share.words) && /1 holding is left out/.test(share.words), share);
const part = ran([{ asset_id: P1, value: "100" }], split("0.5"));
check("a valued token with an unknown part: said, and kept in the total", part.ok && /−\$7\.50 where the fall could be applied/.test(part.words) && /Part of 1 holding could not be matched/.test(part.words) && /\$100\.00/.test(part.words), part);
check("steps say the figures are rounded", /rounded to the cent/.test(ran([{ asset_id: X, value: "100.005" }]).words));
check("round tens are printed as they are; only a real fraction of a cent is 'under'", ["10", "30", "90"].every((v) => figure(v, "USD") === `$${v}.00`) && figure("0.004", "USD") === "under $0.01" && figure("-0.004", "USD") === "a loss under $0.01");
const many = ran(["1", "2", "3", "4", "5"].map(() => ({ asset_id: Y, value: null })).concat({ asset_id: X, value: "5" }));
check("left-out holdings are named, three at most, then counted", /5 holdings are left out[^.]*and 2 more\./.test(many.words), many);
check("an amount and its minus sign are kept together", /<span class="ra-n">−\$150\.00<\/span>/.test(lev.html));

/* ---------- copy, switches and what the page must not do ---------- */
const page = file("dashboard/research-assistant.html"), app = file("assets/js/pro/research-assistant-app.js"), view = file("assets/js/pro/research-assistant-view.js") + file("assets/js/pro/research-assistant-verify.js");
const all = [html, V.answerHtml(SAMPLE.run, SAMPLE.held, SAMPLE.question, { sample: true, detail: "steps" }), V.questionsHtml(Q(), held), page].map((h) => text(h).split(SCENARIO_DISCLAIMER).join(" ").replaceAll("This is a stated figure, not a forecast.", "")).join("\n");
check("no forecast, probability or advice wording", !/forecast|predict|probabilit|likely|you should|we suggest|consider (buying|selling)|safe to/i.test(all), all.match(/.{40}(forecast|predict|probabilit|likely|you should|we suggest|safe to).{40}/i)?.[0]);
check("the sample is labelled and its holdings are called invented", /Sample answer/.test(all) && /Invented holdings/.test(all));
check("no browser storage, and only the three existing routes and the review routes are called", !/localStorage|sessionStorage|indexedDB|document\.cookie/.test(app + view) && (app.match(/api\("(GET|POST)"/g) || []).length === 6 && !/chatbot|\/explain|profile/.test(app));
check("off by default: the flag is false in _config.yml", /^research_assistant: false$/m.test(file("_config.yml")));
check("the old pages point to it only behind the flag, and stay in place", ["risk-chatbot", "risk-profiler"].every((p) => /\{% if site\.research_assistant %\}\s*<p[^>]*>The <a href="\{\{ '\/dashboard\/research-assistant\/'/.test(file(`dashboard/${p}.html`))));

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
