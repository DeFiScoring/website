---
title: "Intelligence: local model runtime abstraction (INT-049)"
issue: 1117
status: provisional
---

# Local model runtime abstraction (INT-049, #1117)

This is part of the **internal engineering intelligence system**, not a customer-facing feature. It defines how callers ask a local model for an answer without depending on any one runtime. No model, runtime or weights are acquired, installed or run by this change. The providers are mock runtimes in `tools/intel/runtime/mock-providers.mjs`, and an HTTP client for a server that the host already runs on the same machine.

| Piece | Path |
|---|---|
| Interface | `tools/intel/runtime/runtime.mjs` |
| Contract (`intel.runtime.v1`) | `tools/intel/contracts/runtime.v1.json` |
| Provider contract suite | `tools/intel/runtime/contract-suite.mjs` |
| Mock runtimes | `tools/intel/runtime/mock-providers.mjs` |
| Local HTTP provider | `tools/intel/runtime/http-provider.mjs` |
| Tests | `test/intel-runtime.mjs`, `test/intel-http-provider.mjs` |

## Interface

```js
import { createRuntime } from "./tools/intel/runtime/runtime.mjs";
const rt = createRuntime({
  providers: [provider],              // injected; the module imports only the strict JSON reader
  authorizeModel: (providerId, modelId) => true, // default: deny everything
  approvals: [],                      // remote approvals, normally empty
  log: (event) => {},                 // raw provider errors go here only
});
const out = await rt.generate(
  { model: "mock/echo-1", messages: [{ role: "user", content: "…" }], max_output_tokens: 256 },
  { signal },                         // optional AbortSignal
);
// out = { ok: true, result: { text, finish_reason, usage, provider, model, latency_ms, json? } }
//     | { ok: false, error: { code, retryable, message, detail? } }
```

A **provider** is an object with:
- `id`: lowercase, up to 63 characters.
- `locality`: `in-process`, `loopback` or `remote`.
- `endpoint`: required for loopback and remote providers, absent for in-process ones.
- `capabilities()`: returns `{ contract: "intel.runtime.v1", models: [{ id, context_tokens, max_output_tokens, features }] }`.
- `generate(call, { signal })`: returns `{ text, finish_reason, usage: { prompt_tokens, output_tokens } }`.

An adapter for a real runtime is a provider. Using one needs:
- an approved runtime and model (INT-051);
- a pass of `runProviderContract`.

### Local HTTP provider

`createHttpProvider({ id, endpoint, models })` talks to a server that uses the
chat-completions format (`/v1/models`, `/v1/chat/completions`, no streaming),
over `http://` on loopback with a stated port, or over a `unix:/…` socket.

- **Connection.** `localhost` is dialled as `127.0.0.1`. Proxy settings in the environment are not used. A redirect is an error.
- **Request.** Model, messages and generation settings only. No credential is sent.
- **Limits and features** come from the host in `models`. The server only has to list the model.
- **Answer.** One assistant text answer from the model that was asked for. These are `malformed-output`: a tool call, a second choice, another model's name, a repeated key, invalid UTF-8, compression, or more bytes than the request allows.
- **Not checked:** which weights the server loaded. The name is the server's word.

