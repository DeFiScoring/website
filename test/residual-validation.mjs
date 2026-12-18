// Residual validation (#507, #748, #772, #801–#808, #821–#829): 20 properties
// probed against whichever tree holds each module, on synthetic data only.
//
// By default every module is looked up in this repository. Set
// VALIDATION_ROOTS to a colon-separated list of checkouts (for example the
// S14 risk branch and the #899 cohort branch) to probe modules that have not
// reached this tree yet. This repository is searched first, then the roots in
// order; each module is loaded from the first one that has it. A module that is in none of the roots prints NOT RUN, never PASS.
//
// Every check states the property the issue asks for, so a FAIL is a gap.
// The exact patches that close the gaps found on 2026-12-16 are in
// docs/validation/residual/patches/; conclusions, sample limits and evidence
// are in docs/validation/residual/2026-12-16.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const ROOTS = [REPO, ...(process.env.VALIDATION_ROOTS || "").split(":").filter(Boolean).map((r) => path.resolve(r)).filter((r) => r !== REPO)];

const results = [];
let task = "";
function check(name, cond, detail) {
  results.push({ task, name, state: cond ? "pass" : "fail" });
  console.log((cond ? "PASS  " : "FAIL  ") + `[${task}] ` + name + (cond ? "" : "  →  " + (JSON.stringify(detail) ?? "").slice(0, 300)));
}
function notRun(name, why) {
  results.push({ task, name, state: "not_run" });
  console.log(`NOT RUN  [${task}] ${name}  (${why})`);
}
function find(rel) {
  for (const r of ROOTS) if (fs.existsSync(path.join(r, rel))) return path.join(r, rel);
  return null;
}
async function load(rel) {
  const p = find(rel);
  return p ? { mod: await import(pathToFileURL(p).href), root: p.slice(0, -rel.length - 1) } : null;
}
async function group(label, rels, fn) {
  task = label;
  const mods = [];
  for (const rel of rels) {
    const m = await load(rel);
    if (!m) { notRun(label, `${rel} is not in ${ROOTS.map((r) => path.relative(REPO, r) || ".").join(", ")}`); return; }
    mods.push(m);
  }
  try { await fn(...mods); } catch (e) { check(`${label} ran without throwing`, false, String(e?.stack || e).slice(0, 300)); }
}
const throws = (f) => { try { f(); return false; } catch { return true; } };

// ── #507: loss events (tasks 1–2) ──────────────────────────────────────────
await group("T1 #507 event vs observation time", ["worker/lib/loss-events.js", "worker/lib/ids.js"], async ({ mod: LE }, { mod: ids }) => {
  let n = 0; const rnd = () => { const b = new Uint8Array(16); for (let i = 0; i < 16; i++) b[i] = (++n * 37) & 255; return b; };
  const P = ids.mintId("protocol", { random: rnd }), E = LE.mintEventId({ random: rnd });
  const ev = (o = {}) => ({
    event_id: E, revision: 1, taxonomy_version: LE.TAXONOMY_VERSION, event_kind: "contract_exploit", root_cause: "code_logic_error",
    state: "reported", first_seen_at: "2026-03-01T10:00:00Z", confirmed_at: "2026-03-01T14:00:00Z", resolved_at: "not_resolved",
    subjects: [{ subject_id: P, role: "origin" }], loss_channel: "funds_taken",
    loss_estimates: [{ state: "single_source", low: "1200000", high: "1200000", currency: "USD", method: "issuer_postmortem", source_confidence: "issuer_statement", source_ref: "fixture:postmortem-1" }],
    recovery: { state: "unknown" }, remediation_status: "in_progress",
    timeline: [{ at: "2026-02-28T22:00:00Z", description: "First drain transaction.", source_ref: "fixture:tx-trace-1" }],
    sources: [{ source_ref: "fixture:postmortem-1", role: "evidence" }],
    reviewer: "analyst:a", reviewed_at: "2026-03-05T00:00:00Z", review_by: "2026-09-05", recorded_at: "2026-03-05T00:00:00Z", ...o });
  check("a well-formed record validates", LE.validateEvent(ev()).ok, LE.validateEvent(ev()).problems);
  const t = typeof LE.timesOf === "function" ? LE.timesOf(ev()) : null;
  check("event time (earliest sourced timeline entry) is kept apart from first-seen and recorded times",
    t && t.event_time === "2026-02-28T22:00:00Z" && t.first_seen_at === "2026-03-01T10:00:00Z" && t.recorded_at === "2026-03-05T00:00:00Z", t);
  check("an event that began before it was first seen is allowed", LE.validateEvent(ev()).ok);
  for (const [f, v, code] of [["confirmed_at", "2026-04-01T00:00:00Z", "dated_after_recorded:confirmed_at"], ["resolved_at", "2026-04-01T00:00:00Z", "dated_after_recorded:resolved_at"], ["reviewed_at", "2026-04-01T00:00:00Z", "dated_after_recorded:reviewed_at"]])
    check(`a revision cannot state a ${f} later than its recorded_at`, LE.validateEvent(ev({ [f]: v })).problems.includes(code), LE.validateEvent(ev({ [f]: v })).problems);
  check("a revision cannot carry a timeline entry later than its recorded_at",
    LE.validateEvent(ev({ timeline: [{ at: "2026-04-01T00:00:00Z", description: "x", source_ref: "fixture:tx-trace-1" }] })).problems.includes("dated_after_recorded:timeline"));
});

