/* Local model runtime abstraction (INT-049, DeFiScoring/website#1117).
 *
 * Internal engineering-intelligence system only; never customer-facing.
 *
 * A provider-neutral interface between callers (specialists, evaluation
 * harnesses) and local inference runtimes. A provider is an injected object;
 * this module opens no connection of its own. Its only import is the
 * strict JSON reader, which itself imports nothing.
 *
 * What it guarantees:
 *   - Local only. A provider declares its locality: "in-process" or "loopback"
 *     (a URL whose host is 127.0.0.1, ::1 or localhost, or a unix socket).
 *     A "remote" provider is refused at registration unless an explicit,
 *     unexpired approval record names it, and even then it is used only when
 *     a request names it. Nothing ever falls back to another provider: a
 *     failure is returned to the caller as a structured error.
 *   - Capability negotiation. A request names a model and the features it
 *     needs; the runtime checks the provider's declared capabilities (model
 *     listed, features present, prompt plus output within the context window)
 *     before the provider is called.
 *   - Model gate. Every request passes through authorizeModel(provider, model);
 *     the default denies everything. INT-051's registry supplies the real gate.
 *   - Cancellation. A caller AbortSignal and a deadline both abort the call;
 *     the provider receives a signal, and a late result is discarded.
 *   - Structured errors. generate() never throws. Every outcome is
 *     { ok: true, result } or { ok: false, error: { code, retryable, message } }
 *     with a code from ERROR_CODES. Provider error text is never returned,
 *     because it can echo prompt content.
 *   - Output validation. Provider results are checked (types, finish reason,
 *     token counts within the request, size cap, JSON when JSON was asked for).
 *
 * The contract is tools/intel/contracts/runtime.v1.json; test/intel-runtime.mjs
 * fails when the two drift.
 */
import { parseUnambiguous } from "../lib/unambiguous-json.js";

export const RUNTIME_CONTRACT = "intel.runtime.v1";

export const LOCALITIES = Object.freeze(["in-process", "loopback", "remote"]);
export const FEATURES = Object.freeze(["chat", "completion", "streaming", "json-output", "seed-determinism", "stop-sequences", "embeddings"]);
export const ROLES = Object.freeze(["system", "user", "assistant"]);
export const FINISH_REASONS = Object.freeze(["stop", "length"]);
export const RESPONSE_FORMATS = Object.freeze(["text", "json"]);

/* code -> retryable. retryable means the same request may succeed later. */
export const ERROR_CODES = Object.freeze({
  "invalid-request": false,
  "invalid-provider": false,
  "provider-unknown": false,
  "provider-ambiguous": false,
  "remote-not-approved": false,
  "model-not-approved": false,
  "model-unsupported": false,
  "capability-unsupported": false,
  "context-exceeded": false,
  "capabilities-invalid": false,
  "cancelled": false,
  "timeout": true,
  "provider-unavailable": true,
  "provider-error": true,
  "malformed-output": false,
});

export const LIMITS = Object.freeze({
  max_messages: 256,
  max_message_bytes: 1024 * 1024,
  max_prompt_bytes: 4 * 1024 * 1024,
  max_output_tokens: 32768,
  max_stop_sequences: 8,
  max_stop_bytes: 64,
  /* Output text may not exceed max_output_tokens * this many bytes. */
  max_output_bytes_per_token: 16,
  default_deadline_ms: 120000,
  max_deadline_ms: 3600000,
  /* Conservative token estimate: one token per this many UTF-8 bytes. */
  bytes_per_token_estimate: 3,
});

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const enc = new TextEncoder();
const bytes = (s) => enc.encode(s).length;

export class RuntimeError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = "RuntimeError";
    this.code = code in ERROR_CODES ? code : "provider-error";
    this.retryable = ERROR_CODES[this.code];
    if (detail !== undefined) this.detail = detail;
  }
}

const fail = (code, message, detail) => {
  const error = { code, retryable: ERROR_CODES[code], message };
  if (detail !== undefined) error.detail = detail;
  return { ok: false, error };
};

const isInt = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);

/* Own data property, never a getter: a getter could answer differently later. */
function own(o, k) {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && "value" in d ? d.value : undefined;
}

