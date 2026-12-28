/* Controlled fine-tuning and adapter experiment protocol (INT-071, #1139). DESIGN ONLY.
 *
 * Internal engineering-intelligence tooling. This module validates experiment
 * protocols and answers one question: "may this action happen now?". It never
 * performs an action. It contains no training, download, acquisition,
 * provisioning or spending code, and its tests check that.
 *
 * A protocol (intel.experiment-protocol/1) pre-registers:
 *   - the hypothesis, the method and the base model (by registry reference, INT-051);
 *   - training data: a consolidated experience generation (INT-070) or other
 *     items, each needing usage right `training` (INT-023), and an evaluation
 *     set from the restricted held-out store (INT-062), referenced by digest
 *     only and required to be disjoint from training;
 *   - baselines (always the unchanged base model; usually also RAG-only with
 *     the same generation), primary metric and success criteria, compared with
 *     INT-067's paired method;
 *   - the mandatory gates (INT-064 qualification, INT-066 negative tests,
 *     INT-040 regression fixtures) and a rollback plan;
 *   - compute budgets, which stay 0 until an owner approves them, and an
 *     estimate that says whether anyone measured it;
 *   - baselines that are frozen by digest before anything runs, and the stop
 *     conditions, which stopCheck() applies to a run in progress.
 *
 * authorize(protocol, action, approvals) refuses every resource action unless:
 * the protocol is valid and its design is approved; an owner approval exists
 * for that exact action and protocol digest, from someone other than the
 * author, unexpired; and the action's own preconditions hold (rights cleared,
 * licence qualified, baselines frozen, estimate measured or its absence accepted,
 * disjointness checked, budget within the approved amount). Results may only
 * be recorded as measured evidence, and never on a protocol that is merely
 * proposed.
 */
import { createHash } from "node:crypto";
import { sameActor as same } from "../lib/identity.mjs";

export const PROTOCOL_SCHEMA = "intel.experiment-protocol/1";
export const STATUSES = Object.freeze(["proposed", "approved_design", "withdrawn"]);
export const METHODS = Object.freeze(["lora_adapter", "full_finetune", "prompt_only", "rag_generation"]);
export const ACTIONS = Object.freeze(["acquire_model", "download_weights", "use_dataset_for_training", "provision_compute", "spend", "train", "run_evaluation"]);
/** Actions that consume or obtain resources. All of them need an owner approval for this protocol digest. */
export const RESOURCE_ACTIONS = Object.freeze(["acquire_model", "download_weights", "use_dataset_for_training", "provision_compute", "spend", "train"]);
export const REFUSALS = Object.freeze([
  "unknown_action", "protocol_invalid", "protocol_not_approved", "approval_missing", "approval_for_other_digest",
  "approval_expired", "approval_not_owner", "approver_is_author", "rights_not_cleared", "disjointness_not_checked",
  "budget_zero", "budget_exceeds_approval", "method_not_trainable", "evaluation_not_isolated", "approval_invalid", "budget_invalid",
  "licence_not_qualified", "baseline_not_frozen", "estimate_not_measured", "run_stopped",
]);
const MANDATORY_GATES = Object.freeze(["INT-064 qualification", "INT-066 negative tests", "INT-040 regression fixtures"]);
export { MANDATORY_GATES };
/** Every protocol has all of them, and each one means: stop, quarantine the artifacts, revert to base_unchanged. */
export const STOP_CONDITIONS = Object.freeze({
  protocol_changed: "The design digest is no longer the approved one",
  approval_ended: "An owner approval expired or was withdrawn",
  budget_reached: "Runs, GPU hours or spending reached the approved amount",
  training_data_revoked: "A lesson, source or licence of the training set was revoked, or its training right ended",
  contamination_found: "A training item is also an evaluation item",
  mandatory_gate_failed: "A mandatory gate failed, or did not run when it was due",
  candidate_regressed: "The pre-registered comparison says regressed",
  sample_complete: "The pre-registered number of pairs is reached; nobody adds pairs after seeing a result",
});
export const ESTIMATE_STATUSES = Object.freeze(["unmeasured", "measured"]);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, DIG = /^sha256:[0-9a-f]{64}$/;
const ITEM_DIGEST = /^(?:sha256:)?[0-9a-f]{64}$/;
const CTRL = /[\u0000-\u001f\u007f-\u009f]/;
const str = (v, max = 2000) => typeof v === "string" && v.length > 0 && v.length <= max && !CTRL.test(v);
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const num0 = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const snapshot = (o) => { try { return JSON.parse(JSON.stringify(o)); } catch { return null; } };
const digestOk = (v) => typeof v === "string" && DIG.test(v);
const nameOk = (v) => str(v, 80) && v.trim().length > 0;
const onlyKeys = (o, keys) => Object.keys(o).every((key) => keys.includes(key));

