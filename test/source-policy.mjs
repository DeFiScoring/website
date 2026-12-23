// Source hierarchy for capitalization inputs (#161). Synthetic observations only.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE_POLICY_V1, SOURCE_POLICIES, PENDING, VERDICTS, selectInputs, sourcePolicyAt, uncalibrated } from "../worker/lib/source-policy.js";
import { DATASETS } from "../worker/lib/freshness.js";
import { SELECTION_VERSION, SELECTION_URL } from "../worker/lib/cohort-selection.js";
import { EXPANSION_VERSION, RECORDED_STEPS, RECORDED_MIN_PERIODS } from "../worker/lib/cohort-expansion.js";
import { COVERAGE_RULES_VERSION } from "../worker/lib/coverage.js";
import { resolvePublished } from "./lib/published-url.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const T = Date.UTC(2026, 11, 5, 12);
const MIN = 60000;
// A calibrated fixture policy: v1 with the placeholders filled. The published
// v1 keeps its placeholders until the baseline is reviewed.
const P1 = { ...SOURCE_POLICY_V1, version: "1.0.0-fixture",
  price: { ...SOURCE_POLICY_V1.price, tolerance_bps: 100 },
  supply: { ...SOURCE_POLICY_V1.supply, divergence_bps: 200 } };
const P2 = { ...P1, version: "2.0.0-fixture", effective_from: P1.effective_from + 30 * 86400000, price: { ...P1.price, tolerance_bps: 10 } };

const SOURCES = [
  { source_id: "src:venue-a", kind: "venue", attests: ["price"], licence_class: "redistributable", independence_group: "g-venue-a" },
  { source_id: "src:agg-b", kind: "aggregator", attests: ["price", "supply:circulating", "supply:total"], licence_class: "redistributable", independence_group: "g-agg-b" },
  { source_id: "src:agg-c", kind: "aggregator", attests: ["price"], licence_class: "redistributable", independence_group: "g-agg-b" }, // derives from agg-b
  { source_id: "src:chain", kind: "chain_reader", attests: ["supply:circulating"], licence_class: "redistributable", independence_group: "g-chain" },
  { source_id: "src:issuer", kind: "issuer", attests: ["supply:circulating", "supply:total"], licence_class: "redistributable", independence_group: "g-issuer" },
  { source_id: "src:third", kind: "analytics", attests: ["supply:circulating"], licence_class: "redistributable", independence_group: "g-third" },
  { source_id: "src:restricted", kind: "venue", attests: ["price"], licence_class: "internal-only", independence_group: "g-restricted" },
  { source_id: "src:unrecorded", kind: "venue", attests: ["price"], independence_group: "g-unrecorded" },
];
let n = 0;
const price = (source_id, p, o = {}) => ({ obs_id: "pob_" + (++n), source_id, price: p, quote_currency: "USD", status: "observed", observed_at: T - 5 * MIN, ...o });
const supply = (source_id, base, o = {}) => ({ obs_id: "sob_" + (++n), source_id, definition: "circulating", amount_base: base, decimals: 0, status: "observed", attribution: "issuer_reported", observed_at: T - 60 * MIN, ...o });
const sel = (prices, supplies, o = {}) => selectInputs({ at: T, prices, supplies, sources: SOURCES, policy: P1, ...o });
const S = () => [supply("src:chain", "1000000", { attribution: "chain_derived" })];

