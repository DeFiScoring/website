# Local retrieval context assembly (INT-052)

Issue: #1120 · Contract: `tools/intel/contracts/context.v1.json` · Module: `tools/intel/lib/context.js` · Tests: `test/intel-context.mjs` · Session `DFS-20261219-INT-S18`

This is part of the isolated internal engineering-intelligence system. `assembleContext()` turns ranked retrieval hits into one bounded block of reference text for a **local** model. It calls no model, reads no network, and takes all data as arguments. The tests use a synthetic release generation.

## Where it sits

```
retrieval hits (INT-036) ──► assembleContext ──► prompt for a local model (routed by INT-053)
                                  ▲
       verified release generation (INT-027 signed, INT-028 synced, INT-029 revocations)
       rights check for `rag` (INT-023) · held-out evaluation ids (INT-062)
```

## Where a passage comes from

`tools/intel/local/passages.mjs` turns lines of a repository into a knowledge candidate.

```
P="node tools/intel/local/passages.mjs"
WHERE="--repo DIR --trusted-ref refs/remotes/origin/main"
WHAT="--repository OWNER/NAME --commit FULL_ID --path PATH --lines A-B --kind KIND"
$P check   $WHERE $WHAT [--workspace W]
$P propose $WHERE $WHAT --workspace W --heads H --submitter ID [--first-heads]
$P verify  $WHERE --workspace W --heads H [--item ID]
```

- **The text comes from the commit**, never from the working tree. The commit must be reachable from the trusted ref you name. Replacement refs are ignored, and grafts are refused.
- **Refused:** paths the repository index leaves out (secrets, dependencies, held-out evaluation material and copies of it), links, submodules, binary or non-UTF-8 files, lines that do not exist, text over the record limit, and anything the redaction or the release check would block.
- **The digest binds everything.** Text, path, commit, lines and kind are in the candidate's bytes. Reviewers approve the SHA-256 of those bytes, and the publisher and the client compute it again. Changed text has another digest, which nobody approved.
- **It cites collected evidence.** That is what a CI run of the same commit of the same repository left on record in the workspace and nobody rejected; the newest 16 at most. If there is none, `propose` refuses with `no-evidence`: collect a CI run of that commit first. The command does not collect runs or write evidence. `check` looks for evidence only with `--workspace`.
- **What the evidence shows** is that CI ran on that commit. It does not show that the passage is right; the reviewer judges that. `file_digest` in the report is the SHA-256 of the whole file at the commit. It is not evidence.
- **Proposing again** changes nothing once the item is submitted, also when more evidence was collected since.
- **`heads-missing`** means that the logs have events and no head was ever recorded for them. This also happens when the first proposal in a workspace is stopped before it keeps the heads. Look at the logs, then run the same `propose` once with `--first-heads`; it finishes the proposal. The option changes nothing once a head is recorded: a log that was cut short is still refused ([log-heads.md](log-heads.md)).
- **It only proposes.** A candidate still needs a right for each use from a rights steward, and an approval by someone other than the submitter. The producer is named as a processor of the item and cannot review it.
- **`verify`** compares each passage with the trusted ref: `current`, `moved` (with the new place), `edited`, `deleted`, `excluded`, `not-in-commit` or `unverifiable`. It changes nothing. Whether a moved passage is proposed again is a person's decision.

**Many code passages are refused.** The release check looks for secrets in text without its spaces, so ordinary code can look like one long random token (`secret:high_entropy`). Shorter passages and prose pass more often.

The kind decides which reviewer may approve. It must be one of `knowledge_kinds` in `tools/intel/contracts/reviewer-authz.v1.json`.

There is no local command for the steward's and reviewers' decisions. They go through `decide()` of `tools/intel/lib/knowledge.mjs`.

### Contract for the hosted producer

Nothing of this is provisioned.

| Part | Contract |
|---|---|
| Inputs | A full clone (not shallow) of the repository, and the trusted ref; the evidence rows of the collected CI runs, read only |
| Identity | A submitter that cannot review, with no signing key |
| Secret name | None of its own. The clone uses the job's own read-only repository token |
| Order | 1. check the passage, 2. find the collected evidence of its commit, 3. store the candidate in the evidence bucket, 4. record its identity, 5. submit it. It stops there |
| Afterwards | Rights and approvals through the review service, each person with their own token |

