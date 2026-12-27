// Adjudicated, missing, closed and censored outcome cohort (#748). Offline, synthetic.
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/outcome-cohort.mjs
//   node test/outcome-cohort.mjs --write   (refresh the replay digest after a deliberate fixture change)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as C from "../scripts/validation/outcome-cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = path.join(root, "validation/fixtures/outcome-cohort/cases.json");
const fx = JSON.parse(fs.readFileSync(FX, "utf8"));
const DOC = path.join(root, "docs/validation/outcome-cohort.md");
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}
const clone = (x) => JSON.parse(JSON.stringify(x));

// ── pre-registration ──
const reg = C.preregister(fx.plan, { predictions_first_seen_at: fx.predictions_first_seen_at });
check("the plan registers every required field before predictions are first seen", reg.ok, reg.problems);
check("registering after predictions were inspected is refused",
  C.preregister(fx.plan, { predictions_first_seen_at: "2026-04-30T00:00:00Z" }).problems.includes("registered_after_inspecting_predictions"));
check("a plan missing its quiet controls or support rule is refused",
  (() => { const p = clone(fx.plan); delete p.quiet_controls; delete p.min_precision; const r = C.preregister(p); return !r.ok && r.problems.includes("missing:quiet_controls") && r.problems.includes("missing:min_precision"); })());
check("a redemption outcome is refused here: it needs a separate population and contract",
  C.preregister({ ...fx.plan, outcome: "redemption_suspension" }).problems.some((p) => p.startsWith("outcome_not_lending")));
check("the sealed plan hash is stable and changes with any field", reg.plan_hash === C.preregister(clone(fx.plan)).plan_hash
  && reg.plan_hash !== C.preregister({ ...fx.plan, horizon_days: 31 }).plan_hash);

// ── ledger ──
const plan = reg.plan;
const L = C.buildLedger(plan, fx.episodes);
const b = L.balance;
check("the ledger balances exactly: 18 = 5 excluded + 13 eligible; 13 = 4 event + 4 non_event + 5 unknown",
  b.balanced && b.input === 18 && b.excluded === 5 && b.eligible === 13 && b.event === 4 && b.non_event === 4 && b.unknown === 5, b);
check("every input episode appears exactly once", L.rows.length === fx.episodes.length && new Set(L.rows.map((r) => r.id)).size === fx.episodes.length);
check("exclusion reasons are recorded per episode",
  JSON.stringify(L.by_reason) === JSON.stringify({ below_min_debt: 1, duplicate_receipt: 1, opened_after_cutoff: 1, other_deployment: 1, separate_study: 1 }), L.by_reason);
{
  const row = (id) => L.rows.find((r) => r.id === id);
  check("repaid, closed, unscored, unresolved, censored and delisted episodes all survive ingestion",
    ["ep_05", "ep_06", "ep_07", "ep_08", "ep_09", "ep_10"].every((id) => row(id).eligible));
  check("an unscored episode stays in the population and is counted as unscored", row("ep_07").eligible && row("ep_07").scored === false);
  check("unknown outcomes never contribute confirmed non-events (unresolved, censored, delisted, candidate, repaid without evidence)",
    ["ep_08", "ep_09", "ep_10", "ep_11", "ep_16"].every((id) => row(id).outcome === "unknown"));
  check("a repaid position whose horizon runs past the data end is censored, not a non-event", row("ep_09").outcome === "unknown");
  check("a duplicate receipt is excluded, not double counted", row("ep_12").reason === "duplicate_receipt" && row("ep_05").eligible);
  check("each eligible row keeps event time, first-known time, horizon end and adjudication time",
    row("ep_04").event_time && row("ep_04").first_known_at && row("ep_04").horizon_end === "2026-06-02T00:00:00.000Z" && row("ep_04").adjudicated_at);
  check("ledger order does not depend on input order", JSON.stringify(C.buildLedger(plan, [...fx.episodes].reverse()).rows) === JSON.stringify(L.rows));
}
check("one common shock across three positions counts once: 4 events, 2 independent units", C.independentEvents(L) === 2);
{
  const dup = C.buildLedger(plan, [...fx.episodes, { ...fx.episodes[0], id: "ep_99" }]);
  check("re-ingesting a receipt under a new id cannot inflate events or independent units",
    dup.balance.event === 4 && C.independentEvents(dup) === 2 && dup.rows.find((r) => r.id === "ep_99").reason === "duplicate_receipt");
}