// ---- 1. price agreement --------------------------------------------------------------------------
{
  const ok = sel([price("src:venue-a", "1.000"), price("src:agg-b", "1.005")], S());
  check("two independent price sources within tolerance → adequate", ok.verdict === VERDICTS.adequate && ok.computable && ok.publishable, ok);
  check("…output names the chosen source and the rejected one with a reason", ok.chosen.price.source_id === "src:venue-a" && ok.rejected.some((r) => r.source_id === "src:agg-b" && r.reason === "lower-tier"));
  const bad = sel([price("src:venue-a", "1.000"), price("src:agg-b", "1.05")], S());
  check("outside tolerance → conflicting, no cap", bad.verdict === VERDICTS.conflicting && !bad.computable && !bad.publishable, bad);
  check("…the disagreeing source is rejected with its deviation", bad.rejected.some((r) => r.source_id === "src:agg-b" && r.reason === "beyond-tolerance:500bps"), bad.rejected);
  const dep = sel([price("src:agg-b", "1.0"), price("src:agg-c", "1.0")], S());
  check("two sources in one independence group are one source → single-source flag", dep.flags.includes("single-price-source") && dep.verdict === VERDICTS.singleSource, dep);
  const onlyDerived = sel([price("src:venue-a", "1.000"), price("src:agg-c", "1.5"), price("src:agg-b", "1.001")], S());
  check("agreement is judged per independence group (best in each)", onlyDerived.verdict === VERDICTS.adequate, onlyDerived);
}

// ---- 1b. one source, two values, one instant ----------------------------------------------------
{
  const both = (rows) => [rows, [...rows].reverse()], sup1 = S(), pr1 = [price("src:venue-a", "1")];
  const said = (r) => JSON.stringify([r.verdict, r.flags, r.chosen, r.rejected]);
  const p = [price("src:venue-a", "1.000"), price("src:venue-a", "1.001")];
  const rp = both(p).map((x) => sel(x, sup1));
  check("a source with two prices for one instant → conflicting in either row order, both rows rejected", rp.every((r) => r.verdict === VERDICTS.conflicting && !r.computable && r.chosen.price === null
    && r.rejected.filter((x) => x.reason === "source-contradicts-itself").length === 2) && said(rp[0]) === said(rp[1]), rp[0]);
  const sup = [supply("src:issuer", "1000"), supply("src:issuer", "9000")];
  const rs = both(sup).map((x) => sel(pr1, x));
  check("…and with two circulating supplies for one instant", rs.every((r) => r.verdict === VERDICTS.conflicting && !r.computable && r.chosen.supply === null) && said(rs[0]) === said(rs[1]), rs[0]);
  const twin = [price("src:venue-a", "1.0"), price("src:venue-a", "1.00")];
  const rt = both(twin).map((x) => sel(x, S()));
  check("the same value twice is not a contradiction: the lower observation id is chosen in either order", rt.every((r) => r.computable && r.chosen.price.obs_id === twin[0].obs_id) , rt[0]);
  const older = sel([price("src:venue-a", "1.000"), price("src:venue-a", "5", { observed_at: T - 6 * MIN }), price("src:venue-a", "6", { observed_at: T - 6 * MIN })], S());
  check("a contradiction at an earlier instant does not block the latest value", older.computable && older.chosen.price.obs_id !== null, older);
}

