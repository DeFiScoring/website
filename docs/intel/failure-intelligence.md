# Failure intelligence (Epic 7): fingerprints, root causes, repair patterns

**Status: provisional.** These components read the INT-007 CI records (`intel.ci-records.v1`, provisional until INT-001 is accepted). Nothing here is provisioned, deployed or released. Session `DFS-20261219-INT-S13`, audited at `main` `681edb54`.

This page is the architecture and operating note for the Epic 7 failure-analysis chain. Each stage is a pure library under `tools/intel/lib/`, with a generated contract under `tools/intel/contracts/` and a standalone offline suite.

```mermaid
flowchart LR
  R[INT-007 records<br/>run, attempt, job, test,<br/>assertion, failure] --> F[INT-037 fingerprints<br/>dedup by run-independent basis]
  F --> C[INT-038 root causes<br/>hypothesis ≠ confirmed cause]
  C --> P[INT-039 repair patterns<br/>candidates only]
  P --> A[INT-025 independent admission]
  A --> O[INT-042 offer<br/>only where the repair fits the revision]
```

| Stage | Issue | Module | Contract | Tests |
|---|---|---|---|---|
| Failure fingerprints | INT-037, #1105 | `tools/intel/lib/failure-fingerprint.mjs`, CLI `fingerprint-cli.mjs` | `failure-fingerprint.v1.json` (`intel.failure-fingerprint.v1`) | `test/intel-failure-fingerprint.mjs` |
| Root causes | INT-038, #1106 | `tools/intel/lib/root-causes.mjs`, CLI `root-causes-cli.mjs` | `root-causes.v1.json` (`intel.root-causes.v1`) | `test/intel-root-causes.mjs` |
| Failure dossier | #1106 to #1109 | `tools/intel/lib/failure-dossier.mjs` | none (`intel.failure-dossier.v1`, below) | `test/intel-failure-dossier.mjs` |
| Repair patterns | INT-039, #1107 | `tools/intel/lib/repair-patterns.mjs`, CLI `repair-patterns-cli.mjs` | `repair-pattern.v1.json` (`intel.repair-pattern.v1`) | `test/intel-repair-patterns.mjs` |

