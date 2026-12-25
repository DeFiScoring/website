/* Stablecoin class model slice (#189): peer groups, peg/reserve/collateral/redemption features,
 * gate artifacts per group, abstention. Synthetic dossiers only; no real ratings.
 * Standalone: `node test/class-stablecoin.mjs`.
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
import {
  PEER_GROUPS, DIMENSIONS, assignGroup, pegFeatures, evaluateStablecoin, toDecideInput, crossGroupView, unsetThresholds, collateralFeature,
} from "../worker/lib/class-stablecoin.js";
import { FIXTURES, FIXTURE_PARAMS, DECIDE_PARAMS, HYBRID_RULES, AS_OF, hoursBefore, series, negativesFor, GROUP_OF_FIXTURE } from "./fixtures/class-stablecoin/dossiers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const CARD = { fiat_backed: "stablecoin-fiat", crypto_collateralized: "stablecoin-crypto", algorithmic: "stablecoin-algorithmic" };
const ART = (g) => JSON.parse(read(`docs/models/classes/stablecoin/${g}.artifacts.json`));
const DRAFT = JSON.parse(read("docs/models/classes/stablecoin/params.draft.json"));

/** Run one fixture through evaluation and, where assessable, decide(). Gate assumed passed only for fixture purposes. */
function run(f, params = FIXTURE_PARAMS) {
  const ev = evaluateStablecoin(f.dossier, params, { as_of: AS_OF, hybrid_rules: HYBRID_RULES });
  let dec = null;
  if (ev.group && ev.subject_state === "assessable") {
    dec = decide(toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 }),
      DECIDE_PARAMS(ev.group, DIMENSIONS[ev.group].required));
  }
  return { ev, dec };
}
function meets(f, { ev, dec }) {
  const e = f.expect, bad = [];
  if (e.subject_state && ev.subject_state !== e.subject_state) bad.push(["subject_state", ev.subject_state]);
  if (e.group && ev.group !== e.group) bad.push(["group", ev.group]);
  if (e.decision === "rated" && dec?.state !== "rated") bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.decision === "not_rated" && (!dec || dec.state === "rated" || !dec.reasons?.includes(e.reason))) bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.confidence && ev.confidence_level !== e.confidence) bad.push(["confidence", ev.confidence_level]);
  if (e.band && dec?.overall?.band !== e.band) bad.push(["band", dec?.overall?.band]);
  if (e.dimension) { const d = ev.dimensions.find((x) => x.key === e.dimension.key); if (d?.severity !== e.dimension.severity) bad.push(["dimension", d]); }
  if (e.peg) for (const [k, v] of Object.entries(e.peg)) if (ev.features?.peg?.[k] !== v) bad.push(["peg." + k, ev.features?.peg?.[k]]);
  return bad;
}

// ── 1. every fixture meets its stated expectation ───────────────────────────
const ALL = [...FIXTURES, ...PEER_GROUPS.flatMap(negativesFor)];
const outcome = new Map();
for (const f of ALL) {
  const r = run(f);
  const bad = meets(f, r);
  outcome.set(f.id, { ...r, ok: bad.length === 0 });
  check(`fixture ${f.id} (${f.kind}): ${f.note || JSON.stringify(f.expect)}`, bad.length === 0, bad);
}