// ---- 2. supply attribution, independence, divergence ---------------------------------------------------
{
  const same = sel([price("src:agg-b", "2")], [supply("src:agg-b", "500", { attribution: "third_party_computed" })]);
  check("supply from the price source's independence group → single-source flag present", same.flags.includes("single-source") && same.verdict === VERDICTS.singleSource && same.computable, same);
  const three = sel([price("src:venue-a", "1"), price("src:agg-b", "1")], [
    supply("src:chain", "1000000", { attribution: "chain_derived", exclusions: ["treasury", "burned"] }),
    supply("src:issuer", "1100000", { exclusions: ["treasury", "burned", "locked"] }),
    supply("src:third", "1250000", { attribution: "third_party_computed", exclusions: ["burned"] }),
  ]);
  check("three circulating sources with different exclusions → divergent-definitions", three.verdict === VERDICTS.divergentDefinitions && three.computable, three.verdict);
  check("…report carries all three values, sources and exclusions", three.divergence.values.length === 3 && three.divergence.values.every((v) => v.exclusions && v.source_id), three.divergence);
  check("…with the exact spread (25.00%) and why the chosen one was chosen", three.divergence.spread_pct === "25.00" && three.chosen.supply.source_id === "src:chain" && /attribution order/.test(three.divergence.why_chosen), three.divergence);
  const agree = sel([price("src:venue-a", "1"), price("src:agg-b", "1")], [
    supply("src:chain", "1000000", { attribution: "chain_derived", exclusions: ["burned"] }),
    supply("src:issuer", "1010000", { exclusions: ["burned"] }),
  ]);
  check("same definition within the divergence threshold → not divergent, still reported", agree.verdict === VERDICTS.adequate && agree.divergence && agree.divergence.divergent === false && agree.divergence.spread_pct === "1.00", agree.divergence);
  const total = sel([price("src:venue-a", "1"), price("src:agg-b", "1")], [supply("src:issuer", "9000000", { definition: "total" })]);
  check("only total supply → no-attributable-supply; total never substituted", total.verdict === VERDICTS.noAttributableSupply && total.chosen.supply === null && !total.computable, total);
  check("…the total row is rejected by definition and still listed under definitions", total.rejected.some((r) => r.reason === "definition-total-not-circulating") && total.definitions.total.length === 1);
  const order = sel([price("src:venue-a", "1"), price("src:agg-b", "1")], [supply("src:third", "10", { attribution: "third_party_computed" }), supply("src:issuer", "10")]);
  check("supply attribution order: issuer-reported beats third-party computed", order.chosen.supply.source_id === "src:issuer");
  const unattested = sel([price("src:venue-a", "1")], [supply("src:venue-a", "10")]);
  check("a source that cannot attest circulating supply is rejected", unattested.rejected.some((r) => r.reason === "source-cannot-attest-supply:circulating") && unattested.verdict === VERDICTS.noAttributableSupply);
}

// ---- 3. freshness ------------------------------------------------------------------------------------
{
  const staleAfter = DATASETS.price_observation.stale_after_ms;
  const r = sel([price("src:venue-a", "1", { observed_at: T - staleAfter - MIN }), price("src:agg-b", "1", { observed_at: T - MIN })], S());
  check("top tier stale, second tier fresh → second tier chosen", r.chosen.price.source_id === "src:agg-b", r.chosen);
  check("…and the reason is recorded on the rejected top tier", r.rejected.some((x) => x.source_id === "src:venue-a" && x.reason === "freshness-stale"), r.rejected);
  const flagPolicy = { ...P1, stale: "flag" };
  const f = sel([price("src:venue-a", "1", { observed_at: T - staleAfter - MIN })], S(), { policy: flagPolicy });
  check("policy 'flag': a stale input computes and is flagged stale-input", f.verdict === VERDICTS.staleInput && f.computable && f.flags.includes("stale-input"), f);
  const w = sel([price("src:venue-a", "1", { observed_at: T - staleAfter - MIN })], S());
  check("policy 'withhold': only stale prices → stale-input, withheld", w.verdict === VERDICTS.staleInput && !w.computable, w);
  const future = sel([price("src:venue-a", "1", { observed_at: T + MIN })], S());
  check("an observation after the effective time is rejected", future.rejected.some((x) => x.reason === "observed-after-effective-time") && !future.computable);
  check("freshness budgets come from freshness.js and are reported provisional", r.freshness_budget === "provisional");
  const src = readFileSync(path.join(root, "worker/lib/source-policy.js"), "utf8");
  check("no age threshold is compared outside freshness.js", !/stale_after_ms|withhold_after_ms|max_age/.test(src));
}

// ---- 4. licence ----------------------------------------------------------------------------------------
{
  const r = sel([price("src:restricted", "1")], S());
  check("licence-restricted source → computed internally, not published", r.verdict === VERDICTS.licenceRestricted && r.computable && !r.publishable && r.unlicensed_sources.includes("src:restricted"), r);
  const u = sel([price("src:unrecorded", "1")], S());
  check("a source with no recorded licence class is never published", !u.publishable && u.unlicensed_sources.includes("src:unrecorded"));
  const unreg = sel([price("src:nowhere", "1")], S());
  check("an unregistered source is rejected", unreg.rejected.some((x) => x.reason === "source-not-registered") && unreg.verdict === VERDICTS.noPrice);
}

