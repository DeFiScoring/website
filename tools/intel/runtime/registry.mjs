/* Model registry and licence qualification (INT-051, DeFiScoring/website#1119).
 *
 * Internal engineering-intelligence system only; never customer-facing.
 *
 * Records which local models may be used, at which exact revision, with which
 * file digests, under which licence and for which uses, and how far each has
 * been qualified. It never downloads, installs or runs a model: there is no
 * network, process or file-system code here. Files are checked against their
 * recorded digests by a reader the caller injects (verifyFiles), over files
 * that are already present; acquiring them is a separate, approved step.
 *
 * Rules:
 *   - Append-only log. The registry is { version, log }; every answer is a pure
 *     function of (log, time), so replaying the log gives the same state.
 *   - Exact identity. An entry pins model_id + version to a source revision
 *     (40 hex), every file's SHA-256 and size, and the licence's SPDX id plus
 *     the SHA-256 of the licence text.
 *   - Qualification ladder: proposed -> rights-qualified -> qualified.
 *     suspended and revoked stop selection; revoked is final.
 *   - Separation of duties: the processor that registers an entry never
 *     qualifies it; a reinstatement is by a reviewer other than the suspender.
 *     authorize(actor, action) is injected and denies by default.
 *   - Licence policy: listed permissive licences qualify on review; any other
 *     licence needs an owner decision (#issue) recorded with the review; a
 *     non-commercial licence can never carry a commercial grant.
 *   - Qualification needs measured evidence (an evaluation run digest). Evidence
 *     marked synthetic qualifies only in "test" mode, never "operational".
 *   - Selection is default deny: a model is selectable only when it is
 *     qualified, not suspended or revoked, the use is granted, the usage-rights
 *     ledger (INT-023, injected) agrees, its features and context are enough,
 *     and its weights plus KV cache fit the hardware budget (INT-050).
 *     For the "evaluation" use, rights-qualified is enough only once the owner
 *     has decided so (OWNER_DECISIONS); until then it is refused too.
 *
 * The contract is tools/intel/contracts/model-registry.v1.json;
 * test/intel-model-registry.mjs fails when the two drift.
 */
import { utcMs } from "../lib/utc-time.mjs";
import { FEATURES } from "./runtime.mjs";
import { placeModel, BACKENDS } from "./hardware.mjs";

export const REGISTRY_VERSION = "intel.model-registry.v1";
export const STATUSES = Object.freeze(["proposed", "rights-qualified", "qualified", "suspended", "revoked"]);
export const ACTIONS = Object.freeze(["register", "qualify-rights", "qualify", "suspend", "reinstate", "revoke"]);
export const ACTION_ROLES = Object.freeze({
  register: Object.freeze(["processor"]),
  "qualify-rights": Object.freeze(["reviewer"]),
  qualify: Object.freeze(["reviewer"]),
  suspend: Object.freeze(["reviewer", "release"]),
  reinstate: Object.freeze(["reviewer"]),
  revoke: Object.freeze(["reviewer", "release"]),
});
export const MODEL_USES = Object.freeze(["local-inference", "evaluation", "fine-tuning", "output-in-repository", "commercial", "redistribution"]);
export const USE_STATES = Object.freeze(["granted", "denied", "unresolved"]);
/* INT-023 rights uses each model use also needs. storage = keeping the weights. */
export const RIGHTS_MAPPING = Object.freeze({
  "local-inference": Object.freeze(["storage"]),
  evaluation: Object.freeze(["storage"]),
  "fine-tuning": Object.freeze(["storage", "training"]),
  "output-in-repository": Object.freeze(["storage"]),
  commercial: Object.freeze(["storage", "commercial"]),
  redistribution: Object.freeze(["storage", "redistribution"]),
});
export const FORMATS = Object.freeze(["gguf", "safetensors", "mlx"]);
export const SOURCE_KINDS = Object.freeze(["huggingface", "vendor", "internal"]);
export const LICENCE_POLICY = Object.freeze({
  review_only: Object.freeze(["Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause"]),
  non_commercial_pattern: "-NC-|^LicenseRef-.*-nc$|NonCommercial",
  other: "owner decision (#issue) required in the qualify-rights event",
});
export const MODES = Object.freeze(["operational", "test"]);
export const REJECTIONS = Object.freeze([
  "invalid-event", "invalid-entry", "invalid-actor", "not-authorized", "unknown-action", "duplicate-version",
  "unknown-model", "wrong-status", "separation-of-duties", "owner-decision-required", "non-commercial-conflict",
  "invalid-evidence", "time-not-monotonic", "already-revoked",
]);
export const SELECTION_REASONS = Object.freeze([
  "not-qualified", "suspended", "revoked", "synthetic-evidence", "use-not-granted", "rights-denied", "rights-unavailable",
  "capability-missing", "context-too-large", "no-budget", "over-budget", "invalid-query",
]);

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_VERSION = 1_000_000;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
const ACTOR_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISSUE = /^#[1-9][0-9]{0,6}$/;
const SPDX = /^(?:[A-Za-z0-9.+-]{1,64}|LicenseRef-[A-Za-z0-9.-]{1,64})$/;
const NC = new RegExp(LICENCE_POLICY.non_commercial_pattern, "i");
const isInt = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const isTime = (t) => Number.isFinite(utcMs(t));

