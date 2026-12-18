# Explanation evaluation and research assistant (S4 #804, I5 #806)

## Corpus (`validation/explanation/`)
- `corpus.json` holds PG-A01 to PG-A12 and one held-out variant per family. Each case has a question and an evidence packet: passages with a typed quantity (value as a decimal string, sign, unit, denominator, identity, horizon, method, timestamp), an optional caveat, and conflict, superseded or withdrawn flags.
- `answer-key.json` is separate. It holds `expect` (answer or abstain) and the required facts with any required caveat. `scripts/validation/build-explanation-corpus.mjs` regenerates both files.
- The families are: threshold proposal versus effective rule, unpriced exposure, unresolved contradictory evidence, debt-free versus unread debt, incompatible scales, receipt duplication, corrected history, unconfirmed alert outcome, stale price, partial coverage, methodology change, and a personalised trade request (abstain).

## `worker/lib/risk/explanation-eval.js` (#804)
- `freezeHeldOut` and `verifyHeldOut` hash the held-out variants. A later change, or tuning dated before the freeze, is rejected.
- `checkClaim` compares every claim field with the cited passage. An uncited claim, a citation outside the packet, a withdrawn or superseded citation, a field mismatch, or a conflict presented as resolved is critical.
- `checkDraft` adds the restriction check and required-fact coverage. It reports precision (`null` for an empty answer), coverage, inappropriate answers and unnecessary refusals per case.
- `armSummary`, `unitCost` (`null` per accepted draft at zero acceptance), `unrunArm`, `compareArms` (predeclared threshold; any quality regression stops), `raterPacket` (blinded items under opaque shuffled ids; arm, model, provider and cost stay in the coordinator's key), `adjudicate` (two distinct raters per claim, a single rating is `pending_second_rating`, a duplicate or unblinded rating is refused, and the adjudicator must not be a rater) and `logAttempt` (append-only) are the other exports.
- `templateDraft` builds the deterministic fallback from the evidence packet only. It never reads the answer key and needs no model.

## `worker/lib/risk/research-assistant.js` (#806)
- `assist` never calls the provider for an internal-only tenant, with AI disabled, or with withdrawn consent. A draft containing a score field, a trade instruction or an eligibility determination, or one that fails `checkDraft`, falls back to the approved template. The fallback reason and the rejected checks are kept.
- Output carries the model and evidence revisions. A correction is a new version with `supersedes`.
- `assist` falls back with `provider_timeout` when the provider has not answered within `timeout_ms` (default 10 s).
- `approve` requires a named human reviewer: a `reviewer:` or `user:` id that is not a machine name (assistant, bot, model or provider names are refused), and on the roster when one is supplied. `reportSection` always returns the deterministic facts; the narrative appears only after approval.

The Workers AI candidate was not run, and no model call is made anywhere in these tests.
