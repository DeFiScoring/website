## Unreleased — Internal intelligence: local model runtime abstraction (#1117)

- `tools/intel/runtime/runtime.mjs` defines a provider-neutral local inference interface. It covers capability negotiation, cancellation and deadlines through `AbortSignal`, output validation and structured error codes. `generate()` never throws and never returns provider error text.
- JSON output that repeats an object key is refused, because a reader and the parser could take different values.
- Inference is local only:
  - in-process or loopback providers;
  - a remote provider needs an unexpired approval record naming it, and is used only when a request names it;
  - nothing falls back to another provider.
- Every model passes a default-deny gate (`authorizeModel`). Cancellation and deadlines also cover pending authorization. Remote approval is checked before each provider call. The model registry (INT-051, #1119) supplies the model gate.
- `tools/intel/runtime/contract-suite.mjs` holds ten provider contract checks. The mock runtimes pass all of them, and the deliberately broken mocks each fail the check aimed at them.
- Contract `tools/intel/contracts/runtime.v1.json` and doc `docs/intel/runtime.md`. The mock runtime tests in `test/intel-runtime.mjs` run offline.
- No model or runtime is acquired, installed or run.
- Fixes from a second independent check, before merge:
  - Hostile provider objects (throwing getters, Proxies, changing error codes) and a throwing log sink give a structured error with no provider text.
  - Results that arrive after a blocked deadline are discarded, and `capabilities()` has a deadline.
  - Request fields behind a getter are refused, and an approval expiry must be a real UTC time.
- A local HTTP provider (`tools/intel/runtime/http-provider.mjs`) connects the interface to a server the host already runs, on loopback or a unix socket. It follows no redirect, uses no proxy, and refuses tool calls and oversized or ambiguous answers. Tested against a separate process that holds no model, also inside the sandbox with no network.
- An answer that also reports an error, a refusal, a stream fragment, half a character or text with no output tokens is refused, and so is a protocol upgrade.
- Tested: a server killed halfway through an answer, and one that goes over its memory limit in the sandbox. Neither gives an answer.
- The runtime, model registry, hardware budget, context and scheduler now run as one path, and each completed run records the model, revision, licence, hardware and cited records. Only a mock model has run.