/* Deep copy of JSON data only; anything else (functions, getters' results are
 * taken once, symbols, cycles) is rejected by the validators afterwards. */
function snapshot(v, depth = 0) {
  if (depth > 8) throw new Error("too deep");
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new Error("number"); return v; }
  if (Array.isArray(v)) { if (v.length > 256) throw new Error("array"); return v.map((x) => snapshot(x, depth + 1)); }
  if (plain(v)) {
    const o = {};
    for (const k of Object.keys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!("value" in d)) throw new Error("getter");
      o[k] = snapshot(d.value, depth + 1);
    }
    return o;
  }
  throw new Error("not JSON data");
}
function freezeDeep(v) {
  if (v && typeof v === "object") { Object.values(v).forEach(freezeDeep); Object.freeze(v); }
  return v;
}

export function validateEntry(e) {
  const errors = [];
  const allowed = new Set(["model_id", "version", "display_name", "format", "source", "files", "licence", "permitted_uses", "runtime"]);
  if (!plain(e)) return ["entry must be an object"];
  for (const k of Object.keys(e)) if (!allowed.has(k)) errors.push(`unknown field ${k}`);
  if (typeof e.model_id !== "string" || !MODEL_ID.test(e.model_id)) errors.push("model_id must be <namespace>/<name>, lowercase");
  if (!isInt(e.version, 1, MAX_VERSION)) errors.push("version must be a positive integer");
  if (e.display_name !== undefined && (typeof e.display_name !== "string" || e.display_name.length > 120)) errors.push("display_name too long");
  if (!FORMATS.includes(e.format)) errors.push(`format must be one of ${FORMATS.join(", ")}`);
  const s = e.source;
  if (!plain(s) || !SOURCE_KINDS.includes(s.kind) || typeof s.repository !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(s.repository) || !HEX40.test(s.revision || "") || Object.keys(s).some((k) => !["kind", "repository", "revision"].includes(k))) {
    errors.push("source must be { kind, repository: owner/name, revision: 40 lowercase hex } (a branch or tag is not exact)");
  }
  if (!Array.isArray(e.files) || e.files.length === 0 || e.files.length > 64) errors.push("files must list 1..64 files");
  else {
    const seen = new Set();
    for (const f of e.files) {
      if (!plain(f) || Object.keys(f).some((k) => !["path", "sha256", "size_bytes"].includes(k))) { errors.push("file must be { path, sha256, size_bytes }"); continue; }
      if (typeof f.path !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(f.path) || f.path.split("/").some((p) => p === "." || p === "..") || f.path.length > 200) errors.push(`file path invalid: ${String(f.path).slice(0, 60)}`);
      if (!HEX64.test(f.sha256 || "")) errors.push("file sha256 must be 64 lowercase hex");
      if (!isInt(f.size_bytes, 1, 2 ** 45)) errors.push("file size_bytes must be a positive integer");
      if (seen.has(f.path)) errors.push(`duplicate file ${f.path}`);
      seen.add(f.path);
    }
  }
  const l = e.licence;
  if (!plain(l) || typeof l.spdx !== "string" || !SPDX.test(l.spdx) || !HEX64.test(l.text_sha256 || "") || Object.keys(l).some((k) => !["spdx", "text_sha256"].includes(k))) errors.push("licence must be { spdx, text_sha256 }");
  const u = e.permitted_uses;
  if (!plain(u) || Object.keys(u).some((k) => !MODEL_USES.includes(k)) || Object.values(u).some((v) => !USE_STATES.includes(v))) errors.push("permitted_uses maps MODEL_USES to granted, denied or unresolved");
  else if (plain(l) && typeof l.spdx === "string" && NC.test(l.spdx) && u.commercial === "granted") errors.push("non-commercial-conflict");
  const r = e.runtime;
  if (!plain(r) || !isInt(r.context_tokens, 1, 10_000_000) || !isInt(r.kv_bytes_per_token, 0, 2 ** 30)
    || !Array.isArray(r.backends) || r.backends.length === 0 || r.backends.some((b) => !BACKENDS.includes(b))
    || !Array.isArray(r.features) || r.features.some((f) => !FEATURES.includes(f))
    || Object.keys(r).some((k) => !["context_tokens", "kv_bytes_per_token", "backends", "features"].includes(k))) {
    errors.push("runtime must be { context_tokens, kv_bytes_per_token, backends, features }");
  }
  return errors;
}

