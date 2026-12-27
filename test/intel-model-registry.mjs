// INT-051 (#1119): model registry and licence qualification.
//
// Positive: synthetic entries move proposed -> rights-qualified -> qualified
// under separated roles; a qualified model is selected, placed on a hardware
// budget (INT-050) and approved by the runtime gate (INT-049), and its files
// verify against their digests.
// Negative and adversarial: unapproved, suspended and revoked models cannot be
// selected; revocation applies to the next runtime request; inexact revisions,
// path traversal, non-commercial licences with a commercial grant, missing
// owner decisions, self-review, synthetic evidence in operational mode, rights
// denials (INT-023 seam), over-budget models and tampered files are refused.
// No downloads: fetch is trapped, the module has no network/process/fs code.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as G from "../tools/intel/runtime/registry.mjs";
import * as R from "../tools/intel/runtime/runtime.mjs";
import { discover } from "../tools/intel/runtime/hardware.mjs";
import { createMockProvider } from "../tools/intel/runtime/mock-providers.mjs";
import { createStore, ingest } from "../tools/intel/lib/crosswalk.js";
import { createLedger, evaluate, recordRight, revoke } from "../tools/intel/lib/rights.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
}
let fetchCalls = 0;
globalThis.fetch = () => { fetchCalls++; throw new Error("network is not allowed in intel-model-registry tests"); };

const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/intel-models/entries.json"), "utf8"));
const E = fx.entries;
const hw = (name) => discover(JSON.parse(fs.readFileSync(path.join(root, `test/fixtures/intel-hardware/${name}.json`), "utf8")).probe).budget;
const mac = hw("apple-m2-pro-32g"), gpu = hw("linux-x64-rtx4090"), small = hw("apple-m1-16g"), refusedBudget = hw("unknown-riscv");

const roles = { processor: ["register"], reviewer: ["qualify-rights", "qualify", "suspend", "reinstate", "revoke"], release: ["suspend", "revoke"] };
const authorize = (actor, action) => (roles[actor.role] || []).includes(action);
const P = { role: "processor", id: "processor-1" }, RV = { role: "reviewer", id: "reviewer-1" }, RV2 = { role: "reviewer", id: "reviewer-2" }, REL = { role: "release", id: "release-1" };
let clock = Date.parse("2026-12-19T10:00:00Z");
const at = () => new Date((clock += 1000)).toISOString();
let runs = 0; // each evaluation run has its own digest
const evidence = (synthetic = false) => ({ kind: "evaluation-run", digest: (++runs).toString(16).padStart(64, "0"), suite: "int-054-fixture", measured_at: "2026-12-19T09:00:00Z", synthetic });
const apply = (reg, ev) => G.applyEvent(reg, { at: at(), ...ev }, { authorize });
const register = (reg, e, by = P) => apply(reg, { action: "register", model_id: e.model_id, version: e.version, by, entry: e });
function qualifyAll(reg, e, { synthetic = false, owner_decision } = {}) {
  const a = register(reg, e);
  const b = apply(reg, { action: "qualify-rights", model_id: e.model_id, version: e.version, by: RV, ...(owner_decision ? { owner_decision } : {}) });
  const c = apply(reg, { action: "qualify", model_id: e.model_id, version: e.version, by: RV, evidence: evidence(synthetic) });
  return [a, b, c];
}
const allowRights = () => ({ permitted: true });
const q = (use = "local-inference", extra = {}) => ({ use, context_tokens: 4096, ...extra });