{
  // Duplicate evidence and impossible dates (#748). Each of these used to add an independent event or a second row.
  const ev = fx.episodes.find((e) => e.id === L.rows.find((r) => r.outcome === "event").id), ref = ev.evidence.find((x) => x.kind === "receipt")?.ref ?? "rcpt-x";
  const base = { ...clone(ev), evidence: [{ kind: "receipt", ref }] };
  const own = fx.episodes.filter((e) => e.id !== ev.id).concat(base), I0 = C.independentEvents(C.buildLedger(plan, own));
  const again = (id, evidence) => C.buildLedger(plan, [...own, { ...clone(base), id, shock_id: null, evidence }]);
  const second = again("ep_zz1", [{ kind: "receipt", ref: "rcpt-new" }, { kind: "receipt", ref }]), upper = again("ep_zz2", [{ kind: "receipt", ref: ` ${ref.toUpperCase()} ` }]);
  check("a repeated receipt is a duplicate in any position and in any letter case", [second, upper].every((l) => C.independentEvents(l) === I0 && l.by_reason.duplicate_receipt === 2 && l.balance.balanced), [second.by_reason, upper.by_reason]);
  check("…while a different receipt is a different episode", C.independentEvents(again("ep_zz3", [{ kind: "receipt", ref: "rcpt-other" }])) === I0 + 1);
  const twice = C.buildLedger(plan, [...fx.episodes, clone(ev)]);
  check("the same episode delivered twice is counted once", twice.balance.event === b.event && twice.by_reason.duplicate_id === 1 && twice.balance.balanced, twice.balance);
  const noDebt = [undefined, null, "", " ", "unknown"].map((debt_usd) => C.buildLedger(plan, [...own, { ...clone(base), id: "ep_zz4", shock_id: null, evidence: [{ kind: "receipt", ref: "rcpt-debt" }], debt_usd }]));
  check("an episode whose debt is missing or unreadable is excluded with its own reason, never counted as an outcome", noDebt.every((l) => l.by_reason.debt_missing === 1 && l.balance.balanced && C.independentEvents(l) === I0), noDebt.map((l) => l.by_reason));
  let err = ""; try { C.buildLedger(plan, [...fx.episodes, { ...clone(ev), debt_usd: Number(ev.debt_usd) + 1 }]); } catch (e) { err = e.message; }
  check("one id with two different contents is refused", /appears twice with different content/.test(err), err);
  const at = (event_time) => C.outcomeOf(plan, { ...ev, event_time });
  const end = new Date(Math.min(Date.parse(ev.opened_at) + plan.horizon_days * 86400000, Date.parse(plan.data_end))).toISOString();
  const step = (t, d) => new Date(Date.parse(t) + d).toISOString();
  check("an event counts from the moment of opening to the end of the horizon, both included, and not one millisecond outside", at(ev.opened_at) === "event" && at(end) === "event" &&
    at(step(ev.opened_at, -1)) === "unknown" && at(step(end, 1)) === "unknown" && at(undefined) === "unknown", [at(ev.opened_at), at(end)]);
  const undated = C.buildLedger(plan, [...fx.episodes, { ...clone(ev), id: "ep_zz4", opened_at: null, evidence: [{ kind: "receipt", ref: "rcpt-undated" }] }]);
  check("an episode with no opening date is excluded by name, not guessed", undated.by_reason.opening_date_missing === 1 && undated.balance.balanced, undated.by_reason);
}

// ── blind dual review ──
const S = C.freezeSample(L, plan);
check("the frozen sample is deterministic and sized by the plan", S.ids.length === plan.sampling_plan.size && JSON.stringify(C.freezeSample(L, plan)) === JSON.stringify(S));
{
  const pa = C.blindPacket(L, S, "reviewer_a"), text = JSON.stringify(pa);
  check("a reviewer packet carries no prediction, score, outcome, status or other reviewer", !/prediction|scored|outcome|status|reviewer_b|"label"/.test(text) && pa.items.length === S.ids.length, text.slice(0, 200));
  const pb = C.blindPacket(L, S, "reviewer_b");
  check("both reviewers see the same evidence for the same frozen sample", JSON.stringify(pa.items) === JSON.stringify(pb.items) && pa.sample_digest === S.digest);
}
const ALL = { ids: L.rows.filter((r) => r.eligible).map((r) => r.id).sort(), digest: "all" };
{
  const none = C.adjudicate(ALL, fx.reviewers.a, fx.reviewers.b, {});
  check("initial labels and disagreements are preserved: two disagreements, ep_11 and ep_16",
    none.status === "disagreements_open" && JSON.stringify(none.disagreements.map((d) => d.item)) === '["ep_11","ep_16"]'
    && none.initial.reviewer_b.ep_11.label === "event" && none.initial.reviewer_a.ep_11.label === "unknown");
  const done = C.adjudicate(ALL, fx.reviewers.a, fx.reviewers.b, fx.resolutions);
  check("resolutions close disagreements and are kept beside the initial labels",
    done.status === "adjudicated" && done.final.ep_11 === "unknown" && done.resolutions.ep_16.by === "adjudicator_c" && done.disagreements.length === 2);
  check("supporting references are preserved with each initial label", done.initial.reviewer_a.ep_01.refs.length === 1);
  const one = C.adjudicate(ALL, fx.reviewers.a, { ...fx.reviewers.b, qualified: false }, fx.resolutions);
  check("without two qualified reviewers adjudication is pending and nothing is final", one.status === "pending" && Object.keys(one.final).length === 0);
  const same = C.adjudicate(ALL, fx.reviewers.a, { ...fx.reviewers.a }, {});
  check("one reviewer labelling twice is not independent review", same.status === "pending");
}

