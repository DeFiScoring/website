/* Controlled fine-tuning and adapter experiment protocol, design only (INT-071, #1139).
 *   node --import ./test/lib/net-guard.mjs test/intel-experiment-protocol.mjs
 * Offline. Nothing is trained, downloaded, acquired, provisioned or paid for.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_SCHEMA, STATUSES, METHODS, ACTIONS, RESOURCE_ACTIONS, REFUSALS, MANDATORY_GATES,
  STOP_CONDITIONS, NOTHING_YET, stopCheck, validateProtocol, protocolDigest, authorize, checkDisjoint, canonicalJson,
} from "../tools/intel/experience/experiment-protocol.mjs";
import { STATUSES as MODEL_STATUSES } from "../tools/intel/runtime/registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const PDIR = path.join(root, "tools/intel/experience/protocols");
const P = JSON.parse(fs.readFileSync(path.join(PDIR, "xp-adapter-pilot-1.json"), "utf8"));
const NOW = "2026-12-20T12:00:00Z";
const redigest = (p) => { p.digest = protocolDigest(p); return p; };
const digest = (digit) => "sha256:" + digit.repeat(64);

/* ---------- contract and docs ---------- */
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/experiment-protocol.v1.json"), "utf8"));
  check("contract enums equal the module's", c.schema_name === PROTOCOL_SCHEMA && canonicalJson(c.statuses) === canonicalJson(STATUSES) &&
    canonicalJson(c.methods) === canonicalJson(METHODS) && canonicalJson(c.actions) === canonicalJson(ACTIONS) &&
    canonicalJson(c.resource_actions) === canonicalJson(RESOURCE_ACTIONS) && canonicalJson(c.refusals) === canonicalJson(REFUSALS) && canonicalJson(c.stop_conditions) === canonicalJson(Object.keys(STOP_CONDITIONS)) &&
    canonicalJson(c.mandatory_gates) === canonicalJson(MANDATORY_GATES), c);
  check("contract says design only and no execution", c.design_only === true && /no training/i.test(c.$comment));
  const doc = fs.readFileSync(path.join(root, "docs/intel/experiment-protocol.md"), "utf8");
  check("docs name every refusal and resource action", [...REFUSALS, ...RESOURCE_ACTIONS, ...Object.keys(STOP_CONDITIONS)].every((r) => doc.includes("`" + r + "`")));
}

/* ---------- the committed protocol is a proposal, nothing more ---------- */
{
  check("the committed protocol is valid", validateProtocol(P).length === 0, validateProtocol(P));
  check("it is proposed, with zero budget, no runs, an unacquired base model and no results",
    P.status === "proposed" && P.compute.gpu_hours === 0 && P.compute.budget_usd === 0 && P.compute.max_runs === 0 &&
    P.subject.base_model.acquired === false && !("results" in P), P);
  check("rights for training are pending and disjointness is not yet checked (nothing to check against)", P.datasets.training.rights_status === "pending" && P.datasets.disjointness.checked === false);
  check("it pre-registers base_unchanged and rag_only baselines, a success criterion and the three mandatory gates",
    P.baselines.map((b) => b.id).join() === "base_unchanged,rag_only" && P.evaluation.pre_registered === true && MANDATORY_GATES.every((g) => P.gates.some((x) => x.gate === g && x.mandatory)));
  check("its baselines are not frozen and its compute estimate is unmeasured, and it says so without a number",
    P.baselines.every((b) => b.frozen_digest === null) && P.compute.estimate.status === "unmeasured" && ["gpu_hours", "peak_memory_gb", "wall_hours"].every((k) => P.compute.estimate[k] === null));
  check("it names every stop condition", P.stop_conditions.map((x) => x.id).join() === Object.keys(STOP_CONDITIONS).join());
  for (const a of RESOURCE_ACTIONS) {
    const r = authorize(P, a, { now: NOW });
    check(`committed protocol: ${a} is refused (protocol_not_approved)`, r.allowed === false && r.refusal === "protocol_not_approved", r);
  }
  const forged = RESOURCE_ACTIONS.map((a) => ({ action: a, protocol_digest: P.digest, approver: "owner", role: "owner", approved_at: "2026-12-19T00:00:00Z", expires_at: "2027-12-19T00:00:00Z", budget_usd: 1e9, gpu_hours: 1e9 }));
  check("even with approvals for every action, a proposed protocol authorizes nothing", RESOURCE_ACTIONS.every((a) => authorize(P, a, { approvals: forged, now: NOW }).allowed === false));
  const fakeDesign = { protocol_digest: P.digest, approver: "owner", role: "owner", approved_at: "2026-12-19T00:00:00Z" };
  check("a proposed protocol stays refused even with a design approval for its digest and approvals for every action",
    RESOURCE_ACTIONS.every((a) => { const r = authorize(P, a, { design_approval: fakeDesign, approvals: forged, now: NOW }); return r.allowed === false && r.refusal === "protocol_not_approved"; }));
  check("only proposal files are in the protocols directory", fs.readdirSync(PDIR).every((f) => f.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(PDIR, f), "utf8")).status === "proposed"));
}