// ---------------------------------------------------------------- contract drift
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/model-registry.v1.json"), "utf8"));
check("contract: schema", contract.schema === G.REGISTRY_VERSION);
for (const [k, v] of Object.entries({ statuses: G.STATUSES, actions: G.ACTIONS, action_roles: G.ACTION_ROLES, model_uses: G.MODEL_USES, use_states: G.USE_STATES, rights_mapping: G.RIGHTS_MAPPING, licence_policy: G.LICENCE_POLICY, modes: G.MODES, rejections: G.REJECTIONS, selection_reasons: G.SELECTION_REASONS, verify_codes: G.VERIFY_CODES })) {
  check(`contract: ${k} matches the module`, JSON.stringify(contract[k]) === JSON.stringify(v));
}
{
  const src = fs.readFileSync(path.join(root, "tools/intel/runtime/registry.mjs"), "utf8");
  const rej = new Set([...src.matchAll(/rejected\("([a-z-]+)"/g)].map((m) => m[1]));
  check("contract: every rejection the module returns is declared", [...rej].every((c) => G.REJECTIONS.includes(c)), [...rej]);
  check("contract: every declared rejection is returned somewhere", G.REJECTIONS.every((c) => rej.has(c)), G.REJECTIONS.filter((c) => !rej.has(c)));
  const sel = new Set([...src.matchAll(/reasons\.push\("([a-z-]+)"\)/g)].map((m) => m[1]).concat(["invalid-query"]));
  check("contract: selection reasons match the module", JSON.stringify([...sel].sort()) === JSON.stringify([...G.SELECTION_REASONS].sort()), [...sel]);
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const banned = ["fetch(", "http", "node:", "child_process", "XMLHttpRequest", "WebSocket", "import(", "require("];
  check("no downloads: module has no network, process or file-system code", banned.every((b) => !code.includes(b)), banned.filter((b) => code.includes(b)));
  const imports = [...code.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
  check("no downloads: imports only the runtime, hardware and time modules", JSON.stringify(imports) === '["../lib/utc-time.mjs","./runtime.mjs","./hardware.mjs"]', imports);
}

// ---------------------------------------------------------------- entry validation
for (const [name, e] of Object.entries(E)) {
  const errs = G.validateEntry(e);
  check(`fixture ${name}: valid entry`, errs.length === 0, errs);
}
{
  const e = E["apache-coder-v1"];
  const bad = [
    ["a branch instead of a revision", { ...e, source: { ...e.source, revision: "main" } }],
    ["a short commit", { ...e, source: { ...e.source, revision: e.source.revision.slice(0, 12) } }],
    ["uppercase digest", { ...e, files: [{ ...e.files[0], sha256: e.files[0].sha256.toUpperCase() }] }],
    ["path traversal", { ...e, files: [{ ...e.files[0], path: "../../etc/passwd" }] }],
    ["absolute path", { ...e, files: [{ ...e.files[0], path: "/tmp/w.gguf" }] }],
    ["dot segment", { ...e, files: [{ ...e.files[0], path: "a/./w.gguf" }] }],
    ["duplicate files", { ...e, files: [e.files[0], e.files[0]] }],
    ["no files", { ...e, files: [] }],
    ["zero size", { ...e, files: [{ ...e.files[0], size_bytes: 0 }] }],
    ["a URL in the source (extra field)", { ...e, source: { ...e.source, url: "https://example.com/w.gguf" } }],
    ["unknown top-level field", { ...e, download_url: "https://example.com" }],
    ["licence without text digest", { ...e, licence: { spdx: "MIT" } }],
    ["unknown use", { ...e, permitted_uses: { ...e.permitted_uses, "mind-reading": "granted" } }],
    ["unknown use state", { ...e, permitted_uses: { ...e.permitted_uses, evaluation: "maybe" } }],
    ["unknown backend", { ...e, runtime: { ...e.runtime, backends: ["tpu"] } }],
    ["unknown feature", { ...e, runtime: { ...e.runtime, features: ["telepathy"] } }],
    ["uppercase model id", { ...e, model_id: "Fixture/X" }],
    ["unknown format", { ...e, format: "pickle" }],
  ];
  for (const [label, entry] of bad) check(`entry refused: ${label}`, G.validateEntry(entry).length > 0);
  const nc = { ...E["nc-research"], permitted_uses: { ...E["nc-research"].permitted_uses, commercial: "granted" } };
  const reg = G.createRegistry();
  check("register: a non-commercial licence with a commercial grant is refused", register(reg, nc).code === "non-commercial-conflict");
}

// ---------------------------------------------------------------- qualification ladder and duties
{
  const reg = G.createRegistry();
  const e = E["apache-coder-v1"];
  check("register: by the processor → proposed", register(reg, e).status === "proposed");
  check("register: the same model and version twice is refused", register(reg, e).code === "duplicate-version");
  check("register: a reviewer cannot register", register(reg, E["mit-small"], RV).code === "invalid-actor");
  check("qualify: skipping rights qualification is refused", apply(reg, { action: "qualify", model_id: e.model_id, version: 1, by: RV, evidence: evidence() }).code === "wrong-status");
  const self = G.applyEvent(reg, { action: "qualify-rights", model_id: e.model_id, version: 1, by: { role: "reviewer", id: "processor-1" }, at: at() }, { authorize });
  check("duties: the proposer's id cannot rights-qualify its own entry", self.code === "separation-of-duties");
  check("qualify-rights: Apache-2.0 qualifies on review", apply(reg, { action: "qualify-rights", model_id: e.model_id, version: 1, by: RV }).status === "rights-qualified");
  check("qualify: evidence without a digest is refused", apply(reg, { action: "qualify", model_id: e.model_id, version: 1, by: RV, evidence: { kind: "evaluation-run", suite: "x", measured_at: "2026-12-19T09:00:00Z", synthetic: false } }).code === "invalid-evidence");
  check("qualify: evidence that is not an evaluation run is refused", apply(reg, { action: "qualify", model_id: e.model_id, version: 1, by: RV, evidence: { ...evidence(), kind: "vendor-claim" } }).code === "invalid-evidence");
  check("qualify: evidence measured after the event is refused", apply(reg, { action: "qualify", model_id: e.model_id, version: 1, by: RV, evidence: { ...evidence(), measured_at: "2027-01-01T00:00:00Z" } }).code === "invalid-evidence");
  check("qualify: with measured evidence → qualified", apply(reg, { action: "qualify", model_id: e.model_id, version: 1, by: RV2, evidence: evidence() }).status === "qualified");
  {
    const r = G.createRegistry(), one = evidence(), a = E["apache-coder-v1"], b = E["mit-small"];
    for (const x of [a, b]) { register(r, x); apply(r, { action: "qualify-rights", model_id: x.model_id, version: x.version, by: RV }); }
    const qualify = (x, ev) => apply(r, { action: "qualify", model_id: x.model_id, version: x.version, by: RV, evidence: ev });
    check("qualify: one run qualifies one model version, not a second", qualify(a, one).ok && qualify(b, one).code === "invalid-evidence" && qualify(b, evidence()).ok);
  }
  check("status(): qualified", G.status(reg, e.model_id, 1) === "qualified" && G.status(reg, e.model_id, 9) === null);

  const reg2 = G.createRegistry();
  register(reg2, E["custom-licence"]);
  const noDecision = apply(reg2, { action: "qualify-rights", model_id: "fixture/custom-licence", version: 1, by: RV });
  check("licence: a custom licence needs an owner decision", noDecision.code === "owner-decision-required" && noDecision.detail === "LicenseRef-fixture-community");
  check("licence: an owner decision must be #<issue>", apply(reg2, { action: "qualify-rights", model_id: "fixture/custom-licence", version: 1, by: RV, owner_decision: "yes" }).code === "invalid-event");
  check("licence: with an owner decision it qualifies", apply(reg2, { action: "qualify-rights", model_id: "fixture/custom-licence", version: 1, by: RV, owner_decision: "#1119" }).status === "rights-qualified");

  const reg3 = G.createRegistry();
  check("authorize: default deny (no authorize function)", G.applyEvent(reg3, { action: "register", model_id: e.model_id, version: 1, by: P, at: at(), entry: e }).code === "not-authorized");
  check("authorize: only a literal true allows", G.applyEvent(reg3, { action: "register", model_id: e.model_id, version: 1, by: P, at: at(), entry: e }, { authorize: () => 1 }).code === "not-authorized");
  check("authorize: a throwing authorize denies", G.applyEvent(reg3, { action: "register", model_id: e.model_id, version: 1, by: P, at: at(), entry: e }, { authorize: () => { throw new Error(); } }).code === "not-authorized");
  check("events: unknown action", apply(reg3, { action: "promote", model_id: e.model_id, version: 1, by: RV }).code === "unknown-action");
  check("events: unknown model", apply(reg3, { action: "qualify-rights", model_id: "fixture/none", version: 1, by: RV }).code === "unknown-model");
  check("events: extra field refused", apply(reg3, { action: "register", model_id: e.model_id, version: 1, by: P, entry: e, url: "https://x" }).code === "invalid-event");
  check("events: model id must match the entry", apply(reg3, { action: "register", model_id: "fixture/other", version: 1, by: P, entry: e }).code === "invalid-event");
  check("events: time going backwards is refused", G.applyEvent(reg, { action: "suspend", model_id: e.model_id, version: 1, by: RV, at: "2020-01-01T00:00:00Z" }, { authorize }).code === "time-not-monotonic");
  check("events: a non-ISO time is refused", G.applyEvent(reg, { action: "suspend", model_id: e.model_id, version: 1, by: RV, at: "yesterday" }, { authorize }).code === "invalid-event");
  check("events: an impossible date is refused", G.applyEvent(reg, { action: "suspend", model_id: e.model_id, version: 1, by: RV, at: "2099-02-30T00:00:00Z" }, { authorize }).code === "invalid-event");
  const getter = { action: "register", model_id: "fixture/mit-small", version: 1, by: P, at: at() };
  Object.defineProperty(getter, "entry", { get: () => E["mit-small"], enumerable: true });
  check("events: a getter is refused", G.applyEvent(reg3, getter, { authorize }).code === "invalid-event");
  const ent = JSON.parse(JSON.stringify(E["mit-small"]));
  register(reg3, ent);
  ent.files[0].sha256 = "0".repeat(64);
  check("events: snapshotted; mutating the caller's entry changes nothing", reg3.log[0].entry.files[0].sha256 === E["mit-small"].files[0].sha256 && Object.isFrozen(reg3.log[0].entry.files[0]));
}

// ---------------------------------------------------------------- selection: default deny
{
  const reg = G.createRegistry();
  const opts = { budget: mac, rights: allowRights };
  register(reg, E["apache-coder-v1"]);
  let s = G.selectModel(reg, q(), opts);
  check("select: a proposed model is not selectable", !s.ok && s.rejected[0].reasons.includes("not-qualified"));
  check("select: a proposed model may not be evaluated either", G.selectModel(reg, q("evaluation"), { budget: mac, rights: allowRights }).reasons.includes("not-qualified"));
  apply(reg, { action: "qualify-rights", model_id: "fixture/apache-coder", version: 1, by: RV });
  s = G.selectModel(reg, q(), opts);
  check("select: a rights-qualified model is not selectable", !s.ok && s.rejected[0].reasons.includes("not-qualified"));
  const decided = { evaluate_before_qualification: true }; // a test value, not the owner's answer
  const forEvaluation = (r, decisions) => G.selectModel(r, q("evaluation"), { budget: mac, rights: allowRights, decisions });
  check("select: the owner has not decided whether a model may run before it is qualified, so it may not",
    G.OWNER_DECISIONS.evaluate_before_qualification === null && JSON.stringify(contract.owner_decisions) === JSON.stringify(G.OWNER_DECISIONS)
    && [undefined, null, {}, { evaluate_before_qualification: "yes" }].every((d) => forEvaluation(reg, d).reasons?.includes("not-qualified")));
  check("select: a rights-qualified model may be evaluated once that is decided, because that run is the evidence qualify needs", forEvaluation(reg, decided).ok, forEvaluation(reg, decided));
  check("select: but for no other use", G.MODEL_USES.filter((use) => use !== "evaluation").every((use) => !G.selectModel(reg, q(use), { budget: mac, rights: allowRights, decisions: decided }).ok));
  check("select: nor when its rights are refused", G.selectModel(reg, q("evaluation"), { budget: mac, rights: () => ({ permitted: false }), decisions: decided }).reasons.includes("rights-denied"));
  apply(reg, { action: "qualify", model_id: "fixture/apache-coder", version: 1, by: RV, evidence: evidence() });
  s = G.selectModel(reg, q(), opts);
  check("select: a qualified model is selected and placed", s.ok && s.model.model_id === "fixture/apache-coder" && s.model.version === 1 && ["cpu", "metal"].includes(s.model.placement.backend) && s.model.files[0].sha256 === E["apache-coder-v1"].files[0].sha256, s);
  check("select: bytes = weights + kv x context", s.ok && s.model.bytes === E["apache-coder-v1"].files[0].size_bytes + E["apache-coder-v1"].runtime.kv_bytes_per_token * 4096);
  check("select: returns the exact revision", s.ok && s.model.source_revision === E["apache-coder-v1"].source.revision);
  check("select: no rights evaluator in operational mode → rights-unavailable", G.selectModel(reg, q(), { budget: mac }).reasons.includes("rights-unavailable"));
  check("select: test mode without a rights evaluator uses the entry's grants", G.selectModel(reg, q(), { budget: mac, mode: "test" }).ok);
  const denyTraining = (id, use) => ({ permitted: use !== "training" });
  check("select: rights mapping (fine-tuning needs INT-023 training)", G.selectModel(reg, q("evaluation"), { budget: mac, rights: denyTraining }).ok && G.selectModel(reg, q("fine-tuning"), { budget: mac, rights: allowRights }).reasons.includes("use-not-granted"));
  const seen = [];
  G.selectModel(reg, q("commercial"), { budget: mac, rights: (id, use, t) => { seen.push([id, use, t]); return { permitted: true }; }, at: "2026-12-19T12:00:00Z" });
  check("select: the rights seam is asked for storage and the mapped use, with the time", JSON.stringify(seen) === JSON.stringify([["fixture/apache-coder", "storage", "2026-12-19T12:00:00Z"], ["fixture/apache-coder", "commercial", "2026-12-19T12:00:00Z"]]), seen);
  check("select: a rights denial refuses", G.selectModel(reg, q(), { budget: mac, rights: () => ({ permitted: false, reason: "revoked" }) }).reasons.includes("rights-denied"));
  check("select: a truthy non-boolean rights answer refuses", G.selectModel(reg, q(), { budget: mac, rights: () => ({ permitted: "yes" }) }).reasons.includes("rights-denied"));
  check("select: a throwing rights evaluator refuses", G.selectModel(reg, q(), { budget: mac, rights: () => { throw new Error(); } }).reasons.includes("rights-denied"));
  check("select: redistribution denied by the entry", G.selectModel(reg, q("redistribution"), opts).reasons.includes("use-not-granted"));
  check("select: commercial unresolved is denied", G.selectModel(reg, q("commercial"), opts).reasons.includes("use-not-granted"));
  check("select: missing feature", G.selectModel(reg, q("local-inference", { features: ["embeddings"] }), opts).reasons.includes("capability-missing"));
  check("select: context above the model's", G.selectModel(reg, { use: "local-inference", context_tokens: 9000 }, opts).reasons.includes("context-too-large"));
  check("select: no budget refuses", G.selectModel(reg, q(), { rights: allowRights }).reasons.includes("no-budget"));
  check("select: a refused (unknown hardware) budget refuses", G.selectModel(reg, q(), { budget: refusedBudget, rights: allowRights }).reasons.includes("over-budget"));
  check("select: invalid query", G.selectModel(reg, { use: "x", context_tokens: 1 }, opts).reasons[0] === "invalid-query" && G.selectModel(reg, q(), { ...opts, mode: "lenient" }).reasons[0] === "invalid-query");

  qualifyAll(reg, E["huge"]);
  const huge = G.selectModel(reg, q("local-inference", { model_id: "fixture/huge" }), { budget: gpu, rights: allowRights });
  check("select: an 80 GiB cuda-only model does not fit a 24 GiB GPU", !huge.ok && huge.rejected[0].reasons.includes("over-budget"));
  qualifyAll(reg, E["apache-coder-v2"]);
  const latest = G.selectModel(reg, q("local-inference", { model_id: "fixture/apache-coder" }), opts);
  check("select: the highest qualified version is preferred", latest.ok && latest.model.version === 2 && latest.eligible === 2);
  const tight = G.selectModel(reg, { use: "local-inference", model_id: "fixture/apache-coder", context_tokens: 8192 }, { budget: small, rights: allowRights });
  check("select: on a 16 GiB Mac both versions fit (6.8 GiB budget)", tight.ok && tight.model.version === 2, tight);

  qualifyAll(reg, E["inference-denied"]);
  check("select: an entry denying local-inference is never selected", G.selectModel(reg, q("local-inference", { model_id: "fixture/no-inference" }), opts).reasons.includes("use-not-granted"));
}

// ---------------------------------------------------------------- synthetic evidence
{
  const reg = G.createRegistry();
  qualifyAll(reg, E["mit-small"], { synthetic: true });
  check("evidence: synthetic evidence is refused in operational mode", G.selectModel(reg, q(), { budget: mac, rights: allowRights }).reasons.includes("synthetic-evidence"));
  check("evidence: synthetic evidence is accepted only in test mode", G.selectModel(reg, q(), { budget: mac, rights: allowRights, mode: "test" }).ok);
}

// ---------------------------------------------------------------- suspension and revocation
{
  const reg = G.createRegistry();
  qualifyAll(reg, E["apache-coder-v1"]);
  qualifyAll(reg, E["apache-coder-v2"]);
  const opts = { budget: mac, rights: allowRights };
  check("suspend: by the release identity", apply(reg, { action: "suspend", model_id: "fixture/apache-coder", version: 2, by: REL, reason: "regression found" }).status === "suspended");
  const s = G.selectModel(reg, q("local-inference", { model_id: "fixture/apache-coder" }), opts);
  check("suspend: v2 is refused, v1 is still selectable", s.ok && s.model.version === 1 && s.rejected.some((r) => r.version === 2 && r.reasons.includes("suspended")));
  check("reinstate: the release identity cannot reinstate", apply(reg, { action: "reinstate", model_id: "fixture/apache-coder", version: 2, by: REL }).code === "invalid-actor");
  apply(reg, { action: "suspend", model_id: "fixture/apache-coder", version: 1, by: RV });
  check("reinstate: not by the suspender", apply(reg, { action: "reinstate", model_id: "fixture/apache-coder", version: 1, by: RV }).code === "separation-of-duties");
  check("reinstate: by another reviewer → back to qualified", apply(reg, { action: "reinstate", model_id: "fixture/apache-coder", version: 1, by: RV2 }).status === "qualified");
  check("revoke: one version", apply(reg, { action: "revoke", model_id: "fixture/apache-coder", version: 1, by: RV, reason: "licence withdrawn" }).status === "revoked");
  check("revoke: a revoked version cannot be suspended or reinstated", apply(reg, { action: "suspend", model_id: "fixture/apache-coder", version: 1, by: RV }).code === "already-revoked" && apply(reg, { action: "reinstate", model_id: "fixture/apache-coder", version: 1, by: RV2 }).code === "wrong-status");
  check("revoke: revoking twice is refused", apply(reg, { action: "revoke", model_id: "fixture/apache-coder", version: 1, by: RV }).code === "already-revoked");
  check("revoke: a revoked model cannot be re-qualified", apply(reg, { action: "qualify", model_id: "fixture/apache-coder", version: 1, by: RV2, evidence: evidence() }).code === "wrong-status");
  const all = apply(reg, { action: "revoke", model_id: "fixture/apache-coder", version: 2, by: REL, scope: "all-versions", reason: "vendor withdrew the model" });
  check("revoke: all versions at once (only those still live)", all.ok && all.versions === 1 && G.status(reg, "fixture/apache-coder", 2) === "revoked");
  const after = G.selectModel(reg, q("local-inference", { model_id: "fixture/apache-coder" }), opts);
  check("revoke: no version of a revoked model is selectable", !after.ok && after.rejected.every((r) => r.reasons.includes("revoked")));
  check("revoke: bad scope refused", apply(reg, { action: "revoke", model_id: "fixture/apache-coder", version: 2, by: REL, scope: "everything" }).code === "invalid-event");
  const replayed = G.replay(JSON.parse(JSON.stringify(reg.log)));
  check("replay: state is a pure function of the log (JSON round trip)", JSON.stringify([...replayed.entries()].map(([k, v]) => [k, v.status])) === JSON.stringify([...G.replay(reg.log).entries()].map(([k, v]) => [k, v.status])));
  check("log: append-only entries are frozen", reg.log.every(Object.isFrozen));
}

// ---------------------------------------------------------------- runtime gate (INT-049 end to end)
{
  const reg = G.createRegistry();
  // The mock runtime serves "mock/echo-1"; register an entry under that id.
  const entry = JSON.parse(JSON.stringify(E["mit-small"]));
  entry.model_id = "mock/echo-1";
  qualifyAll(reg, entry);
  const resolveBinding = (providerId, modelId) => providerId === "mock-echo" && modelId === entry.model_id
    ? { version: entry.version, source_revision: entry.source.revision } : null;
  const opts = { budget: mac, rights: allowRights, context_tokens: 2048 };
  const provider = createMockProvider();
  const runtime = (options, p = provider) => R.createRuntime({ providers: [p], authorizeModel: G.runtimeAuthorizer(reg, options) });
  const rt = runtime({ ...opts, resolveBinding });
  const req = { model: "mock/echo-1", messages: [{ role: "user", content: "hi" }], max_output_tokens: 8 };
  const unbound = await runtime(opts).generate(req);
  check("gate: a provider without an exact binding is refused before generation", unbound.error?.code === "model-not-approved" && provider.stats.calls === 0);
  const wrongRevision = await runtime({ ...opts, resolveBinding: () => ({ version: entry.version, source_revision: "f".repeat(40) }) }).generate(req);
  check("gate: a mismatched source revision is refused before generation", wrongRevision.error?.code === "model-not-approved" && provider.stats.calls === 0);
  const other = createMockProvider({ id: "other-provider" });
  const wrongProvider = await runtime({ ...opts, resolveBinding }, other).generate(req);
  check("gate: another provider cannot use the binding", wrongProvider.error?.code === "model-not-approved" && other.stats.calls === 0);
  const noRights = await runtime({ budget: mac, resolveBinding }).generate(req);
  check("gate: without the rights evaluator nothing runs in operational mode", noRights.error?.code === "model-not-approved");
  const ok = await rt.generate(req);
  check("gate: a qualified model runs through the runtime", ok.ok, ok);
  const alternate = { ...entry, version: 2, source: { ...entry.source, revision: "e".repeat(40) } };
  qualifyAll(reg, alternate);
  apply(reg, { action: "suspend", model_id: "mock/echo-1", version: 1, by: REL, reason: "test" });
  const sus = await rt.generate(req);
  check("gate: suspension applies to the very next request", !sus.ok && sus.error.code === "model-not-approved");
  apply(reg, { action: "reinstate", model_id: "mock/echo-1", version: 1, by: RV2 });
  check("gate: reinstated by another reviewer runs again", (await rt.generate(req)).ok);
  apply(reg, { action: "revoke", model_id: "mock/echo-1", version: 1, by: RV, reason: "test" });
  const rev = await rt.generate(req);
  check("gate: revocation of the bound version applies even with another eligible version", !rev.ok && rev.error.code === "model-not-approved");
  const unreg = await R.createRuntime({ providers: [createMockProvider()], authorizeModel: G.runtimeAuthorizer(G.createRegistry(), { ...opts, resolveBinding }) }).generate(req);
  check("gate: an unregistered model cannot be selected", !unreg.ok && unreg.error.code === "model-not-approved");
}

// ---------------------------------------------------------------- real INT-023 rights, exercised with synthetic revisions
{
  const reg = G.createRegistry(), crosswalk = createStore(), ledger = createLedger();
  const modelId = "mock/echo-1";
  const first = { ...E["apache-coder-v1"], model_id: modelId,
    permitted_uses: { ...E["apache-coder-v1"].permitted_uses, commercial: "granted" } };
  const second = { ...E["apache-coder-v2"], model_id: modelId };
  const start = "2026-12-19T10:30:00Z", revokedAt = "2026-12-19T11:30:00Z";
  const resource = (id, { version, source_revision }) => ({
    kind: "resource", system: "model-registry", uri: `${id}@${version}/${source_revision}`,
  });
  const binding = (entry) => ({ version: entry.version, source_revision: entry.source.revision });
  for (const entry of [first, second]) {
    const { kind, system, uri } = resource(modelId, binding(entry));
    check(`rights integration: version ${entry.version} has a qualified entry and its own resource`, qualifyAll(reg, entry).every((r) => r.ok) && ingest(crosswalk, {
      kind, source: { system, uri }, agent_id: "fixture-registry", agent_ref: uri,
      source_revision: entry.source.revision, content_digest: `sha256:${entry.files[0].sha256}`, observed_at: start,
    }).ok);
  }
  const rights = (id, use, time, revision) => evaluate(ledger, crosswalk, resource(id, revision), use, time);
  const request = q("local-inference", { model_id: modelId });
  const options = { budget: mac, rights, at: start };
  const noGrant = G.selectModel(reg, request, options);
  check("rights integration: qualified revisions with no grant are denied",
    !noGrant.ok && noGrant.rejected.length === 2 && noGrant.rejected.every((row) => row.reasons.includes("rights-denied")));

  const steward = { authorize: (actor) => actor === "fixture-steward" };
  const subject = resource(modelId, binding(first));
  const grant = (use) => recordRight(ledger, crosswalk, {
    subject, use, state: "granted", source: "licence", licence_ref: "FIXTURE-LICENCE",
    grantor: "fixture-owner", valid_from: start, recorded_by: "fixture-steward", recorded_at: start,
  }, steward);
  check("rights integration: storage grant recorded for the first revision", grant("storage").ok);
  const selection = G.selectModel(reg, request, options);
  check("rights integration: storage grant selects only the licensed revision",
    selection.model?.version === first.version && selection.model.source_revision === first.source.revision
    && selection.rejected.some((row) => row.version === second.version && row.reasons.includes("rights-denied")), selection);
  const commercial = q("commercial", { model_id: modelId, version: first.version });
  const missingCommercial = G.selectModel(reg, commercial, options);
  check("rights integration: storage alone does not grant a commercial use",
    !missingCommercial.ok && missingCommercial.reasons.includes("rights-denied"));
  check("rights integration: the mapped commercial grant permits the pinned revision",
    grant("commercial").ok && G.selectModel(reg, commercial, options).model?.source_revision === first.source.revision);

  let time = start;
  const provider = createMockProvider();
  const rt = R.createRuntime({ providers: [provider], authorizeModel: G.runtimeAuthorizer(reg, {
    ...options, at: () => time, resolveBinding: () => binding(first),
  }) });
  const prompt = { model: modelId, messages: [{ role: "user", content: "synthetic" }], max_output_tokens: 8 };
  check("rights integration: the model runs with a live ledger grant", (await rt.generate(prompt)).ok && provider.stats.calls === 1);
  check("rights integration: the storage right is revoked in the ledger", revoke(ledger, crosswalk, {
    subject, uses: ["storage"], reason: "fixture withdrawal", revoked_by: "fixture-steward", at: revokedAt,
  }, steward).ok);
  time = revokedAt;
  const denied = await rt.generate(prompt);
  check("rights integration: the next runtime request is denied after revocation",
    denied.error?.code === "model-not-approved" && provider.stats.calls === 1);
  check("rights integration: the same revision was selectable before revocation",
    G.selectModel(reg, request, options).model?.source_revision === first.source.revision);
}

// ---------------------------------------------------------------- file verification (no downloads)
{
  const reg = G.createRegistry();
  qualifyAll(reg, E["tiny-verify"]);
  const sel = G.selectModel(reg, q("local-inference", { model_id: "fixture/tiny-verify" }), { budget: mac, rights: allowRights });
  check("verify: the tiny synthetic entry is selectable", sel.ok, sel);
  const enc = new TextEncoder();
  const files = Object.fromEntries(Object.entries(fx.synthetic_files).map(([p, c]) => [p, enc.encode(c)]));
  const reader = (overrides = {}) => async (p) => (p in overrides ? overrides[p] : files[p] ?? null);
  const good = await G.verifyFiles(sel.model, reader());
  check("verify: present files match their SHA-256 and size", good.ok, good);
  const missing = await G.verifyFiles(sel.model, reader({ "tiny/weights.gguf": null }));
  check("verify: a missing file is reported, never fetched", !missing.ok && missing.problems[0].code === "file-missing" && fetchCalls === 0);
  const tampered = new Uint8Array(files["tiny/weights.gguf"]); tampered[0] ^= 1;
  const t = await G.verifyFiles(sel.model, reader({ "tiny/weights.gguf": tampered }));
  check("verify: one flipped bit is a digest mismatch", !t.ok && t.problems[0].code === "digest-mismatch");
  const shorter = await G.verifyFiles(sel.model, reader({ "tiny/tokenizer.json": files["tiny/tokenizer.json"].slice(1) }));
  check("verify: a truncated file is a size mismatch", !shorter.ok && shorter.problems[0].code === "size-mismatch");
  const str = await G.verifyFiles(sel.model, reader({ "tiny/weights.gguf": "text" }));
  check("verify: a non-bytes answer is unreadable", !str.ok && str.problems[0].code === "file-unreadable");
  const thr = await G.verifyFiles(sel.model, async () => { throw new Error("EACCES"); });
  check("verify: a throwing reader counts as missing", !thr.ok && thr.problems.every((p) => p.code === "file-missing"));
}

check("no downloads: nothing called fetch during the suite", fetchCalls === 0);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
