/* One local model run, end to end (INT-049 to INT-053, #1117-#1121).
 *
 * Internal engineering-intelligence system only; never customer-facing.
 *
 * Joins the real modules, so that no caller has to wire the gates by hand:
 *
 *   sync-client.mjs contextGeneration()  only a signed, admitted, unrevoked release
 *     -> context.js assembleContext()    a bounded, cited context
 *     -> routing.js createScheduler()    a qualified model that fits, or a refusal
 *     -> runtime.mjs createRuntime()     the registry gate again, then the provider
 *
 * with the admission state from registry.mjs and the memory budget from
 * hardware.mjs. It downloads, installs and loads nothing: the provider is
 * injected, and must be local. There is no approval path for a remote one here.
 *
 * Every completed run carries a provenance record: the exact model, revision,
 * licence and evidence, the hardware, and the digests of the context, the
 * prompt and the answer. The record holds no prompt or answer text.
 *
 * What it cannot check: which weights the provider really loaded. resolveBinding
 * is the host's own statement (docs/intel/model-registry.md).
 */
import { assembleContext, digestOf } from "../lib/context.js";
import { RISKS, createScheduler } from "../lib/routing.js";
import { computeBudget } from "./hardware.mjs";
import { modelBytes, replay, runtimeAuthorizer, selectModel } from "./registry.mjs";
import { LIMITS, createRuntime, estimateTokens } from "./runtime.mjs";

export const RUN_RECORD = "intel.local-run.v1";
/* Refusals of this module. Others pass through from context.js and routing.js. */
export const RUN_REFUSALS = Object.freeze(["invalid_request", "knowledge_unavailable", "no_admitted_evidence", "context_withdrawn", "model_withdrawn"]);

const MiB = 1024 ** 2;
const bytes = (s) => new TextEncoder().encode(s).length;
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v));

/* The identity of the exact weights: source revision and every file digest. */
export const modelDigest = (entry) => digestOf(canonical({
  source: entry.source, files: [...entry.files].sort((a, b) => (a.path < b.path ? -1 : 1)),
}));

/* An INT-049 runtime behind the generate() that the scheduler (INT-053) and the
 * benchmark harness (INT-054) call. They own the deadline and abort through
 * `signal`. kind: what the provider is ("mock", "local-http", "local-process"). */
export function runtimeAdapter(runtime, { provider, kind, name = provider }) {
  return {
    kind, name,
    async generate({ model_id, prompt, max_tokens, params = {}, signal }) {
      const out = await runtime.generate({
        ...params, provider, model: model_id, messages: [{ role: "user", content: prompt }],
        max_output_tokens: max_tokens, deadline_ms: LIMITS.max_deadline_ms,
      }, { signal });
      if (!out.ok) throw Object.assign(new Error(out.error.code), { code: out.error.code });
      const { text, usage, finish_reason } = out.result;
      return { text, tokens_in: usage.prompt_tokens, tokens_out: usage.output_tokens, finish_reason };
    },
  };
}

/* The registry (INT-051) in the shape route() reads. Only a model the provider
 * has loaded is listed. A capability counts when it names the evaluation run
 * that qualified this exact version; the lowest risk ceiling of them applies. */
export function routingEntries(registry, { provider, resolveBinding, capabilities = [], context_tokens, budget, rights, mode, use, at }) {
  const state = replay(registry.log), entries = [];
  for (const id of new Set([...state.values()].map((v) => v.entry.model_id))) {
    let binding = null;
    try { binding = resolveBinding(provider, id); } catch { /* not loaded */ }
    const v = state.get(`${id}@${binding?.version}`);
    if (!v || v.entry.source.revision !== binding.source_revision) continue;
    const { entry } = v;
    const window = Math.min(context_tokens, entry.runtime.context_tokens);
    const chosen = selectModel(registry, { use, model_id: id, version: entry.version, context_tokens: window }, { budget, rights, mode, at });
    const reasons = chosen.ok ? [] : chosen.rejected.flatMap((r) => r.reasons);
    const held = capabilities.filter((c) => c?.model_id === id && c.version === entry.version && RISKS.includes(c.risk_ceiling)
      && v.evidence !== null && c.evidence_digest === v.evidence.digest);
    entries.push({
      model_id: id, digest: modelDigest(entry),
      licence_qualified: (chosen.ok || chosen.rejected.length > 0) && reasons.every((r) => r === "over-budget" || r === "no-budget"),
      revoked: reasons.includes("revoked") || reasons.includes("suspended"),
      risk_ceiling: RISKS[Math.min(...held.map((c) => RISKS.indexOf(c.risk_ceiling)))] ?? null,
      max_context_tokens: window, memory_mb: Math.ceil(modelBytes(entry, window) / MiB),
      capabilities: Object.fromEntries(held.map((c) => [c.kind, { qualified: true, evidence_ref: `evaluation-run:${c.evidence_digest}` }])),
    });
  }
  return entries;
}