await group("T2 #507 versioned, attributable taxonomy", ["worker/lib/loss-events.js"], async ({ mod: LE }) => {
  check("the taxonomy has a version and every changelog entry names who, why and where reviewed",
    LE.TAXONOMY_VERSION && typeof LE.taxonomyChangelogProblems === "function" && LE.taxonomyChangelogProblems().length === 0, LE.taxonomyChangelogProblems?.());
  const log = LE.TAXONOMY_CHANGELOG;
  check("an unattributed change is a problem", LE.taxonomyChangelogProblems([{ ...log[0], changed_by: "" }]).some((p) => p.startsWith("unattributed:")));
  check("a kind added outside the changelog is a problem", LE.taxonomyChangelogProblems(log, { kinds: { ...LE.EVENT_KINDS, new_kind: "x" } }).includes("kind_not_in_changelog:new_kind"));
  check("a non-empty but invalid changelog date is a problem",
    ["not-a-date", "2026-13-01", "2026-02-30T00:00Z", "14/12/2026", "2026-04-31"].every((date) => LE.taxonomyChangelogProblems([{ ...log[0], date }]).includes("invalid_date:1")));
  check("a valid changelog date is not flagged; an empty one is reported once, as unattributed",
    !LE.taxonomyChangelogProblems().some((p) => p.startsWith("invalid_date")) && LE.taxonomyChangelogProblems([{ ...log[0], date: "" }]).filter((p) => p.endsWith(":date") || p.startsWith("invalid_date")).length === 1);
  check("a removal is not additive", LE.taxonomyChangelogProblems([...log, { version: "2", date: "2027-01-01", changed_by: "a", reason: "r", review_ref: "#1", removed_kinds: ["contract_exploit"] }]).some((p) => p.startsWith("not_additive:2")));
  const r1 = { event_id: "ev_1", revision: 1, event_kind: "contract_exploit", root_cause: "code_logic_error", taxonomy_version: "1", recorded_at: "2026-03-05T00:00:00Z" };
  check("a reclassification without a change_reason is a problem", LE.revisionProblems([r1, { ...r1, revision: 2, root_cause: "oracle_manipulation", recorded_at: "2026-03-06T00:00:00Z" }]).some((p) => p.includes("reclassified_without_reason")));
  check("a reclassification with a change_reason is attributable", LE.revisionProblems([r1, { ...r1, revision: 2, root_cause: "oracle_manipulation", change_reason: "post-mortem v2", recorded_at: "2026-03-06T00:00:00Z" }]).length === 0);
  check("revisions recorded out of order are a problem", LE.revisionProblems([r1, { ...r1, revision: 2, recorded_at: "2026-03-01T00:00:00Z" }]).some((p) => p.includes("recorded_out_of_order")));
});