// ── 2. exact peg arithmetic ─────────────────────────────────────────────────
{
  const p = outcome.get("algo_sustained_deviation").ev.features.peg;
  check("sustained deviation: 30 h beyond tolerance, 30 h recovery, max 0.03, one episode",
    p.seconds_beyond_tolerance === 108000 && p.recovery_seconds === 108000 && p.max_deviation === 0.03 && p.episodes?.length === 1, p);
  const q = outcome.get("algo_depegged").ev.features.peg;
  check("unrecovered episode: depegged_in_window, 12 h beyond, no recovery time, peg severity 100",
    q.state === "depegged_in_window" && q.seconds_beyond_tolerance === 43200 && q.recovery_seconds === null
      && outcome.get("algo_depegged").ev.dimensions.find((d) => d.key === "peg_stress").severity === 100, q);
  const P = FIXTURE_PARAMS.groups.fiat_backed.peg;
  const base = { reference_currency: "USD", tolerance: P.tolerance, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: P.max_age_seconds, as_of: AS_OF,
    window: { start: hoursBefore(168), end: AS_OF } };
  const two = pegFeatures(series(["a", "b"], () => 0.001), base);
  check("two venues within tolerance: within_tolerance, zero seconds beyond", two.state === "within_tolerance" && two.seconds_beyond_tolerance === 0, two);
  const unset = pegFeatures(series(["a", "b"]), { ...base, tolerance: null });
  check("peg tolerance unset → parameters_unset, nothing computed", unset.state === "parameters_unset" && unset.missing === "tolerance", unset);
  const noRef = pegFeatures(series(["a", "b"]), { ...base, reference_currency: undefined });
  check("no registered reference → reference_mismatch (registry is the reference, never the market)", noRef.state === "reference_mismatch", noRef);
}

// ── 3. groups, hybrids, no cross-group ranking ──────────────────────────────
check("reserve models map to peer groups",
  assignGroup({ reserve_model: "offchain_fiat" }).group === "fiat_backed" && assignGroup({ reserve_model: "onchain_crypto" }).group === "crypto_collateralized"
  && assignGroup({ reserve_model: "endogenous" }).group === "algorithmic");
check("unknown reserve model and unpublished hybrid rule → no group",
  !assignGroup({ reserve_model: "mystery" }).group && !assignGroup({ reserve_model: "hybrid", hybrid_rule_id: "x" }, HYBRID_RULES).group);
{
  const rated = ["fiat_ok", "crypto_ratio_breach", "algo_sustained_deviation"].map((id) => ({ subject_id: id, ...outcome.get(id).ev }));
  const view = crossGroupView(rated);
  check("cross-group view names each group and carries no rank, score order or combined band",
    view.every((v) => PEER_GROUPS.includes(v.group) && !("rank" in v) && !("band" in v) && !("overall" in v)) && new Set(view.map((v) => v.group)).size === 3, view);
}

// ── 4. evidence facts carry source and as-of ────────────────────────────────
{
  const ev = outcome.get("frozen_address_event").ev;
  const fz = ev.dimensions.find((d) => d.key === "freeze_controls"), rd = ev.dimensions.find((d) => d.key === "redemption");
  check("freeze and redemption dimensions carry as-of; features keep their source",
    fz?.as_of && rd?.as_of && ev.features.freeze.source && ev.features.redemption.source && ev.features.freeze.events_in_window === 1, { fz, rd });
  const noSrc = run({ dossier: { ...FIXTURES[0].dossier, redemption: { access: "anyone" } } }).ev;
  check("redemption fact without source/as-of is not used (insufficient)", noSrc.dimensions.find((d) => d.key === "redemption").state === "insufficient");
  const r = outcome.get("fiat_ok").ev.dimensions.find((d) => d.key === "reserve_evidence");
  check("reserve dimension keeps the attestation date as evidence_date", r.evidence_date === hoursBefore(20 * 24) && r.as_of === AS_OF, r);
}

// ── 5. draft parameters abstain ─────────────────────────────────────────────
{
  const leaves = [];
  (function walk(o, p) { for (const [k, v] of Object.entries(o)) { if (v && typeof v === "object" && !Array.isArray(v)) walk(v, p + "." + k); else if (!Array.isArray(v)) leaves.push([p + "." + k, v]); } })(DRAFT.peer_groups, "");
  check("published draft parameters: every threshold is null", leaves.length > 20 && leaves.every(([, v]) => v === null), leaves.filter(([, v]) => v !== null));
  check("draft onboarding thresholds are null with no effective date", Object.values(DRAFT.onboarding).every((v) => v === null));
  const draftParams = { groups: DRAFT.peer_groups };
  for (const g of PEER_GROUPS) {
    const f = FIXTURES.find((x) => GROUP_OF_FIXTURE(x) === g && x.kind === "positive");
    const { ev } = run(f, draftParams);
    check(`draft ${g}: withheld with class_model_not_ready, unset thresholds listed`, ev.subject_state === "withheld" && ev.reason === "class_model_not_ready" && ev.unset.length > 0, ev);
  }
  check("fixture parameters leave nothing unset", PEER_GROUPS.every((g) => unsetThresholds(FIXTURE_PARAMS.groups[g]).length === 0));
  const ev = outcome.get("fiat_ok").ev;
  const notReady = decide(toDecideInput(ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }),
    DECIDE_PARAMS("fiat_backed", DIMENSIONS.fiat_backed.required));
  check("gate not passed → decide() withholds with class_model_not_ready", notReady.state !== "rated" && notReady.reasons.includes("class_model_not_ready"), notReady);
}