**In the sandbox.** Run the server with INT-061 (#1129) and an output folder, and
let it listen on a socket there. It then has no network at all, and the provider
reaches it through the socket. Raise `address_space_bytes`: Node's own HTTP stack
fails at 8 GiB and works at 16 GiB. This limits addresses, not memory.

### Request

| Field | Rule |
|---|---|
| `provider` | Optional. When it is absent, the single local provider is used. With two local providers the request is refused as `provider-ambiguous`, and the runtime never picks one silently. |
| `model` | Required. It must be listed by the provider and approved by `authorizeModel`. |
| `messages` | 1–256 messages, each with a role (`system`, `user` or `assistant`) and content. Each message is at most 1 MiB and the prompt at most 4 MiB. |
| `max_output_tokens` | 1–32768, and no more than the model's own maximum. |
| `temperature` | 0–2. Default 0. |
| `seed` | A 32-bit unsigned integer. It implies `seed-determinism`. |
| `stop` | Up to 8 strings of at most 64 bytes each. It implies `stop-sequences`. |
| `response_format` | `text` or `json`. `json` implies `json-output`, and the result's `json` holds the parsed value. Text that repeats an object key is refused like text that is not JSON. |
| `require` | Extra features from `FEATURES`. |
| `deadline_ms` | 1 ms to 1 h. Default 120 s. |

Unknown fields are refused. Each field is read once, from own data properties. A getter is refused as `invalid-request` rather than ignored, because an ignored `provider` or `signal` would change what runs. Later mutation of the caller's object has no effect.

`runtime.capabilities(id, { signal, deadline_ms })` returns what a provider declares. It has the same cancellation and default deadline as `generate()`.

### Capability negotiation

The provider's `capabilities()` is validated first, then compared with the request. Each check refuses with its own code:
1. Is the model served? If not: `model-unsupported`.
2. Are the requested and implied features present? If not: `capability-unsupported`, with `detail.missing`.
3. Does the output limit fit, and does the estimated prompt plus output fit the context window? If not: `context-exceeded`. The prompt estimate is one token per 3 bytes plus overhead, which overestimates on purpose.

Nothing is sent to the provider until negotiation passes.

## Policy

- **Local only.**
  - An `in-process` provider has no endpoint.
  - A `loopback` endpoint must be on `127.0.0.1`, `[::1]` or `localhost`, or be a `unix:/…` socket. Refused: `0.0.0.0`, LAN addresses, look-alike host names (`localhost.example.com`, `127.0.0.1.example.com`) and endpoints with userinfo (a user name or password before the host).
- **No remote fallback.**
  - A `remote` provider is refused at registration unless an approval record names it. The record has `provider_id`, `approved_by` (a GitHub login), `issue` (`#n`), `scope: "explicit-only"` and a future `expires_at` in UTC (`YYYY-MM-DDTHH:MM:SSZ`; other formats and impossible dates are refused).
  - Even then, it is used only when a request names it. Approval must still be valid immediately before the provider is called for capabilities or generation.
  - An unnamed request only ever goes to a local provider.
  - No request is retried on another provider. A failure goes back to the caller.
- **Default-deny model gate.** `authorizeModel` must return the literal `true`. A missing or throwing gate denies. INT-051 (#1119) supplies the registry-backed gate.
- **Cancellation.** The caller's `AbortSignal` and the deadline apply while model authorization, capability lookup and generation are pending. The provider receives the internal signal during capability lookup and generation. The runtime returns `cancelled` or `timeout` promptly and discards any late result, including one from a provider that blocked the event loop past the deadline. If the request ends while authorization is pending, a late approval cannot start a provider call.
- **No leaks.** Provider error text is never returned, because a local model's error can echo the prompt. It goes only to the injected `log`. A provider may raise `RuntimeError` with one of `provider-unavailable`, `provider-error`, `malformed-output` or `context-exceeded`. Any other code, including the policy codes, is mapped to `provider-error`, so a provider cannot forge a refusal.
- **Output validation.** These all fail as `malformed-output`:
  - a wrong shape or an unknown finish reason;
  - output tokens above the request limit;
  - `length` reported without reaching the limit;
  - text larger than 16 bytes per allowed token;
  - invalid JSON when JSON was asked for.

## Error codes

| Code | Retryable | Meaning |
|---|---|---|
| `invalid-request` | no | The request or signal failed validation |
| `invalid-provider` | no | Registration only: a bad descriptor (see `rejected()`) |
| `provider-unknown` | no | There is no such provider, or no local provider |
| `provider-ambiguous` | no | Several local providers and none named |
| `remote-not-approved` | no | A remote provider with no valid approval |
| `model-not-approved` | no | The model gate denied the model |
| `model-unsupported` | no | The provider does not serve the model |
| `capability-unsupported` | no | A required feature is missing |
| `context-exceeded` | no | The request exceeds the output limit or the context window |
| `capabilities-invalid` | no | The provider's capabilities document is invalid |
| `cancelled` | no | The caller aborted |
| `timeout` | yes | The deadline was reached |
| `provider-unavailable` | yes | `capabilities()` failed, or the provider said so |
| `provider-error` | yes | The provider threw |
| `malformed-output` | no | The result failed validation |

## Provider contract suite

`runProviderContract(provider)` runs ten checks through `createRuntime`, with a gate that approves only the model under test:
- `descriptor-local`
- `capabilities-valid`
- `generate-basic`
- `unknown-model-refused`
- `unapproved-model-refused`
- `cancellation-prompt`: the provider settles within 100 ms of an abort.
- `deadline-enforced`
- `seed-determinism`, `json-output` and `stop-sequences`: each declared feature must work, and an undeclared one must be refused.

Every mock passes all ten. The deliberately broken mocks each fail the check aimed at them:
- ignoring the abort;
- giving varying output under one seed;
- claiming JSON support but returning text;
- malformed, oversized or over-limit results;
- throwing;
- invalid or unavailable capabilities;
- being remote.

## Failure modes

| Failure | Behaviour |
|---|---|
| Provider hangs | The deadline aborts it and the caller gets `timeout`. |
| Provider ignores abort | The caller gets `cancelled` at once and the late result is discarded. The contract suite fails such a provider. |
| Provider returns or throws objects with throwing getters or Proxy traps | A structured error. `generate()` does not throw, and neither a throwing `log` nor the provider's text reaches the caller. |
| Provider crashes | `provider-error`. No fallback, and no prompt text in the error. |
| Provider claims features it lacks | The contract suite catches it before use. At run time, output validation catches bad JSON or usage. |
| Provider misreports locality | Not detectable from inside the process. The locality is checked against the endpoint, and INT-061 (#1129, isolated execution) is where network isolation is enforced. |

## Tests

```bash
node test/intel-runtime.mjs
node test/intel-http-provider.mjs
```

The second suite starts a separate process and connects to it for real, over TCP, a unix socket and from inside the sandbox. Where user namespaces do not work it prints that the sandboxed part was not run.

The first suite uses mock providers and traps calls to `globalThis.fetch`. It also checks cancellation and expiry during authorization, expiry during capability lookup, and structured errors for malformed capabilities. The runner line is requested on #200, and the suite is registered as `deferred` in `test/manifest.json`.

## Limitations and dependencies

- No model server has been run or qualified, and nothing here measures model quality. The HTTP provider was tested against a stand-in process that holds no model. No named product (llama.cpp, Ollama, MLX) has been tried.
- Streaming is a declared feature, but no streaming call is defined yet. It is left for a later revision of `intel.runtime.v1`.
- The token estimate is a byte heuristic, not a tokenizer.
- INT-028 (#1096, the local sync client) and INT-036 (#1104, retrieval) are not implemented. This interface does not depend on their code. Retrieved context reaches the runtime as ordinary messages, and INT-052 (#1120) assembles them.
- INT-050 (#1118) adds hardware budgets, and INT-051 (#1119) adds the model registry and the real `authorizeModel` gate.
