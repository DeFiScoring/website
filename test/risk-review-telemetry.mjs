// Validation S2 (#802): completed-review measurement without client holdings. Synthetic events.
import { validateEvent, project, startedReviews, workspaceWeeks, applyRetention, weekOf, seedExperiments, updateExperiment, readinessTrace } from "../worker/lib/risk/review-telemetry.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail).slice(0, 300)));
}
const T = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
const base = { tenant: "ten_AAAA", workspace: "ws_AAAA1", review: "rv_0001" };
const disp = (id, decision, at, extra = {}) => ({ ...base, event_id: id, type: "disposition", decision, at, scope_hash: "sh_0001", manifest: "mf_0001", manifest_permitted: true, manifest_items: 3, disposition: "action_taken", ...extra });
const events = [
  { ...base, event_id: "e1", type: "scope_selected", at: T(7, 9) },
  { ...base, event_id: "e2", type: "change_observed", at: T(7, 10) },
  { ...base, event_id: "e3", type: "evidence_attached", at: T(7, 11) },
  disp("e4", "dc_0001", T(7, 12)),
  disp("e4", "dc_0001", T(7, 12)), // duplicate delivery
  { ...base, event_id: "e5", type: "export", at: T(7, 13), manifest: "mf_0001" },
  { ...base, event_id: "e5b", type: "export", at: T(7, 13, 30), manifest: "mf_0001" }, // report retry
  { ...base, event_id: "e6", type: "retrieval_verified", at: T(8, 9), manifest: "mf_0001" },
  { ...base, event_id: "e7", type: "acknowledged", at: T(8, 10) },
  { ...base, event_id: "e8", type: "dashboard_visit", at: T(8, 11) },
  disp("e9", "dc_0002", T(8, 12), { manifest: "mf_0002", manifest_items: 0 }), // blank export
  { ...base, event_id: "e10", type: "correction", decision: "dc_0003", revises: "dc_0001", at: T(9, 9) },
  disp("e11", "dc_0004", T(9, 12), { manifest: "mf_0004" }),
  { ...base, event_id: "e12", type: "withdrawn", decision: "dc_0004", at: T(10, 9) },
  { tenant: "ten_BBBB", workspace: "ws_BBBB1", review: "rv_0009", event_id: "b1", type: "disposition", decision: "dc_0009", at: T(7, 12), scope_hash: "sh_0009", manifest: "mf_0009", manifest_permitted: true, manifest_items: 2, disposition: "no_change" },
];
{
  check("every synthetic event passes the privacy-minimised contract", events.every((e) => validateEvent(e).ok), events.map(validateEvent).filter((x) => !x.ok));
  check("an address, balance field or free-text note is refused",
    validateEvent({ ...base, event_id: "x", type: "export", at: T(1), wallet: "0x" + "a".repeat(40) }).error === "field_not_allowed"
    && validateEvent({ ...base, event_id: "x", type: "export", at: T(1), review: "0x" + "a".repeat(40) }).ok === false
    && validateEvent({ ...base, event_id: "x", type: "disposition", at: T(1), disposition: "Client Alice holds 40 ETH" }).error === "free_text_disposition");
  const bad = (o) => validateEvent({ ...base, event_id: "x1", type: "disposition", decision: "dc_0001", at: T(1), manifest: "mf_0001", manifest_permitted: true, manifest_items: 3, disposition: "no_change", scope_hash: "sh_0001", ...o });
  check("holdings cannot ride in scope_hash, manifest_items or at (#802 residual)",
    bad({ scope_hash: "1500000 USDC @ aave" }).ok === false && bad({ manifest_items: 1500000.37 }).ok === false && bad({ at: "holdings: 3 ETH" }).ok === false && bad({}).ok === true);
  check("ENS, Bitcoin and base58 addresses are refused (#802 residual)",
    ["vitalik.eth", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"].every((a) => bad({ scope_hash: a }).ok === false));
  const leaky = project([...events, { ...events[3], event_id: "e99", decision: "dc_0099", secret_balance: "1500000" }], { tenant: "ten_AAAA" });
  check("the projection folds only contract-valid events (#802 residual)", leaky.rejected_events === 1 && !leaky.decisions.some((d) => d.decision === "dc_0099") && !JSON.stringify(leaky).includes("1500000"));
  const p = project(events, { tenant: "ten_AAAA" });
  check("one valid scoped disposition with a retrievable manifest counts once (duplicates, retries, acks, visits ignored)", p.completed.length === 1 && p.completed[0].decision === "dc_0001");
  check("a blank export never counts", p.invalid.some((d) => d.decision === "dc_0002"));
  check("a correction links revisions and keeps the original decision id", p.completed[0].revisions[0].decision === "dc_0003" && !p.decisions.some((d) => d.decision === "dc_0003"));
  check("a withdrawn decision stays historical and does not count", p.withdrawn[0].decision === "dc_0004" && !p.completed.some((d) => d.decision === "dc_0004"));
  check("completed and retrievable are measured separately", p.retrievable.length === 1);
  const shuffled = [...events].reverse();
  check("out-of-order replay rebuilds identical counts", JSON.stringify(project(shuffled, { tenant: "ten_AAAA" })) === JSON.stringify(p));
  check("the second tenant is isolated", project(events, { tenant: "ten_BBBB" }).completed.length === 1 && !p.decisions.some((d) => d.workspace === "ws_BBBB1"));
  check("a review observation requires a tenant, workspace, review and a decision for dispositions", ["tenant","workspace","review","decision"].every((field) => !validateEvent({ ...events[3], [field]: undefined }).ok));
  const receipt = events.find((e) => e.type === "retrieval_verified");
  check("a receipt must identify the same review and manifest and be dated after the disposition",
    project([events[3], { ...receipt, review: "rv_0002" }], { tenant: "ten_AAAA" }).retrievable.length === 0
    && project([events[3], { ...receipt, at: T(6) }], { tenant: "ten_AAAA" }).retrievable.length === 0
    && project([events[3], receipt], { tenant: "ten_AAAA" }).retrievable.length === 1);
  const ww = workspaceWeeks(p, [{ workspace: "ws_AAAA1", week: weekOf(T(7)), observed: true }, { workspace: "ws_AAAA1", week: weekOf(T(14)), observed: true }, { workspace: "ws_AAAA1", week: weekOf(T(21)), observed: false }]);
  check("workspace-weeks: completed, none and unobserved states; no division by zero", ww[0].completed === 1 && ww[0].retrievable_rate === 1 && ww[1].state === "none" && ww[1].retrievable_rate === null && ww[2].state === "unobserved");
  const kept = applyRetention(events, { now: T(12), days: 4, deleted_workspaces: [] });
  check("retention expiry drops old events", kept.every((e) => Date.parse(e.at) >= Date.parse(T(8))));
  check("deleting a pseudonymous workspace removes its events", applyRetention(events, { now: T(12), days: 30, deleted_workspaces: ["ws_AAAA1"] }).every((e) => e.workspace !== "ws_AAAA1"));
}
{
  const reg = seedExperiments();
  check("experiment register EXP01–EXP24 seeded with no assumed passes", reg.length === 24 && reg.every((x) => x.execution === "not_started" && x.outcome === null));
  check("completion without outcome and evidence is rejected", updateExperiment(reg[0], { execution: "completed" }).error === "completion_requires_outcome_and_evidence");
  check("a blocked experiment needs an owner and a next decision", updateExperiment(reg[1], { execution: "blocked" }).error === "blocked_requires_owner_and_next_decision");
  check("execution status is distinct from success", updateExperiment(reg[2], { execution: "completed", outcome: "no effect", evidence_ref: "ev_opaque", date: "2026-12-14", decision: "iterate" }).experiment.outcome === "no effect");
  check("all 24 planned experiments have a proposed role and prerequisite, not a result", reg.every((e) => e.proposed_owner && e.prerequisite && e.next_decision && e.evidence_ref === null && e.date === null));
  check("completion with an outcome but without a dated decision is rejected", updateExperiment(reg[2], { execution: "completed", outcome: "not met", evidence_ref: "ev_opaque" }).ok === false);
  check("a blocked experiment requires explicit accountability and next decision", updateExperiment(reg[2], { execution: "blocked", proposed_owner: "Product researcher", next_decision: "Confirm consent" }).ok === true);
  const tr = readinessTrace([{ step: "scope", proof: "integration_test" }, { step: "export", proof: "contract" }, { step: "retrieval", proof: "demo" }]);
  check("readiness: a demo alone cannot establish readiness", tr[0].ready && !tr[1].ready && !tr[2].ready);
}
{ // Started and not completed (#802, criterion 4).
  const at = T(7), W = weekOf(at), ws = "ws_AAAA1";
  const ev = (n, type, review, extra = {}) => ({ tenant: "ten_AAAA", workspace: ws, review, event_id: "u" + n, type, at, ...extra });
  const good = { decision: "dc_0001", scope_hash: "sh_0001", manifest: "mf_0001", manifest_permitted: true, manifest_items: 2, disposition: "no_change" };
  const list = [ev(1, "disposition", "rv_0001", good), ev(2, "evidence_attached", "rv_0002"), ev(3, "scope_selected", "rv_0003"), ev(4, "scope_selected", "rv_0004"),
    ev(5, "scope_selected", "rv_0005"), ev(6, "scope_selected", "rv_0006"), ev(7, "withdrawn", "rv_0006", { decision: "dc_0006" }), ev(8, "disposition", "rv_0007", { ...good, decision: "dc_0007", disposition: undefined })];
  const measure = (reports, events = list) => workspaceWeeks(project(events), [{ workspace: ws, week: W, observed: true, reports }], startedReviews(events))[0];
  const w = measure([{ review: "rv_0003", state: "failed" }, { review: "rv_0004", state: "stale" }, { review: "rv_0005", state: "unsupported" }, { review: "rv_0008", state: "failed" }, { review: "rv_0001", state: "failed" }]);
  check("a week counts failed, partial, unsupported and stale reviews apart from completed ones", w.completed === 1 && JSON.stringify(w.unfinished) === JSON.stringify({ failed: 2, partial: 2, unsupported: 1, stale: 1, unknown: 0 }), w);
  check("a withdrawn review is neither completed nor a failure, and a completed one is not counted twice", w.completed_rate === 1 / 7, w);
  check("a state nobody recognizes, or none, is unknown", measure([{ review: "rv_0003", state: "fine" }]).unfinished.unknown === 3, measure([]));
  check("a week in which nothing was started has no rate, and says none rather than unknown", (() => { const x = workspaceWeeks(project([]), [{ workspace: ws, week: W, observed: true }], [])[0];
    return x.state === "none" && x.completed_rate === null && x.unfinished.unknown === 0; })());
  check("without the started reviews the figure is absent, not zero", workspaceWeeks(project(list), [{ workspace: ws, week: W, observed: true }])[0].unfinished === null);
  check("an unobserved week has no figure at all", workspaceWeeks(project(list), [{ workspace: ws, week: W, observed: false }], startedReviews(list))[0].unfinished === null);
  check("a duplicate or an event in another order changes nothing", JSON.stringify(measure([], [...list, ...list].reverse())) === JSON.stringify(measure([])));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