// ── 6. gate artifacts per group ─────────────────────────────────────────────
const fixturesArtifact = (g) => {
  const mine = ALL.filter((f) => GROUP_OF_FIXTURE(f) === g);
  const tally = (k) => { const xs = mine.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
  return { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
};
for (const g of PEER_GROUPS) {
  const a = ART(g), fx = fixturesArtifact(g);
  const card = { markdown: read(`docs/models/cards/${CARD[g]}.md`) };
  check(`${g}: card passes the #186 card check`, cardProblems(card).length === 0, cardProblems(card));
  check(`${g}: exclusions, source hierarchy and confidence rules pass`,
    !exclusionsProblems(a.exclusions).length && !hierarchyProblems(a.source_hierarchy).length && !confidenceProblems(a.confidence_rules).length,
    [exclusionsProblems(a.exclusions), hierarchyProblems(a.source_hierarchy), confidenceProblems(a.confidence_rules)]);
  check(`${g}: fixtures artifact derived from results passes (every negative kind present)`, fixturesProblems(fx).length === 0, [fixturesProblems(fx), fx]);
  const table = Object.fromEntries([...card.markdown.matchAll(/^\| (\w+) \| (\d+) \| (\d+) \| (\d+) \|$/gm)].map((m) => [m[1], { count: +m[2], passed: +m[3], failed: +m[4] }]));
  const expected = { positive: fx.positive, ...fx.negative };
  check(`${g}: card fixture table matches the fixtures artifact`, JSON.stringify(table) === JSON.stringify(Object.fromEntries(Object.keys(table).map((k) => [k, expected[k]]))) && Object.keys(table).length === 7, { table, expected });
  check(`${g}: every exclusion id in the artifact is named in the card`, a.exclusions.items.every((e) => card.markdown.includes("`" + e.id + "`")));
  const req = DIMENSIONS[g].required;
  check(`${g}: source hierarchy covers every required dimension`, req.every((k) => a.source_hierarchy.features.some((f) => f.feature === k)));
  check(`${g}: required dimensions agree with the draft parameter document`, JSON.stringify(DRAFT.peer_groups[g].required) === JSON.stringify(req));
}

// Gate in D1: artifacts recorded without sign-off do not pass; promotion refused.
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "stablecoin-risk", quantity: "risk_severity", description: "#189 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "stablecoin-risk", version: "0.1.0-draft", class_label: "stablecoin", subject_types: ["asset"],
    params: DECIDE_PARAMS("fiat_backed", DIMENSIONS.fiat_backed.required), author_role: "risk_research", card_ref: "docs/models/cards/stablecoin-fiat.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const a = ART("fiat_backed");
  const content = { model_card: { markdown: read("docs/models/cards/stablecoin-fiat.md") }, exclusions: a.exclusions, source_hierarchy: a.source_hierarchy,
    fixtures: fixturesArtifact("fiat_backed"), confidence_rules: a.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts structurally pass; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion to canary refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}

// ── 7. face-value guard ─────────────────────────────────────────────────────
{
  // A stablecoin amount must not be read as USD at face value. The Compound v3 base-supply read in
  // defi.js was the one exception; it now uses the market's observed base price (#189), so nothing is allowlisted.
  const ALLOW = [];
  const hits = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".js")) read(path.relative(root, p)).split("\n").forEach((l, i) => {
        if (/usd[- ]?pegged|face[- ]value|assume[sd]? \$?1\b|price\s*[:=]\s*1(\.0+)?\s*[,;]\s*\/\/.*stable/i.test(l) && !ALLOW.some((a) => l.includes(a)) && !p.endsWith("class-stablecoin.js"))
          hits.push(`${path.relative(root, p)}:${i + 1}`);
      });
    }
  })(path.join(root, "worker"));
  check("no face-value stablecoin read anywhere in worker/ (nothing allowlisted)", hits.length === 0 && ALLOW.length === 0, hits);
  check("defi.js values Compound v3 base positions from the market's observed base price, never as USD at par",
    !/supplyUsd:\s*supply\s*,/.test(read("worker/lib/defi.js")) && /baseTokenPriceFeed/.test(read("worker/lib/defi.js")));
}

