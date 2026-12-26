## Unreleased — Internal intelligence: bounded context assembly with citations and injection isolation (#1120)

- `tools/intel/lib/context.js` builds the context for a local model only from a verified, unrevoked release generation. Each item is digest-checked, admitted and not revoked; revocations are applied first. Quarantined, unadmitted, held-out evaluation, rights-denied and non-releasable records are excluded, each with a declared reason.
- Characters a reader cannot see no longer reach the model: zero-width characters, variation selectors and Unicode tag characters, which can spell a hidden sentence, are removed from the text and refused in a source path.
- Instruction-like text split by control, zero-width or full-width characters, or by a line break, is now flagged. A record id that could break the fence is refused.
- New options drop hits under a relevance floor and records whose cited lines have changed at the target revision. `checkClaims()` withholds claims with no verbatim quote from an included item. It checks the evidence, not whether the claim follows from it.
- Each item carries a citation with file, line range and commit, and a trust label (`admitted-knowledge` or `quoted-evidence`). It sits inside a nonce fence that its text cannot close or forge, and instruction-like text is flagged as quoted data.
- The whole context respects the supplied tokenizer's budget. Invalid tokenizer results refuse assembly. Items are cut at whole normalized lines with their citation adjusted.
- Ambiguous record IDs and malformed revocation fields are refused. The offline suite in `test/intel-context.mjs` includes an INT-023 ledger revocation check and 300 budget fuzz cases.
- A record that holds a known credential format is now excluded with `credential_detected`, even when it was admitted. The mandatory negative tests showed that five specialists would otherwise repeat it.
- The credential check also reads the text as shown after escaping, the record id and the source path. A token split by an invisible character was joined again in the prompt. Any `eval_holdout` value other than absent or `false` now counts as held out.