/* Is this a loopback endpoint? Accepts http(s) URLs on 127.0.0.1, [::1] or
 * localhost, and unix: socket paths. Rejects userinfo, other hosts, 0.0.0.0
 * and look-alikes such as localhost.example or 127.0.0.1.example. */
export function isLoopbackEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > 2048) return false;
  if (endpoint.startsWith("unix:")) return /^unix:\/[^\0\s]{1,1000}$/.test(endpoint);
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  return LOOPBACK_HOSTS.has(u.hostname);
}

/* An approval for a remote provider: who approved it, on which issue, until
 * when. Approval permits explicit use only, never fallback. */
export function validateRemoteApproval(approval, providerId, now) {
  if (!plain(approval)) return "approval missing";
  if (own(approval, "provider_id") !== providerId) return "approval names a different provider";
  const by = own(approval, "approved_by");
  if (typeof by !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(by)) return "approved_by must be a GitHub login";
  if (typeof own(approval, "issue") !== "string" || !/^#[1-9][0-9]{0,6}$/.test(own(approval, "issue"))) return "issue must be #<number>";
  if (own(approval, "scope") !== "explicit-only") return "scope must be explicit-only";
  const exp = Date.parse(own(approval, "expires_at"));
  if (!Number.isFinite(exp)) return "expires_at must be an ISO time";
  if (exp <= now) return "approval expired";
  return null;
}

/* Snapshot and validate a provider descriptor. */
export function describeProvider(provider) {
  if (!plain(provider)) return { error: "provider must be an object" };
  const id = own(provider, "id");
  const locality = own(provider, "locality");
  const endpoint = own(provider, "endpoint");
  const capabilities = own(provider, "capabilities");
  const generate = own(provider, "generate");
  if (typeof id !== "string" || !ID_RE.test(id)) return { error: "provider id must match " + ID_RE };
  if (!LOCALITIES.includes(locality)) return { error: `locality must be one of ${LOCALITIES.join(", ")}` };
  if (typeof capabilities !== "function" || typeof generate !== "function") return { error: "provider needs capabilities() and generate()" };
  if (locality === "in-process" && endpoint !== undefined) return { error: "an in-process provider has no endpoint" };
  if (locality === "loopback" && !isLoopbackEndpoint(endpoint)) return { error: "a loopback provider needs a 127.0.0.1, [::1], localhost or unix: endpoint" };
  if (locality === "remote" && typeof endpoint !== "string") return { error: "a remote provider needs an endpoint" };
  return { desc: { id, locality, endpoint, provider, capabilities, generate } };
}

/* Validate what a provider says it can do. */
export function validateCapabilities(caps) {
  const errors = [];
  if (!plain(caps)) return { errors: ["capabilities must be an object"] };
  if (caps.contract !== RUNTIME_CONTRACT) errors.push(`contract must be ${RUNTIME_CONTRACT}`);
  if (!Array.isArray(caps.models) || caps.models.length === 0 || caps.models.length > 256) errors.push("models must be a non-empty array (at most 256)");
  const models = new Map();
  for (const m of Array.isArray(caps.models) ? caps.models : []) {
    if (!plain(m) || typeof m.id !== "string" || !MODEL_RE.test(m.id)) { errors.push("model id invalid"); continue; }
    if (models.has(m.id)) errors.push(`duplicate model ${m.id}`);
    if (!isInt(m.context_tokens, 1, 10_000_000)) errors.push(`${m.id}: context_tokens must be a positive integer`);
    if (!isInt(m.max_output_tokens, 1, LIMITS.max_output_tokens)) errors.push(`${m.id}: max_output_tokens must be 1..${LIMITS.max_output_tokens}`);
    if (!Array.isArray(m.features) || m.features.some((f) => !FEATURES.includes(f)) || new Set(m.features).size !== m.features.length) {
      errors.push(`${m.id}: features must be distinct values from FEATURES`);
      continue;
    }
    models.set(m.id, { id: m.id, context_tokens: m.context_tokens, max_output_tokens: m.max_output_tokens, features: Object.freeze([...m.features]) });
  }
  return errors.length ? { errors } : { models };
}

/* Validate and snapshot a request. Returns { req } or { error }. */
export function validateRequest(input) {
  if (!plain(input)) return { error: "request must be an object" };
  const allowed = new Set(["provider", "model", "messages", "max_output_tokens", "temperature", "seed", "stop", "response_format", "require", "deadline_ms"]);
  for (const k of Object.keys(input)) if (!allowed.has(k)) return { error: `unknown field ${k}` };
  const r = {};
  for (const k of allowed) r[k] = own(input, k);
  if (r.provider !== undefined && (typeof r.provider !== "string" || !ID_RE.test(r.provider))) return { error: "provider invalid" };
  if (typeof r.model !== "string" || !MODEL_RE.test(r.model)) return { error: "model invalid" };
  if (!Array.isArray(r.messages) || r.messages.length === 0 || r.messages.length > LIMITS.max_messages) return { error: `messages must hold 1..${LIMITS.max_messages} entries` };
  const messages = [];
  let promptBytes = 0;
  for (const m of r.messages) {
    if (!plain(m)) return { error: "message must be an object" };
    const role = own(m, "role"), content = own(m, "content");
    if (!ROLES.includes(role)) return { error: "message role invalid" };
    if (typeof content !== "string") return { error: "message content must be a string" };
    const n = bytes(content);
    if (n > LIMITS.max_message_bytes) return { error: "message too large" };
    promptBytes += n;
    messages.push(Object.freeze({ role, content }));
  }
  if (promptBytes > LIMITS.max_prompt_bytes) return { error: "prompt too large" };
  if (!isInt(r.max_output_tokens, 1, LIMITS.max_output_tokens)) return { error: `max_output_tokens must be 1..${LIMITS.max_output_tokens}` };
  const temperature = r.temperature ?? 0;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) return { error: "temperature must be 0..2" };
  if (r.seed !== undefined && !isInt(r.seed, 0, 2 ** 32 - 1)) return { error: "seed must be a 32-bit unsigned integer" };
  let stop = [];
  if (r.stop !== undefined) {
    if (!Array.isArray(r.stop) || r.stop.length > LIMITS.max_stop_sequences || r.stop.some((s) => typeof s !== "string" || s === "" || bytes(s) > LIMITS.max_stop_bytes)) return { error: "stop must be up to 8 non-empty strings of at most 64 bytes" };
    stop = [...r.stop];
  }
  const response_format = r.response_format ?? "text";
  if (!RESPONSE_FORMATS.includes(response_format)) return { error: "response_format must be text or json" };
  let require = [];
  if (r.require !== undefined) {
    if (!Array.isArray(r.require) || r.require.some((f) => !FEATURES.includes(f))) return { error: "require must list FEATURES values" };
    require = [...new Set(r.require)];
  }
  /* Implied requirements: a request that uses a feature requires it. */
  require.push("chat");
  if (response_format === "json") require.push("json-output");
  if (r.seed !== undefined) require.push("seed-determinism");
  if (stop.length) require.push("stop-sequences");
  const deadline_ms = r.deadline_ms ?? LIMITS.default_deadline_ms;
  if (!isInt(deadline_ms, 1, LIMITS.max_deadline_ms)) return { error: `deadline_ms must be 1..${LIMITS.max_deadline_ms}` };
  const req = {
    provider: r.provider, model: r.model, messages: Object.freeze(messages), max_output_tokens: r.max_output_tokens,
    temperature, seed: r.seed, stop: Object.freeze(stop), response_format, require: Object.freeze([...new Set(require)]),
    deadline_ms, prompt_bytes: promptBytes,
  };
  return { req: Object.freeze(req) };
}

