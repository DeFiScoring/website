/* Mock local runtimes for INT-049 (#1117). Synthetic only: no model, no
 * network, no file access. Each behaviour exercises one part of the runtime
 * contract; the broken ones exist so the contract suite can prove it catches
 * them (adversarial tests).
 *
 * Behaviours:
 *   echo            answers deterministically from the last user message
 *   slow            echo after delayMs, honouring the abort signal
 *   hang            never answers unless aborted
 *   ignore-abort    answers after delayMs and ignores the signal
 *   throw           throws an Error whose message carries the prompt
 *   unavailable     capabilities() throws
 *   malformed       returns a result with the wrong shape
 *   oversized       returns more text than max_output_tokens allows
 *   over-usage      reports more output tokens than were allowed
 *   bad-json        claims json-output but returns non-JSON
 *   nondeterministic claims seed-determinism but varies per call
 *   lying-caps      declares an invalid capabilities document
 */
import { RUNTIME_CONTRACT, RuntimeError } from "./runtime.mjs";

export const MOCK_MODEL = "mock/echo-1";

function digest(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

function echo(call, salt = "") {
  const last = [...call.messages].reverse().find((m) => m.role === "user");
  const seed = call.seed === undefined ? "" : String(call.seed);
  const body = `echo:${digest((last ? last.content : "") + "|" + seed + "|" + salt)}`;
  if (call.response_format === "json") {
    const text = JSON.stringify({ echo: body });
    return { text, finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: Math.min(call.max_output_tokens, 4) } };
  }
  let text = body;
  for (const s of call.stop || []) { const i = text.indexOf(s); if (i >= 0) text = text.slice(0, i); }
  const tokens = Math.min(call.max_output_tokens, Math.max(1, Math.ceil(text.length / 4)));
  if (tokens === call.max_output_tokens && Math.ceil(text.length / 4) > tokens) {
    return { text: text.slice(0, tokens * 4), finish_reason: "length", usage: { prompt_tokens: 1, output_tokens: tokens } };
  }
  return { text, finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: tokens } };
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(new RuntimeError("cancelled", "aborted")); }, { once: true });
});

export function mockCapabilities(features = ["chat", "completion", "json-output", "seed-determinism", "stop-sequences"], extra = {}) {
  return { contract: RUNTIME_CONTRACT, models: [{ id: MOCK_MODEL, context_tokens: 4096, max_output_tokens: 1024, features }], ...extra };
}

export function createMockProvider({ id = "mock-echo", behaviour = "echo", locality = "in-process", endpoint, delayMs = 20, features } = {}) {
  let calls = 0;
  const stats = { calls: 0, aborts: 0, lateResults: 0 };
  const caps = mockCapabilities(features);
  const p = {
    id, locality,
    async capabilities() {
      if (behaviour === "unavailable") throw new Error("socket refused");
      if (behaviour === "lying-caps") return { contract: "intel.runtime.v0", models: [{ id: MOCK_MODEL, context_tokens: -1, max_output_tokens: 0, features: ["telepathy"] }] };
      return caps;
    },
    async generate(call, { signal } = {}) {
      stats.calls++; calls++;
      if (signal) signal.addEventListener("abort", () => { stats.aborts++; }, { once: true });
      switch (behaviour) {
        case "echo": return echo(call);
        case "slow": await wait(delayMs, signal); return echo(call);
        case "hang": await new Promise((_, reject) => signal && signal.addEventListener("abort", () => reject(new RuntimeError("cancelled", "aborted")), { once: true })); return echo(call);
        case "ignore-abort": await new Promise((r) => setTimeout(r, delayMs)); stats.lateResults++; return echo(call);
        case "throw": throw new Error(`model crashed while reading: ${call.messages.map((m) => m.content).join(" ")}`);
        case "malformed": return { output: 42 };
        case "oversized": return { text: "x".repeat(call.max_output_tokens * 17), finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: 1 } };
        case "over-usage": return { text: "ok", finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: call.max_output_tokens + 1 } };
        case "bad-json": return { text: "{not json", finish_reason: "stop", usage: { prompt_tokens: 1, output_tokens: 2 } };
        case "nondeterministic": return echo(call, String(calls));
        case "lying-caps": return echo(call);
        default: throw new Error("unknown behaviour");
      }
    },
  };
  if (endpoint !== undefined) p.endpoint = endpoint;
  Object.defineProperty(p, "stats", { value: stats, enumerable: false });
  return p;
}