The records of INT-010 (#1078, [failures.md](failures.md)) are another view, from the GitHub API, and no input to this chain. `tools/intel/local/failures.mjs` captures them.

Where the stages sit in the INT-001 architecture:
- They consume records that INT-011 to INT-017 have collected, validated, classified and quarantined.
- Their outputs are `ci-internal` data (fingerprints) and `knowledge-candidate` data (repair patterns).
- Neither leaves D1 or the quarantine until INT-025 admits it.

## INT-037: normalised failure fingerprints

### Interface

```js
import { readArtifact, annotateArtifact, FailureCatalogue, fingerprintOf, normalizeMessage } from "tools/intel/lib/failure-fingerprint.mjs";

readArtifact(jsonlText)
// → { ok, errors, occurrences: [{ occurrence, fingerprint, algorithm, basis, where, test, assertion }], refused: [{ failure, code, labels? }] }

annotateArtifact(jsonlText)
// → the same artifact with each failure's `fingerprint` filled in; still valid INT-007

const cat = new FailureCatalogue();
cat.add(jsonlText);   // → { ok, added, duplicates, refused, conflicts, errors }
cat.groups();         // → one group per fingerprint, deterministic order
```

CLI:

```
node tools/intel/lib/fingerprint-cli.mjs <artifact.jsonl> [...]   # prints files + groups; exit 1 if any file is rejected or conflicts
node tools/intel/lib/fingerprint-cli.mjs --write-contract          # regenerates the contract
```

### What is hashed

The fingerprint is `sha256(canonical JSON ["ci-intel", "ffp/1", test_key, assertion_key, kind, message])`, written as 64 lowercase hex digits. That is the format INT-007 reserves for `failure.fingerprint`.

| Basis field | Source | Why |
|---|---|---|
| `test_key` | INT-007 `tk_…` (repository, source path, suite) | The same suite file across runs; another file or repository is another failure. |
| `assertion_key` | INT-007 `ak_…` (test key, assertion name, occurrence), or null for a suite-level failure | The assertion identity: another assertion, or a second occurrence of one name, is another failure. |
| `kind` | INT-007 failure kind | An assertion failure and a timeout of the same suite are different. |
| `message` | The failure message after noise normalisation | Same assertion with another expected or actual value is another failure. |

Left out on purpose: run id, attempt, commit, job name, ordinal, times, record ids and provenance. These change from run to run and would stop a repeated failure from deduplicating. They are kept on the occurrence instead.

**Noise rules.** They are the INT-010 `NOISE` list (`tools/intel/lib/failures.mjs`): ISO and clock times, durations, UUIDs, hex SHAs of 7 to 64 characters that contain both a digit and a letter, Actions run URLs, temporary paths and local ports. Whitespace collapses. Plain numbers are kept. The list is a copy, so that a change there cannot change `ffp/1` silently. The suite compares the two rule by rule.

### Deduplication and distinctness

- **Occurrence id.** This is the INT-007 failure record id. It is derived from run, attempt, job, test, assertion, kind and ordinal.
- **Repeated failure.** Another run, attempt, commit or ordinal gives the same fingerprint and a new occurrence in the same group.
- **Retry.** A retry is a separate occurrence; the group's `retried_in_run` becomes true.
- **Ingest replay.** Re-adding the same artifact adds nothing; the repeats are counted as `duplicates`.
- **Distinct failure.** Another suite name, file, repository, assertion name or occurrence, kind or normalised message gives another fingerprint.
- **Tampered replay.** The same occurrence id with another basis is reported as `occurrence_conflict` and not merged.
- **Collision guard.** A fingerprint already held by a group whose basis differs is reported as `fingerprint_collision`.

Each group lists its commits and a trust mix: trusted default branch, untrusted pull request, or local. INT-038 uses the mix, because an occurrence from an untrusted pull request is weaker reproduction evidence.

### Refusals and sanitisation

- **Invalid artifact.** If INT-007 validation fails (forged id, unknown field such as an invented `root_cause`, broken reference), the whole artifact contributes nothing. Errors name the line, code and field, never a value.
- **`message_unsanitized`.** The message matches a credential shape: private key, GitHub token, JWT, AWS key, Slack token, URL credentials, a bearer or basic value, a secret assignment, or an email address. It also refuses whatever INT-015's detectors (`redaction.js`) would redact, such as a Stripe, Google or npm key. INT-015's entropy guess is left out, because it takes ordinary names for secrets. This library refuses instead of redacting, so a secret is never hashed or stored. The refusal names the shape, never the text. Redaction markers such as `[REDACTED:github-token]` are accepted.
- **`assertion_not_failed`.** The failure cites an assertion whose outcome is `passed`. INT-007 accepts that link, but it is not a credible assertion identity.

`root_cause` is always null at this stage.

### Fingerprints that name no failure

A suite-level failure that only says `exit code 1` has the same fingerprint every time, whatever went wrong. So has a failure whose text the emitter withheld (`(text withheld: ...)`). The runs are still grouped, but `identifiesFailure(basis)` is false: INT-038 refuses to confirm a cause for such a group, and no repair is offered for it. INT-010 gives these failures no `fp1:` fingerprint at all.

### Failure modes and limitations

- **Values in the message.** A timestamp, duration or SHA inside an assertion's expected or actual value is normalised. Two runs of the same assertion that differ only in such a value deduplicate; different assertions still stay apart through `assertion_key`.
- **Assertion names with values.** The assertion key includes the assertion name, so a check whose name embeds a value (for example `balance is 1000`) gets a new key whenever that value changes. That is distinct by design.
- **Renames.** Renaming a suite or file, or reordering repeated assertion names, changes the keys. A renamed failure is a new fingerprint. Linking renames belongs to INT-034 (#1102), which is unclaimed.
- **Coverage of the credential check.** It is a refusal net, not a complete detector. INT-015 stays the control. Text already in a ledger is judged by the shapes above only, so that a new detector cannot make an old ledger unreadable.
- **Hash collisions.** A real SHA-256 collision is not expected. The collision guard is tested white-box only.
- **Storage.** In memory only. D1 persistence waits for INT-019 (#1143, open), which has no fingerprint table yet.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-failure-fingerprint.mjs
```

The suite works on synthetic artifacts (`test/fixtures/intel-failure-fingerprint/build.mjs`, `example/*` repositories, invented commits). It covers:
- dedup across a retry, another run, commit, event and ordinal, and an ingest replay;
- order independence;
- seven distinct-failure variants;
- suite-level failures;
- the noise rules;
- each credential shape;
- a forged assertion link, a forged id, an unknown field, a tampered replay and the collision guard;
- annotated output still validating as INT-007;
- the contract drift check and the CLI.

## INT-038: root causes and repair links

A **hypothesis** is a proposal that a fingerprinted failure has a particular cause. A **confirmed cause** is a hypothesis whose evidence passed every rule. Both live in one append-only, hash-chained ledger. The state is always derived by replaying the ledger, so no field can simply be set to `confirmed`.

```mermaid
stateDiagram-v2
  [*] --> proposed: propose
  proposed --> under_test: begin_test
  under_test --> confirmed: confirm (rc/3 rules)
  proposed --> refuted: refute
  under_test --> refuted: refute
  proposed --> withdrawn: withdraw (proposer)
  under_test --> withdrawn: withdraw (proposer)
  confirmed --> under_test: reopen (recurrence after the repair)
```

### Interface

```js
import { Observations, buildEvidence, RootCauseLedger, annotateGroups, reviewStatus } from "tools/intel/lib/root-causes.mjs";

const obs = new Observations();      // INT-037 failure occurrences + INT-007 passes
obs.add(jsonlText);
const ledger = new RootCauseLedger();
const { hypothesis } = ledger.propose({ at, actor, fingerprint, statement, suspects });
ledger.beginTest({ at, actor, hypothesis: hypothesis.id });
const evidence = buildEvidence({ observations: obs, fingerprint, history, repair });
ledger.confirm({ at, actor, hypothesis: hypothesis.id, evidence });
// also: refute, withdraw, reopen, get, hypotheses, confirmedFor, confirmationEntry, entries
RootCauseLedger.load(entries);        // replays; { ok, ledger, errors: [{ seq, code }] }
annotateGroups(catalogue.groups(), ledger);   // fills root_cause with confirmed causes only
```

CLI: `node tools/intel/lib/root-causes-cli.mjs verify <ledger.json>` and `--write-contract`.

Each method has one of three outcomes:
- **Applied.** The entry is appended.
- **Refused.** The request is well formed but breaks a rule. It is appended as a `refused` entry with reason codes, so refused attempts are auditable.
- **Rejected.** The request is malformed or unsafe: bad shape, time going backwards, an unknown bundle field, or a credential-shaped statement. Nothing is appended, so nothing unsafe is stored.

### Confirmation rules (`rc/4`)

Each entry records the rules it was written under in `v`: 1 is `rc/1`, 2 is `rc/2`, 3 is `rc/3`, 4 is `rc/4`. An older ledger still loads, each entry judged by its own rules. New entries always follow `rc/4`, and an entry with a lower `v` than the one before it is refused. `rc/2` added `occurrence_outside_history` and remembers a recurrence from a refused confirmation. `rc/3` compares people by `identity.mjs`, so `octo` and `octo[bot]` are one party. `rc/4` added `failure_not_identified`. A cause confirmed under older rules must be confirmed again before a repair pattern can cite it (`link_unverified`).

`confirm` takes an evidence bundle built by `buildEvidence`. The bundle is stored whole in the entry. The rules are re-run on it at confirmation and again every time the ledger is loaded.

| Rule | Refusal code |
|---|---|
| The bundle's basis hashes to the hypothesis fingerprint (INT-037 `ffp/1`) | `evidence_fingerprint_mismatch` |
| The fingerprint names one failure: not a withheld text, and not a suite-level failure that gives no reason or only an exit code | `failure_not_identified` |
| Every occurrence has that fingerprint; every pass is of the same assertion (or the same suite, for a suite-level failure); no duplicates | `evidence_inconsistent` |
| The repair PR is in the same repository as the evidence | `repair_repository_mismatch` |
| The repair PR is merged | `repair_not_merged` |
| Its merge commit is on the supplied first-parent history | `repair_merge_not_in_history` |
| Each reviewer's latest non-comment review counts, ordered by submission time. At least one approval is by someone other than the author under any name, on the PR's head commit | `repair_unreviewed`, `repair_self_approved`, `repair_review_stale` |
| No reviewer's latest review requests changes | `repair_changes_requested` |
| **Reproduction:** the failure occurred on a trusted default-branch run at a history commit before the merge commit | `reproduction_missing`, `reproduction_untrusted_only` |
| **Verification:** the same assertion passed on a trusted default-branch run at or after the merge commit | `verification_missing` |
| **No recurrence:** no occurrence at or after the merge commit | `recurred_after_repair` |
| Every trusted occurrence in the evidence is on a commit of the history given. One that is not could be a recurrence | `occurrence_outside_history` |
| The confirmer is neither the proposer nor the repair author (under any of their names) | `confirmer_not_independent` |
| No approval or change request was submitted after the confirmation | `review_after_confirmation` |
| The hypothesis is `under_test` | `state_not_allowed` |

All failed rules are reported together.

A confirmation refused only because the failure came back is remembered too: a later request that leaves that occurrence out gets `recurrence_omitted`. Occurrences from untrusted runs are not, so that nobody can block a confirmation with one.

`reopen` returns a confirmed cause to `under_test` when an occurrence is found at or after its merge commit. The new history must extend the confirmed one (`history_rewritten`, `recurrence_missing`). The old repair can then no longer re-confirm the cause. The ledger remembers the recurrence for the fingerprint: any later confirmation, also of a new hypothesis, must extend that history (`history_rewritten`) and hold those occurrences (`recurrence_omitted`).

**INT-034 suspects.** A hypothesis can record suspected locations (repository-relative path and line) from INT-034 (#1102). They are shown as `unresolved`, no rule reads them, and a bundle that carries them is rejected (`unknown_field`).

### Ledger integrity

- **Entry format.** Each entry is `{ v, seq, prev, at, actor, type, hypothesis, body, hash }`, where `hash` is SHA-256 over the canonical JSON of the rest. The first `prev` is 64 zeros.
- **Replay.** `load` and `verify` replay every entry through the same code path as a new request. The recomputed entry must be byte-identical, so:
  - an edited entry fails with `hash_mismatch`;
  - a removed or reordered entry fails with `seq_gap` or `prev_mismatch`;
  - a forged `confirm` that does not meet the rules fails with `replay_mismatch`, even with a fully re-hashed chain;
  - edited refusal codes also fail with `replay_mismatch`;
  - a malformed entry fails with `replay_rejected`.
- **Diagnostics.** They carry `seq` and `code` only.

### Provenance and trust

Inputs and where they come from:
- **Occurrences:** INT-037.
- **Passes:** INT-007 records, with the `source_trust` of their provenance record.
- **Commit history:** read by the caller from the default branch.
- **Repair:** pull request metadata and reviews, in GitHub's REST shape.
- **`at` and `actor`:** supplied by the caller.

What this library does not check:
- **Authenticity.** It does not authenticate any input. In the system design that belongs to INT-012 and INT-004 (artifact provenance and service identities) and to the collector that reads GitHub.
- **Actors.** They are handles, compared case-insensitively. Binding a handle to a real identity is INT-004's job.

### Failure modes and limitations

- **Default-branch reproduction only.** A failure seen only on pull-request runs, or off the history, cannot be confirmed. This is deliberately conservative: such runs carry untrusted code. A failure that was never seen on the default branch needs another route, such as a reviewed reproduction run, which is not designed yet.
- **Commit order.** "Before" and "after" come from the supplied first-parent history, not from timestamps. A wrong history gives wrong answers, though a history that rewrites a confirmed one cannot reopen it.
- **Flaky failures.** A flaky failure that just happens not to recur after a merge could be confirmed. Requiring more than one post-fix pass, or a time window, is a tuning decision left open. Every pass is listed in the bundle.
- **Competing hypotheses.** Several hypotheses for one fingerprint may coexist, and more than one can be confirmed if each has its own reviewed repair.
- **Storage.** In memory and as a JSON array. Persistence in D1 (INT-019, #1143) is not wired.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-root-causes.mjs
```

The suite works on synthetic artifacts and synthetic reviews, covering:
- every refusal code on its own, and several at once;
- GitHub review ordering;
- independence;
- rejected requests leaving no trace, including a credential-shaped statement;
- withdraw, refute and reopen;
- ledger tampering and forged confirmations with re-hashed chains;
- determinism;
- the contract drift check and the CLI.

I ran the suite against 22 hand-made mutants of the rules, one per rule. Every mutant was caught.

## INT-039: repair-pattern candidates

A repair pattern says: failures of this shape (repository, suite, assertion, kind, normalised message) were repaired by a reviewed change at these paths. It also says the evidence shows the failure before the change and the pass after it.

It is `knowledge-candidate` data:
- it is bound to a content digest;
- `admitted` is always `false`;
- it goes to INT-025 independent admission (#1093) before anything may use it.

Nothing in this module admits, approves or releases.

### Interface

```js
import { deriveCandidate, verifyCandidate, admissionSubmission } from "tools/intel/lib/repair-patterns.mjs";

deriveCandidate({ entries, links, changes, title, summary, constraints })
// entries: an INT-038 ledger (replayed here); links: confirmed hypothesis ids;
// changes: { [hypothesisId]: { repository, number, head_sha, files: [{ path, status, additions, deletions }] } }
// → { ok: true, candidate } | { ok: false, codes } (refused) | { ok: false, code } (malformed or unsafe)
verifyCandidate(candidate)       // → { ok, codes }: shape, admitted === false, digest, id
admissionSubmission(candidate, { submitter: { role, id } })
// → { ok: true, submission } | { ok: false, codes }: the INT-025 handoff, initial state "quarantine"
```

CLI: `node tools/intel/lib/repair-patterns-cli.mjs derive <request.json>`, `verify <candidate.json>` and `--write-contract`.

### Qualification rules (`rp/1`)

| Rule | Refusal code |
|---|---|
| The ledger replays: every entry is judged again by the rules it was written under | `ledger_invalid` |
| Each link is a known hypothesis that is confirmed now. Reopened, withdrawn, refuted or untested links do not count | `link_unknown`, `link_not_confirmed` |
| The link's stored evidence still passes `rc/4`, and it was confirmed under those rules. This is re-checked here, not taken from the state | `link_unverified` |
| **Review gate**, applied again: an independent approval on the head commit and no outstanding changes requested | `repair_unreviewed`, `repair_self_approved`, `repair_review_stale`, `repair_changes_requested` |
| **No passing-only claims:** a trusted failure before the fix *and* a trusted pass after it | `passing_only` |
| The change has at least one added or removed line in a file that is neither a test nor a document. Documents, changelog notes, a rename or a mode change repair nothing. A change of comments only is **not** detected, because the input holds line counts and not text: a loosened test beside an edited comment therefore passes this rule. Replaying the regression fixture does see it (`fix_changes_no_subject_code`, `docs/intel/regression-fixtures.md`); without a fixture the independent review has to catch it. A lockfile does count, because a dependency change alters what runs | `no_code_change` |
| The change is not test-only: a change touching only test files (`test/`, `spec/`, `e2e/`, `__snapshots__/`, `fixtures/`, `*.test.*`, `*_test.*`, `*.cy.*`, `*.snap`, `*.golden.*` and similar, in any letter case), with or without documents and changelog notes beside them, fails | `test_only_repair` |
| The changed files belong to the linked PR (repository, number, head commit) and are not empty | `changes_mismatch`, `changes_missing` |
| All links share one repository and one failure kind | `scope_mismatch` |

Text fields (title, summary, constraints) and changed-file entries are checked for shape. A credential-shaped text is rejected without a trace (`text_unsanitized`).

INT-034 suspects are never read, so they never appear in a candidate.

### Candidate

`{ id, digest, admitted: false, schema: "intel.repair-pattern-candidate/1", rules, data_class, title, summary, failures, cases, applicability, provenance }`

- `digest` is SHA-256 over the canonical JSON of everything except `id`, `digest` and `admitted`; `id` is `rpc_` plus its first 24 hex digits.
- **Before and after evidence.** For each case:
  - the confirmation entry hash and the evidence digest;
  - the repair (PR, head, merge commit, approvers);
  - `before` (trusted failure commits and their count);
  - `after` (trusted pass commits and their count);
  - the changed files.
- **Applicability.** It records:
  - the repository and failure kind;
  - code paths and test paths (kept separate);
  - `valid_from` (merge commits);
  - `observed_cases`;
  - caller constraints;
  - a fixed scope note: the pattern is evidence only for this repository, these paths and this kind.
- **Determinism.** The same inputs give the same digest, whatever the order of links or files.

### Admission handoff

`admissionSubmission` produces a submission that:
- names the subject by digest and by its INT-022 identity (`int:knowledge:...`). INT-025 promotes no other id, so the processor first records the candidate as an observation (`observationOf()` in `tools/intel/memory/admissions.mjs`);
- enters INT-025 in `quarantine`;
- names the submitter, which the caller must supply;
- cites the confirmation and evidence digests a reviewer must check, once each;
- lists who may **not** review it: the repair author, the confirmer and the PR approvers.

Every digest is written `sha256:<64 hex>`, and no other field is added.

| Refusal | When |
|---|---|
| `submitter_missing` | No submitter was given. It is never guessed, because admission measures reviewer independence against it |
| `submitter_malformed` | The role is not one of INT-025's, or the id is not a valid identifier |
| `exclusions_not_expressible` | An excluded person cannot be named in INT-025's contract (a login such as `dependabot[bot]`, or more than 64 people). Nobody is dropped from the list to make it fit |
| The `verifyCandidate` codes | The candidate was edited or is malformed |

Every submission goes through INT-025's own `validateSubmission` (`tools/intel/lib/admission.mjs`). The suite also takes a synthetic candidate through the real crosswalk, rights, admission and reviewer code: each person who took part in the repair is refused as reviewer, an independent one admits it, and a revocation withdraws it.

### Failure modes and limitations

- **Pattern = observed cases.** A candidate generalises nothing beyond the cases it lists. Grouping similar repairs across different paths is left to reviewers and later work.
- **Test-path rule.** It is a heuristic for this repository's layout. A code change that is effectively test-only (for example, a mock under `worker/`) is not caught.
- **Changed-file data.** It is caller-supplied, as GitHub returns it, and is checked only against the PR number, head commit and repository bound in the ledger.
- **Defence in depth.** The `rc/4` re-check and review gate cannot be reached through public inputs, because INT-038's replay already refuses such ledgers. The suite exercises them white-box by stubbing the loader.
- **Bot accounts.** A repair authored by a bot account cannot be submitted, because INT-025's identifiers do not allow `[bot]`.
- **Regression fixtures.** A candidate does not cite its INT-040 fixture. The dossier joins the two, and the offer (`docs/intel/repair-replay.md`) replays the fixture.
- **Whether it applies.** `applicability` records where the pattern was seen. Whether it fits another revision is decided by the offer, not here.

### Tests

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-repair-patterns.mjs
```

The suite works on synthetic ledgers with three failures repaired by three PRs. It covers:
- the happy path and multi-link candidates;
- unreviewed, self-approved, stale and changes-requested repairs, each refused by INT-038 and forged into a re-hashed ledger (`ledger_invalid`);
- passing-only, untrusted-only and no-pass-after claims, refused and forged the same way;
- white-box defence checks;
- reopened, withdrawn and unknown links;
- test-only changes and mismatched changed files;
- credential-shaped text;
- candidate tampering;
- the admission handoff: field set, digest format, submitter, exclusions and duplicate evidence;
- the contract drift check and the CLI.

I ran the suite against 18 hand-made mutants of the module, and later 10 of the admission handoff; every one was caught.

## Failure dossier: the joined story

`dossier({ fingerprint, entries, patterns, fixtures, verdicts, rejected, admission, context })` joins one INT-037 fingerprint to its confirmed cause, reviewed repair, regression fixture and rejected solutions. It joins only through keys the stores verify:

| From | To | Key |
|---|---|---|
| Fingerprint | Confirmed cause and repair | The INT-038 ledger, replayed; one that does not replay is refused (`ledger_invalid`) |
| Cause | INT-039 repair pattern | Same hypothesis, same `confirm` entry, same merge commit |
| Repair | INT-040 regression fixture | The repair's merge commit is the fixture's `revisions.fixing` |
| Fixture | INT-041 rejected solution | The record's `problem.regression_fixture` |

It never joins on an issue number, a path, wording or an `fp1:` value (INT-010's fingerprint, a different hash). Hypotheses that are not confirmed are listed apart, a refuted one with its reason. A pattern is `admitted` only with an INT-025 record for its digest from a reviewer who is neither the submitter nor anyone who wrote, approved or confirmed the repair, under any of their names. A fixture has `guards_repair: true` only when a replay returned `reproduced`.

**Admissions** come from the INT-025 log itself (`admission: { log, head, notice }`), which is replayed here. A caller cannot hand in a record. An edited log is refused (`admission_log_invalid`). A log cannot show that its end was cut off, and that is where a revocation would be: give the `head` that was recorded elsewhere, and a cut log is refused too (`admission_log_cut`). `admission.head_checked` and `admission.notice_checked` say what was checked. What a revocation notice (INT-029) names counts as revoked.

**`standing`** says how far each solution got. No standing implies the next one:

| Standing | Meaning |
|---|---|
| `proposed` | Somebody asked to confirm this repair, but it was not merged |
| `attempted` | The repair was merged, but its confirmation was refused, or the failure came back after it |
| `rejected` | An INT-041 rejected solution |
| `verified` | The reviewed repair of a cause that is confirmed now, or a pattern derived from it |
| `qualified` | A repair pattern with an independent INT-025 admission |

`attempts` keeps every proposed and attempted repair with the reasons (`codes`), so a repair that failed is not lost when a later one is confirmed.

**`gaps`** says what the story lacks: `no_confirmed_cause`, `no_repair_pattern`, `no_admitted_pattern`, `no_regression_fixture`, `fixture_not_replayed`, `fixture_not_reproduced`.

**`unresolved`** lists records that name this failure but do not join:

| Reason | When |
|---|---|
| `pattern_invalid` | The candidate was edited or is malformed |
| `cause_not_confirmed_now` | The pattern's cause is not confirmed in this ledger, for example after a recurrence |
| `confirmation_differs` | The cause was confirmed again since the pattern was derived |
| `repair_differs` | The pattern names another merge commit |
| `fixture_invalid`, `rejection_invalid` | The record fails its own validation |
| `rejection_not_admitted` | No independent admission |
| `rejection_retired` | The decision behind the rejection was reversed |

**Limits.** No confirmed root cause exists for this repository yet, so every dossier so far is synthetic. A fixture whose fixing revision is a commit inside the pull request, rather than its merge commit, does not join.