// ── revisions and vintages ──
{
  const before = C.predictorManifest(plan, fx.episodes);
  const revised = C.reviseLabel(fx.episodes, fx.revision);
  const after = C.predictorManifest(plan, revised);
  const L2 = C.buildLedger(plan, revised);
  check("a label revised after the horizon leaves the predictor manifest hash unchanged", before.hash === after.hash);
  check("the same revision changes the adjudication vintage", C.adjudicationVintage(L) !== C.adjudicationVintage(L2));
  check("the revised episode keeps its prior record", revised.find((e) => e.id === "ep_11").revisions[0].from.adjudication === "candidate");
  check("after revision: 5 events, 3 independent units, ledger still balanced",
    L2.balance.event === 5 && C.independentEvents(L2) === 3 && L2.balance.balanced, L2.balance);
  const leak = clone(fx.episodes); leak[0].features.post_cutoff = { value: "1", known_at: "2026-06-10T00:00:00Z" };
  check("a feature first known after the cutoff is not a predictor", C.predictorManifest(plan, leak).hash === before.hash);
  const pre = clone(fx.episodes); pre[0].features.ltv.value = "0.61";
  check("a pre-cutoff feature change does change the manifest", C.predictorManifest(plan, pre).hash !== before.hash);
}

// ── report ──
const adj = C.adjudicate(ALL, fx.reviewers.a, fx.reviewers.b, fx.resolutions);
const R = C.cohortReport(plan, L, adj, { sealed: reg });
{
  const ids = new Set(L.rows.filter((r) => r.eligible).map((r) => r.id)), first = fx.episodes.filter((e) => ids.has(e.id)).map((e) => Date.parse(e.opened_at)).sort((a, b) => a - b)[0];
  check("the report states the horizon and data range its bounds cover: the first eligible opening to the data end", Date.parse(R.data_range.start) === first && Date.parse(R.data_range.end) === Date.parse(plan.data_end) &&
    first < Date.parse(plan.data_end) && R.horizon === `P${plan.horizon_days}D`, R.data_range);
}
check("below the support rule (2 < 5 independent events) calibration is blocked with descriptive bounds",
  R.calibration.decision === "blocked" && R.calibration.reason === "below_support_rule" && R.calibration.bounds.low === 4 / 13 && R.calibration.bounds.high === 9 / 13, R.calibration);
check("the report publishes dictionary, attrition, digest and outcome counts",
  Object.keys(R.label_dictionary).length === 5 && R.attrition.unscored === 1 && /^sha256:[0-9a-f]{64}$/.test(R.cohort_digest)
  && JSON.stringify(R.outcome_counts) === JSON.stringify({ event: 4, independent_events: 2, non_event: 4, unknown: 5 }));
check("synthetic, observed and unresolved evidence are counted separately",
  R.by_evidence_class.synthetic.eligible === 12 && R.by_evidence_class.unresolved.eligible === 1 && R.by_evidence_class.observed.eligible === 0);