/* ---------- authorization paths (synthetic approved design, in memory only) ---------- */
{
  const A = clone(P);
  A.status = "approved_design"; // the digest covers the design, not the status
  A.subject.method = "lora_adapter";
  A.datasets.training = { ...A.datasets.training, items_digest: "sha256:" + "1".repeat(64), item_count: 120, rights_status: "cleared", rights_evidence: ["sha256:" + "2".repeat(64)] };
  A.datasets.evaluation.set_digest = "sha256:" + "3".repeat(64);
  const dj = checkDisjoint([digest("a"), digest("b")], [digest("c")]);
  A.datasets.disjointness = { method: "item digest intersection", checked: true, evidence: dj.evidence, overlap: dj.overlap };
  A.compute = { ...A.compute, gpu_hours: 4, budget_usd: 10, max_runs: 2, estimate: { status: "measured", gpu_hours: 1.5, peak_memory_gb: 12, wall_hours: 2, evidence: [digest("8")], basis: "Synthetic amounts." } };
  A.subject.base_model.licence_status = "rights-qualified";
  A.baselines = A.baselines.map((b, i) => ({ ...b, frozen_digest: digest(String(i + 4)) }));
  redigest(A);
  check("synthetic approved design is valid", validateProtocol(A).length === 0, validateProtocol(A));
  const DA = { protocol_digest: A.digest, approver: "synthetic-owner", role: "owner", approved_at: "2026-12-19T00:00:00Z" };
  const ap = (action, o = {}) => ({ action, protocol_digest: A.digest, approver: "synthetic-owner", role: "owner", approved_at: "2026-12-19T00:00:00Z", expires_at: "2027-01-19T00:00:00Z", budget_usd: 10, gpu_hours: 4, ...o });
  const progress = (p, o = {}) => ({ ...NOTHING_YET, protocol_digest: p.digest, approvals_end: "2027-01-19T00:00:00Z", ...o });
  const run = (action, o = {}, p = A) => authorize(p, action, { design_approval: DA, approvals: [ap(action)], now: NOW, progress: progress(p), ...o });
  const refusal = (name, r, code) => check(name + " → " + code, r.allowed === false && r.refusal === code, r);

  check("control: with every precondition met, train is allowed (a decision only; nothing runs)", run("train").allowed === true);
  check("control: run_evaluation needs only the approved design", authorize(A, "run_evaluation", { design_approval: DA, now: NOW }).allowed === true);
  refusal("an unknown action", run("deploy"), "unknown_action");
  refusal("no design approval", authorize(A, "train", { approvals: [ap("train")], now: NOW }), "protocol_not_approved");
  refusal("a design approval for another digest", run("train", { design_approval: { ...DA, protocol_digest: P.digest } }), "protocol_not_approved");
  refusal("a design approval by the author", run("train", { design_approval: { ...DA, approver: " dfs-20261219-int-s24 " } }), "approver_is_author");
  refusal("a design approval from the future", run("run_evaluation", { design_approval: { ...DA, approved_at: "2026-12-21T00:00:00Z" } }), "approval_expired");
  refusal("a date that does not exist", run("run_evaluation", { design_approval: { ...DA, approved_at: "2026-02-30T00:00:00Z" } }), "approval_expired");
  refusal("a design approval without a named approver", run("run_evaluation", { design_approval: { ...DA, approver: "  " } }), "approval_invalid");
  const noPin = clone(A);
  noPin.datasets.evaluation.set_digest = null;
  noPin.datasets.disjointness = { method: "item digest intersection", checked: false };
  redigest(noPin);
  refusal("evaluation without a pinned manifest", run("run_evaluation", { design_approval: { ...DA, protocol_digest: noPin.digest } }, noPin), "evaluation_not_isolated");
  refusal("no approval for the action", run("train", { approvals: [ap("spend")] }), "approval_missing");
  refusal("an approval for another protocol digest", run("train", { approvals: [ap("train", { protocol_digest: P.digest })] }), "approval_for_other_digest");
  refusal("an approval by a non-owner role", run("train", { approvals: [ap("train", { role: "reviewer" })] }), "approval_not_owner");
  refusal("an approval by the author", run("train", { approvals: [ap("train", { approver: "DFS-20261219-INT-S24" })] }), "approver_is_author");
  refusal("an action approval without a named approver", run("train", { approvals: [ap("train", { approver: "  " })] }), "approval_invalid");
  let bogusApprovals;
  try { bogusApprovals = run("train", { approvals: {} }); } catch { bogusApprovals = {}; }
  refusal("a malformed approval list fails closed", bogusApprovals, "approval_invalid");
  refusal("an expired approval", run("train", { now: "2027-02-01T00:00:00Z" }), "approval_expired");
  refusal("an approval dated after now", run("train", { approvals: [ap("train", { approved_at: "2026-12-21T00:00:00Z" })] }), "approval_expired");
  refusal("an unparseable clock", run("train", { now: "soon" }), "approval_expired");
  const pend = redigest({ ...clone(A), datasets: { ...clone(A.datasets), training: { ...clone(A.datasets.training), rights_status: "pending", rights_evidence: undefined } } });
  delete pend.datasets.training.rights_evidence; redigest(pend);
  refusal("training rights pending", authorize(pend, "train", { design_approval: { ...DA, protocol_digest: pend.digest }, approvals: [ap("train", { protocol_digest: pend.digest })], now: NOW }), "rights_not_cleared");
  const nodj = redigest({ ...clone(A), datasets: { ...clone(A.datasets), disjointness: { method: "item digest intersection", checked: false } } });
  refusal("disjointness not checked", authorize(nodj, "use_dataset_for_training", { design_approval: { ...DA, protocol_digest: nodj.digest }, approvals: [ap("use_dataset_for_training", { protocol_digest: nodj.digest })], now: NOW }), "disjointness_not_checked");
  const zero = redigest({ ...clone(A), compute: { ...A.compute, gpu_hours: 0, budget_usd: 0 } });
  refusal("a zero budget", authorize(zero, "spend", { design_approval: { ...DA, protocol_digest: zero.digest }, approvals: [ap("spend", { protocol_digest: zero.digest })], now: NOW }), "budget_zero");
  refusal("a request above the approved budget", run("spend", { request: { budget_usd: 11 } }), "budget_exceeds_approval");
  refusal("an approval smaller than the protocol budget", run("provision_compute", { approvals: [ap("provision_compute", { gpu_hours: 1 })] }), "budget_exceeds_approval");
  refusal("a negative budget request", run("spend", { request: { budget_usd: -1 } }), "budget_invalid");
  refusal("a string budget request", run("spend", { request: { budget_usd: "4" } }), "budget_invalid");
  refusal("a string budget cap in an approval", run("spend", { approvals: [ap("spend", { budget_usd: "10" })] }), "approval_invalid");
  refusal("a zero-sized resource request", run("train", { request: { budget_usd: 0, gpu_hours: 0 } }), "budget_zero");
  check("one eligible approval can cover the entire request regardless of list order",
    run("train", { approvals: [ap("train", { budget_usd: 5 }), ap("train")] }).allowed === true
    && run("train", { approvals: [ap("train"), ap("train", { budget_usd: 5 })] }).allowed === true);
  const noRuns = redigest({ ...clone(A), compute: { ...A.compute, max_runs: 0 } });
  refusal("training when the design allows zero runs", run("train", { design_approval: { ...DA, protocol_digest: noRuns.digest },
    approvals: [ap("train", { protocol_digest: noRuns.digest })] }, noRuns), "budget_zero");
  const rag = redigest({ ...clone(A), subject: { ...clone(A.subject), method: "rag_generation" } });
  refusal("training with a non-trainable method", authorize(rag, "train", { design_approval: { ...DA, protocol_digest: rag.digest }, approvals: [ap("train", { protocol_digest: rag.digest })], now: NOW }), "method_not_trainable");
  refusal("an invalid protocol", run("train", {}, { ...clone(A), digest: "sha256:" + "0".repeat(64) }), "protocol_invalid");
  check("approving or withdrawing does not change the design digest; editing the design does",
    protocolDigest({ ...clone(A), status: "withdrawn" }) === A.digest && protocolDigest({ ...clone(A), hypothesis: "x" }) !== A.digest);
  /* licence, baselines, estimate and stop conditions */
  const variant = (fn) => { const p = clone(A); fn(p); return redigest(p); };
  const runOn = (p, action, o = {}) => run(action, { design_approval: { ...DA, protocol_digest: p.digest }, approvals: [ap(action, { protocol_digest: p.digest, ...(o.approval ?? {}) })], ...o }, p);
  check("licence states come from INT-051", ["rights-qualified", "qualified"].every((x) => MODEL_STATUSES.includes(x)));
  for (const licence of ["unqualified", ...MODEL_STATUSES.filter((x) => !/qualified$/.test(x))]) for (const action of ["acquire_model", "download_weights", "train"]) {
    refusal(`${action} with licence status ${licence}`, runOn(variant((p) => { p.subject.base_model.licence_status = licence; }), action), "licence_not_qualified");
  }
  const thawed = variant((p) => { p.baselines[1].frozen_digest = null; });
  refusal("training before a baseline is frozen", runOn(thawed, "train"), "baseline_not_frozen");
  refusal("evaluating before a baseline is frozen", runOn(thawed, "run_evaluation"), "baseline_not_frozen");
  const guess = variant((p) => { p.compute.estimate = clone(P.compute.estimate); });
  refusal("training on an unmeasured estimate", runOn(guess, "train"), "estimate_not_measured");
  refusal("an acceptance that is not exactly true", runOn(guess, "train", { approval: { accepts_unmeasured_estimate: "yes" } }), "estimate_not_measured");
  check("an owner may accept a first run without an estimate", runOn(guess, "train", { approval: { accepts_unmeasured_estimate: true } }).allowed === true);
  refusal("training without stated progress", run("train", { progress: null }), "run_stopped");
  check("control: nothing met, nothing stops", stopCheck(A, progress(A), NOW).stop === false);
  const met = { protocol_changed: { protocol_digest: P.digest }, approval_ended: { approvals_end: NOW }, training_data_revoked: { training_revoked: true }, contamination_found: { overlap: 1 },
    mandatory_gate_failed: { gates_failed: 1 }, candidate_regressed: { verdict: "regressed" }, sample_complete: { pairs: 100 }, budget_reached: { runs: 2 } };
  for (const [id, o] of [...Object.entries(met), ["budget_reached", { gpu_hours: 4 }], ["budget_reached", { spent_usd: 10 }]]) {
    const s = stopCheck(A, progress(A, o), NOW), r = run("train", { progress: progress(A, o) });
    check(`stop condition ${id} (${Object.keys(o)[0]}) stops the run, alone, and refuses the next one`, s.stop && s.reasons.join() === id && r.refusal === "run_stopped" && r.detail === id, [s, r]);
  }
  check("every stop condition was exercised", Object.keys(met).sort().join() === Object.keys(STOP_CONDITIONS).sort().join());
  const missing = Object.keys(progress(A)).filter((k) => { const o = progress(A); delete o[k]; return !stopCheck(A, o, NOW).stop; });
  check("a fact the host cannot state stops the run", missing.length === 0 && [null, undefined, [], "x"].every((o) => stopCheck(A, o, NOW).reasons.length === Object.keys(STOP_CONDITIONS).length), missing);
  check("one pair short of the sample, and just under the budget, goes on", stopCheck(A, progress(A, { pairs: 99, runs: 1, gpu_hours: 3.9, spent_usd: 9.9 }), NOW).stop === false);
  refusal("a run that would exceed what is left", run("train", { progress: progress(A, { gpu_hours: 3 }), request: { gpu_hours: 2, budget_usd: 1 } }), "budget_exceeds_approval");
  let n = 0;
  const evil = { ...clone(A) };
  Object.defineProperty(evil, "status", { enumerable: true, get: () => (n++ < 1 ? "approved_design" : "proposed") });
  check("the protocol is snapshotted once (an accessor cannot flip status between checks)", (() => { const r = authorize(evil, "train", { design_approval: DA, approvals: [ap("train")], now: NOW, progress: progress(A) }); return r.allowed === true || r.refusal === "protocol_not_approved"; })() && n === 1);
}

