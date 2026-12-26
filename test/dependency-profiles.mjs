// test/dependency-profiles.mjs — #521 oracle and bridge dependency profiles.
// Fixture-only: every id, edge, supply, price and date below is invented and
// describes no real bridge, feed, venue or asset. No network, no D1.
import { readFileSync } from "node:fs";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import { TYPE_NAMES } from "../worker/lib/evidence.js";
import {
  PROFILE_VERSION, FACT_STATES, AVAILABILITY, BRIDGE_FACTS, ORACLE_FACTS, factState, failurePaths, reconcileBacking, bridgeExposure,
  bridgeProfile, feedAge, divergence, cusum, oracleProfile, criticalFindings, ratingFieldsIn,
} from "../worker/lib/dependency-profiles.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const T0 = 1_700_000_000_000, DAY = 86_400_000, T = T0 + 10 * DAY;
const prov = { source_ref: "src:fixture-graph-2", observed_at: T0, recorded_at: T0 + 1, recorded_by: "steward:fixture", evidence_locator: "fixture://graph/2" };
let seq = 0;
const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++seq, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov, ...extra });
const BR = "ent_br1", BR2 = "ent_br2", B1 = "ast_b1", B2 = "ast_b2", B3 = "ast_b3", OTHER = "ast_q1", K = "ast_k1", K2 = "ast_k2", FEED = "dep_fd1";
const VIEW = graphAsOf({ relationships: [], dependencies: [
  dep("depends_on", B1, BR, { dependency_type: "bridge" }),
  dep("depends_on", B1, BR, { dependency_type: "bridge", valid_from: T0 + 5 }),   // a second row for the same fact: counted once
  dep("depends_on", B2, BR, { dependency_type: "bridge" }),
  dep("depends_on", B3, BR, { dependency_type: "bridge" }),
  dep("depends_on", OTHER, BR2, { dependency_type: "bridge" }),
  dep("priced_by", K, FEED),
] }, T).view;

/* ---------- cards: fact metadata ---------- */
check("every bridge and oracle fact names its unit, evidence type (#194 taxonomy), source class and availability",
  [...BRIDGE_FACTS, ...ORACLE_FACTS].every((f) => f.unit && TYPE_NAMES.includes(f.evidence_type) && f.source_class && AVAILABILITY.includes(f.availability)));
check("no M2 fact needs an owner-operated node; manipulation cost is later-first-party and a feasibility note only",
  [...BRIDGE_FACTS, ...ORACLE_FACTS].filter((f) => f.availability === "M2-external").every((f) => f.owner_operated_node === false) &&
  ORACLE_FACTS.find((f) => f.key === "manipulation_cost").availability === "later-first-party" && ORACLE_FACTS.find((f) => f.key === "manipulation_cost").feasibility_note_only === true);