function validateActor(a) {
  return plain(a) && typeof a.role === "string" && typeof a.id === "string" && ACTOR_ID.test(a.id) && Object.keys(a).every((k) => k === "role" || k === "id");
}
function validateEvidence(ev) {
  return plain(ev) && ev.kind === "evaluation-run" && HEX64.test(ev.digest || "") && typeof ev.suite === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(ev.suite)
    && isTime(ev.measured_at) && typeof ev.synthetic === "boolean" && Object.keys(ev).every((k) => ["kind", "digest", "suite", "measured_at", "synthetic"].includes(k));
}

export function createRegistry() { return { version: REGISTRY_VERSION, log: [] }; }

/* Pure: the state of every (model_id, version) after the log. */
export function replay(log) {
  const versions = new Map();
  for (const ev of log) {
    const key = `${ev.model_id}@${ev.version}`;
    if (ev.action === "register") { versions.set(key, { entry: ev.entry, status: "proposed", proposer: ev.by.id, history: [ev], evidence: null, owner_decision: null, suspended_by: null, before_suspend: null }); continue; }
    const v = versions.get(key);
    v.history.push(ev);
    if (ev.action === "qualify-rights") { v.status = "rights-qualified"; v.owner_decision = ev.owner_decision || null; }
    else if (ev.action === "qualify") { v.status = "qualified"; v.evidence = ev.evidence; }
    else if (ev.action === "suspend") { v.before_suspend = v.status; v.status = "suspended"; v.suspended_by = ev.by.id; }
    else if (ev.action === "reinstate") { v.status = v.before_suspend; v.suspended_by = null; v.before_suspend = null; }
    else if (ev.action === "revoke") v.status = "revoked";
  }
  return versions;
}

const rejected = (code, detail) => ({ ok: false, code, ...(detail !== undefined ? { detail } : {}) });

/* Append one event after checking it. Returns { ok: true, status } or { ok: false, code }.
 * event = { action, model_id, version, by: { role, id }, at, entry? (register),
 *           owner_decision? (qualify-rights), evidence? (qualify), reason? } */