/* ---------- validator: what a design must and must not carry ---------- */
{
  const rej = (name, fn, re) => { const p = clone(P); fn(p); redigest(p); const e = validateProtocol(p); check("rejects " + name, e.some((x) => re.test(x)), e); };
  rej("a budget on a proposed design", (p) => { p.compute.gpu_hours = 1; }, /zero budget/);
  rej("a nonzero run allowance on a proposed design", (p) => { p.compute.max_runs = 1; }, /zero runs/);
  rej("results on a proposed design (nothing was executed)", (p) => { p.results = { source_kind: "measured", evidence: ["sha256:" + "4".repeat(64)] }; }, /results: not allowed/);
  rej("non-measured results on an approved design", (p) => { p.status = "approved_design"; p.results = { source_kind: "estimated", evidence: [] }; }, /only measured/);
  rej("evaluation answers inside the protocol", (p) => { p.datasets.evaluation.answers_in_protocol = true; }, /answers_in_protocol/);
  rej("unexpected content in the held-out manifest reference", (p) => { p.datasets.evaluation.answers = ["fixture-only"]; }, /datasets.evaluation/);
  rej("evaluation access other than evaluator_only", (p) => { p.datasets.evaluation.access = "shared"; }, /datasets.evaluation/);
  rej("no base_unchanged baseline", (p) => { p.baselines = [p.baselines[1]]; }, /baselines/);
  rej("fewer than 30 pairs", (p) => { p.evaluation.min_pairs = 10; }, /evaluation/);
  rej("alpha above 0.05", (p) => { p.evaluation.alpha = 0.1; }, /evaluation/);
  rej("a criterion not pre-registered", (p) => { p.evaluation.pre_registered = false; }, /evaluation/);
  rej("a missing mandatory gate", (p) => { p.gates = p.gates.slice(1); }, /gates/);
  rej("an optional mandatory gate", (p) => { p.gates[0].mandatory = false; }, /gates/);
  rej("rollback to anything but base_unchanged", (p) => { p.rollback.revert_to = "previous_adapter"; }, /rollback/);
  rej("artifacts not quarantined", (p) => { p.rollback.artifacts_quarantined = false; }, /rollback/);
  rej("an acquired base model in a design", (p) => { p.subject.base_model.acquired = true; }, /acquired/);
  rej("cleared rights without evidence", (p) => { p.datasets.training.rights_status = "cleared"; }, /rights_evidence/);
  rej("rights for a use other than training", (p) => { p.datasets.training.rights_use = "rag"; }, /rights_use/);
  rej("checked disjointness with overlap", (p) => { p.datasets.disjointness = { method: "item digest intersection", checked: true, evidence: "sha256:" + "5".repeat(64), overlap: 2 }; }, /disjointness/);
  rej("checked disjointness without pins", (p) => { p.datasets.disjointness = { method: "item digest intersection", checked: true, evidence: digest("5"), overlap: 0 }; }, /disjointness/);
  rej("the same manifest for training and evaluation", (p) => {
    p.datasets.training.items_digest = p.datasets.evaluation.set_digest = digest("5");
    p.datasets.training.item_count = 1;
    p.datasets.disjointness = { method: "item digest intersection", checked: true, evidence: digest("6"), overlap: 0 };
  }, /disjointness/);
  rej("no stop conditions", (p) => { p.stop_conditions = []; }, /stop_conditions/);
  rej("a missing stop condition", (p) => { p.stop_conditions = p.stop_conditions.slice(1); }, /stop_conditions/);
  rej("a stop condition named twice in place of another", (p) => { p.stop_conditions[0] = p.stop_conditions[1]; }, /stop_conditions/);
  rej("a protocol without a stop_conditions field", (p) => { delete p.stop_conditions; }, /missing stop_conditions/);
  rej("a baseline that does not say whether it is frozen", (p) => { delete p.baselines[0].frozen_digest; }, /baselines/);
  rej("two baselines with one name", (p) => { p.baselines[1].id = "base_unchanged"; }, /baselines/);
  rej("a compute plan without an estimate", (p) => { delete p.compute.estimate; }, /estimate/);
  rej("a guessed amount in an unmeasured estimate", (p) => { p.compute.estimate.gpu_hours = 3; }, /estimate/);
  rej("a measured estimate without evidence", (p) => { p.compute.estimate = { status: "measured", gpu_hours: 1, peak_memory_gb: 1, wall_hours: 1, evidence: [], basis: "x" }; }, /estimate/);
  rej("a measured estimate with a zero amount", (p) => { p.compute.estimate = { status: "measured", gpu_hours: 0, peak_memory_gb: 1, wall_hours: 1, evidence: [digest("8")], basis: "x" }; }, /estimate/);
  rej("an unknown field", (p) => { p.executed = true; }, /unknown field executed/);
  rej("an unknown status such as executed", (p) => { p.status = "executed"; }, /status/);
  { const p = clone(P); p.hypothesis = "changed"; check("rejects a design edit without a new digest", validateProtocol(p).some((x) => /digest/.test(x))); }
  check("validator messages never echo values", !validateProtocol({ ...clone(P), id: "SECRETVALUE" }).join(" ").includes("SECRETVALUE"));
}