// ── #748: outcome cohort (tasks 3–5) ───────────────────────────────────────
const COHORT = "scripts/validation/outcome-cohort.mjs";
const cohortFx = () => JSON.parse(fs.readFileSync(find("validation/fixtures/outcome-cohort/cases.json"), "utf8"));
await group("T3 #748 cohort rules before outcomes", [COHORT], async ({ mod: C }) => {
  const fx = cohortFx();
  const sealed = C.preregister(fx.plan, { predictions_first_seen_at: fx.predictions_first_seen_at });
  check("the plan is sealed before predictions are seen", sealed.ok && C.preregister(fx.plan, { predictions_first_seen_at: "2026-04-30T00:00:00Z" }).problems.includes("registered_after_inspecting_predictions"));
  const big = JSON.parse(JSON.stringify(fx.plan)); big.eligibility = { ...big.eligibility, min_debt_usd: 5000 };
  const L = C.buildLedger(big, fx.episodes);
  const r = C.cohortReport(big, L, { status: "adjudicated", agreement_rate: 1, open: [] }, { sealed });
  check("a plan edited after sealing blocks the report", r.calibration?.decision === "blocked" && r.calibration?.reason === "plan_changed_after_registration", r.calibration);
  const early = { ...L, rows: L.rows.map((x) => (x.eligible && x.adjudicated_at ? { ...x, adjudicated_at: "2026-01-01T00:00:00Z" } : x)) };
  const r2 = C.cohortReport(fx.plan, early, { status: "adjudicated", agreement_rate: 1, open: [] }, { sealed });
  check("an outcome adjudicated before registration blocks the report", r2.calibration?.reason === "adjudicated_before_registration", r2.calibration);
});
await group("T4 #748 missing, closed and censored retained", [COHORT], async ({ mod: C }) => {
  const fx = cohortFx();
  const src = fx.episodes.find((e) => e.status === "repaid");
  const extra = ["closed", "censored", undefined].map((st, i) => ({ ...src, id: `ep_zz_${i}`, status: st, evidence: [{ kind: "receipt", ref: `rcpt-zz-${i}` }] }));
  const L = C.buildLedger(fx.plan, [...fx.episodes, ...extra]);
  const row = (i) => L.rows.find((r) => r.id === `ep_zz_${i}`);
  check("a closed position stays in the eligible population", row(0)?.eligible === true, row(0));
  check("a censored position stays in the eligible population", row(1)?.eligible === true && row(1).outcome === "unknown", row(1));
  check("a position with a missing status stays eligible with an unknown outcome", row(2)?.eligible === true && row(2).outcome === "unknown", row(2));
  check("the ledger balances: input = excluded + eligible", L.balance.balanced, L.balance);
});
await group("T5 #748 censored never a success", [COHORT], async ({ mod: C }) => {
  const fx = cohortFx(), plan = fx.plan, bad = [];
  for (const st of C.STATUSES) for (const opened of ["2026-05-01T00:00:00Z", "2026-05-30T00:00:00Z"]) {
    const e = { id: "x", deployment: plan.deployment, opened_at: opened, debt_usd: "5000", status: st, evidence_class: "synthetic", evidence: [{ kind: "receipt", ref: "r" }], adjudication: "confirmed", event_time: "2026-05-15T00:00:00Z" };
    const past = Date.parse(opened) + plan.horizon_days * 864e5 > Date.parse(plan.data_end);
    if ((["censored", "delisted", "unresolved"].includes(st) || past) && C.outcomeOf(plan, e) === "non_event") bad.push([st, opened]);
  }
  check("no censored, delisted, unresolved or horizon-past case becomes a non-event", bad.length === 0, bad);
  const b = C.descriptiveBounds(C.buildLedger(plan, fx.episodes).balance);
  check("unknown outcomes widen the bounds instead of counting as non-events", b.high > b.low, b);
});