check("a synthetic-only run does not complete the empirical benchmark", /^not_complete/.test(R.empirical_benchmark));
{
  const big = clone(plan); big.min_precision.min_independent_events = 2;
  const bigReg = C.preregister(big);
  const R2 = C.cohortReport(big, L, adj, { sealed: bigReg });
  check("meeting the support rule with complete adjudication opens calibration to review, not publication", R2.calibration.decision === "eligible_for_review" && R2.calibration.cell.status === "estimated");
  const R3 = C.cohortReport(big, L, C.adjudicate(ALL, fx.reviewers.a, fx.reviewers.b, {}), { sealed: bigReg });
  check("open disagreements block calibration even when the support rule is met", R3.calibration.decision === "blocked" && R3.calibration.reason === "adjudication_incomplete");
  const R4 = C.cohortReport(big, L, adj, { sealed: reg });
  check("a plan edited after sealing blocks calibration (#748 residual)", R4.calibration.decision === "blocked" && R4.calibration.reason === "plan_changed_after_registration" && R4.registration.plan_changed);
  const R5 = C.cohortReport(big, L, adj);
  check("an unsealed plan blocks calibration (#748 residual)", R5.calibration.reason === "not_preregistered");
  const earlyL = { ...L, rows: L.rows.map((r) => (r.eligible && r.adjudicated_at ? { ...r, adjudicated_at: "2026-01-01T00:00:00Z" } : r)) };
  const R6 = C.cohortReport(big, earlyL, adj, { sealed: bigReg });
  check("an outcome adjudicated before registration blocks calibration (#748 residual)", R6.calibration.reason === "adjudicated_before_registration" && R6.registration.adjudicated_before_registration.length > 0);

  // #899 review (DFS-20261218-S02): no rate before the calibration review is approved.
  check("eligible_for_review withholds the probability until the calibration review is approved",
    R2.calibration.cell.probability === null && R2.calibration.cell.probability_withheld === "pending_calibration_review" && !JSON.stringify(R2).includes('"probability":0.'), R2.calibration);
  check("…while keeping the counts the reviewer needs", R2.calibration.cell.counts.events === 2 && R2.calibration.cell.counts.subjects_at_risk === 8, R2.calibration.cell.counts);
  // Reviewer finals must reconcile with ledger outcomes.
  check("the fixture's adjudicated finals reconcile with the ledger", R2.adjudication.unreconciled.length === 0, R2.adjudication.unreconciled);
  const evId = L.rows.find((r) => r.eligible && r.outcome === "event").id;
  const flipped = { ...adj, final: { ...adj.final, [evId]: "non_event" } };
  const R7 = C.cohortReport(big, L, flipped, { sealed: bigReg });
  check("a reviewer final that differs from the ledger outcome blocks calibration (adjudication_not_reconciled)",
    R7.calibration.decision === "blocked" && R7.calibration.reason === "adjudication_not_reconciled" && R7.support.met === false, R7.calibration);
  check("…and names the row, the final label and the ledger outcome",
    R7.adjudication.unreconciled.length === 1 && R7.adjudication.unreconciled[0].id === evId && R7.adjudication.unreconciled[0].final === "non_event" && R7.adjudication.unreconciled[0].ledger === "event", R7.adjudication.unreconciled);
  const exId = L.rows.find((r) => !r.eligible).id;
  const R8 = C.cohortReport(big, L, { ...adj, final: { ...adj.final, [exId]: "event" } }, { sealed: bigReg });
  check("a final label on an excluded row is unreconciled too", R8.calibration.reason === "adjudication_not_reconciled" && R8.adjudication.unreconciled.some((u) => u.id === exId && u.ledger === "not_eligible"), R8.adjudication.unreconciled);
}
{
  // #899 review: observed + unresolved, with no synthetic rows, is mixed, not empirical.
  const asClass = (cls) => (e) => ({ ...e, evidence_class: cls(e) });
  const mixed = fx.episodes.map(asClass((e) => (e.evidence_class === "unresolved" ? "unresolved" : "observed")));
  const Lmx = C.buildLedger(plan, mixed);
  const Rmx = C.cohortReport(plan, Lmx, adj, { sealed: reg });
  check("observed plus unresolved rows (no synthetic) do not complete the empirical benchmark",
    Rmx.by_evidence_class.synthetic.eligible === 0 && Rmx.by_evidence_class.unresolved.eligible > 0 && /^not_complete/.test(Rmx.empirical_benchmark), Rmx.by_evidence_class);
  const pure = C.cohortReport(plan, C.buildLedger(plan, fx.episodes.map(asClass(() => "observed"))), adj, { sealed: reg });
  check("…while an observed-only cohort is labelled observed_evidence_only (mechanics only: these rows are synthetic relabelled)",
    pure.empirical_benchmark === "observed_evidence_only");
}
{
  const src = fx.episodes.find((e) => e.status === "repaid");
  const Lm = C.buildLedger(plan, [...fx.episodes, { ...src, id: "ep_zz_missing", status: undefined, evidence: [{ kind: "receipt", ref: "rcpt-missing-status" }] }]);
  const row = Lm.rows.find((r) => r.id === "ep_zz_missing");
  check("a missing status is retained as eligible with an unknown outcome (#748 residual)", row.eligible && row.status === "missing" && row.outcome === "unknown" && Lm.balance.balanced);
}

// ── replay ──
if (process.argv.includes("--write")) { fx.expected.cohort_digest = R.cohort_digest; fs.writeFileSync(FX, JSON.stringify(fx, null, 1) + "\n"); }
check("replay: rebuilding from the fixture reproduces the recorded cohort digest", R.cohort_digest === fx.expected.cohort_digest, R.cohort_digest);
{
  const doc = fs.readFileSync(DOC, "utf8");
  check("the contract doc quotes the current cohort digest", doc.includes(R.cohort_digest));
  check("the contract doc states the synthetic-only limit", /validates mechanics only/i.test(doc));
}

console.log(`\n${pass}/${pass + fail} outcome-cohort checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "outcome-cohort", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