/* ---------- disjointness helper ---------- */
{
  const a = checkDisjoint([digest("a"), digest("b")], [digest("b"), digest("c")]);
  const b = checkDisjoint([digest("b"), digest("a")], [digest("c"), digest("b"), digest("b")]);
  check("checkDisjoint counts overlap and is order-independent", a.overlap === 1 && a.evidence === b.evidence);
  check("checkDisjoint: disjoint sets have overlap 0", checkDisjoint([digest("a")], [digest("b")]).overlap === 0);
  check("checkDisjoint treats bare INT-062 pins and prefixed digests as the same item",
    checkDisjoint([digest("b")], ["b".repeat(64)]).overlap === 1);
  let invalid = false;
  try { checkDisjoint([["b".repeat(64)]], [digest("b")]); } catch (err) { invalid = err instanceof TypeError; }
  check("checkDisjoint refuses malformed item fingerprints", invalid);
}

/* ---------- static: design only ---------- */
{
  const dir = path.join(root, "tools/intel/experience");
  // INT-070's consolidate.mjs shares this directory; this check covers INT-071's own files.
  const files = ["experiment-protocol.mjs", ...fs.readdirSync(path.join(dir, "protocols")).map((f) => "protocols/" + f).filter((f) => !f.endsWith(".json"))];
  const src = files.map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  check("no execution code: no child processes, network, file writes or ML tooling", files.length >= 1 &&
    !/node:(child_process|net|http|https|fs|worker_threads)/.test(src) && !/\bfetch\s*\(/.test(src) &&
    !/(huggingface|torch|transformers|peft|accelerate|pip install|wget|curl|ollama|llama)/i.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), files);
  check("the protocols directory holds only JSON designs, no code", files.join() === "experiment-protocol.mjs", files);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-experiment-protocol checks passed`);
process.exit(nfail ? 1 : 0);