// ── 8. card wording ─────────────────────────────────────────────────────────
for (const g of PEER_GROUPS) {
  const md = read(`docs/models/cards/${CARD[g]}.md`);
  check(`${g}: card states draft status, null thresholds and owner`, /0\.1\.0-draft/.test(md) && /null/.test(md) && /Owner:/.test(md) && /class_model_not_ready/.test(md));
  check(`${g}: card claims no probability, calibration or accuracy`, !/probability of (default|depeg|loss) is|calibrated|accurate to/i.test(md));
}

// ── S05-023: time below peg is measured on dated observations; gaps are explicit ──
{
  const P = FIXTURE_PARAMS.groups.fiat_backed.peg;
  const win = { start: hoursBefore(P.window_seconds / 3600), end: AS_OF };
  const opts = { reference_currency: "USD", reference_value: 1, tolerance: P.tolerance, window: win, min_venues: P.min_venues,
    max_venue_spread: P.max_venue_spread, max_age_seconds: P.max_age_seconds, as_of: AS_OF };
  const pts = (hours, price) => hours.flatMap((h) => ["va", "vb"].map((v) => ({ t: hoursBefore(h), venue: v, price: price(h), quote: "USD" })));
  const range = (a, b) => Array.from({ length: a - b + 1 }, (_, i) => a - i);
  // Depegged at hours 32–30, then no data for 19 hours, recovered from hour 10.
  const hrs = [...range(168, 30), ...range(10, 0)];
  const r = pegFeatures(pts(hrs, (h) => (h >= 30 && h <= 32 ? 0.98 : 1)), opts);
  const maxAgeH = P.max_age_seconds / 3600;
  check("peg gap: time beyond tolerance counts only observed time (3 h of points + max-age cover), not the gap",
    r.seconds_beyond_tolerance === (2 + maxAgeH) * 3600, r.seconds_beyond_tolerance);
  check("peg gap: the unobserved stretch is listed with its start, end and length",
    r.gaps.length === 1 && r.gaps[0].start === hoursBefore(30 - maxAgeH) && r.gaps[0].end === hoursBefore(10) && r.seconds_unobserved === (20 - maxAgeH) * 3600, r.gaps);
  check("peg gap: an episode spanning a gap gives only an upper bound on recovery",
    r.episodes.length === 1 && r.episodes[0].recovery_bound === "upper" && r.episodes[0].unobserved_seconds === r.seconds_unobserved, r.episodes);
  const full = pegFeatures(pts(range(168, 0), () => 1), opts);
  check("peg gap: a complete hourly series has no gap and no unobserved time", full.gaps.length === 0 && full.seconds_unobserved === 0);
  const late = pegFeatures(pts(range(100, 0), () => 1), opts);
  check("peg gap: a series starting after the window start reports the leading gap", late.gaps[0]?.start === win.start && late.gaps[0]?.end === hoursBefore(100) && late.seconds_unobserved === 68 * 3600, late.gaps);
  const fx = FIXTURES.find((f) => f.expect?.confidence === "High confidence" && GROUP_OF_FIXTURE(f) === "fiat_backed");
  if (fx) {
    const d = structuredClone(fx.dossier);
    d.prices = d.prices.filter((p) => !(Date.parse(p.t) < Date.parse(hoursBefore(10)) && Date.parse(p.t) > Date.parse(hoursBefore(40))));
    const ev = evaluateStablecoin(d, FIXTURE_PARAMS, { as_of: AS_OF, hybrid_rules: HYBRID_RULES });
    check("peg gap: unobserved peg time lowers confidence and never improves severity",
      ev.confidence_level !== "High confidence" && ev.features.peg.seconds_unobserved > 0, { conf: ev.confidence_level, unobserved: ev.features.peg.seconds_unobserved });
  } else check("peg gap: a high-confidence fiat fixture exists for the confidence check", false);
}