function utcTime(value) {
  if (typeof value !== "string" || !ISO.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace("Z", ".000Z") ? ms : NaN;
}

export function canonicalJson(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
/** Digest of the design: everything except digest, status and results (approving or withdrawing does not change the design). */
export function protocolDigest(p) {
  const { digest, status, results, ...design } = p;
  return "sha256:" + sha(canonicalJson(design));
}

const TOP = ["schema", "id", "digest", "status", "title", "hypothesis", "subject", "datasets", "baselines", "evaluation", "gates", "compute", "stop_conditions", "rollback", "risks", "provenance", "results"];

/** Problems; empty = valid. Messages never echo values. */
export function validateProtocol(p) {
  const e = [];
  if (!plain(p)) return ["protocol: not a plain object"];
  for (const k of Object.keys(p)) if (!TOP.includes(k)) e.push(`protocol: unknown field ${k}`);
  for (const k of TOP.filter((k) => k !== "results")) if (!(k in p)) e.push(`protocol: missing ${k}`);
  if (e.length) return e;
  if (p.schema !== PROTOCOL_SCHEMA) e.push("schema: unknown version");
  if (!/^xp-[a-z0-9-]{3,60}$/.test(p.id)) e.push("id: xp-<slug>");
  if (!STATUSES.includes(p.status)) e.push("status: proposed | approved_design | withdrawn");
  if (!str(p.title, 200) || !str(p.hypothesis, 2000)) e.push("title/hypothesis: malformed");

  const s = p.subject;
  if (!plain(s) || !METHODS.includes(s.method) || !plain(s.base_model) || !str(s.base_model.registry_ref, 200) || !str(s.base_model.licence_status, 40)) e.push("subject: { method, base_model: { registry_ref, licence_status } }");
  else if (s.method !== "rag_generation" && s.method !== "prompt_only" && s.base_model.acquired !== false) e.push("subject.base_model.acquired: must be false in a design (acquisition needs approval)");

  const d = p.datasets;
  if (!plain(d) || !onlyKeys(d, ["training", "evaluation", "disjointness"]) || !plain(d.training) || !plain(d.evaluation)) e.push("datasets: { training, evaluation, disjointness }");
  else {
    const { training: t, evaluation: v, disjointness: dj } = d;
    if (!onlyKeys(t, ["source", "items_digest", "item_count", "rights_use", "rights_status", "rights_evidence"])
      || !str(t.source, 200) || !(t.items_digest === null || digestOk(t.items_digest)) || !Number.isSafeInteger(t.item_count) || t.item_count < 0) e.push("datasets.training: { source, items_digest, item_count }");
    if (t.rights_use !== "training") e.push("datasets.training.rights_use: training");
    if (!["pending", "cleared"].includes(t.rights_status)) e.push("datasets.training.rights_status: pending | cleared");
    if ((t.rights_evidence !== undefined && !(Array.isArray(t.rights_evidence) && t.rights_evidence.every(digestOk)))
      || (t.rights_status === "cleared" && !t.rights_evidence?.length)) e.push("datasets.training.rights_evidence: digests required when cleared");
    if (!onlyKeys(v, ["source", "set_digest", "access", "answers_in_protocol"])
      || !str(v.source, 200) || !(v.set_digest === null || digestOk(v.set_digest)) || v.access !== "evaluator_only") e.push("datasets.evaluation: { source, set_digest, access: evaluator_only }");
    if (v.answers_in_protocol !== false) e.push("datasets.evaluation.answers_in_protocol: must be false (answers stay in the restricted store)");
    if (!plain(dj) || !onlyKeys(dj, ["method", "checked", "evidence", "overlap"]) || dj.method !== "item digest intersection"
      || typeof dj.checked !== "boolean" || (digestOk(t.items_digest) && t.items_digest === v.set_digest)
      || (dj.checked && !(digestOk(t.items_digest) && t.item_count > 0 && digestOk(v.set_digest)
        && digestOk(dj.evidence) && dj.overlap === 0))) e.push("datasets.disjointness: distinct pinned datasets, checked, evidence, overlap: 0");
  }
  if (!Array.isArray(p.baselines) || !p.baselines.some((b) => plain(b) && b.id === "base_unchanged") || !p.baselines.every((b) => plain(b) && onlyKeys(b, ["id", "description", "frozen_digest"])
    && /^[a-z0-9_]{3,40}$/.test(b.id) && str(b.description, 400) && (b.frozen_digest === null || digestOk(b.frozen_digest))) || new Set(p.baselines.map((b) => b.id)).size !== p.baselines.length)
    e.push("baselines: must include base_unchanged, each { id, description, frozen_digest: null | sha256 }");

  const ev = p.evaluation;
  if (!plain(ev) || !str(ev.primary_metric, 200) || ev.comparison !== "intel.longitudinal-eval.v1 paired" || !Number.isInteger(ev.min_pairs) || ev.min_pairs < 30 ||
    !(typeof ev.alpha === "number" && ev.alpha > 0 && ev.alpha <= 0.05) || !str(ev.success_criterion, 600) || ev.pre_registered !== true)
    e.push("evaluation: { primary_metric, comparison: intel.longitudinal-eval.v1 paired, min_pairs >= 30, alpha <= 0.05, success_criterion, pre_registered: true }");

  if (!Array.isArray(p.gates) || !MANDATORY_GATES.every((g) => p.gates.some((x) => plain(x) && x.gate === g && x.mandatory === true))) e.push("gates: INT-064, INT-066 and INT-040 gates, each mandatory");

  const c = p.compute;
  if (!plain(c) || !num0(c.gpu_hours) || !num0(c.budget_usd) || !str(c.hardware, 200) || !Number.isSafeInteger(c.max_runs) || c.max_runs < 0) e.push("compute: { gpu_hours, budget_usd, hardware, max_runs }");
  else if (p.status === "proposed" && (c.gpu_hours > 0 || c.budget_usd > 0 || c.max_runs > 0)) e.push("compute: a proposed design carries zero budget and zero runs; an owner approval sets the amount");

  const est = plain(c) ? c.estimate : null;
  if (!plain(est) || !onlyKeys(est, ["status", "gpu_hours", "peak_memory_gb", "wall_hours", "evidence", "basis"]) || !ESTIMATE_STATUSES.includes(est.status) || !str(est.basis, 600) || !Array.isArray(est.evidence) || !est.evidence.every(digestOk)
    || !["gpu_hours", "peak_memory_gb", "wall_hours"].every((k) => (est.status === "unmeasured" ? est[k] === null : num0(est[k]) && est[k] > 0))
    || (est.status === "measured") !== (est.evidence.length > 0)) e.push("compute.estimate: measured with amounts and evidence digests, or unmeasured with null amounts and no evidence; and a basis");
  else if (est.status === "measured" && num0(c.gpu_hours) && c.gpu_hours > 0 && est.gpu_hours > c.gpu_hours) e.push("compute.estimate: more GPU hours than the budget");

  const names = Object.keys(STOP_CONDITIONS);
  if (!Array.isArray(p.stop_conditions) || p.stop_conditions.length !== names.length || !p.stop_conditions.every((x) => plain(x) && onlyKeys(x, ["id", "condition"]) && Object.hasOwn(STOP_CONDITIONS, x.id) && str(x.condition, 400))
    || new Set(p.stop_conditions.map((x) => x.id)).size !== names.length) e.push(`stop_conditions: exactly ${names.join(", ")}, each { id, condition }`);

  const r = p.rollback;
  if (!plain(r) || !str(r.plan, 1200) || r.revert_to !== "base_unchanged" || typeof r.artifacts_quarantined !== "boolean" || r.artifacts_quarantined !== true) e.push("rollback: { plan, revert_to: base_unchanged, artifacts_quarantined: true }");
  if (!Array.isArray(p.risks) || !p.risks.length || !p.risks.every((x) => str(x, 600))) e.push("risks: at least one");
  const pv = p.provenance;
  if (!plain(pv) || !nameOk(pv.author) || !Number.isFinite(utcTime(pv.recorded_at)) || !Array.isArray(pv.references)) e.push("provenance: { author, recorded_at, references }");

  if ("results" in p) {
    if (p.status !== "approved_design") e.push("results: not allowed on a protocol whose design is not approved (nothing was executed)");
    else if (!plain(p.results) || p.results.source_kind !== "measured" || !Array.isArray(p.results.evidence) || !p.results.evidence.length || !p.results.evidence.every(digestOk))
      e.push("results: only measured results with evidence digests");
  }
  if (!e.length && p.digest !== protocolDigest(p)) e.push("digest: does not match the design");
  return e;
}

/**
 * May `action` happen now? Returns { allowed, refusal?, detail }. Performs nothing.
 * approvals: [{ action, protocol_digest, approver, role: "owner", approved_at, expires_at, budget_usd?, gpu_hours?, accepts_unmeasured_estimate? }]
 * progress: for `train`, what stopCheck() reads; { ...NOTHING_YET, ... } before the first run
 * design_approval: { protocol_digest, approver, role: "owner", approved_at } for status approved_design
 */
export function authorize(protocolIn, action, { approvals = [], design_approval = null, now, request = {}, progress = null } = {}) {
  const p = snapshot(protocolIn);
  const no = (refusal, detail) => ({ allowed: false, refusal, detail });
  if (!ACTIONS.includes(action)) return no("unknown_action");
  if (!p || validateProtocol(p).length) return no("protocol_invalid");
  const digest = p.digest;
  const nowMs = utcTime(now);
  if (p.status !== "approved_design") return no("protocol_not_approved", p.status);
  const da = snapshot(design_approval);
  if (!plain(da) || da.protocol_digest !== digest || da.role !== "owner") return no("protocol_not_approved", "no owner design approval for this digest");
  if (!nameOk(da.approver)) return no("approval_invalid", "design approval");
  if (same(da.approver, p.provenance.author)) return no("approver_is_author", "design approval");
  if (!(utcTime(da.approved_at) <= nowMs)) return no("approval_expired", "design approval");
  const unfrozen = p.baselines.filter((b) => b.frozen_digest === null).map((b) => b.id);
  if (action === "run_evaluation") {
    if (!digestOk(p.datasets.evaluation.set_digest)) return no("evaluation_not_isolated");
    if (unfrozen.length) return no("baseline_not_frozen", unfrozen.join(", "));
    return { allowed: true, detail: "evaluation against the restricted set, by the evaluator identity" };
  }
  if (!Array.isArray(approvals)) return no("approval_invalid", action);
  const mine = approvals.map(snapshot).filter((a) => plain(a) && a.action === action);
  if (!mine.length) return no("approval_missing", action);
  const ok = mine.filter((a) => a.protocol_digest === digest);
  if (!ok.length) return no("approval_for_other_digest", action);
  const owner = ok.filter((a) => a.role === "owner");
  if (!owner.length) return no("approval_not_owner", action);
  const identified = owner.filter((a) => nameOk(a.approver)
    && (a.budget_usd === undefined || num0(a.budget_usd)) && (a.gpu_hours === undefined || num0(a.gpu_hours)));
  if (!identified.length) return no("approval_invalid", action);
  const indep = identified.filter((a) => !same(a.approver, p.provenance.author));
  if (!indep.length) return no("approver_is_author", action);
  let live = indep.filter((a) => utcTime(a.approved_at) <= nowMs && nowMs < utcTime(a.expires_at));
  if (!live.length) return no("approval_expired", action);
  let approval = live[0];
  if (["acquire_model", "download_weights", "train"].includes(action) && !LICENSED.includes(p.subject.base_model.licence_status)) return no("licence_not_qualified");
  if (action === "train" || action === "use_dataset_for_training") {
    if (p.subject.method === "rag_generation" || p.subject.method === "prompt_only") return no("method_not_trainable", p.subject.method);
    if (p.datasets.training.rights_status !== "cleared") return no("rights_not_cleared");
    if (!p.datasets.disjointness.checked) return no("disjointness_not_checked");
  }
  if (action === "train") {
    // A result cannot be compared with a baseline that was chosen after it.
    if (unfrozen.length) return no("baseline_not_frozen", unfrozen.join(", "));
    // The first metered run is what measures the estimate, so an owner may accept that it has none.
    live = live.filter((a) => p.compute.estimate.status === "measured" || a.accepts_unmeasured_estimate === true);
    if (!live.length) return no("estimate_not_measured");
    const stop = stopCheck(p, progress, now);
    if (stop.stop) return no("run_stopped", stop.reasons.join(", "));
  }
  if (action === "spend" || action === "provision_compute" || action === "train") {
    if (!plain(request)) return no("budget_invalid");
    const { budget_usd: usd = p.compute.budget_usd, gpu_hours: gpu = p.compute.gpu_hours } = request;
    if (!num0(usd) || !num0(gpu)) return no("budget_invalid");
    if (!(p.compute.budget_usd > 0 || p.compute.gpu_hours > 0) || (usd === 0 && gpu === 0)
      || (action === "spend" && usd === 0) || (action === "train" && p.compute.max_runs === 0)) return no("budget_zero");
    // With progress, what is already used counts too.
    const used = { usd: 0, gpu: 0 };
    if (progress !== null) {
      if (!num0(progress.spent_usd) || !num0(progress.gpu_hours)) return no("budget_invalid");
      Object.assign(used, { usd: progress.spent_usd, gpu: progress.gpu_hours });
    }
    if (used.usd + usd > p.compute.budget_usd || used.gpu + gpu > p.compute.gpu_hours) return no("budget_exceeds_approval");
    approval = live.find((a) => used.usd + usd <= (a.budget_usd ?? 0) && used.gpu + gpu <= (a.gpu_hours ?? 0));
    if (!approval) return no("budget_exceeds_approval");
  }
  return { allowed: true, detail: `owner approval ${approval.approver.trim()} for ${action}` };
}

/** INT-051 states in which a licence has been qualified. */
const LICENSED = Object.freeze(["rights-qualified", "qualified"]);

/**
 * Must a run stop, or not start? `observed` holds what the host measured since
 * the approval. Anything missing or malformed counts as the condition being
 * met: a run whose spending or data nobody can state does not go on.
 *   { protocol_digest, approvals_end, runs, gpu_hours, spent_usd, training_revoked,
 *     overlap, gates_failed, verdict: null | INT-067 verdict, pairs }
 * Returns { stop, reasons, action }. Performs nothing.
 */
export function stopCheck(protocol, observed, now) {
  const o = plain(observed) ? observed : {}, c = protocol.compute;
  const below = (used, limit) => num0(used) && (limit > 0 ? used < limit : used === 0);
  const met = {
    protocol_changed: o.protocol_digest !== protocolDigest(protocol),
    approval_ended: !(utcTime(now) < utcTime(o.approvals_end)),
    budget_reached: !(Number.isSafeInteger(o.runs) && below(o.runs, c.max_runs) && below(o.gpu_hours, c.gpu_hours) && below(o.spent_usd, c.budget_usd)),
    training_data_revoked: o.training_revoked !== false,
    contamination_found: o.overlap !== 0,
    mandatory_gate_failed: o.gates_failed !== 0,
    // The sample is judged once, when it is complete. Before that there is no verdict to stop on.
    candidate_regressed: !("verdict" in o) || !(o.verdict === null || (typeof o.verdict === "string" && o.verdict !== "regressed")),
    sample_complete: !(Number.isSafeInteger(o.pairs) && o.pairs >= 0 && o.pairs < protocol.evaluation.min_pairs),
  };
  const reasons = Object.keys(STOP_CONDITIONS).filter((k) => met[k]);
  return { stop: reasons.length > 0, reasons, action: reasons.length ? "stop, quarantine artifacts, revert to base_unchanged" : null };
}
/** Progress before the first run. The host adds protocol_digest and approvals_end. */
export const NOTHING_YET = Object.freeze({ runs: 0, gpu_hours: 0, spent_usd: 0, training_revoked: false, overlap: 0, gates_failed: 0, verdict: null, pairs: 0 });

/** Disjointness of training and evaluation item digests (used before approval, by an evaluator). */
export function checkDisjoint(trainingDigests, evaluationDigests) {
  const normalized = (digests) => {
    if (!Array.isArray(digests)) throw new TypeError("expected an array of item digests");
    return new Set([...digests].map((item) => {
      if (typeof item !== "string" || !ITEM_DIGEST.test(item)) throw new TypeError("invalid item digest");
      return item.startsWith("sha256:") ? item : `sha256:${item}`;
    }));
  };
  const training = normalized(trainingDigests);
  const evaluation = [...normalized(evaluationDigests)].sort();
  const overlap = evaluation.filter((item) => training.has(item)).length;
  return { overlap, evidence: "sha256:" + sha(canonicalJson({ training: [...training].sort(), evaluation })) };
}