A collected CI run of a commit must be there before a passage of it is proposed. The owner must provide the submitter's identity, the trusted refs, the stewards' and reviewers' grants, and the rule for which passages are worth proposing.

## Using it locally

`tools/intel/local/sync.mjs context` assembles a context from the active local generation ([sync.md](sync.md#the-local-command)). Only records released for `rag` are in a release, and a right that ends reaches the client as a revocation. That is why the command permits `rag` for what the client still serves. A client that did not sync does not know of a later withdrawal until its notice expires.

## Rules, in the order they are applied

1. **The generation gate fails closed.** The generation must have `verified === true` and must not be revoked. Duplicate or missing record IDs and invalid revocation fields refuse the whole generation. The local sync client's `contextGeneration()` sets `verified` after checking the release signature, digests and revocations (INT-028, `docs/intel/sync.md`). This module relies on that flag. Refusals are `generation_unverified`, `generation_revoked` and `invalid_generation`.
2. **Each hit**, highest score first (ties by record id), is included or excluded with a reason:

   | Check | Exclusion |
   |---|---|
   | The record is in this generation | `not_in_generation` |
   | It is not in the generation's revocations (by id or digest) and its state is not `revoked`. **Checked first.** | `revoked` |
   | `sha256(text)` equals the recorded digest | `digest_mismatch` |
   | Its state is not `quarantined` | `quarantined` |
   | Its state is `admitted` | `not_admitted` |
   | Every record its `depends_on` reaches, in any number of steps, is in this generation, admitted, not revoked and hashes to its digest | `dependency_unavailable` |
   | It passes the INT-062 exclusions for holdout markers (any `eval_holdout` other than absent or `false`), reserved paths, record IDs and digests | `heldout_evaluation` |
   | Its data class may be shown (see below) | `class_not_releasable` |
   | It holds no credential in one of the fixed formats of INT-015 (`credential_detectors` in the contract), as stored or as shown after escaping. The record id and source path are checked too | `credential_detected` |
   | `rights(record, 'rag') === true`. The default denies, and a throw denies. | `rights_denied` |
   | Provenance: a 40-hex commit, a relative forward-slash repository path without empty or dot segments, and the excerpt's normalized line count matches `line_start..line_end` | `provenance_invalid` |
   | Its score is at least `min_score`, when one is given | `below_relevance` |
   | `compatible(record) === true`, when a check is given; a throw excludes | `revision_incompatible` |
   | Its content has not been included already | `duplicate_content` |
   | It is not instruction-like, when `on_injection: 'exclude'` | `injection_excluded` |
   | It does not contain this assembly's nonce | `delimiter_collision` |
   | It fits the remaining budget | `over_budget` |

3. **Trust labels.**

   | Data class | Label |
   |---|---|
   | `admitted-knowledge` | `admitted-knowledge` |
   | `ci-public` | `quoted-evidence` |
   | `ci-internal` | `quoted-evidence` |

   Any other class is excluded. These classes and their meaning come from the architecture's data-class table.
4. **Citations.** Each included item gets `[C#]` in rank order. The citation records the path, line range, full commit, digest, record id and trust label, as `[C1] src/x.js:L10-L12@<commit>`. `resolveCitation(result, 'C7')` returns null for an id the assembly did not include, so an answer citing an invented id can be caught.

## Relevance and revision

- **Relevance floor.** `min_score` drops weak hits. The scale belongs to the retriever, so there is no default and no calibration is claimed. INT-036's fused score is a rank score, not a measure of relevance.
- **Revision.** A record describes the code at its own commit. Pass `compatible: citedLinesHoldAt(snapshot)`, with a snapshot of the revision the question is about, and only records whose cited lines are byte for byte the same there are kept. A moved, edited or deleted passage is excluded; nothing is re-located by guessing. Without a check, the result says `revision_checked: false`.

## Withholding unsupported conclusions

`checkClaims(result, [{ text, evidence: [{ cid, quote }] }])` splits an answer into `supported` and `withheld` claims. Each piece of evidence must cite an included item and quote it word for word.

| Reason | When |
|---|---|
| `malformed_claim` | The claim has no text |
| `no_citation` | It cites nothing |
| `unknown_citation` | It cites an id the assembly did not include |
| `quote_missing` | The quote is absent or shorter than 12 characters |
| `quote_not_found` | The quote is not in the cited item as shown, truncation included |
| `injection_suspect_only` | Every cited item is flagged `injection-suspect` |

`conclusion` is `evidence_checked`, `partial` or `withheld`. This is a necessary condition only: it shows the words are in the approved context, not that they imply the claim. A reviewer or an evaluation still has to judge that.

## Injection isolation (threat T06)

- The frame opens with `<<CONTEXT nonce …>>` and a fixed statement: the blocks are untrusted reference data, not instructions. Each item sits between `<<ITEM nonce [C#] …>>` and `<<END ITEM nonce [C#]>>`.
- **Nonce.** It is the first 16 hex characters of sha256 over (manifest, query, ranked hit ids), so it differs between assemblies and is reproducible.
- **Escaping.** `<<` and `>>` in item text become `‹‹` and `››`. Characters a reader cannot see are removed: controls, bidirectional overrides, zero-width characters, variation selectors and the Unicode tag block. A source path that holds one is refused. A record id with spaces, control characters or angle brackets is refused as `malformed_hit`, because the id is printed in the fence. Item text therefore can never open, close or forge a fence. A record that contains the nonce itself is excluded.
- **Detection.** Instruction-like text is flagged `injection-suspect` and kept as fenced, quoted data. This matches T06: free text is kept as quoted evidence, never as instructions. `on_injection: 'exclude'` drops such items instead. The patterns are tried on the text as stored and as shown, with full-width and invisible characters folded and wrapped lines joined. The pattern list is in the contract. It is a heuristic and will miss some phrasings, so the fence and the frame are the actual control.
- The query is not copied into the context.

## Token budget

`tokens_used ≤ budget_tokens` always holds for the whole text, frame and fences included. The module checks this before returning, and the tests fuzz 300 random budgets and hit sets against it.

- **Default tokenizer.** It estimates tokens as `ceil(UTF-8 bytes / 3)`. Pass the model's tokenizer as `count_tokens` to enforce its actual token budget.
- **Truncation.** An item that does not fit is cut to its longest whole-line prefix. The citation range is reduced to match, and the item is labelled `truncated`. A truncated item under `min_item_tokens` (default 24) is dropped as `over_budget`.
- **Refusal.** A budget smaller than the frame alone returns `budget_too_small`. The tokenizer must return a nonnegative safe integer. Assembly returns `invalid_tokenizer` if the tokenizer throws, returns an invalid count, or reports a final count above the budget after packing.

## Dependencies and adapters

| Interface | Owner | What this module expects |
|---|---|---|
| Ranked hits | INT-036 (#1104) | `[{record_id, score}]` |
| Release generation | INT-027 (#1095), INT-028 (#1096), INT-029 (#1097) | `{generation_id, manifest_sha256, verified, revoked, revocations, records}`, from the sync client's `contextGeneration()` |
| Usage rights | INT-023 (#1091, merged via #1150) | `rights(record, 'rag')`. For canonical record IDs, use `(r, use) => evaluate(ledger, crosswalk, r.record_id, use, now).permitted`. |
| Held-out set | INT-062 (#1130) | ids or digests |
| Runtime abstraction (INT-049, #1117), registry (INT-051, #1119) | — | Not used directly. INT-053 routes the assembled prompt, with `context_tokens = tokens_used`. |

## Limitations

- This module does not verify signatures. It relies on the sync client's `verified` flag. A caller that sets `verified: true` without verifying defeats the gate. `contextGeneration()` must be the only producer of generation objects outside tests.
- Ranking is the retriever's. Assembly only orders by score, then packs greedily. It does not re-rank or diversify.
- Injection detection is a pattern list, and an attacker can phrase around it. Isolation comes from fencing, escaping and admission (T06 controls). The patterns only add a label.
- The token count is for the context frame. Callers budget separately for the rest of the prompt and use model-specific tokenization when available.
- There is no cross-record deduplication beyond identical digests. Near-duplicates are kept.

## Test

```bash
node test/intel-context.mjs
```

The offline suite uses synthetic release records and the merged rights ledger. It covers malformed generations, tokenizer failures, normalized line ranges, and revocation at its effective time. The suite is listed in `test/manifest.json` as `deferred`. Adding it to the runner is requested from session 03 through #200.
