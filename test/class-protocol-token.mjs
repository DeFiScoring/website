/* Protocol-token class slice (#188): five factor groups, insufficient never defaults, dated
 * "none recorded", capitalization never read, token ≠ protocol ids, gate artifacts. Synthetic only.
 * Standalone: `node test/class-protocol-token.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  NEGATIVE_FIXTURE_KINDS, recordArtifact, gateMissing, gateFor,
  cardProblems, exclusionsProblems, hierarchyProblems, fixturesProblems, confidenceProblems,
} from "../worker/lib/class-gate.js";
import { decide } from "../worker/lib/asset-bands.js";
import { FACTOR_GROUPS, COMMON_KEY_OF, evaluateProtocolToken, toDecideInput, unsetThresholds, unlockTranches, unlockedBetween } from "../worker/lib/class-protocol-token.js";
import { FIXTURES, FIXTURE_PARAMS, DECIDE_PARAMS, AS_OF, healthy, REQUIRED, daysFrom } from "./fixtures/class-protocol-token/dossiers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ART = JSON.parse(read("docs/models/classes/protocol-token/artifacts.json"));
const DRAFT = JSON.parse(read("docs/models/classes/protocol-token/params.draft.json"));
const CARD = read("docs/models/cards/protocol-token.md");

function run(dossier, params = FIXTURE_PARAMS) {
  const ev = evaluateProtocolToken(dossier, params, { as_of: AS_OF });
  const inp = toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 });
  return { ev, dec: inp && decide(inp, DECIDE_PARAMS) };
}
function meets(e, { ev, dec }) {
  const bad = [];
  if (e.subject_state && ev.subject_state !== e.subject_state) bad.push(["subject_state", ev.subject_state]);
  if (e.reason && !e.decision && ev.reason !== e.reason) bad.push(["reason", ev.reason]);
  if (e.decision === "rated" && dec?.state !== "rated") bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.decision === "not_rated" && (!dec || dec.state === "rated" || !dec.reasons.includes(e.reason))) bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.confidence && ev.confidence_level !== e.confidence) bad.push(["confidence", ev.confidence_level]);
  if (e.band && dec?.overall?.band !== e.band) bad.push(["band", dec?.overall?.band]);
  if (e.dimension && ev.dimensions.find((d) => d.key === e.dimension.key)?.severity !== e.dimension.severity) bad.push(["dimension", ev.dimensions.find((d) => d.key === e.dimension.key)]);
  if (e.factor && ev.factors[e.factor.key]?.state !== e.factor.state) bad.push(["factor", ev.factors[e.factor.key]]);
  if (e.route && ev.factors.supply_unlocks?.route !== e.route) bad.push(["route", ev.factors.supply_unlocks]);
  if ("unlock_share" in e && ev.factors.supply_unlocks?.unlock_share_in_horizon !== e.unlock_share) bad.push(["unlock_share", ev.factors.supply_unlocks]);
  return bad;
}

// ── 1. fixtures ─────────────────────────────────────────────────────────────
const outcome = new Map();
for (const f of FIXTURES) {
  const r = run(f.dossier);
  const bad = meets(f.expect, r);
  outcome.set(f.id, { ...r, ok: !bad.length });
  check(`fixture ${f.id} (${f.kind}): ${f.note}`, !bad.length, bad);
}

// ── 2. unknown never defaults ───────────────────────────────────────────────
for (const [factor, over] of [
  ["supply_unlocks", { supply: { ...healthy("x").supply, mint: undefined } }],
  ["supply_unlocks", { supply: { ...healthy("x").supply, observations: [] } }],
  ["governance_controls", { controls: undefined }],
  ["treasury", { treasury: undefined }],
  ["exploit_history", { incidents: undefined }],
  ["realizable_liquidity", { liquidity: undefined }],
  ["realizable_liquidity", { liquidity: { tvl: 9e9, source: "s", as_of: AS_OF } }],
]) {
  const { ev, dec } = run(healthy(`miss_${factor}`, over));
  const d = ev.dimensions.find((x) => x.key === factor);
  check(`${factor} unknown (${Object.keys(over)[0]}${over.supply ? ":" + Object.keys(over.supply).find((k) => !over.supply[k] || !over.supply[k].length) : ""}) → insufficient, no severity, withheld`,
    d.state === "insufficient" && d.severity === undefined && dec.state !== "rated", { d, dec: dec.state });
}

// ── 3. separation of market size, dating and ids ────────────────────────────
{
  let same = true;
  for (const f of FIXTURES.filter((x) => outcome.get(x.id).ev.subject_state === "assessable")) {
    const ref = JSON.stringify(outcome.get(f.id).ev.dimensions);
    for (const cap of [0, 1, 1e6, 1e12, null]) if (JSON.stringify(run({ ...f.dossier, market_cap_usd: cap }).ev.dimensions) !== ref) same = false;
  }
  check("market capitalization never changes any dimension (every assessable fixture × 5 values)", same);
  check("draft declares market_cap_usd as never read", DRAFT.fields_never_read_for_severity.includes("market_cap_usd"));
  const thin = outcome.get("thin_depth_high_cap");
  check("thin depth with a 5e10 cap: liquidity severe, cap shown in display only", thin.dec.dimensions.find((d) => d.key === "realizable_liquidity").band === "severe" && thin.ev.display.market_cap_usd === 5e10);
  const none = outcome.get("healthy").ev.factors.exploit_history;
  check("no incident recorded is a dated statement, never 'safe'", none.state === "observed_none" && /^No incident recorded as of \d{4}-\d{2}-\d{2}\.$/.test(none.statement) && !/safe/i.test(JSON.stringify(outcome.get("healthy").ev)));
  const rated = FIXTURES.map((f) => outcome.get(f.id)).filter((o) => o.dec?.state === "rated");
  check("every assessed control fact shown carries source and as-of", rated.every((o) => o.ev.factors.governance_controls.source && o.ev.factors.governance_controls.as_of));
  check("token and protocol resolve to different subject ids in every output",
    FIXTURES.map((f) => outcome.get(f.id).ev).filter((e) => e.protocol_subject_id).every((e) => e.subject_id !== e.protocol_subject_id));
  const same_id = run(healthy("same", { protocol_id: "tok_same" }));
  check("same id for token and protocol → excluded, not rated", same_id.ev.reason === "subject_ids_not_distinct" && same_id.dec === null);
  const one = run(healthy("one", { supply: { ...healthy("x").supply, observations: [healthy("x").supply.observations[0]] } }));
  check("single supply source → rated with confidence lowered", one.dec.state === "rated" && one.ev.confidence_level === "Medium confidence");
  const pol = run(healthy("pol", { liquidity: { ...healthy("x").liquidity, protocol_owned_share: 0.8 } }));
  check("protocol-owned liquidity above the limit raises liquidity severity", pol.ev.dimensions.find((d) => d.key === "realizable_liquidity").severity === 60);
  const late = run(healthy("late", { supply: { ...healthy("x").supply, unlocks: { ...healthy("x").supply.unlocks, state: "scheduled", schedule: [{ t: "2027-12-01T00:00:00.000Z", amount: 900000 }] } } }));
  check("an unlock beyond the horizon does not count", late.ev.factors.supply_unlocks.unlock_share_in_horizon === 0);
}

// ── 4. draft abstains; mapping ──────────────────────────────────────────────
{
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) { if (v && typeof v === "object") walk(v); else leaves.push(v); } })(DRAFT.params);
  check("published draft parameters: every threshold is null", leaves.length >= 20 && leaves.every((v) => v === null));
  const d = run(healthy("draft"), DRAFT.params);
  check("draft parameters → withheld, class_model_not_ready", d.ev.subject_state === "withheld" && d.ev.reason === "class_model_not_ready" && d.ev.unset.length >= 20 && d.dec === null);
  check("fixture parameters leave nothing unset", unsetThresholds(FIXTURE_PARAMS).length === 0);
  check("required groups agree across module, fixtures and draft", JSON.stringify(FACTOR_GROUPS) === JSON.stringify(REQUIRED) && JSON.stringify(DRAFT.required) === JSON.stringify(REQUIRED));
  check("every factor group maps to a #177 key or class_specific", FACTOR_GROUPS.every((g) => ["liquidity", "volatility_drawdown", "concentration", "governance", "operational_dependencies", "data_oracle_quality", "class_specific"].includes(COMMON_KEY_OF[g])));
  const g = decide({ ...toDecideInput(outcome.get("healthy").ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }) }, DECIDE_PARAMS);
  check("gate not passed → decide() withholds with class_model_not_ready", g.state !== "rated" && g.reasons.includes("class_model_not_ready"));
}

// ── 5. gate artifacts ───────────────────────────────────────────────────────
const tally = (k) => { const xs = FIXTURES.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
const fixturesArtifact = { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
check("card passes the #186 card check", cardProblems({ markdown: CARD }).length === 0, cardProblems({ markdown: CARD }));
check("exclusions, source hierarchy and confidence rules pass",
  !exclusionsProblems(ART.exclusions).length && !hierarchyProblems(ART.source_hierarchy).length && !confidenceProblems(ART.confidence_rules).length,
  [exclusionsProblems(ART.exclusions), hierarchyProblems(ART.source_hierarchy), confidenceProblems(ART.confidence_rules)]);
check("fixtures artifact derived from results passes", fixturesProblems(fixturesArtifact).length === 0, fixturesProblems(fixturesArtifact));
{
  const table = Object.fromEntries([...CARD.matchAll(/^\| (\w+) \| (\d+) \| (\d+) \| (\d+) \|$/gm)].map((m) => [m[1], { count: +m[2], passed: +m[3], failed: +m[4] }]));
  const expected = { positive: fixturesArtifact.positive, ...fixturesArtifact.negative };
  check("card fixture table matches the fixtures artifact", Object.keys(table).length === 7 && Object.entries(table).every(([k, v]) => JSON.stringify(v) === JSON.stringify(expected[k])), { table, expected });
}
check("every exclusion id is named in the card", ART.exclusions.items.every((e) => CARD.includes("`" + e.id + "`")));
check("every exclusion reason the module gives is in the artifact",
  FIXTURES.map((f) => outcome.get(f.id).ev).filter((e) => e.subject_state === "excluded").every((e) => ART.exclusions.items.some((x) => x.id === e.reason)));
check("source hierarchy covers all five factor groups", FACTOR_GROUPS.every((k) => ART.source_hierarchy.features.some((f) => f.feature === k)));
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "protocol-token-risk", quantity: "risk_severity", description: "#188 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "protocol-token-risk", version: "0.1.0-draft", class_label: "protocol_token", subject_types: ["asset"], params: DECIDE_PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/protocol-token.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: CARD }, exclusions: ART.exclusions, source_hierarchy: ART.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: ART.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}
check("card claims no probability, price view or safety", !/probability of (loss|exploit) is|price target|\bis safe\b/i.test(CARD));

// ── S05-045: an unlock crossing the evaluation cutoff ──────────────────────
{
  const ev = (d) => evaluateProtocolToken(d, FIXTURE_PARAMS, { as_of: AS_OF });
  // Supply observed 2 days before the cutoff (fixture default), 1,000,000 circulating on the latest source.
  const sched = (schedule, over = {}) => healthy("cut", { supply: { ...healthy("x").supply, observations: [healthy("x").supply.observations[0]], unlocks: { source: "synthetic_source", as_of: daysFrom(-2), state: "scheduled", schedule, ...over } } });
  const f = (d) => ev(d).factors.supply_unlocks;
  // A 100,000-token stream from 10 days before to 10 days after the cutoff: 2 of its 20 days fall
  // between the supply observation and the cutoff, 10 inside the horizon.
  const stream = f(sched([{ start: daysFrom(-10), end: daysFrom(10), amount: 100000 }]));
  check("S05-045: a stream crossing the cutoff splits pro rata: 1% since the supply observation, 5% ahead",
    stream.state === "assessed" && stream.unlocked_since_supply_observation_share === 0.01 && stream.unlock_share_in_horizon === 0.05 && stream.supply_observed_at === daysFrom(-2), stream);
  const between = f(sched([{ t: daysFrom(-1), amount: 50000 }]));
  check("S05-045: a tranche between the supply observation and the cutoff is counted (not in circulating, not ahead)",
    between.unlocked_since_supply_observation_share === 0.05 && between.unlock_share_in_horizon === 0, between);
  const before = f(sched([{ t: daysFrom(-3), amount: 50000 }]));
  check("S05-045: a tranche before the supply observation is already in circulating and is not counted again",
    before.unlocked_since_supply_observation_share === 0 && before.unlock_share_in_horizon === 0, before);
  const atCut = f(sched([{ t: AS_OF, amount: 50000 }]));
  check("S05-045: a tranche exactly at the cutoff counts once, as already unlocked", atCut.unlocked_since_supply_observation_share === 0.05 && atCut.unlock_share_in_horizon === 0, atCut);
  const atEnd = f(sched([{ t: daysFrom(FIXTURE_PARAMS.horizon.days), amount: 50000 }, { t: daysFrom(FIXTURE_PARAMS.horizon.days + 1), amount: 50000 }]));
  check("S05-045: the horizon end is inclusive and the day after it is outside", atEnd.unlock_share_in_horizon === 0.05, atEnd);
  const sev = (d) => ev(d).dimensions.find((x) => x.key === "supply_unlocks").severity;
  check("S05-045: severity uses both parts, so moving the cutoff past a tranche does not lower it",
    sev(sched([{ t: daysFrom(-1), amount: 200000 }])) === sev(sched([{ t: daysFrom(1), amount: 200000 }])), [sev(sched([{ t: daysFrom(-1), amount: 200000 }])), sev(sched([{ t: daysFrom(1), amount: 200000 }]))]);
  const bad = f(sched([{ t: daysFrom(5), amount: 1000 }, { when: "Q3", amount: 900000 }]));
  check("S05-045: an item with no usable date is malformed and withholds the factor, never dropped", bad.state === "insufficient" && bad.reason === "unlock_schedule_malformed" && bad.malformed_items === 1, bad);
  const learned = f(sched([{ t: daysFrom(5), amount: 1000 }], { as_of: daysFrom(1) }));
  check("S05-045: a schedule learned after the cutoff is not read", learned.state === "insufficient" && learned.reason === "unlock_schedule_after_cutoff", learned);
  const later = healthy("lat", { supply: { ...healthy("x").supply, observations: [...healthy("x").supply.observations, { source: "synthetic_source_c", as_of: daysFrom(3), circulating: 10 }] } });
  check("S05-045: a supply observation after the cutoff is ignored", f(later).state === ev(healthy("x")).factors.supply_unlocks.state && !("spread" in f(later)), f(later));
  const tr = unlockTranches([{ t: AS_OF, amount: 1 }, { start: AS_OF, end: AS_OF, amount: 1 }, { amount: 1 }, { t: AS_OF, amount: -1 }]);
  check("S05-045: a zero-length stream, a missing date and a negative amount are each malformed", tr.items.length === 1 && tr.malformed === 3, tr);
  check("S05-045: unlockedBetween is additive over adjacent intervals",
    Math.abs(unlockedBetween(tr.items.concat(unlockTranches([{ start: daysFrom(-4), end: daysFrom(6), amount: 10 }]).items), Date.parse(daysFrom(-5)), Date.parse(daysFrom(0)))
      + unlockedBetween(unlockTranches([{ start: daysFrom(-4), end: daysFrom(6), amount: 10 }]).items, Date.parse(daysFrom(0)), Date.parse(daysFrom(9))) - 11) < 1e-9);
}

// ── S05-046: governance/upgrade evidence and treasury evidence keep their roles ──
{
  const ev = (d) => evaluateProtocolToken(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const base = ev(healthy("r"));
  const dim = (e, k) => JSON.stringify(e.dimensions.find((x) => x.key === k));
  // A governance receipt (a passed vote that moves treasury funds) is control evidence; it is not a treasury disclosure.
  const receipt = { source: "synthetic_governance", as_of: daysFrom(-1), state: "assessed", facets: ["upgrade", "treasury_spend"], min_change_delay_seconds: 172800, eoa_controlled_facets: [],
    receipts: [{ kind: "vote_executed", action: "treasury_transfer", amount_usd: 4e7 }] };
  const noTreasury = ev(healthy("r", { treasury: undefined, controls: receipt }));
  check("S05-046: a governance receipt about treasury moves does not stand in for a treasury disclosure",
    noTreasury.factors.treasury.state === "insufficient" && noTreasury.factors.treasury.reason === "treasury_undisclosed", noTreasury.factors.treasury);
  const noControls = ev(healthy("r", { controls: undefined }));
  check("S05-046: a treasury disclosure does not stand in for control evidence",
    noControls.factors.governance_controls.state === "insufficient" && dim(noControls, "treasury") === dim(base, "treasury"), noControls.factors.governance_controls);
  const withReceipt = ev(healthy("r", { controls: receipt }));
  check("S05-046: adding treasury-related receipts to control evidence leaves the treasury factor unchanged", dim(withReceipt, "treasury") === dim(base, "treasury"));
  check("S05-046: each factor cites its own source", withReceipt.factors.governance_controls.source === "synthetic_governance" && withReceipt.factors.treasury.source === "synthetic_source");
}

// ── S05-048: an unlabelled incident is not a confirmed loss ────────────────
{
  const inc = (items) => evaluateProtocolToken(healthy("inc", { incidents: { source: "synthetic_review", reviewed_as_of: daysFrom(-10), items } }), FIXTURE_PARAMS, { as_of: AS_OF });
  const confirmed = inc([{ date: daysFrom(-30), remediated: false, confirmed: true, source: "synthetic_report" }]);
  const unlabelled = inc([{ date: daysFrom(-30), remediated: false, source: "synthetic_forum_post" }]);
  const f = (e) => e.factors.exploit_history;
  check("incident: an unlabelled report is published as unconfirmed, not as a confirmed incident",
    f(unlabelled).unconfirmed_incidents === 1 && f(unlabelled).confirmed_incidents === 0 && unlabelled.notes.includes("incident_unconfirmed"), f(unlabelled));
  check("incident: an unconfirmed report lowers confidence; a confirmed one does not",
    unlabelled.confidence_level !== "High confidence" && !confirmed.notes.includes("incident_unconfirmed"), [unlabelled.confidence_level, confirmed.confidence_level]);
  check("incident: severity stays conservative for an unconfirmed report (never more favourable than confirmed)",
    unlabelled.dimensions.find((d) => d.key === "exploit_history").severity >= confirmed.dimensions.find((d) => d.key === "exploit_history").severity);
  check("incident: no loss amount is published from incident items", !JSON.stringify([confirmed, unlabelled]).includes("loss_usd"));
}

// #188: an unknown protocol-owned share adds no severity, so it lowers confidence and is named, never read as zero.
{
  const d = healthy("pol_unknown");
  const known = evaluateProtocolToken(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const liq = { ...d.liquidity }; delete liq.protocol_owned_share;
  const unknown = evaluateProtocolToken({ ...d, liquidity: liq }, FIXTURE_PARAMS, { as_of: AS_OF });
  const LV = ["Low confidence", "Medium confidence", "High confidence"];
  check("#188: a missing protocol_owned_share is named (protocol_owned_share_unknown) and lowers confidence",
    unknown.notes.includes("protocol_owned_share_unknown") && !known.notes.includes("protocol_owned_share_unknown") && LV.indexOf(unknown.confidence_level) < LV.indexOf(known.confidence_level),
    { known: known.confidence_level, unknown: unknown.confidence_level, notes: unknown.notes });
}

// ── #621 robustness regressions (point in time, redelivery) ─────────────────
// Synthetic variants of fixture dossiers; the relational versions run in test/validation-class-robustness.mjs.
{
  const ev = (d) => evaluateProtocolToken(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const unl = FIXTURES.find((f) => f.id === "large_unlock").dossier;
  const rev = ev({ ...unl, supply: { ...unl.supply, observations: [...unl.supply.observations].reverse() } });
  check("#621: circulating readings tied on the latest date resolve to the smallest, not by input order",
    rev.factors.supply_unlocks.unlock_share_in_horizon === 0.3 && ev(unl).factors.supply_unlocks.unlock_share_in_horizon === 0.3, rev.factors.supply_unlocks);
  const h = healthy("late");
  const late = ev({ ...h, controls: { ...h.controls, as_of: daysFrom(1) }, treasury: { ...h.treasury, as_of: daysFrom(1) }, liquidity: { ...h.liquidity, as_of: daysFrom(1) },
    incidents: { ...h.incidents, reviewed_as_of: daysFrom(1) } });
  check("#621: controls, treasury, liquidity and incident review dated after the cutoff are absent",
    ["governance_controls", "treasury", "realizable_liquidity", "exploit_history"].every((k) => late.factors[k].state === "insufficient"), late.factors);
  const item = { date: daysFrom(-30), loss_usd: 1, remediated: true, confirmed: true, source: "synthetic_report" };
  const twice = ev({ ...h, incidents: { ...h.incidents, items: [item, item, { ...item, date: daysFrom(2), remediated: false }] } });
  check("#621: an identical incident counts once and one dated after the cutoff is not read",
    twice.factors.exploit_history.incidents_in_lookback === 1 && twice.dimensions.find((d) => d.key === "exploit_history").severity === 40, twice.factors.exploit_history);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
