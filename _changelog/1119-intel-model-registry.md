## Unreleased — Internal intelligence: model registry and licence qualification (#1119)

- `tools/intel/runtime/registry.mjs` is an append-only model registry. Each entry pins:
  - an exact source revision (40-hex commit);
  - every file's SHA-256 and size;
  - the licence's SPDX id and licence-text digest;
  - per-use permissions.
- Qualification runs `proposed → rights-qualified → qualified` under separated reviewer roles. Non-permissive licences need an owner decision, and qualification needs measured evidence (synthetic evidence counts in test mode only). Models can be suspended and revoked.
- Selection is default deny. It needs a qualified status, the use granted, the INT-023 rights evaluator's agreement, the right features and context, and a fit within the INT-050 hardware budget.
- The INT-049 runtime gate requires an exact provider-to-revision binding. The INT-023 rights adapter can evaluate rights per revision, and a suspension or revocation blocks the next request.
- No downloads: the module has no network, process or file-system code. `verifyFiles` checks files already present through an injected reader.
- Contract `tools/intel/contracts/model-registry.v1.json` and doc `docs/intel/model-registry.md`. The offline suite in `test/intel-model-registry.mjs` exercises the rights ledger with synthetic entries.
- Registry times must be real UTC timestamps. Impossible dates such as 31 November are refused.
- One evaluation run qualifies one model version, and evidence measured after the qualification event is refused.
- Whether a model may be evaluated before it is qualified is recorded as an open owner decision. Until it is made, no model can be run or qualified.