// ---- 5. versions and calibration -----------------------------------------------------------------------
{
  const obs = [price("src:venue-a", "1.000"), price("src:agg-b", "1.005")];
  const sup = S();
  const v1 = sel(obs, sup, { policy: P1 });
  const v2 = sel(obs, sup, { policy: P2 });
  check("same observations under v1 and v2 → different verdicts", v1.verdict === VERDICTS.adequate && v2.verdict === VERDICTS.conflicting, [v1.verdict, v2.verdict]);
  check("…each reproducible by version", JSON.stringify(sel(obs, sup, { policy: P2 })) === JSON.stringify(v2) && v1.policy_version === "1.0.0-fixture" && v2.policy_version === "2.0.0-fixture");
  check("sourcePolicyAt picks the version in force", sourcePolicyAt(P2.effective_from, [P1, P2]).version === "2.0.0-fixture" && sourcePolicyAt(P2.effective_from - 1, [P1, P2]).version === "1.0.0-fixture");
  const pub = sel(obs, S(), { policy: SOURCE_POLICY_V1 });
  check("published v1 keeps placeholders → policy-not-calibrated, nothing computed", pub.verdict === VERDICTS.policyNotCalibrated && !pub.computable && pub.uncalibrated.join() === "price.tolerance_bps,supply.divergence_bps", pub);
  check("placeholders say 'to be set after baseline measurement'", SOURCE_POLICY_V1.price.tolerance_bps === PENDING && /baseline measurement/.test(PENDING.pending));
  check("a calibrated policy has no placeholders", uncalibrated(P1).length === 0);
  check("only published versions are registered", SOURCE_POLICIES.length === 1 && SOURCE_POLICIES[0] === SOURCE_POLICY_V1);
}

// ---- 6. property: never a non-circulating supply; always named choices ---------------------------------
{
  let seed = 161;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  let ok = true, named = true, pure = true, detail = null;
  for (let i = 0; i < 300; i++) {
    const prices = Array.from({ length: Math.floor(rnd() * 4) }, () => price(pick(SOURCES).source_id, pick(["1", "1.001", "1.2", "0.99"]), { status: pick(["observed", "observed", "unavailable"]), observed_at: T - Math.floor(rnd() * 3 * 3600000) }));
    const supplies = Array.from({ length: Math.floor(rnd() * 4) }, () => supply(pick(SOURCES).source_id, pick(["10", "11", "1000"]), { definition: pick(["circulating", "total", "max", "circulating"]), attribution: pick(["chain_derived", "issuer_reported", "third_party_computed"]), observed_at: T - Math.floor(rnd() * 9 * 86400000) }));
    const policy = pick([P1, P2, { ...P1, stale: "flag" }]);
    const r = selectInputs({ at: T, prices, supplies, sources: SOURCES, policy });
    if (r.chosen.supply && r.chosen.supply.definition !== "circulating") { ok = false; detail = r; }
    if (r.computable && (!r.chosen.supply || !r.chosen.price)) { ok = false; detail = r; }
    const all = [...prices, ...supplies].map((o) => o.obs_id);
    const accounted = new Set([r.chosen.price?.obs_id, r.chosen.supply?.obs_id, ...r.rejected.map((x) => x.obs_id)]);
    if (!all.every((id) => accounted.has(id)) || r.rejected.some((x) => !x.reason)) { named = false; detail = { all, r }; }
    if (JSON.stringify(selectInputs({ at: T, prices, supplies, sources: SOURCES, policy })) !== JSON.stringify(r)) pure = false;
  }
  check("property (300 cases): no cap is ever computable from a non-circulating supply", ok, detail);
  check("property: every observation is either chosen or rejected with a reason", named, detail);
  check("property: the selector is pure (same input → same output)", pure);
}

