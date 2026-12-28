# Regression fixtures from reproducible historical failures (INT-040)

Issue #1108. Internal engineering-intelligence tooling only: it is never deployed, never customer-facing, and the site builds publish neither `tools/intel/` nor `docs/intel/`.

- **Audited at:** `main` `681edb54`.
- **Status:** provisional (see [Dependencies](#dependencies)).

A regression fixture pins one real failure from this repository's history to the commit where it fails and the commit that fixed it. It holds:
- a minimal, synthetic input;
- a small probe that exercises the code;
- an expected output derived independently of the fix.

The replay runner checks the fixture against both commits and against the current revision:
- it must fail before the fix;
- it must pass after the fix;
- it must keep passing at HEAD.

When it stops passing at HEAD, the fixture has caught a regression.

## Files

| Path | What it is |
|---|---|
| `tools/intel/contracts/regression-fixture.v1.json` | The contract: fields, enums, verdicts, consumed interfaces |
| `tools/intel/regression/fixture.mjs` | `validateFixture`, `fixtureId`, `verdictFor`, `canonicalJson` (pure, no I/O) |
| `tools/intel/regression/replay.mjs` | The replay runner and CLI |
| `tools/intel/regression/probe-host.mjs` | The child process that runs one probe against one tree |
| `tools/intel/regression/probes/*.mjs` | One probe per fixture |
| `tools/intel/regression/fixtures/*.json` | The fixture records (file name = slug) |
| `test/intel-regression-fixtures.mjs` | Unit, integration and adversarial checks |

## Interfaces

### Record (`intel.regression-fixture/1`)

- **`id`**: `rf1:` plus the SHA-256 of the canonical JSON of schema, slug, revisions, reproducibility, subject (including `subject.probe_sha256`, the SHA-256 of the probe file), input and expected output. Editing any of them, or the probe file, without recomputing the id or digest makes the fixture `invalid` before anything runs. This is an unkeyed content hash: it catches accidental or partial edits, not a deliberate forgery that recomputes it. Tamper resistance belongs to signed admission (INT-025). The probe host and net-guard are not hashed.
- **`revisions`**: full 40-hex commits.
  - `failing` is normally the first parent of `fixing`. It must be an ancestor of it (`fixing_not_after_failing` otherwise). The first parent of `fixing` is replayed too and must still be wrong, so an unrelated later commit cannot be recorded as the fix. When a shallow history hides the order or the parent, the verdict is `invalid`.
  - `fixing` is `null` for an `open` case.
  - `failing_basis` says how the failing commit was chosen.
- **`reproducibility.declared`**:
  - `reproducible`
  - `open`: reproduces, with no fix recorded yet.
  - `pending`: not reproducible offline. It needs one of these reasons: `requires_external_service`, `requires_production`, `revision_unavailable` or `nondeterministic`.
- **`expected`**:
  - `output` is the value the probe must return.
  - `derived_from` must be one of `issue_text`, `owner_decision`, `contract_doc` or `specification`. There is no "taken from the fixed code" source, so expected outputs are written from the requirement, not recorded from the fix. A copy of the failing revision's own output is caught as `not_reproduced`.
- **`sanitization`**: `production_data`, `secrets` and `personal_data` must all be `false`.
- **`knowledge_state`**: always `knowledge-candidate`. Nothing here admits knowledge; that is INT-025.

### Probe

```js
export default async function probe({ load, input, treeDir }) { ... return jsonValue; }
```

- `load(rel)` imports a module from the replayed tree and refuses any path outside it.
- A probe catches the subject's own errors and reports them in its output, for example `{ threw: "RangeError" }`.
- A probe that throws is a `probe_crash`. That makes the fixture `invalid`, never a reproduction.

### Runner

```
node tools/intel/regression/replay.mjs                       # every fixture, head = HEAD
node tools/intel/regression/replay.mjs --fixture <file> --json
node tools/intel/regression/replay.mjs --head <rev>          # check another revision
node tools/intel/regression/replay.mjs --no-head
```

For each revision the runner:
1. Resolves the commit in the local history. It never fetches; an unknown commit is `revision_unavailable`.
2. Runs `git archive <commit> -- package.json <tree_paths>` into a fresh scratch directory, and links `node_modules` by symlink.
3. Runs the probe in a new Node process under Node's permission model (`--permission`). Reads are allowed only for the tree, `node_modules`, the probe, the probe host and net-guard (plus `worker/lib/evidence.js`, which net-guard imports). Writes, child processes and workers are refused. `test/lib/net-guard.mjs` is preloaded, the environment is `PATH` only, and the timeout is 30 s.
4. Deletes the tree.

The result line carries a per-run nonce that is passed on stdin and never shown to the probe, and the last such line wins, so output printed by the probe or by subject code cannot forge an observation. A socket attempt turns the observation into `network_attempt`. A probe crash reports the error class only; the message is never copied into results, and it goes to stderr only with `RF_DEBUG=1`.

**Exit status:**
- 0 when every verdict is `reproduced`, `open` or `pending`;
- 1 otherwise;
- 2 on bad arguments.

### Verdicts

| Verdict | Meaning | Passing? |
|---|---|---|
| `reproduced` | A genuine probe output at `failing` that differs from expected; equals it at `fixing` and at the head | yes |
| `open` | A genuine output at `failing` that differs; no fix recorded (`fixed_at_head` says whether HEAD already matches) | yes (reported, not hidden) |
| `pending` | Declared not reproducible offline; not run | yes, and never counted as a reproduction |
| `not_reproduced` | `failing` already gives the expected output: the fixture does not capture the failure | no |
| `fix_not_verified` | `fixing` does not give the expected output, or its first parent already gives it (`already_fixed_before_fixing_revision`) | no |
| `regressed_at_head` | Fixed once, wrong again at the checked revision | no |
| `invalid` | Malformed or forged record, probe changed since it was recorded, missing revision, or no genuine output at `failing` or the head (crash, timeout, network attempt, missing tree path, failed extraction). Also when the fixing commit changes nothing under `subject.paths` or `subject.tree_paths` apart from tests, documents, and comments or layout in JavaScript files (`fix_changes_no_subject_code`): that moves the expectation, not the defect | no |

## The committed fixtures

These are actual results from `node tools/intel/regression/replay.mjs` on 2026-12-27, with HEAD = `79c4a56f` plus this branch.

| Slug | Failing → fixing | Observed at failing | Observed at fixing / HEAD | Verdict |
|---|---|---|---|---|
| `alert-state-threshold-shadowed` | `580e24bb` → `51ea9133` | triggers 1.5 / 1.1 | 1.2 / 1.05 | `reproduced` |
| `erc1271-unsupported-chain-mainnet-fallback` | `580e24bb` → `51ea9133` | `verified: true`, 1 outbound call | `verified: false`, 0 calls | `reproduced` |
| `freshness-stale-after-inclusive` | `9a3165dc` → `ebde3183` | exactly at `stale_after` → `stale` | → `fresh` | `reproduced` |
| `scenario-sole-zero-exposure-throws` | `8a7fa0bb` → `22ff9ef6` | `RangeError` | structured result, null share with a reason | `reproduced` |
| `quota-concurrent-overadmission` | `681edb54` → `d5937017` | 40 admitted, limit 20 | 20 admitted | `reproduced` |
| `workers-builds-second-publisher` | `580e24bb` → none | not run | not run | `pending` (`requires_external_service`) |

The EIP-1271 probe stubs `fetch`. The stub answers with the EIP-1271 magic value and nothing leaves the process. At the failing commit, a proof that names chain 999999 is therefore reported as verified from "mainnet" state. That is the impact of the defect, not only the call.

The quota fixture was recorded as `open` on 2026-12-19. The replay then reported `fixed_at_head_without_recorded_fix`, and the fixing commit was added on 2026-12-27. An `open` fixture that gives this reason needs its fixing revision recorded.

### Adding a fixture

1. Pick a fixed failure with a known fix commit. Use the fix's first parent as `failing`, unless the failure was introduced later.
2. Write the probe against the API at **both** commits.
3. Write `expected.output` from the issue, the decision or the contract, and cite it in `source_refs`.
4. Compute `id` with `fixtureId()` from `fixture.mjs`.
5. Run the replay. It must report `reproduced`, or `open`/`pending` with a reason.

## Dependencies

The code of these issues is on `main`, but their contracts are not accepted, so the interfaces stay provisional:

| Issue | Interface | How it is used here |
|---|---|---|
| INT-010 (#1078) | `fp1:` failure fingerprint | `failure.fingerprint`. Every current fixture has `null` plus a note, because none of these failures has a CI failure record |
| INT-034 (#1102) | test-to-source map | `subject.paths` names the exercised source by hand |
| INT-038 (#1106) | confirmed root cause → repair commit | `revisions.failing` / `revisions.fixing`, chosen by hand from the fix commits. No cause in this repository is confirmed yet, so no fixture links to one |
| INT-025 (#1093) | admission state machine | `knowledge_state` stays `knowledge-candidate`; nothing is admitted |


## Failure modes

| Failure | Behaviour |
|---|---|
| Revision not in the local clone (for example a shallow clone) | `invalid` / `revision_unavailable`; never fetched |
| A tree path missing at a revision | `tree_path_missing`. At `failing` or the head this makes the fixture `invalid`; at `fixing` it gives `fix_not_verified` |
| The probe uses an API that differs between commits | `probe_crash` → `invalid`; fix the probe, not the expectation |
| The probe touches the network | `network_attempt`; never a match, and `invalid` at `failing` |
| The probe reads or imports outside the tree, writes a file or spawns a process | refused by the permission model → `probe_crash` (tested with a valid module outside the tree) |
| The probe prints a result-shaped line | ignored: it lacks the nonce |
| The probe never returns | `timeout` |
| The probe file was edited after the fixture was recorded | `invalid` / `probe_changed_since_recorded`; not run |
| The record was edited without recomputing the id | `invalid` / `invalid_record` before anything runs |
| The expected output was copied from the failing run | `not_reproduced` |

## Limitations

- These are five real failures and one pending case, not a corpus. Their failures were found by audits and acceptance suites, not by red CI runs, so none has an `fp1:` fingerprint yet.
- The failing commit is the fix's first parent. Where a failure was introduced long before, earlier commits are not checked.
- Replay needs the commits in the local history. A shallow clone that lacks them reports `invalid` rather than fetching.
- Probes run the code in a Node process. Workers-runtime differences (workerd) are not covered.
- Every revision runs against the checkout's current `node_modules`, not the dependencies locked at that revision. Dependency-driven failures are therefore not reproduced faithfully.
- The permission model is Node's built-in one. It bounds what a probe can read or start, but it is not a security sandbox for hostile code.
- The scenario fixture asserts what #567 requires (a null share with a reason). It does not assert the status string the fix chose.
- The quota race reproduces on the in-memory D1 shim. Real D1 may interleave differently; the defect (read, then blind write) is the same.
- An independent review by another session is still required (#1108 acceptance).