check("fact states are value, none, unknown, stale, conflicting", eq(FACT_STATES, ["value", "none", "unknown", "stale", "conflicting"]));
{
  const bridgeCard = readFileSync(new URL("../docs/models/cards/research/bridge-profile.md", import.meta.url), "utf8");
  const oracleCard = readFileSync(new URL("../docs/models/cards/research/oracle-profile.md", import.meta.url), "utf8");
  check("the bridge card lists every bridge fact with its evidence type and availability",
    BRIDGE_FACTS.every((f) => new RegExp("`" + f.key + "`[^\\n]*`" + f.evidence_type + "`[^\\n]*" + f.availability).test(bridgeCard)), BRIDGE_FACTS.filter((f) => !bridgeCard.includes("`" + f.key + "`")).map((f) => f.key));
  check("the oracle card lists every oracle fact with its evidence type and availability",
    ORACLE_FACTS.every((f) => new RegExp("`" + f.key + "`[^\\n]*`" + f.evidence_type + "`[^\\n]*" + f.availability).test(oracleCard)));
  check("the cards name the existing constants they would replace, through #185",
    /security_model_severity/.test(bridgeCard) && /few_signers_severity/.test(bridgeCard) && /#185/.test(bridgeCard) &&
    /severity_per_dependency/.test(oracleCard) && /ORACLE_DATA/.test(oracleCard) && /#185/.test(oracleCard));
  const listed = (card) => card.split(/^## Failure paths, in words$/m)[1].split(/^## /m)[0].match(/^\d+\. .*$/gm) || [];
  check("each failure path a card lists carries its evidence or the words 'not evidenced'",
    listed(bridgeCard).length === 4 && listed(oracleCard).length === 5 && [...listed(bridgeCard), ...listed(oracleCard)].every((l) => /not evidenced|evidence: /.test(l)), [listed(bridgeCard), listed(oracleCard)]);
  const cardSentences = (bridgeCard + "\n" + oracleCard).split(/(?<=[.!?])\s+|\n/).filter((x) => /probabilit|likelihood/i.test(x));
  check("no card states a probability of compromise (every mention is a negation)",
    cardSentences.length > 0 && cardSentences.every((x) => /\b(no|not|never|none)\b/i.test(x)), cardSentences.filter((x) => !/\b(no|not|never|none)\b/i.test(x)));
}

/* ---------- facts ---------- */
{
  const o = (key, value, as_of, source = "src:docs", evidence_id = `ev_${key}_${as_of}`) => ({ key, value, as_of, source, evidence_id });
  check("a fact without a visible observation is unknown", factState([o("withdrawal_delay", 3600, T + 1)], "withdrawal_delay", { as_of: T }).state === "unknown");
  check("a recorded none is `none`, not unknown", factState([o("rate_limit", null, T0)], "rate_limit", { as_of: T }).state === "none");
  const conf = [o("signing_threshold", [5, 9], T0, "src:a", "ev_a"), o("signing_threshold", [4, 9], T0, "src:b", "ev_b")];
  check("two sources disagreeing at the latest date → conflicting, in either order",
    factState(conf, "signing_threshold", { as_of: T }).state === "conflicting" && eq(factState(conf, "signing_threshold", { as_of: T }), factState([...conf].reverse(), "signing_threshold", { as_of: T })));
  check("a later agreeing observation resolves an earlier conflict", factState([...conf, o("signing_threshold", [5, 9], T0 + DAY)], "signing_threshold", { as_of: T }).state === "value");
  check("a fact older than its age limit is stale", factState([o("withdrawal_delay", 3600, T0)], "withdrawal_delay", { as_of: T, max_age_ms: 5 * DAY }).state === "stale");
}

/* ---------- bridge exposure and backing ---------- */
{
  const caps = [
    { asset_id: B1, value: "900", as_of: T0 - DAY, source: "cap:fixture" },
    { asset_id: B1, value: "1000", as_of: T0, source: "cap:fixture" },
    { asset_id: B1, value: "5000", as_of: T + DAY, source: "cap:fixture" },     // after as_of: invisible
    { asset_id: B2, value: "250.5", as_of: T0, source: "cap:fixture" },
    { asset_id: B3, value: null, as_of: T0, source: "cap:fixture" },
    { asset_id: OTHER, value: "7777", as_of: T0, source: "cap:fixture" },
  ];
  const x = bridgeExposure(VIEW, BR, caps, { as_of: T, contract_balance: { amount: "1100", unit: "USD", as_of: T0, source: "fixture escrow read" } });
  check("bridge exposure: two priced representations summed once each (1000 + 250.5 = 1250.5); the asset on another bridge is not counted",
    x.total_priced_value === "1250.5" && eq(x.representations.map((r) => r.asset_id), [B1, B2, B3]), x);
  check("bridge exposure: the unpriced representation is shown, with its share by count (1/3)",
    eq(x.unpriced, [B3]) && x.unpriced_share_by_count === "0.333333333333" && x.state === "partial", x);
  check("bridge exposure: the contract balance is shown beside, not derived", x.contract_balance.amount === "1100" && /neither is derived/.test(x.contract_balance.note));
  check("bridge exposure: an observation dated after as_of is invisible; the latest visible one is used", x.representations[0].value === "1000" && x.representations[0].as_of === T0);
  check("escrow below minted supply → unreconciled with the gap (1000 − 990 = 10)", eq(reconcileBacking({ escrowed: "990", minted: "1000" }), { state: "unreconciled", escrowed: "990", minted: "1000", gap: "10" }));
  check("escrow at or above minted → reconciled; missing supply → unknown",
    reconcileBacking({ escrowed: "1000", minted: "1000" }).state === "reconciled" && reconcileBacking({ minted: "1000" }).state === "unknown");
}

/* ---------- bridge profile ---------- */
const bObs = BRIDGE_FACTS.filter((f) => !f.per).map((f, i) => ({ key: f.key, value: f.key === "rate_limit" ? null : `fixture-${i}`, as_of: T0, source: "src:fixture-docs", evidence_id: `ev_b_${f.key}` }));
const bPaths = [
  { condition: "the signing threshold of the verifier set signs a forged message", limits_damage: "rate limit per period (none recorded)", recovery_depends_on: "the operator's discretion", evidence_id: "ev_b_signing_threshold" },
  { condition: "an upgrade replaces the escrow contract", limits_damage: "upgrade delay", recovery_depends_on: "governance", evidence_id: null },
  { condition: "manipulation of the source price used for minting", tag: "later-first-party" },
];
{
  const r = bridgeProfile({ bridge_id: BR, observations: bObs, failure_paths: bPaths, representations: [{ asset_id: B1, escrowed: "990", minted: "1000" }, { asset_id: B2, escrowed: "300", minted: "250.5" }] }, { as_of: T });
  check("bridge profile builds", r.ok, r);
  const p = r.profile;
  check("bridge profile: all facts observed (one recorded none) → facts-only, never gate-passed without #186",
    p.state === "facts-only" && p.facts.rate_limit.state === "none" && p.profile_version === PROFILE_VERSION, p.state);
  check("bridge profile: gate-passed only when #186's recorded outcome is passed",
    bridgeProfile({ bridge_id: BR, observations: bObs, failure_paths: [] }, { as_of: T, gate: { issue: "#186", passed: true } }).profile.state === "gate-passed" &&
    bridgeProfile({ bridge_id: BR, observations: bObs, failure_paths: [] }, { as_of: T, gate: { issue: "#999", passed: true } }).profile.state === "facts-only");
  check("bridge profile: a missing fact makes it draft; no facts at all → withheld",
    bridgeProfile({ bridge_id: BR, observations: bObs.slice(1), failure_paths: [] }, { as_of: T }).profile.state === "draft" &&
    bridgeProfile({ bridge_id: BR, observations: [], failure_paths: [] }, { as_of: T }).profile.state === "withheld");
  check("failure paths: each cites an evidence item or is marked not evidenced; manipulation cost is a feasibility note tagged later-first-party",
    eq(p.failure_paths.map((x) => [x.kind, x.evidence === "not evidenced" ? "not evidenced" : x.evidence.evidence_id]),
      [["failure_path", "ev_b_signing_threshold"], ["failure_path", "not evidenced"], ["feasibility_note", "not evidenced"]]) && p.failure_paths[2].tag === "later-first-party", p.failure_paths);
  check("failure paths: an untagged manipulation-cost path and any probability field are refused",
    failurePaths([{ condition: "manipulation of the venues" }]).ok === false && failurePaths([{ condition: "x", compromise_probability: "0.01" }]).ok === false);
  check("failure paths: a probability stated in words is refused, in any of the three texts",
    [{ condition: "keys leak; 5% probability per year" }, { condition: "x", limits_damage: "unlikely to matter: low likelihood" }, { condition: "x", recovery_depends_on: "a fair chance of recovery" }].every((x) => failurePaths([x]).ok === false));
  const rated = { key: "signing_threshold", value: { m: 3, n: 5, compromise_probability: "0.05", security_score: 80 }, as_of: T0, source: "s", evidence_id: "e" };
  const no = bridgeProfile({ bridge_id: BR, observations: [...bObs, rated] }, { as_of: T });
  check("a rating or probability inside an observed fact is refused, naming the fields (bridge and oracle)",
    no.ok === false && eq(no.fields, ["signing_threshold.compromise_probability", "signing_threshold.security_score"]) &&
    oracleProfile({ consumer_id: K, feeds: [FEED], observations: [{ ...rated, feed: FEED, key: "source_count" }] }, { as_of: T }).ok === false, no);
  check("critical finding: backing unreconciled on B1 qualifies dependents' status and is not blended",
    eq(p.critical_findings.map((f) => [f.code, f.representation, f.gap, f.qualifies, f.blended]), [["backing_unreconciled", B1, "10", "dependents_status", false]]), p.critical_findings);
}

/* ---------- oracle features ---------- */
{
  const rule = { heartbeat_s: 3600 };
  const stale = feedAge([{ at: T - 9_000_000 }, { at: T - 5_400_000 }], rule, { as_of: T });
  check("feed age 5400 s against its own 3600 s heartbeat → stale_beyond_rule, overdue 1800 s",
    stale.state === "stale_beyond_rule" && stale.age_seconds === "5400" && stale.overdue_seconds === "1800", stale);
  const fresh = feedAge([{ at: T - 1_800_500 }], rule, { as_of: T });
  check("feed age 1800.5 s → within_rule (exact to the millisecond)", fresh.state === "within_rule" && fresh.age_seconds === "1800.5", fresh);
  check("feed age with no update, or with no observed rule → unknown",
    feedAge([], rule, { as_of: T }).state === "unknown" && feedAge([{ at: T }], null, { as_of: T }).state === "unknown");
  const d1 = divergence("1.0025", { price: "1", corroborated: true, venues: ["venue_b", "venue_a"], as_of: T });
  check("divergence (1.0025 − 1) / 1 = 0.0025, with the venues behind the market price", d1.value === "0.0025" && eq(d1.venues, ["venue_a", "venue_b"]), d1);
  check("divergence (0.97 − 1.01) / 1.01 = −0.039603960396 (12 dp half-even)", divergence("0.97", { price: "1.01", corroborated: true, venues: ["venue_a"] }).value === "-0.039603960396");
  check("divergence against an uncorroborated market price → unknown, no number",
    divergence("1", { price: "1.01", corroborated: false }).state === "unknown" && divergence("1", { price: "1.01", corroborated: false }).value === null);
}

/* ---------- change detection ---------- */
{
  const flat = cusum(Array(20).fill("0.001"), { target: "0", k: "0.002", h: "0.01" });
  check("CUSUM: the flat series is not flagged", flat.ok && flat.flagged === false && eq(flat.final, { up: "0", down: "0" }), flat);
  const step = cusum([...Array(10).fill("0"), ...Array(10).fill("0.01")], { target: "0", k: "0.002", h: "0.01" });
  check("CUSUM: the step change is flagged at index 11 (S⁺ = 0.008, then 0.016 > 0.01), upward",
    step.flagged && step.first_index === 11 && step.direction === "up" && step.statistic === "0.016", step);
  const down = cusum([...Array(5).fill("0"), ...Array(5).fill("-0.02")], { target: "0", k: "0.002", h: "0.01" });
  check("CUSUM: a downward step is flagged at its first point (S⁻ = 0.018 > 0.01)", down.flagged && down.first_index === 5 && down.direction === "down" && down.statistic === "0.018", down);
  check("CUSUM: a flag is alerting support only, never evidence of manipulation", /not evidence of manipulation/.test(step.note) && /#185/.test(step.note));
  check("CUSUM: k and h are required (set after baseline measurement), never defaulted", cusum(["0"], { target: "0" }).ok === false);
}

/* ---------- oracle profile ---------- */
const oObs = (feed, fallback) => [
  ["source_count", 7], ["aggregation_method", "median"], ["update_rule", { heartbeat_s: 3600, deviation_bps: 50 }], ["fallback", fallback],
  ["circuit_breaker", { min_answer: "0.5", max_answer: "2" }], ["sequencer_dependence", false], ["config_authority", { holder: "multisig", delay_s: 0 }],
].map(([key, value]) => ({ feed, key, value, as_of: T0, source: "src:fixture-reads", evidence_id: `ev_${feed}_${key}` }));
{
  const r = oracleProfile({ consumer_id: K, observations: oObs(FEED, null), updates: { [FEED]: [{ at: T - 5_400_000 }] }, answers: { [FEED]: "1.0025" },
    market: { price: "1", corroborated: true, venues: ["venue_a"], as_of: T } }, { as_of: T, view: VIEW });
  const p = r.profile;
  check("oracle profile reads the consumer's feed from stored priced_by edges (feedsByAsset)", r.ok && eq(p.feeds.map((f) => f.feed), [FEED]), p);
  const f = p.feeds[0];
  check("oracle profile: a consumer with no fallback records `none` and a no_fallback finding, not a rating",
    f.facts.fallback.state === "none" && f.findings.some((x) => x.code === "no_fallback") && p.state === "facts-only", f.facts.fallback);
  check("oracle profile: features computed — age 5400 s beyond its rule, divergence 0.0025",
    f.features.feed_age.state === "stale_beyond_rule" && f.features.divergence.value === "0.0025");
  check("critical finding: feed stale beyond its own rule qualifies dependents' status",
    eq(p.critical_findings.map((c) => [c.code, c.feed, c.overdue_seconds, c.blended]), [["feed_stale_beyond_own_rule", FEED, "1800", false]]), p.critical_findings);
  const paths = (failure_paths) => oracleProfile({ consumer_id: K, observations: oObs(FEED, null), failure_paths }, { as_of: T, view: VIEW });
  check("oracle profile: failure paths follow the bridge rules (evidence or not evidenced; manipulation cost only as a tagged note)",
    eq(paths([{ condition: "the feed stops", evidence_id: "ev_1" }, { condition: "its configuration changes" }, { condition: "manipulation of the venues", tag: "later-first-party" }]).profile.failure_paths.map((x) => [x.kind, x.evidence]),
      [["failure_path", { evidence_id: "ev_1" }], ["failure_path", "not evidenced"], ["feasibility_note", "not evidenced"]]) &&
    paths([{ condition: "manipulation of the venues" }]).ok === false && eq(p.failure_paths, []));
  const fine = oracleProfile({ consumer_id: K, observations: oObs(FEED, "dep_fd2"), updates: { [FEED]: [{ at: T - 60_000 }] } }, { as_of: T, view: VIEW }).profile;
  check("a feed within its rule with a fallback gives no critical finding", fine.critical_findings.length === 0 && !fine.feeds[0].findings.some((x) => x.code === "no_fallback"));
  check("a consumer with no stored priced_by edge → withheld with the reason", oracleProfile({ consumer_id: K2 }, { as_of: T, view: VIEW }).profile.state === "withheld");
  check("source count is reported as a fact, never as a quality measure: no score, rating, severity or probability field in any profile",
    ratingFieldsIn(p).length === 0 && ratingFieldsIn(bridgeProfile({ bridge_id: BR, observations: bObs, failure_paths: bPaths }, { as_of: T }).profile).length === 0 &&
    f.facts.source_count.value === 7, ratingFieldsIn(p));
  check("criticalFindings with nothing critical is empty", eq(criticalFindings({}), []));
}

// Order, missing values and disagreement (#521): nothing is decided by arrival order.
{
  const o = (value, source = "doc-a", evidence_id = "ev-a") => ({ key: "k", value, as_of: T, source, evidence_id });
  const fs = (...obs) => factState(obs, "k", { as_of: T });
  check("an observation with no value records nothing: unknown, and it does not hide one that has a value",
    fs(o(undefined)).state === "unknown" && fs(o(undefined), o(3, "doc-b", "ev-b")).value === 3);
  check("the same nested value with its keys in another order agrees", fs(o({ holder: "multisig", delay: { s: 0, by: "x" } }), o({ delay: { by: "x", s: 0 }, holder: "multisig" }, "doc-b", "ev-b")).state === "value");
  check("a difference inside a nested value conflicts", fs(o({ holder: "multisig", delay: { s: 0 } }), o({ holder: "multisig", delay: { s: 172800 } }, "doc-b", "ev-b")).state === "conflicting");
  const view = { edges: ["r1", "r2"].map((from) => ({ state: "current", kind: "depends_on", dependency_type: "bridge", to: "B", from })) };
  const cap = (asset_id, value, source = "s1", as_of = T) => ({ asset_id, value, source, as_of });
  const both = (...caps) => [caps, [...caps].reverse()].map((c) => bridgeExposure(view, "B", c, { as_of: T }));
  const tie = both(cap("r1", "5"), cap("r1", "9", "s2"), cap("r2", "100"));
  check("two values for one date: neither is picked, whatever the order, and the total is partial", eq(tie[0], tie[1]) && tie[0].total_priced_value === "100" && tie[0].state === "partial"
    && eq(tie[0].representations[0].values, ["5", "9"]) && tie[0].representations[0].status === "conflicting" && eq(tie[0].unpriced, ["r1"]) && tie[0].unpriced_share_by_count === "0.5", tie);
  const agree = both(cap("r1", "5.0"), cap("r1", "5", "s2"), cap("r2", "1"));
  check("the same value from two sources counts once, in either order", eq(agree[0], agree[1]) && agree[0].total_priced_value === "6" && agree[0].state === "complete", agree);
  const later = both(cap("r1", "5", "s1", T - DAY), cap("r1", "9", "s2"), cap("r2", "1"));
  check("a later value replaces an earlier one", later.every((x) => x.total_priced_value === "10" && x.state === "complete"));
  check("a negative value is not a price, and a zero is", both(cap("r1", "-5"), cap("r2", "0")).every((x) => eq(x.unpriced, ["r1"]) && x.total_priced_value === "0" && x.state === "partial"));
  check("a negative supply is unknown, never reconciled; both zero is reconciled", reconcileBacking({ escrowed: "-1", minted: "-2" }).state === "unknown" && reconcileBacking({ escrowed: "1", minted: "-2" }).state === "unknown" && reconcileBacking({ escrowed: "-1", minted: "0" }).state === "unknown" && reconcileBacking({ escrowed: "0", minted: "0" }).state === "reconciled");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
