## Unreleased — Internal intelligence: bounded context assembly with citations and injection isolation (#1120)

- `tools/intel/lib/context.js` builds the context for a local model only from a verified, unrevoked release generation. Each item is digest-checked, admitted and not revoked; revocations are applied first. Quarantined, unadmitted, held-out evaluation, rights-denied and non-releasable records are excluded, each with a declared reason.
- Each item carries a citation with file, line range and commit, and a trust label (`admitted-knowledge` or `quoted-evidence`). It sits inside a nonce fence that its text cannot close or forge, and instruction-like text is flagged as quoted data.
- The whole context never exceeds the token budget. Items are cut at whole lines with their citation adjusted. `docs/intel/context.md` covers the model, and `test/intel-context.mjs` (80 checks, including a 300-case budget fuzz) is listed as deferred.