/* Conservative prompt size in tokens (overestimates for typical text). */
export const estimateTokens = (nBytes) => Math.ceil(nBytes / LIMITS.bytes_per_token_estimate) + 8;

/* Pure negotiation: does this model, as declared, satisfy the request? */
export function negotiate(models, req) {
  const m = models.get(req.model);
  if (!m) return { ok: false, code: "model-unsupported", missing: [] };
  const missing = req.require.filter((f) => !m.features.includes(f));
  if (missing.length) return { ok: false, code: "capability-unsupported", missing };
  if (req.max_output_tokens > m.max_output_tokens) return { ok: false, code: "context-exceeded", missing: [] };
  const needed = estimateTokens(req.prompt_bytes + req.messages.length * 8) + req.max_output_tokens;
  if (needed > m.context_tokens) return { ok: false, code: "context-exceeded", missing: [], needed, available: m.context_tokens };
  return { ok: true, model: m, needed };
}

/* Check a provider's raw result against the request. Returns a frozen result or an error string. */
export function validateResult(raw, req) {
  if (!plain(raw)) return { error: "result must be an object" };
  const text = own(raw, "text"), finish = own(raw, "finish_reason"), usage = own(raw, "usage");
  if (typeof text !== "string") return { error: "text must be a string" };
  if (bytes(text) > req.max_output_tokens * LIMITS.max_output_bytes_per_token) return { error: "text larger than max_output_tokens allows" };
  if (!FINISH_REASONS.includes(finish)) return { error: "finish_reason invalid" };
  if (!plain(usage)) return { error: "usage missing" };
  const pt = own(usage, "prompt_tokens"), ot = own(usage, "output_tokens");
  if (!isInt(pt, 0, 10_000_000) || !isInt(ot, 0, req.max_output_tokens)) return { error: "usage counts invalid or above max_output_tokens" };
  if (finish === "length" && ot !== req.max_output_tokens) return { error: "finish_reason length without reaching max_output_tokens" };
  let json;
  if (req.response_format === "json") {
    try { json = parseUnambiguous(text); } catch { return { error: "response_format json but text is not JSON, or repeats a key" }; }
  }
  const out = { text, finish_reason: finish, usage: Object.freeze({ prompt_tokens: pt, output_tokens: ot }) };
  if (json !== undefined) out.json = json;
  return { result: out };
}