// ── #772: rare-event validation (tasks 6–10) ───────────────────────────────
const RARE = "scripts/validation/rare-event.mjs";
await group("T6 #772 cohort frozen before challengers", [RARE], async ({ mod: RE }) => {
  // The calibration rule became mandatory after this probe was written. Without
  // it every preRegister call threw, so the first check passed for the wrong
  // reason and the next three failed (DFS-20261218-S02). The rule is supplied,
  // and the refusal is pinned to the cohort message.
  const args = { endpoint: "loss_30d", baseline: "b0", challengers: ["c1"], eligibility_version: "e1", horizon_days: 30, decision_costs: { miss: 10, false_alarm: 1 }, registered_at: "2026-05-01T00:00:00Z", calibration_rule: { method: "equal_width_bins", bins: 5 } };
  const why = (f) => { try { f(); return ""; } catch (e) { return String(e?.message ?? e); } };
  check("a registration without a frozen cohort is refused, for that reason", /cohort_ids/.test(why(() => RE.preRegister(args))), why(() => RE.preRegister(args)));
  let reg = null; try { reg = RE.preRegister({ ...args, cohort_ids: ["o1", "o2", "o3"] }); } catch { /* reported below */ }
  check("the registration carries the cohort digest", !!reg?.cohort_digest, reg && Object.keys(reg));
  check("results from a trimmed cohort are refused", !!reg && throws(() => RE.decisionRecord({ registration: reg, results: {}, replay_hash: "h", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o1", "o2"] })));
  check("results from the frozen cohort are recorded", !!reg && !throws(() => RE.decisionRecord({ registration: reg, results: {}, replay_hash: "h", decision: "collect_more_evidence", rationale: "Paired scores on the cohort.", cohort_ids: ["o3", "o2", "o1"] })));
});
await group("T7 #772 survivorship", [RARE], async ({ mod: RE }) => {
  check("a subject in the decision-time universe but not evaluated is flagged",
    RE.leakageChecks({ folds: [], holdout: "h", universe_by_fold: { f1: ["s1", "s2_delisted"] }, evaluated_by_fold: { f1: ["s1"] } }).problems.some((p) => p.kind === "disappearing_asset" && p.subject === "s2_delisted"));
  const none = RE.leakageChecks({ folds: [], holdout: "h" });
  check("without the decision-time universe the check reports itself unchecked, not passed", !none.ok && none.problems.some((p) => p.kind === "survivorship_unchecked"), none);
});
await group("T8 #772 no post-event features", [RARE], async ({ mod: RE }) => {
  const folds = [{ id: "f1", cutoff: "2026-06-01T00:00:00Z", train: [{ id: "a", group: "g1", predicted_at: "2026-05-01T00:00:00Z", features: [{ name: "post_mortem_flag", known_at: "2026-05-20T00:00:00Z" }, { name: "health", known_at: "2026-05-01T00:00:00Z" }] }], test: [] }];
  const r = RE.leakageChecks({ folds, holdout: "h", universe_by_fold: {} });
  check("a feature known after the prediction time is flagged", r.problems.some((p) => p.kind === "feature_after_prediction" && p.feature === "post_mortem_flag"), r);
  check("a feature known at the prediction time is not flagged", !r.problems.some((p) => p.feature === "health"));
});
const budgetRows = [
  { id: "e1", p: 0.9, y: 1, event_at: "2026-05-10T00:00:00Z", scored_at: "2026-05-01T00:00:00Z" },
  { id: "e2", p: 0.8, y: 1, event_at: "2026-05-10T00:00:00Z", scored_at: "2026-05-12T00:00:00Z" },
  { id: "e3", p: null, y: 1, abstain: true, event_at: "2026-05-10T00:00:00Z", scored_at: "2026-05-01T00:00:00Z" },
  { id: "n1", p: 0.7, y: 0, scored_at: "2026-05-01T00:00:00Z" }, { id: "n2", p: 0.1, y: 0, scored_at: "2026-05-01T00:00:00Z" },
];
await group("T9 #772 false-alarm and miss denominators", [RARE], async ({ mod: RE }) => {
  const m = RE.budgetMetrics(budgetRows, { budget: 3 });
  check("an abstained event counts as a miss", m.misses === 2 && m.abstained_events === 1, m);
  check("the miss rate is over all events and the false-alarm rate over alerts", m.denominators?.events === 3 && m.miss_rate === 2 / 3 && m.denominators?.alerts === 3 && m.false_alarm_rate === 1 / 3, m);
});
await group("T10 #772 lead time from information available then", [RARE], async ({ mod: RE }) => {
  const m = RE.budgetMetrics(budgetRows, { budget: 3 });
  check("a score made after its event is not a warning", m.post_event_scores === 1 && m.lead_time_days.every((d) => d > 0), m);
  check("lead time is counted only for in-time warnings", m.lead_time_days.length === 1 && m.lead_time_days[0] === 9, m.lead_time_days);
});

// ── #801–#808 (tasks 11–18) ────────────────────────────────────────────────
await group("T11 #801 intent vs completed behaviour", ["scripts/validation/wtp-study.mjs"], async ({ mod: W }) => {
  const c = W.capabilityComparison([{ capability: "pro_report", needed: true, stage_reached: "payment" }, { capability: "pro_report", needed: true, stage_reached: "payment", behaviour_evidence: { payment: { ref: "inv-synthetic-1", at: "2026-11-20" } } }])[0];
  check("a claimed payment without a dated record is not counted as payment", c.stages.payment === 1 && c.completed_behaviour?.payment === 1 && c.unevidenced_claims === 1, c);
  check("intent and completed behaviour are reported separately", c.intent && c.completed_behaviour && !("payment" in c.intent), c);
  const d = W.decide({ status: { status: "authorized" }, gateResult: { result: "pass" }, comparison: W.capabilityComparison([{ capability: "pro_report", needed: true, stage_reached: "accepted_scope" }]) });
  check("a proceed decision on intent alone says no payment was completed", d.basis === "stated_intent_only" && /no completed payment/.test(d.note ?? ""), d);
});
await group("T12 #802 no client holdings in usage events", ["worker/lib/risk/review-telemetry.js"], async ({ mod: T }) => {
  const base = { event_id: "ev_0001", type: "disposition", workspace: "ws_abcd", review: "rv_abcd", decision: "dc_abcd", manifest: "mf_abcd", manifest_permitted: true, manifest_items: 3, scope_hash: "sha256:" + "a".repeat(64), at: "2026-12-01T00:00:00Z", disposition: "no_change", tenant: "tn_abcd" };
  check("a minimal event is accepted", T.validateEvent(base).ok, T.validateEvent(base));
  const refused = { "holding text in scope_hash": { scope_hash: "1500000 USDC @ aave" }, "a balance in manifest_items": { manifest_items: 1500000.37 }, "an ENS name": { scope_hash: "vitalik.eth" },
    "a Bitcoin address": { scope_hash: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" }, "a base58 address": { scope_hash: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" }, "text in at": { at: "holdings: 3 ETH" }, "an EVM address": { review: "0x" + "a".repeat(40) } };
  for (const [what, o] of Object.entries(refused)) check(`${what} is refused`, T.validateEvent({ ...base, ...o }).ok === false);
  const p = T.project([{ ...base, secret_balance: "1500000", owner_name: "Alice" }]);
  check("the projection never folds an event outside the contract", p.completed.length === 0 && !JSON.stringify(p).includes("1500000"), p);
});
await group("T13 #803 two consumers reconstruct the same review", ["test/consumers/reader-json.mjs", "test/consumers/reader-csv.mjs"], async ({ mod: A, root }, { mod: B }) => {
  const dir = path.join(root, "validation/reconstruction");
  const a = A.readEnvelope(path.join(dir, "envelope.json")), b = B.readCsv(path.join(dir, "records.csv"));
  const lines = fs.readFileSync(path.join(dir, "notifications.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const key = JSON.parse(fs.readFileSync(path.join(dir, "answer-key.json"), "utf8"));
  const perm = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perm([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "residual-")), f = path.join(tmp, "n.jsonl");
  let orders = 0, disagree = 0, wrong = 0;
  for (const order of perm(lines)) {
    orders++;
    fs.writeFileSync(f, order.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const ca = A.applyNotifications(a.records, order).current, cb = B.replayNotifications(b, f).current;
    if (JSON.stringify(ca) !== JSON.stringify(cb)) disagree++;
    if (ca.r2 !== key.current_revision.r2 || cb.r2 !== key.current_revision.r2) wrong++;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  check(`the two consumers agree in every delivery order (${orders})`, disagree === 0, { disagree });
  check(`both reach the answer key in every delivery order (${orders})`, wrong === 0, { wrong });
  check("both keep exact decimal strings and a withheld amount as null", a.records[0].amount === b[0].amount && a.records[3].amount === null && b[3].amount === null);
});
await group("T14 #804 blinding and disagreement handling", ["worker/lib/risk/explanation-eval.js"], async ({ mod: E }) => {
  check("a rater packet exists that hides the arm", typeof E.raterPacket === "function");
  if (typeof E.raterPacket === "function") {
    const pk = E.raterPacket({ template: [{ case: "K1", claims: [{ id: "a", text: "x", cites: ["p1"] }] }], model: [{ case: "K1", claims: [{ id: "a", text: "y", cites: ["p1"], provider: "p", cost: 3 }] }] }, { seed: "s1" });
    check("the packet carries no arm, provider or cost", !/template|model|provider|cost/.test(JSON.stringify(pk.items)));
  }
  const one = E.adjudicate([{ claim: "c1", rater: "R1", label: "supported" }, { claim: "c1", rater: "R1", label: "supported" }], []);
  check("one rater twice is not two raters", one.pending === 1, one);
  const single = E.adjudicate([{ claim: "c2", rater: "R1", label: "supported" }], []);
  check("a claim rated once waits for a second rating", single.pending === 1, single);
  check("a rating that reveals the arm is refused", E.adjudicate([{ claim: "c1", rater: "R1", label: "a", arm: "model" }, { claim: "c1", rater: "R2", label: "a" }], []).pending === 1);
  check("a rater cannot adjudicate their own disagreement", E.adjudicate([{ claim: "c1", rater: "R1", label: "a" }, { claim: "c1", rater: "R2", label: "b" }], [{ claim: "c1", adjudicator: "R1", label: "a" }]).pending === 1);
});
await group("T15 #805 comprehension and handoff outcomes", ["scripts/validation/mobile-study.mjs"], async ({ mod: M }) => {
  const g = M.comprehensionGate([{ participant: "p1", org: "o1", outcome: "correct", time_s: 40 }]);
  check("comprehension records correct-unaided counts, critical errors and missing observations", "correct_unaided" in g && "critical_errors" in g && g.missing > 0, g);
  const items = Object.fromEntries(M.HANDOFF_ITEMS.map((i) => [i, "correct"]));
  const pairs = [1, 2, 3, 4].map((i) => ({ pair: "H" + i, analyst: `P${i}a`, reviewer: `P${i}r`, items }));
  check("four distinct pairs reconstructing every item pass", M.handoffGate(pairs).result === "pass");
  check("analyst and reviewer must be two people", M.handoffGate(pairs.map((p, i) => (i ? p : { ...p, reviewer: p.analyst }))).result !== "pass");
  check("a repeated pair id counts once", M.handoffGate([...pairs.slice(0, 3), pairs[0]]).result !== "pass");
  check("identifying handoff records are rejected", M.handoffGate([...pairs.slice(0, 3), { ...pairs[3], note: "email: x@y.z" }]).result === "rejected");
  const h = M.handoffGate(pairs.map((p, i) => (i ? p : { ...p, items: { ...items, change: "incorrect", evidence: undefined } })));
  check("an incorrect item is recorded apart from an unattempted one", h.rows?.[0]?.incorrect?.[0] === "change" && h.rows?.[0]?.not_attempted?.[0] === "evidence", h.rows?.[0]);
});
await group("T16 #806 deterministic fallback and human review", ["worker/lib/risk/research-assistant.js"], async ({ mod: A }) => {
  const kase = { id: "K1", kind: "explain", question: "q", evidence: { passages: { p1: { quantity: { value: "1", unit: "x" }, text: "Value 1 x" } }, restrictions: [] }, expect: "answer", required_facts: [{ id: "f1", passage: "p1" }] };
  const ctx = { tenant: { id: "t1" }, consent: { state: "granted" }, ai_enabled: true, kase, revisions: { model: "m1", evidence: "ev1" } };
  const t1 = await A.assist({ ...ctx, provider: async () => { throw new Error("down"); } });
  const t2 = await A.assist({ ...ctx, provider: async () => { throw new Error("down"); } });
  check("the fallback is the approved template and is deterministic", t1.source === "approved_template" && JSON.stringify(t1.draft) === JSON.stringify(t2.draft));
  const hung = await Promise.race([A.assist({ ...ctx, provider: () => new Promise(() => {}), timeout_ms: 50 }), new Promise((r) => setTimeout(() => r("still_pending"), 1500))]);
  check("a provider that never answers falls back within the timeout", hung !== "still_pending" && hung.fallback_reason === "provider_timeout", hung === "still_pending" ? hung : hung.fallback_reason);
  for (const r of ["assistant", "bot:reviewer", "Claude", "gpt-4o", "workers-ai", "  ", "system"]) check(`"${r}" cannot approve`, A.approve(t1, r).status !== "approved");
  check("a named human reviewer can approve", A.approve(t1, "reviewer:R1").status === "approved");
  check("an unapproved draft never reaches the report narrative", A.reportSection(kase, t1).narrative === null);
});
await group("T17 #807 same version across file, API and MCP after recovery", ["worker/lib/risk/surface-parity.js"], async ({ mod: S }) => {
  const st = S.createStore();
  S.publish(st, { subject: "w1", scenario: "base", as_of: "2026-12-01T00:00Z", branch: "b1", values: { health: { value: 1.42 }, note: { value: "a;missing=x" }, debt: { missing: "debt_unread" } } });
  const snap = S.snapshot(st);
  S.replaceBranch(st, { dropped: "b1", at: "2026-12-03T00:00Z", recompute: () => ({ branch: "b2", values: { health: { value: 1.4 }, note: { value: "a;missing=x" }, debt: { missing: "debt_unread" } } }) });
  const render = (s) => S.SURFACES.map((x) => S.render(s, x, { client: "c1", subject: "w1", scenario: "base" }));
  const expected = typeof S.expectedVersion === "function" ? S.expectedVersion(st, "w1", "base") : "w1:base:2";
  check("live surfaces agree on every value and missing reason, numbers and delimiters included", S.compare(render(st)).discrepancy_count === 0, S.compare(render(st)).mismatches);
  const restored = S.restore(snap, []);
  const cmp = S.compare(render(restored), { expected_version: expected });
  check("after a restore that lost a correction, the comparison against the expected version fails", cmp.mismatches.some((x) => x.field === "expected_version"), cmp);
  S.revoke(st, "c2", "2026-12-04T00:00Z");
  const r2 = S.restore(snap, [...st.revoked]);
  check("a revoked client stays denied on every surface after restore", S.SURFACES.every((x) => S.render(r2, x, { client: "c2", subject: "w1", scenario: "base" }).denied));
  check("an unavailable surface is a mismatch, not a crash", !throws(() => S.compare([{ surface: "pro_file", unavailable: true }, ...render(st).slice(1)])));
});
await group("T18 #808 optional annex, base claims unchanged", ["worker/lib/risk/diligence-annex.js"], async ({ mod: D }) => {
  const base = { source: "s", observed_at: "2026-11-20", effective_at: "2026-11-01", restriction: "none", reviewer: "rev:R1", verification: "verified", recheck_at: "2027-02-01" };
  const annex = D.buildAnnex({ subjects: [{ id: "USDX", kind: "stablecoin" }], facts: [{ ...base, subject: "USDX", attribute: "issuer", value: "X" }], inventory: [], as_of: "2026-12-15", revision: 1 });
  const core = { id: "r1", as_of: "2026-12-15", subjects: ["USDX"], claims: [{ id: "c1", text: "Health 1.42" }] };
  const before = JSON.stringify(core);
  const strip = ({ appendix, annex_status, annex_reason, ...r }) => JSON.stringify(r);
  const w = D.buildReport(core, { annex, entitled: true }), wo = D.buildReport(core);
  check("the report builds without the annex", wo.appendix === null);
  check("appending the annex changes no base field or claim", JSON.stringify(core) === before && strip(w) === strip(wo) && w.appendix !== null);
  check("an annex cannot overwrite a core field", D.buildReport({ ...core, appendix: "core-owned" }, { annex, entitled: true }).appendix === "core-owned");
  check("an annex dated after the report cutoff is not appended", D.buildReport({ ...core, as_of: "2026-12-10" }, { annex, entitled: true }).appendix === null);
  check("an annex outside the report scope is not appended", D.buildReport({ ...core, subjects: ["OTHER"] }, { annex, entitled: true }).appendix === null);
});

// ── #824 (task 19) ─────────────────────────────────────────────────────────
await group("T19 #824 cutoff and sensitivity ranges", ["scripts/validation/rating-stability.mjs"], async ({ mod: X }) => {
  const t = { id: "t1", kind: "hard_contractual", family: "f", field: "x", value: "10", epsilon: "1", range: { low: "0", high: "20", step: "5" } };
  const args = { families: { f: { tolerance: 5 } }, baseline_model: "m/1", thresholds: [t], discontinuities: [{ threshold: "t1", rationale: "contractual limit" }], registered_at: "2026-12-01T00:00:00Z", data_cutoff: "2026-11-30T00:00:00Z" };
  check("a registration without a data cutoff is refused", throws(() => X.registerStudy({ ...args, data_cutoff: undefined })));
  check("a registration without a sensitivity range is refused", throws(() => X.registerStudy({ ...args, thresholds: [{ ...t, range: undefined }] })));
  check("a zero epsilon is refused", throws(() => X.registerStudy({ ...args, thresholds: [{ ...t, epsilon: "0" }] })));
  let reg = null; try { reg = X.registerStudy(args); } catch { /* reported below */ }
  check("a registration stating both is accepted and records the cutoff", reg?.data_cutoff === "2026-11-30T00:00:00Z");
  if (reg) {
    const s = X.thresholdSweep((i) => ({ score: Number(i.x) > 10 ? 40 : 80, review_action: Number(i.x) > 10 ? "review" : "none", abstain: false }), { x: "5" }, reg)[0];
    check("the sweep reports its cutoff and the score range across the stated range", s.data_cutoff === "2026-11-30T00:00:00Z" && s.sensitivity?.points === 5 && s.sensitivity.score_min === 40 && s.sensitivity.score_max === 80, s.sensitivity);
  }
});

// ── task 20: conclusions ───────────────────────────────────────────────────
task = "T20 conclusions";
{
  const p = path.join(REPO, "docs/validation/residual/2026-12-16.md");
  const doc = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  check("the conclusions document exists", !!doc);
  for (let i = 1; i <= 19; i++) check(`task ${i} has a conclusion row`, new RegExp(`^\\| ${i} \\|`, "m").test(doc));
  for (const h of ["Sample limits", "Uncertainties", "Evidence"]) check(`the document has a ${h} section`, new RegExp(`^## ${h}`, "m").test(doc));
  const patches = path.join(REPO, "docs/validation/residual/patches");
  for (const m of doc.matchAll(/\(patches\/([^)]+\.patch)\)/g)) check(`linked patch ${m[1]} exists`, fs.existsSync(path.join(patches, m[1])));
}

const by = (s) => results.filter((r) => r.state === s).length;
console.log(`\n${by("pass")}/${by("pass") + by("fail")} passed, ${by("not_run")} not run`);
console.log("suite-result " + JSON.stringify({ suite: "residual-validation", passed: by("pass"), failed: by("fail"), not_run: by("not_run") }));
process.exit(by("fail") ? 1 : 0);