export function applyEvent(registry, input, { authorize = () => false } = {}) {
  let ev;
  try { ev = snapshot(input); } catch { return rejected("invalid-event"); }
  if (!plain(ev)) return rejected("invalid-event");
  if (!ACTIONS.includes(ev.action)) return rejected("unknown-action");
  if (!validateActor(ev.by) || !ACTION_ROLES[ev.action].includes(ev.by.role)) return rejected("invalid-actor");
  if (!isTime(ev.at)) return rejected("invalid-event", "at must be an ISO UTC time");
  const last = registry.log[registry.log.length - 1];
  if (last && Date.parse(ev.at) < Date.parse(last.at)) return rejected("time-not-monotonic");
  if (ev.reason !== undefined && (typeof ev.reason !== "string" || ev.reason.length > 500)) return rejected("invalid-event", "reason");
  let allowed = false;
  try { allowed = authorize(Object.freeze({ ...ev.by }), ev.action) === true; } catch { allowed = false; }
  if (!allowed) return rejected("not-authorized");

  const allowedKeys = { register: ["entry"], "qualify-rights": ["owner_decision"], qualify: ["evidence"], suspend: ["reason"], reinstate: ["reason"], revoke: ["reason", "scope"] }[ev.action];
  for (const k of Object.keys(ev)) if (!["action", "model_id", "version", "by", "at", "reason", ...allowedKeys].includes(k)) return rejected("invalid-event", `unexpected field ${k}`);

  const state = replay(registry.log);
  if (ev.action === "register") {
    const errs = validateEntry(ev.entry);
    if (errs.includes("non-commercial-conflict")) return rejected("non-commercial-conflict");
    if (errs.length) return rejected("invalid-entry", errs);
    if (ev.model_id !== ev.entry.model_id || ev.version !== ev.entry.version) return rejected("invalid-event", "model_id and version must match the entry");
    if (state.has(`${ev.model_id}@${ev.version}`)) return rejected("duplicate-version");
    registry.log.push(freezeDeep(ev));
    return { ok: true, status: "proposed" };
  }
  if (ev.action === "revoke" && ev.scope !== undefined && ev.scope !== "version" && ev.scope !== "all-versions") return rejected("invalid-event", "scope");
  const targets = ev.action === "revoke" && ev.scope === "all-versions"
    ? [...state.entries()].filter(([k]) => k.startsWith(ev.model_id + "@")).map(([, v]) => v)
    : [state.get(`${ev.model_id}@${ev.version}`)].filter(Boolean);
  if (targets.length === 0) return rejected("unknown-model");
  const v = targets[0];
  switch (ev.action) {
    case "qualify-rights": {
      if (v.status !== "proposed") return rejected("wrong-status", v.status);
      if (ev.by.id === v.proposer) return rejected("separation-of-duties");
      const spdx = v.entry.licence.spdx;
      if (ev.owner_decision !== undefined && !ISSUE.test(ev.owner_decision)) return rejected("invalid-event", "owner_decision must be #<issue>");
      if (!LICENCE_POLICY.review_only.includes(spdx) && ev.owner_decision === undefined) return rejected("owner-decision-required", spdx);
      break;
    }
    case "qualify":
      if (v.status !== "rights-qualified") return rejected("wrong-status", v.status);
      if (ev.by.id === v.proposer) return rejected("separation-of-duties");
      if (!validateEvidence(ev.evidence)) return rejected("invalid-evidence");
      if (Date.parse(ev.evidence.measured_at) > Date.parse(ev.at)) return rejected("invalid-evidence", "measured after this event");
      // One run measures one model version, so its digest qualifies one.
      if ([...state.values()].some((other) => other !== v && other.history.some((h) => h.evidence?.digest === ev.evidence.digest))) return rejected("invalid-evidence", "already used for another model version");
      break;
    case "suspend":
      if (v.status === "revoked") return rejected("already-revoked");
      if (v.status === "suspended") return rejected("wrong-status", v.status);
      break;
    case "reinstate":
      if (v.status !== "suspended") return rejected("wrong-status", v.status);
      if (ev.by.id === v.suspended_by) return rejected("separation-of-duties");
      break;
    case "revoke":
      if (ev.scope !== "all-versions" && v.status === "revoked") return rejected("already-revoked");
      break;
  }
  if (ev.action === "revoke" && ev.scope === "all-versions") {
    const live = [...state.entries()].filter(([k, s]) => k.startsWith(ev.model_id + "@") && s.status !== "revoked");
    if (!live.length) return rejected("already-revoked");
    for (const [k] of live) {
      const version = Number(k.slice(k.lastIndexOf("@") + 1));
      registry.log.push(freezeDeep({ ...ev, version, scope: "version" }));
    }
    return { ok: true, status: "revoked", versions: live.length };
  }
  registry.log.push(freezeDeep(ev));
  return { ok: true, status: replay(registry.log).get(`${ev.model_id}@${ev.version}`).status };
}

export function status(registry, model_id, version) {
  const v = replay(registry.log).get(`${model_id}@${version}`);
  return v ? v.status : null;
}

/* Bytes a model needs at a context size: weights plus KV cache. */
export const modelBytes = (entry, contextTokens) => entry.files.reduce((n, f) => n + f.size_bytes, 0) + entry.runtime.kv_bytes_per_token * contextTokens;

/* Decisions only the owner can make. null means undecided, which refuses.
 * evaluate_before_qualification: may a rights-qualified model be run for the
 * "evaluation" use? That run is the evidence the "qualify" step asks for, so
 * without it no model can be qualified. Recorded in the contract as well. */
export const OWNER_DECISIONS = Object.freeze({ evaluate_before_qualification: null });

/* Default-deny selection.
 * query   { use, model_id?, version?, features?, context_tokens }
 * options { budget (INT-050), rights(modelId, rightsUse, at, revision) -> { permitted }, mode, at } */