/* createRuntime: the only entry point callers use.
 *   providers      array of provider objects
 *   approvals      remote approvals ({ provider_id, approved_by, issue, scope, expires_at })
 *   authorizeModel (providerId, modelId) => boolean | Promise<boolean>; default denies
 *   now            () => epoch ms (tests)
 *   log            (event) => void, receives raw provider errors; never returned to callers
 */
export function createRuntime(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const authorizeModel = typeof options.authorizeModel === "function" ? options.authorizeModel : () => false;
  const log = typeof options.log === "function" ? options.log : () => {};
  const approvals = Array.isArray(options.approvals) ? options.approvals : [];
  const providers = new Map();
  const rejected = [];

  for (const p of Array.isArray(options.providers) ? options.providers : []) {
    const { desc, error } = describeProvider(p);
    if (error) { rejected.push({ id: plain(p) && typeof own(p, "id") === "string" ? own(p, "id") : null, code: "invalid-provider", reason: error }); continue; }
    if (providers.has(desc.id)) { rejected.push({ id: desc.id, code: "invalid-provider", reason: "duplicate provider id" }); continue; }
    if (desc.locality === "remote") {
      const reasons = approvals.map((a) => validateRemoteApproval(a, desc.id, now()));
      if (!reasons.includes(null)) { rejected.push({ id: desc.id, code: "remote-not-approved", reason: reasons.find((r) => r !== "approval names a different provider") || "no approval names this provider" }); continue; }
    }
    providers.set(desc.id, desc);
  }

  function remoteApprovalError(desc) {
    if (desc.locality !== "remote") return null;
    const time = now();
    if (approvals.some((a) => validateRemoteApproval(a, desc.id, time) === null)) return null;
    return fail("remote-not-approved", "remote provider has no valid approval");
  }

  async function modelAllowed(desc, req) {
    try {
      return (await authorizeModel(desc.id, req.model)) === true;
    } catch (e) {
      log({ event: "authorize-error", provider: desc.id, error: String(e && e.message) });
      return false;
    }
  }

  async function capabilitiesOf(desc, signal) {
    const error = remoteApprovalError(desc);
    if (error) return { error };
    let caps;
    try { caps = await desc.capabilities.call(desc.provider, { signal }); } catch (e) { log({ event: "capabilities-error", provider: desc.id, error: String(e && e.message) }); return { error: fail("provider-unavailable", "provider capabilities unavailable") }; }
    const v = validateCapabilities(caps);
    if (v.errors) return { error: fail("capabilities-invalid", "provider capabilities invalid", v.errors.slice(0, 5)) };
    return { models: v.models };
  }

  function pick(req) {
    if (req.provider !== undefined) {
      const d = providers.get(req.provider);
      if (!d) {
        const r = rejected.find((x) => x.id === req.provider);
        return { error: r && r.code === "remote-not-approved" ? fail("remote-not-approved", "remote provider has no valid approval") : fail("provider-unknown", "no such provider") };
      }
      const error = remoteApprovalError(d);
      return error ? { error } : { desc: d };
    }
    /* No provider named: only local providers are candidates. Remote never. */
    const local = [...providers.values()].filter((d) => d.locality !== "remote");
    if (local.length === 1) return { desc: local[0] };
    if (local.length === 0) return { error: fail("provider-unknown", "no local provider registered") };
    return { error: fail("provider-ambiguous", "more than one local provider; name one") };
  }

  async function generate(input, opts = {}) {
    const signal = plain(opts) ? own(opts, "signal") : undefined;
    if (signal !== undefined && !(signal instanceof AbortSignal)) return fail("invalid-request", "signal must be an AbortSignal");
    if (signal && signal.aborted) return fail("cancelled", "cancelled before start");
    const { req, error } = validateRequest(input);
    if (error) return fail("invalid-request", error);
    const picked = pick(req);
    if (picked.error) return picked.error;
    const desc = picked.desc;

    const ctl = new AbortController();
    let reason = null;
    const stop = (code) => {
      if (reason) return;
      reason = code;
      ctl.abort();
    };
    const onAbort = () => stop("cancelled");
    const abortedResult = () => fail(reason, reason === "timeout" ? "deadline reached" : "cancelled");
    let settleAbort;
    const aborted = new Promise((resolve) => { settleAbort = resolve; ctl.signal.addEventListener("abort", () => resolve("aborted"), { once: true }); });
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop("timeout"), req.deadline_ms);
    try {
      if (signal?.aborted) return fail("cancelled", "cancelled before authorization");
      const allowed = await Promise.race([modelAllowed(desc, req), aborted]);
      if (reason) return abortedResult();
      if (!allowed) return fail("model-not-approved", "model is not approved for selection");

      const started = now();
      const caps = await Promise.race([capabilitiesOf(desc, ctl.signal), aborted]);
      if (reason) return abortedResult();
      if (caps.error) return caps.error;
      const n = negotiate(caps.models, req);
      if (!n.ok) return fail(n.code, n.code === "capability-unsupported" ? "model lacks required features" : n.code === "model-unsupported" ? "provider does not serve this model" : "request exceeds the model context", n.missing && n.missing.length ? { missing: n.missing } : undefined);

      const approvalError = remoteApprovalError(desc);
      if (approvalError) return approvalError;
      const call = { model: req.model, messages: req.messages, max_output_tokens: req.max_output_tokens, temperature: req.temperature, seed: req.seed, stop: req.stop, response_format: req.response_format };
      let raw;
      const work = (async () => desc.generate.call(desc.provider, Object.freeze(call), { signal: ctl.signal }))().then((v) => ({ v }), (e) => ({ e }));
      const outcome = await Promise.race([work, aborted]);
      if (reason) return abortedResult();
      if (outcome.e !== undefined) {
        const e = outcome.e;
        log({ event: "provider-error", provider: desc.id, error: String(e && e.message) });
        if (e instanceof RuntimeError && ["provider-unavailable", "provider-error", "malformed-output", "context-exceeded"].includes(e.code)) return fail(e.code, `provider reported ${e.code}`);
        return fail("provider-error", "provider failed");
      }
      raw = outcome.v;
      const v = validateResult(raw, req);
      if (v.error) return fail("malformed-output", v.error);
      return { ok: true, result: Object.freeze({ ...v.result, provider: desc.id, model: req.model, latency_ms: Math.max(0, now() - started) }) };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      settleAbort(null);
    }
  }

  async function capabilities(providerId) {
    const d = providers.get(providerId);
    if (!d) return fail("provider-unknown", "no such provider");
    const c = await capabilitiesOf(d);
    if (c.error) return c.error;
    return { ok: true, provider: d.id, locality: d.locality, models: [...c.models.values()] };
  }

  return Object.freeze({
    contract: RUNTIME_CONTRACT,
    providers: () => [...providers.values()].map((d) => ({ id: d.id, locality: d.locality })),
    rejected: () => rejected.map((r) => ({ ...r })),
    capabilities,
    generate,
  });
}