// ── #621 regressions: future facts, redelivered venue points, collateral order ──
{
  const fiat = FIXTURES.find((f) => f.id === "fiat_ok").dossier;
  const E = (d) => evaluateStablecoin(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const dimOf = (o, k) => o.dimensions.find((x) => x.key === k);
  const futureRed = E({ ...fiat, redemption: { ...fiat.redemption, as_of: hoursBefore(-48) } });
  check("#621: a redemption fact dated after the evaluation time is insufficient, with its reason",
    dimOf(futureRed, "redemption").state === "insufficient" && dimOf(futureRed, "redemption").reason === "fact_after_evaluation_time", dimOf(futureRed, "redemption"));
  const futureFrz = E({ ...fiat, freeze: { ...fiat.freeze, as_of: hoursBefore(-48) } });
  check("#621: a freeze fact dated after the evaluation time is not used (shown insufficient with its reason)",
    dimOf(futureFrz, "freeze_controls")?.state === "insufficient" && dimOf(futureFrz, "freeze_controls").reason === "fact_after_evaluation_time", dimOf(futureFrz, "freeze_controls"));
  const P = { reference_currency: "USD", reference_value: 1, tolerance: 0.005, window: { start: hoursBefore(2), end: AS_OF }, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 7200, as_of: AS_OF };
  const pts = [{ t: hoursBefore(1), venue: "a", price: 0.990, quote: "USD" }, { t: hoursBefore(1), venue: "b", price: 1.0, quote: "USD" }, { t: hoursBefore(1), venue: "c", price: 1.004, quote: "USD" }];
  const once = pegFeatures(pts, P), twice = pegFeatures([...pts, pts[0]], P);
  check("#621: an identical redelivered venue point does not weight the median", once.max_deviation === twice.max_deviation && once.state === twice.state, { once: once.max_deviation, twice: twice.max_deviation });
  const clash = pegFeatures([...pts, { ...pts[0], price: 0.95 }], P);
  check("#621: two different prices from one venue at one time are conflicting, not averaged", clash.state === "conflicting", clash.state);
  const series = [{ t: hoursBefore(30), ratio: 1.4, source: "s1" }, { t: hoursBefore(20), ratio: 1.8, source: "s2" }, { t: hoursBefore(10), ratio: 1.3, source: "s3" }];
  const W = { window: { start: hoursBefore(48), end: AS_OF }, threshold: 1.5 };
  const fwd = collateralFeature(series, W), rev = collateralFeature([...series].reverse(), W);
  check("#621: collateral as_of, source and first breach follow time, not input order",
    JSON.stringify(fwd) === JSON.stringify(rev) && fwd.as_of === hoursBefore(10) && fwd.source === "s3" && fwd.first_breach === hoursBefore(30), { fwd, rev });
}

// #189: reserve evidence must carry a source; an absent freeze fact is shown, never omitted.
{
  const fiat = FIXTURES.find((f) => f.id === "fiat_ok").dossier;
  const E = (d) => evaluateStablecoin(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const dimOf = (o, k) => o.dimensions.find((x) => x.key === k);
  const unsourced = E({ ...fiat, attestations: (fiat.attestations || []).map((a) => { const x = { ...a }; delete x.source; return x; }) });
  check("#189: attestations without a source are not reserve evidence → reserve_evidence insufficient", (fiat.attestations || []).length > 0 &&
    dimOf(unsourced, "reserve_evidence")?.state === "insufficient" && unsourced.features.reserve?.reason === "no_dated_reserve_evidence", dimOf(unsourced, "reserve_evidence"));
  const one = { date: fiat.attestations[0].date, source: "test-report-a", type: "audit" }, two = { ...one, source: "test-report-b", type: "self_reported" };
  const orders = [[one, two], [two, one]].map((l) => dimOf(E({ ...fiat, attestations: l }), "reserve_evidence"));
  check("#189: reports on the same latest date with different types → conflicting with no severity, in either order",
    orders.every((x) => x?.state === "conflicting" && x.severity === undefined), orders);
  const agree = [[one, { ...two, type: "audit" }], [{ ...two, type: "audit" }, one]].map((l) => E({ ...fiat, attestations: l }));
  check("…the same type from two sources is one reading, and input order does not change it",
    agree.every((x) => dimOf(x, "reserve_evidence").state === "assessed") && JSON.stringify(agree[0]) === JSON.stringify(agree[1]), agree.map((x) => x.features.reserve));
  check("…the sourced fixture is still assessed", dimOf(E(fiat), "reserve_evidence")?.state === "assessed");
  const nofreeze = E({ ...fiat, freeze: undefined });
  check("#189: an absent freeze fact is shown as freeze_controls insufficient (freeze_fact_missing), not omitted",
    dimOf(nofreeze, "freeze_controls")?.state === "insufficient" && dimOf(nofreeze, "freeze_controls").reason === "freeze_fact_missing", nofreeze.dimensions.map((d) => [d.key, d.state]));
  const unsrcFreeze = E({ ...fiat, freeze: { ...fiat.freeze, source: undefined } });
  check("#189: an unsourced freeze fact is insufficient (freeze_fact_unsourced_or_undated)", dimOf(unsrcFreeze, "freeze_controls")?.reason === "freeze_fact_unsourced_or_undated");
}

// ── #189 boundaries found by the calculation oracle (DFS-20261218-S13) ──
{
  const T = (min) => new Date(Date.parse("2026-06-01T00:00:00.000Z") + min * 60000).toISOString();
  const P = { reference_currency: "USD", reference_value: 1, tolerance: 0.005, window: { start: T(0), end: T(120) }, min_venues: 2, max_venue_spread: 0.01, max_age_seconds: 600, as_of: T(120) };
  const at = (min, a, b = a) => [{ t: T(min), venue: "va", price: a, quote: "USD" }, { t: T(min), venue: "vb", price: b, quote: "USD" }];
  const every = (from, to, step, price) => Array.from({ length: (to - from) / step + 1 }, (_, i) => at(from + i * step, price(from + i * step))).flat();
  // Depegged at 0, next observation at 60 min (50 min unobserved), recovered at 60.
  const inside = pegFeatures([...at(0, 0.98), ...every(60, 120, 10, () => 1)], P);
  check("#189 peg: the gap right after an episode's first observation counts in that episode, and recovery is an upper bound",
    inside.episodes.length === 1 && inside.episodes[0].unobserved_seconds === 3000 && inside.episodes[0].recovery_seconds === 3600 && inside.episodes[0].recovery_bound === "upper", inside.episodes);
  // Fully observed episode 0–20 min, then recovered at 20 and a gap after it.
  const after = pegFeatures([...every(0, 10, 10, () => 0.98), ...at(20, 1), ...every(60, 120, 10, () => 1)], P);
  check("#189 peg: a gap after the recovery observation is not part of the episode, so recovery is exact",
    after.episodes.length === 1 && after.episodes[0].unobserved_seconds === 0 && after.episodes[0].recovery_seconds === 1200 && !("recovery_bound" in after.episodes[0]) && after.seconds_unobserved === 1800, after.episodes);
  // Unrecovered: every gap from the episode start to the window end counts.
  // Depegged at 60 and 115, nothing between 70 and 115: 45 min unobserved inside the open episode.
  const open = pegFeatures([...every(0, 50, 10, () => 1), ...at(60, 0.98), ...at(115, 0.98)], P);
  check("#189 peg: an unrecovered episode counts its gaps up to the window end", open.state === "depegged_in_window" && open.episodes[0].unobserved_seconds === 2700 && open.episodes[0].recovery_seconds === null, open.episodes);
  const spread = pegFeatures(every(0, 120, 10, () => 1).map((p) => (p.venue === "va" ? { ...p, price: 1.1 } : { ...p, price: 1.0 })), { ...P, tolerance: 0.2, max_venue_spread: 0.1 });
  check("#189 peg: a venue spread exactly at the limit is usable, not conflicting (1.1 − 1.0 is not above 0.1)", spread.state === "within_tolerance", spread.state);
  const over = pegFeatures(every(0, 120, 10, () => 1).map((p) => (p.venue === "va" ? { ...p, price: 1.1001 } : p)), { ...P, tolerance: 0.2, max_venue_spread: 0.1 });
  check("#189 peg: a venue spread just above the limit is still conflicting", over.state === "conflicting", over.state);
  const short = T(0).replace(".000Z", "Z");
  const mixed = [{ t: short, venue: "va", price: 1, quote: "USD" }, { t: T(0), venue: "vb", price: 1, quote: "USD" }, ...every(10, 120, 10, () => 1)];
  const one = pegFeatures(mixed, P), rev = pegFeatures([...mixed].reverse(), P);
  check("#189 peg: one instant written two ways is one observation time with both venues", one.seconds_unobserved === 0 && one.gaps.length === 0, one.gaps);
  check("#189 peg: the published timestamp does not depend on input order", JSON.stringify(one) === JSON.stringify(rev));
}

// ── #621 robustness regression (stale quarantine through the clock) ─────────
{
  const pts = series(["venue_a", "venue_b", "venue_c"], () => 0.0005);
  const opts = (h) => ({ reference_currency: "USD", reference_value: 1, tolerance: 0.005, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 6 * 3600,
    window: { start: new Date(Date.parse(AS_OF) + (h - 7 * 24) * 3600000).toISOString(), end: new Date(Date.parse(AS_OF) + h * 3600000).toISOString() },
    as_of: new Date(Date.parse(AS_OF) + h * 3600000).toISOString() });
  const states = [7, 24 * 7 + 1, 24 * 30].map((h) => pegFeatures(pts, opts(h)).state);
  check("#621: prices aged out of the window stay stale (not insufficient_venues) as the clock moves on", states.every((s) => s === "stale"), states);
  check("#621: no prices at all is still insufficient_venues", pegFeatures([], opts(0)).state === "insufficient_venues");
}

// ── evidence fields (#189): peg window, reserve period and scope, oracle dependencies ──
{
  const evalOf = (d) => evaluateStablecoin(d, FIXTURE_PARAMS, { as_of: AS_OF, hybrid_rules: HYBRID_RULES });
  const fiat = FIXTURES.find((f) => f.id === "fiat_ok").dossier;
  const w = evalOf(fiat).features.peg.window;
  check("#189: peg features state the window they cover", w.end === AS_OF && (Date.parse(w.end) - Date.parse(w.start)) / 1000 === FIXTURE_PARAMS.groups.fiat_backed.peg.window_seconds, w);
  const P0 = { reference_currency: "USD", reference_value: 1, tolerance: 0.005, min_venues: 2, max_venue_spread: 0.02, max_age_seconds: 3600, window: { start: hoursBefore(24), end: AS_OF }, as_of: AS_OF };
  const old = pegFeatures([{ t: hoursBefore(48), venue: "a", quote: "USD", price: 1 }], P0);
  check("#189: a stale or empty peg read still states its window", old.state === "stale" && old.window.start === P0.window.start && pegFeatures([], P0).window.end === AS_OF, old);
  const res = (over) => evalOf({ ...fiat, attestations: fiat.attestations.map((a) => ({ ...a, ...over })) }).features.reserve;
  const named = res({ period_end: hoursBefore(24 * 30), scope: "holdings" }), unnamed = res({ period_end: undefined, scope: undefined });
  check("#189: reserve evidence names its reporting period and scope", named.scope === "holdings" && !!named.period_end && named.missing.length === 0, named);
  check("#189: an unstated period or scope is listed as missing, never assumed", unnamed.period_end === null && unnamed.scope === null && unnamed.missing.join() === "period_end,scope", unnamed);
  const cr = FIXTURES.find((f) => f.dossier.oracle).dossier, o = evalOf(cr).features.oracle;
  check("#189: oracle dependencies are shown with source and as-of", JSON.stringify(o.dependencies) === JSON.stringify(cr.oracle.dependencies) && o.source === cr.oracle.source && o.as_of === cr.oracle.as_of, o);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
