/* Provider contract suite for INT-049 (#1117).
 *
 * Every local runtime adapter must pass runProviderContract before it is used.
 * The suite drives the provider only through createRuntime, with a gate that
 * approves just the model under test, so it checks the provider and the
 * runtime's handling of it together. It never reaches a network: a provider
 * that needs one is not local and fails the first check.
 *
 * Returns [{ name, ok, detail? }]. A provider passes when every entry is ok.
 */
import { createRuntime, describeProvider, validateCapabilities, RUNTIME_CONTRACT } from "./runtime.mjs";

export const CONTRACT_CHECKS = Object.freeze([
  "descriptor-local",
  "capabilities-valid",
  "generate-basic",
  "unknown-model-refused",
  "unapproved-model-refused",
  "cancellation-prompt",
  "deadline-enforced",
  "seed-determinism",
  "json-output",
  "stop-sequences",
]);

export async function runProviderContract(provider, { model, abortGraceMs = 100, abortAfterMs = 5 } = {}) {
  const out = [];
  const rec = (name, ok, detail) => out.push(detail === undefined ? { name, ok: !!ok } : { name, ok: !!ok, detail });

  const { desc, error } = describeProvider(provider);
  rec("descriptor-local", !error && desc.locality !== "remote", error || (desc && desc.locality));
  if (error || desc.locality === "remote") return out;

  let caps;
  try { caps = await provider.capabilities({}); } catch (e) { caps = undefined; }
  const v = validateCapabilities(caps);
  rec("capabilities-valid", !v.errors, v.errors);
  if (v.errors) return out;

  const m = v.models.get(model) || [...v.models.values()][0];
  const target = m.id;
  const has = (f) => m.features.includes(f);

  /* Track how long the provider takes to settle after an abort. */
  let settledAt = null;
  const wrapped = {
    id: desc.id, locality: desc.locality,
    capabilities: (o) => provider.capabilities(o),
    generate: (call, o) => {
      settledAt = null;
      const pr = Promise.resolve().then(() => provider.generate(call, o));
      pr.then(() => { settledAt = Date.now(); }, () => { settledAt = Date.now(); });
      return pr;
    },
  };
  if (desc.endpoint !== undefined) wrapped.endpoint = desc.endpoint;
  const rt = createRuntime({ providers: [wrapped], authorizeModel: (p, mm) => p === desc.id && mm === target });
  const base = { model: target, messages: [{ role: "user", content: "contract probe" }], max_output_tokens: Math.min(16, m.max_output_tokens) };

  const r1 = await rt.generate(base);
  rec("generate-basic", r1.ok && r1.result.provider === desc.id, r1.ok ? undefined : r1.error);

  const r2 = await rt.generate({ ...base, model: target + "-absent" });
  rec("unknown-model-refused", !r2.ok && (r2.error.code === "model-not-approved" || r2.error.code === "model-unsupported"), r2.ok ? "accepted" : r2.error.code);

  const rtDeny = createRuntime({ providers: [wrapped] });
  const r3 = await rtDeny.generate(base);
  rec("unapproved-model-refused", !r3.ok && r3.error.code === "model-not-approved", r3.ok ? "accepted" : r3.error.code);

  /* Cancellation: the runtime must return cancelled, and the provider must
   * stop within abortGraceMs of the abort (it received the signal). */
  const ctl = new AbortController();
  const t0 = Date.now();
  const pending = rt.generate({ ...base, messages: [{ role: "user", content: "cancel me" }] }, { signal: ctl.signal });
  setTimeout(() => ctl.abort(), abortAfterMs);
  const r4 = await pending;
  const abortedAt = t0 + abortAfterMs;
  await new Promise((r) => setTimeout(r, abortGraceMs));
  const finishedBeforeAbort = r4.ok;
  const honoured = finishedBeforeAbort || (settledAt !== null && settledAt - abortedAt <= abortGraceMs);
  rec("cancellation-prompt", (finishedBeforeAbort || r4.error.code === "cancelled") && honoured,
    finishedBeforeAbort ? "finished before the abort" : { code: r4.error.code, provider_settled_ms_after_abort: settledAt === null ? null : settledAt - abortedAt });

  const r5 = await rt.generate({ ...base, deadline_ms: 1, messages: [{ role: "user", content: "deadline" }] });
  rec("deadline-enforced", r5.ok || r5.error.code === "timeout", r5.ok ? "finished within 1 ms" : r5.error.code);

  if (has("seed-determinism")) {
    const a = await rt.generate({ ...base, seed: 7, temperature: 0.8 });
    const b = await rt.generate({ ...base, seed: 7, temperature: 0.8 });
    rec("seed-determinism", a.ok && b.ok && a.result.text === b.result.text, a.ok && b.ok ? [a.result.text, b.result.text] : [a.error, b.error]);
  } else {
    const a = await rt.generate({ ...base, seed: 7 });
    rec("seed-determinism", !a.ok && a.error.code === "capability-unsupported", "undeclared: must be refused");
  }

  if (has("json-output")) {
    const j = await rt.generate({ ...base, response_format: "json" });
    rec("json-output", j.ok && j.result.json !== undefined, j.ok ? undefined : j.error);
  } else {
    const j = await rt.generate({ ...base, response_format: "json" });
    rec("json-output", !j.ok && j.error.code === "capability-unsupported", "undeclared: must be refused");
  }

  if (has("stop-sequences")) {
    const s = await rt.generate({ ...base, stop: ["\n\n"] });
    rec("stop-sequences", s.ok, s.ok ? undefined : s.error);
  } else {
    const s = await rt.generate({ ...base, stop: ["\n\n"] });
    rec("stop-sequences", !s.ok && s.error.code === "capability-unsupported", "undeclared: must be refused");
  }

  return out;
}

export { RUNTIME_CONTRACT };