export function selectModel(registry, query, { budget, rights, mode = "operational", at, decisions = OWNER_DECISIONS } = {}) {
  if (!plain(query) || !MODEL_USES.includes(query.use) || !isInt(query.context_tokens, 1, 10_000_000)
    || (query.model_id !== undefined && (typeof query.model_id !== "string" || !MODEL_ID.test(query.model_id)))
    || (query.version !== undefined && (query.model_id === undefined || !isInt(query.version, 1, MAX_VERSION)))
    || (query.features !== undefined && (!Array.isArray(query.features) || query.features.some((f) => !FEATURES.includes(f))))
    || !MODES.includes(mode)) {
    return { ok: false, reasons: ["invalid-query"], rejected: [] };
  }
  const features = query.features || [];
  const state = replay(registry.log);
  const candidates = [...state.values()].filter(({ entry }) => (query.model_id === undefined || entry.model_id === query.model_id)
    && (query.version === undefined || entry.version === query.version))
    .sort((a, b) => (a.entry.model_id < b.entry.model_id ? -1 : a.entry.model_id > b.entry.model_id ? 1 : b.entry.version - a.entry.version));
  const eligible = [], refused = [];
  for (const v of candidates) {
    const e = v.entry, reasons = [];
    if (v.status === "revoked") reasons.push("revoked");
    else if (v.status === "suspended") reasons.push("suspended");
    else if (v.status !== "qualified" && !(decisions?.evaluate_before_qualification === true && query.use === "evaluation" && v.status === "rights-qualified")) reasons.push("not-qualified");
    if (v.status === "qualified" && v.evidence && v.evidence.synthetic && mode === "operational") reasons.push("synthetic-evidence");
    if (e.permitted_uses[query.use] !== "granted") reasons.push("use-not-granted");
    if (typeof rights === "function") {
      const revision = Object.freeze({ version: e.version, source_revision: e.source.revision });
      const ok = RIGHTS_MAPPING[query.use].every((ru) => {
        try { const r = rights(e.model_id, ru, at, revision); return r && r.permitted === true; } catch { return false; }
      });
      if (!ok) reasons.push("rights-denied");
    } else if (mode === "operational") reasons.push("rights-unavailable");
    if (features.some((f) => !e.runtime.features.includes(f))) reasons.push("capability-missing");
    if (query.context_tokens > e.runtime.context_tokens) reasons.push("context-too-large");
    let placement = null;
    if (!budget) reasons.push("no-budget");
    else {
      placement = placeModel(budget, { bytes: modelBytes(e, query.context_tokens), backends: e.runtime.backends });
      if (!placement) reasons.push("over-budget");
    }
    if (reasons.length) refused.push({ model_id: e.model_id, version: e.version, reasons });
    else eligible.push({ model_id: e.model_id, version: e.version, source_revision: e.source.revision, files: e.files.map((f) => ({ ...f })), licence: e.licence.spdx, placement, bytes: modelBytes(e, query.context_tokens) });
  }
  if (!eligible.length) return { ok: false, reasons: [...new Set(refused.flatMap((r) => r.reasons))], rejected: refused };
  return { ok: true, model: eligible[0], eligible: eligible.length, rejected: refused };
}

/* resolveBinding returns the exact registry version and source revision loaded
 * by this provider. Recheck that entry against the live registry on each call. */
export function runtimeAuthorizer(registry, { use = "local-inference", context_tokens = 1, budget, rights, mode = "operational", at, resolveBinding, decisions = OWNER_DECISIONS } = {}) {
  return (providerId, modelId) => {
    if (typeof resolveBinding !== "function" || typeof modelId !== "string") return false;
    let binding;
    try { binding = resolveBinding(providerId, modelId); } catch { return false; }
    if (!plain(binding)) return false;
    const { version, source_revision } = binding;
    if (!isInt(version, 1, MAX_VERSION) || typeof source_revision !== "string" || !HEX40.test(source_revision)) return false;
    const at_ = typeof at === "function" ? at() : at;
    const selected = selectModel(registry, { use, model_id: modelId, version, context_tokens }, { budget, rights, mode, at: at_, decisions });
    return selected.ok && selected.model.source_revision === source_revision;
  };
}

async function sha256Hex(bytes) {
  const d = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* Check files already on disk against the entry. readFile(path) is injected and
 * returns bytes (Uint8Array) or null when the file is absent. Nothing is fetched. */
export async function verifyFiles(selected, readFile) {
  const problems = [];
  for (const f of selected.files) {
    let b;
    try { b = await readFile(f.path); } catch { b = null; }
    if (b === null || b === undefined) { problems.push({ path: f.path, code: "file-missing" }); continue; }
    if (!(b instanceof Uint8Array)) { problems.push({ path: f.path, code: "file-unreadable" }); continue; }
    if (b.length !== f.size_bytes) { problems.push({ path: f.path, code: "size-mismatch" }); continue; }
    if ((await sha256Hex(b)) !== f.sha256) problems.push({ path: f.path, code: "digest-mismatch" });
  }
  return { ok: problems.length === 0, problems };
}
export const VERIFY_CODES = Object.freeze(["file-missing", "file-unreadable", "size-mismatch", "digest-mismatch"]);