/* createLocalRunner(options) -> { run, halt, snapshot }
 *   provider        INT-049 provider object, in-process or loopback
 *   kind            what it is: "mock", "local-http" or "local-process"
 *   registry        INT-051 registry; read again for every task and at start
 *   resolveBinding  (providerId, modelId) -> { version, source_revision } it loaded
 *   capabilities    reviewed grants [{ model_id, version, kind, risk_ceiling, evidence_digest }]
 *   modelRights     INT-023 for models: (modelId, use, at, revision) -> { permitted }
 *   profile         INT-050 profile, measured BEFORE a model is loaded
 *   device          { backend, device } to run on; default: the largest budget.
 *                   One device, because the scheduler keeps one memory account.
 *   context_tokens  the window the provider serves; memory is reserved for all of it
 *   knowledge       INT-028 sync client. A generation object is not accepted.
 *   recordRights    INT-023 for records: (record, "rag") -> boolean
 *   heldout         INT-062 ids and digests
 *   mode, use, limits, now, log                                                   */
export function createLocalRunner({
  provider, kind, registry, resolveBinding, capabilities = [], modelRights, profile, device, context_tokens,
  knowledge, recordRights, heldout = new Set(), mode = "operational", use = "local-inference", limits = {}, now = Date.now, log,
} = {}) {
  if (typeof kind !== "string" || !kind) throw new TypeError("kind is required");
  if (!Number.isSafeInteger(context_tokens) || context_tokens < 1) throw new TypeError("context_tokens must be a positive integer");
  if (typeof knowledge?.contextGeneration !== "function" || typeof knowledge.search !== "function") throw new TypeError("knowledge must be a sync client");
  const at = () => new Date(now()).toISOString();
  const full = computeBudget(profile);
  const best = device ?? [...full.budgets].sort((a, b) => b.max_model_bytes - a.max_model_bytes)[0];
  const budgets = full.budgets.filter((b) => b.backend === best?.backend && b.device === (best.device ?? null));
  const budget = Object.freeze({ ...full, budgets, max_model_bytes: budgets[0]?.max_model_bytes ?? 0 });
  const gate = { context_tokens, budget, rights: modelRights, mode, use };

  const runtime = createRuntime({
    providers: [provider], now, log,
    authorizeModel: (providerId, modelId) => {
      const v = loaded(providerId, modelId);
      return v !== null && runtimeAuthorizer(registry, { ...gate, context_tokens: Math.min(context_tokens, v.entry.runtime.context_tokens), at, resolveBinding })(providerId, modelId) === true;
    },
  });
  const refused = runtime.rejected()[0];
  if (refused) throw new TypeError(`provider refused: ${refused.code}`);
  const [{ id: providerId, locality }] = runtime.providers();

  function loaded(p, modelId) {
    try { return replay(registry.log).get(`${modelId}@${resolveBinding(p, modelId).version}`) ?? null; } catch { return null; }
  }
  const entries = () => routingEntries(registry, { ...gate, provider: providerId, resolveBinding, capabilities, at: at() });
  const scheduler = createScheduler({
    registry: entries, runtime: runtimeAdapter(runtime, { provider: providerId, kind }), limits, now,
    // INT-050 has taken off the reserve already. No budget: unknown hardware, refused.
    hardware: budgets.length ? { memory_mb_available: Math.floor(budget.max_model_bytes / MiB) } : null,
    policy: { memory_reserve_mb: 0 },
  });

  /* request { task: { task_id, kind, risk, max_output_tokens, timeout_ms? }, query, hits?, budget_tokens, min_score?, compatible?, on_injection? }
   * -> { ok: true, text, citations, excluded, human_review, provenance } | { ok: false, outcome, code, detail? }. */
  async function run(request, { signal } = {}) {
    const { task, query, hits, budget_tokens, min_score, compatible, on_injection } = request ?? {};
    const no = (code, detail) => ({ ok: false, outcome: "refused", code, ...(detail == null ? {} : { detail }) });
    if (!task || typeof task !== "object" || typeof query !== "string" || !query) return no("invalid_request");
    const current = async () => { try { return await knowledge.contextGeneration(); } catch { return { ok: false }; } };

    const release = await current();
    if (!release.ok) return no("knowledge_unavailable", release.reason);
    let ranked = hits;
    if (ranked === undefined) {
      let found;
      try { found = await knowledge.search(query); } catch { found = { ok: false }; }
      if (!found.ok) return no("knowledge_unavailable", found.reason);
      ranked = found.hits.map((h, i) => ({ record_id: h.record_id, score: -i }));
    }
    const context = assembleContext({ query, hits: ranked, generation: release.generation, budget_tokens, rights: recordRights, heldout, min_score, compatible, on_injection });
    if (!context.ok) return no(context.code);
    if (!context.citations.length) return { ...no("no_admitted_evidence"), excluded: context.excluded };

    const prompt = `${context.text}\n${query}`;
    // The runtime counts a prompt this way too, so a routed task is not refused there.
    const out = await scheduler.submit({ ...task, context_tokens: estimateTokens(bytes(prompt) + 8) }, { prompt, signal });
    if (out.outcome !== "completed") return { ok: false, outcome: out.outcome, code: out.code, ...(out.detail == null ? {} : { detail: out.detail }) };

    // A record or a model withdrawn while the model was working takes its answer with it.
    const after = await current();
    const live = new Map(after.ok ? after.generation.records.map((r) => [r.record_id, r.digest]) : []);
    if (context.citations.some((c) => live.get(c.record_id) !== c.digest)) return no("context_withdrawn", after.reason);
    const v = loaded(providerId, out.model_id);
    const entry = entries().find((e) => e.model_id === out.model_id);
    if (!v || !entry || entry.digest !== out.model_digest || !entry.licence_qualified || entry.revoked) return no("model_withdrawn");

    const record = {
      record: RUN_RECORD, mode, completed_at: at(),
      task: { task_id: out.task_id, kind: task.kind, risk: task.risk, max_output_tokens: task.max_output_tokens },
      model: {
        model_id: v.entry.model_id, version: v.entry.version, source: v.entry.source, digest: out.model_digest,
        licence: v.entry.licence, owner_decision: v.owner_decision, evidence: { digest: v.evidence.digest, suite: v.evidence.suite, synthetic: v.evidence.synthetic },
      },
      runtime: { contract: runtime.contract, provider: providerId, kind, locality, binding: "stated-by-host" },
      hardware: { profile, policy_version: budget.policy_version, backend: budgets[0].backend, device: budgets[0].device, max_model_bytes: budget.max_model_bytes, reserved_mb: entry.memory_mb },
      context: {
        sha256: digestOf(context.text), generation_id: context.generation_id, manifest_sha256: context.manifest_sha256, revision_checked: context.revision_checked, tokens_used: context.tokens_used,
        citations: context.citations.map(({ cid, record_id, digest, path, commit, line_start, line_end, truncated }) => ({ cid, record_id, digest, path, commit, line_start, line_end, truncated })),
      },
      prompt_sha256: digestOf(prompt),
      result: { sha256: digestOf(out.text), finish_reason: out.finish_reason, tokens_in: out.tokens_in, tokens_out: out.tokens_out, queued_ms: out.queued_ms, run_ms: out.run_ms },
      human_review: out.human_review,
    };
    return { ok: true, text: out.text, citations: context.citations, excluded: context.excluded, human_review: out.human_review, provenance: { ...record, run_id: `${RUN_RECORD}:${digestOf(canonical(record)).slice(7)}` } };
  }
  return Object.freeze({ run, halt: scheduler.halt, snapshot: scheduler.snapshot });
}
