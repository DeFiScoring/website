# CI intelligence artifacts, schema version 1 (INT-007, #1075)

**Status: provisional.** These contracts depend on the architecture and threat model of INT-001 (#1069). That issue was open and unreviewed when these were written. Until it is reviewed, the record kinds may still change, and no consumer may treat them as stable. Any change before then is made in place under version 1. After that, a change needs a new major version (see Versioning).

These artifacts serve the internal engineering-intelligence system, which is not a customer-facing feature. They describe CI runs of this repository: which suites and checks ran, how they ended, and how much code they exercised. They hold no customer data and no credential. The producer must not put either in them. Redaction and classification belong to INT-015 (#1083).

| | |
|---|---|
| Module | `tools/intel/ci/schema.mjs` (validator, id derivation, strict parser) |
| CLI | `node tools/intel/ci/validate.mjs <file.jsonl> [...]` |
| Machine-readable contract | `tools/intel/contracts/ci-records.v1.json` (generated; `--write-contract`) |
| Fixtures | `test/fixtures/ci-intel/` (built by `build.mjs`; synthetic commit, repository and times) |
| Tests | `test/ci-intel-schema.mjs` |
| Producers | INT-008 (#1076) test-runner adapter; INT-009 (#1077) coverage and assertion identity |
| Consumers (planned) | INT-011 collector (#1079), INT-014 ingestion validation (#1082) |

## Encoding

An artifact is one JSONL file with these properties:
- UTF-8, one JSON object per line, `\n` line ends and a final newline.
- No byte-order mark, no blank lines and no `\r`.
- A line is at most 16 KiB, and a file holds at most 500,000 records.
- Objects nest at most 6 levels deep.

Lines are parsed by a strict parser that rejects duplicate keys. `JSON.parse` would keep the last one, which lets a second value hide behind the first.

## Record kinds

Every record has these fields:
- `schema`, in the form `"ci-intel/<kind>/<major>"`.
- `id`, in the form `"<prefix>_<24 hex digits>"`.
- `provenance`: the id of a provenance record earlier in the same file. The provenance record itself has no such field.

| Kind | Prefix | Parent | Key fields (id inputs, in order) | Holds |
|---|---|---|---|---|
| `provenance` | `prv` | — | repository, commit, run_id, run_attempt, job, producer.name | Where the artifact came from: repository, 40-hex commit, ref, event, `source_trust`, run id and attempt, job, workflow, producer name and version, production time |
| `run` | `run` | — | repository, run_id | One workflow run |
| `attempt` | `att` | run | run, attempt | One attempt of that run (re-runs are new attempts) |
| `job` | `job` | attempt | attempt, name | One job; conclusion and exit code |
| `test` | `tst` | job | job, key | One suite: source path, status, check counts, duration, exit code, signal, reason |
| `assertion` | `asr` | test | test, key | One check: name, occurrence, ordinal, outcome, source path and line |
| `failure` | `fal` | test | test, assertion, kind, ordinal | One failure: kind, message (truncated), fingerprint |
| `coverage` | `cov` | job | job, scope, path | Line, branch and function counts for one file or the whole run |
| `execution` | `exe` | job | job | Runtime and tool versions: Node, V8, platform, architecture, OS release, runner image, CPU count, npm, Wrangler, esbuild and Playwright, lockfile SHA-256, and whether coverage was enabled, with method and scope (added by INT-009, #1077) |

The ids are derived from the key fields, not chosen. The id is the SHA-256 of the canonical JSON of the family, kind and key fields, cut to its first 24 hex digits. The validator recomputes each id and each key and rejects a mismatch (`id_mismatch`, `key_mismatch`), so the same fact always has the same id, and an id or key cannot point at something it does not describe.

Ids are per run. Test and assertion records also carry a `key` that is stable across runs:
- `tk_…`: repository, suite source path and suite id.
- `ak_…`: test key, assertion name and occurrence.

Occurrence is 1 for the first check of a given name in a suite, 2 for the second, and so on, so repeated names never collide.

A suite that moves to another file, or a check that changes its name, gets a new key. A rename is never merged into the old identity silently. INT-009 reports rename candidates explicitly.

`source_trust` is one of:
- `trusted-default-branch`: a push to the default branch.
- `untrusted-pull-request`: a pull request, including one from a fork.
- `untrusted-other`
- `local`

The artifact states its trust class. It does not grant it. The collector (INT-011) decides trust from the workflow run it fetched, not from this field.

The full field list, with types, lengths, patterns and enums, is in `tools/intel/contracts/ci-records.v1.json`.

## Validation rules and rejection codes

A rejection reports `{ line, code, field }`. It never includes a record value, so a rejected artifact cannot leak its own content through the error output. At most 100 errors are reported per file.

| Group | Codes |
|---|---|
| File and line | `empty`, `too_many_records`, `bom`, `no_final_newline`, `blank_line`, `carriage_return`, `line_too_long` |
| Parsing | `malformed_json`, `duplicate_key`, `too_deep`, `not_an_object` |
| Schema and version | `schema_unrecognised`, `kind_unknown`, `version_unsupported` |
| Fields | `unknown_field`, `missing_field`, `invalid_type`, `invalid_length`, `invalid_format`, `invalid_range`, `invalid_enum` |
| Identity | `id_mismatch`, `key_mismatch`, `duplicate_id` |
| Provenance | `provenance_missing`, `provenance_unresolved`, `provenance_inconsistent`, `provenance_conflict` |
| References | `reference_unresolved`, `source_path_mismatch`, `run_missing` |
| Consistency | `conclusion_inconsistent`, `failure_kind_inconsistent`, `test_outcome_inconsistent`, `occurrence_gap`, `coverage_not_reconciled`, `passed_inconsistent`, `passed_exceeds_total`, `time_order`, `source_line_inconsistent`, `covered_exceeds_total`, `not_loaded_with_counts`, `measured_without_lines`, `scope_path_mismatch`, `coverage_method_inconsistent` |

The rules behind those codes:
- **Field rules.** Unknown fields are rejected at every level, and so is `__proto__`. Every listed field is required; optional values are `null`.
- **Times and paths.** Times are RFC 3339 in UTC (`Z`). Paths are repository-relative POSIX paths, with no `.`, `..`, empty segment, backslash or drive letter.
- **Provenance and references.** A record's parent and its provenance must both appear earlier in the file. A child must carry its parent's provenance, so records from two provenances cannot be spliced into one chain.
- **Test status.** A test is `passed` only when it has at least one check and passed every one. A passed test holds no failed assertion and no failure record.
- **Restated facts agree.** A run's repository, commit, event, run id and workflow, an attempt's number and a job's name must equal those of its provenance (`provenance_conflict`). A job concluded `success` has exit code 0, and one concluded `failure` does not. A failure of kind `assertion` names its assertion, and no other kind does.
- **Occurrences.** The occurrences of one check name in one test arrive as 1, 2, 3, and so on, with no gap.
- **Versions and times.** A version must be listed exactly: `ci-intel/run/01` is not version 1. A time must exist on the calendar: 30 February is rejected, not rolled over.
- **Coverage.** `not_loaded` coverage carries no counts: it is not reported as 0%. `measured` coverage carries line counts, and covered never exceeds total. A job has at most one run-scope record. When it is `measured`, each of its totals equals the sum over the job's measured file records. When it is `not_loaded`, the job has no measured file (`coverage_not_reconciled`). The consumer checks this itself; it does not rely on the producer.

## Versioning

- A reader accepts only the versions listed in `SCHEMAS`. Each kind is at version 1.
- Any change to a kind's fields, or to its id inputs, makes a new major version of that kind, for example `ci-intel/test/2`. The old version is still read until its producers are retired.
- There are no minor versions. An unlisted version is rejected (`version_unsupported`); it is never read as the closest known one.
- The provisional exception above applies until INT-001 is reviewed.

## Commands

```bash
node tools/intel/ci/validate.mjs test/fixtures/ci-intel/valid-run.jsonl
node tools/intel/ci/validate.mjs --write-contract     # after changing schema.mjs
node --import ./test/lib/blocking-stdio.mjs --import ./test/lib/net-guard.mjs test/ci-intel-schema.mjs
```

The CLI exits 0 when every file is valid, 1 when any is invalid or unreadable, and 2 on a usage error.

## Limitations

- It is provisional, for the reason given above.
- It does not detect secrets. The `message` and `name` fields are length-limited, but they are not scanned. That belongs to INT-015 (#1083).
- It checks shape and internal consistency only. It cannot tell whether a record is true (for example, whether the commit exists). The collector checks the artifact digest and the run it came from (INT-011, #1079).
- `fingerprint` is reserved for INT-010 (#1078) and is `null` until then.
- The 16 KiB line limit and the 500,000-record limit are first estimates. They are to be checked against real artifact sizes once INT-008 emits them.