// ---- 7. policy page -----------------------------------------------------------------------------------
{
  const page = readFileSync(path.join(root, "docs/methodology/capitalization-sources.md"), "utf8");
  check("policy page: version, effective date and changelog", page.includes(SOURCE_POLICY_V1.version) && page.includes("2026-12-01") && /## Changelog/.test(page));
  check("policy page: each class lists its ordered tiers", Object.entries(SOURCE_POLICY_V1.price.tiers).every(([c, t]) => page.includes(`\`${c}\``) && page.includes(t.map((x) => "`" + x + "`").join(" > "))));
  check("policy page: disagreement rule and supply order", page.includes("conflicting") && page.includes(SOURCE_POLICY_V1.supply.attribution_order.map((x) => "`" + x + "`").join(" > ")));
  check("policy page: circulating definition lists its exclusions", ["treasury", "locked", "burned", "bridge-escrowed"].every((w) => page.includes(w)));
  check("policy page: every verdict is documented", Object.values(VERDICTS).every((v) => page.includes("`" + v + "`")));
  check("policy page: placeholders are named as such", page.includes("to be set after baseline measurement") && page.includes("tolerance_bps") && page.includes("divergence_bps"));
}

// ---- the page the API links to, for readers without an account (#161, #167, #169, #170) ----
{
  const page = resolvePublished(root, "/methodology/capitalization/"), t = page ? page.text : "";
  check("public page: /methodology/capitalization/ is published, not under the excluded docs/", !!page && !page.file.startsWith("docs/"));
  const eff = new Date(SOURCE_POLICY_V1.effective_from).toISOString().slice(0, 10);
  check("public page: names the version of each rule in force", [`Source hierarchy version ${SOURCE_POLICY_V1.version}. Effective ${eff}.`, `Selection version ${SELECTION_VERSION}.`, `Expansion version ${EXPANSION_VERSION}.`, `Coverage rules version ${COVERAGE_RULES_VERSION}.`].every((x) => t.includes(x)));
  const row = (v) => (t.split("\n").find((l) => l.startsWith(`| \`${v}\` |`)) || "").split(" | ")[1];
  const computed = ["adequate", "single-source", "divergent-definitions"]; // stale inputs are withheld in 1.0.0 and restricted ones are not published
  check("public page: every verdict, and whether a figure is shown", Object.values(VERDICTS).every((v) => row(v) && row(v).startsWith("yes") === computed.includes(v)) && SOURCE_POLICY_V1.stale === "withhold", Object.values(VERDICTS).map((v) => [v, row(v)]));
  const word = { venue: "trading venue", aggregator: "aggregator", oracle: "oracle", issuer_nav: "the issuer's stated net asset value" };
  check("public page: the price order per class is the policy's", [["default", "Most assets"], ["stablecoin", "Stablecoins"], ["rwa", "Real-world assets"]].every(([k, label]) => t.includes(`| ${label} | ${SOURCE_POLICY_V1.price.tiers[k].map((x) => word[x]).join(", then ")} |`)));
  check("public page: the number of independent sources, the steps and the period match the code", t.includes(`fewer than ${SOURCE_POLICY_V1.price.min_independent_groups} independent sources`)
    && t.includes(`The list grows in steps: ${RECORDED_STEPS.join(", then ")}.`) && t.includes(`on ${RECORDED_MIN_PERIODS} consecutive daily snapshots`));
  check("public page: unset limits are said to be unset, and no live ranking is claimed", uncalibrated(SOURCE_POLICY_V1).length === 2 && /are to be set after a baseline measurement/.test(t) && /No live ranking is published yet/.test(t));
  const urls = [SELECTION_URL, ...["rankings", "coverage", "models", "history"].map((f) => readFileSync(path.join(root, `worker/handlers/v1/${f}.js`), "utf8").match(/const METHODOLOGY_URL = '([^']+)'/)[1])];
  check("API: each methodology link opens a published page and section", urls.every((u) => { const r = resolvePublished(root, u); return r && r.anchorOk && !r.file.startsWith("docs/"); }), urls);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
