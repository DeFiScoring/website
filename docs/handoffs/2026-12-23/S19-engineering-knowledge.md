# DFS-20261223-ENG-S19: engineering knowledge, repository intelligence and financial maths

**Branch:** `claude/inspiring-turing-x5jzab`. **Base:** `main` @ `266da9dd`. **Claim:** #200, comment 7997697454.

**Issues:** #1099 to #1104, #1106 to #1116, #1120. All their first implementations were on `main` before this session. This session checked them, fixed what failed and added what was missing. It closed no issue. Nothing was deployed, merged, approved or admitted, and all data is synthetic.

## Defects found and fixed

| Issue | Defect on `main` | Check |
|---|---|---|
| #1104, #1110, #1130 | Four committed answer keys, including the 259 held-out answers of the INT-042 replay, were indexed and retrievable | `intel-repo-index` looks for the replay canary in every indexed file |
| #1103 | An incremental index could differ from a clean rebuild: files named like built-in properties, another locale, an uncommitted `.gitattributes` | `intel-code-index` |
| #1099 | A local `refs/replace` entry could stand in for a pinned commit's content | `intel-repo-index` |
| #1102 | `invalidated()` missed assertions affected by new symbols, moved candidates and edited runner metadata | `intel-test-map` compares the maps before and after |
| #1104 | Rights were checked when the retriever was built, not at each search. A citation without line numbers verified | `intel-retrieval` |
| #1106 | Review times were compared as text, so an approval could outrank a later change request | `intel-root-causes` |
| #1109 | A review date that does not exist kept a rejection active for ever. The suite was red on `main` | `intel-negative-knowledge` |
| #1111 | Overflow and far-tail inputs gave `NaN` or `Infinity`. Historical ES could be one rounding step below VaR. A caller could mark a pending method as qualified | `intel-finmath`, `intel-numref` |
| #1113 | Three pool states crashed with an unnamed error. An observation above the requested tag disappeared. One block hash with two contents was accepted | `intel-chainacct` |
| #1101 | An API comparison read some `$ref` targets and media-type parameters as empty, so breaking changes in them were missed | `intel-api-surface` |
| #1114, #1115, #1116 | The gaps listed in #1325, brought onto current `main`. `intel-model-validation` was red there | the three suites |
| #1120 | Instruction-like text split by invisible characters was not flagged | `intel-context` |

## Added

- `tools/intel/lib/failure-dossier.mjs` (#1106 to #1109): joins one failure to its confirmed cause, reviewed repair, replayed fixture and rejected solutions, and lists every link it cannot prove.
- `checkClaims()` (#1120): withholds claims with no verbatim quote from approved context. It checks the evidence, not whether the claim follows from it.
- Revision and relevance checks in context assembly (#1120).

## Per issue

"Review" means an independent review recorded by someone other than the author. It is an acceptance criterion of every issue, and no session can supply it. Use beyond `knowledge-candidate` also needs INT-025 admission (#1093).

| Issue | On `main` | Still needed |
|---|---|---|
| #1099, #1100, #1101, #1103, #1104 | #1334, #1335, #1336, #1174, #1179 | Review |
| #1102 | #1188 | Review. The designated owner fills in the `Requirements Intelligence` tab of the Master Register: without it, requirement links come only from the runner, manifest and contracts |
| #1106, #1107 | #1329, #1361 | Review |
| #1108, #1109, #1110 | #1177, #1184 and #1332, #1197 | Review |
| #1111, #1112, #1113 | #1182, #1192, #1196 | Review by someone qualified in the methods. Pending methods stay pending |
| #1114, #1115 | #1201, #1204 | Review. #1386 edits the same invariant entries: whoever lands second resolves two files |
| #1116 | #1198 | Review. The gate policy is provisional until the designated owner sets one |
| #1120 | #1191 | Review. Merges with #1414 apart from the manifest |

## Order of merging

1. #1362 first: it fixes the one repository-wide failure on `main`, three notes for #156.
2. This branch contains all of #1325, with its conflict resolved. Merge this one and close #1325, or merge #1325 first. Either order is clean.
3. #1413 merges cleanly. #1414 and #1367 conflict only in `test/manifest.json`. In #1414, keep both sides. In #1367, keep its lanes and this branch's counts.

## Next actions

1. Session 03: a runner line for `intel-failure-dossier` (offline, under 1 s). `intel-model-validation` and `intel-negative-knowledge` pass on this branch.
2. Session 18: `test/intel-revocation.mjs:344` and `test/intel-sync.mjs:337` replace the first character of a signature with `A`. About one run in 64 it was already `A`, so nothing is tampered and the check fails.
3. Other owners: `localeCompare` still orders output in modules outside this scope (admission, crosswalk, rights, routing, queue, infra, sandbox, submit). Their digests can depend on the machine's locale.
4. After merging, rebuild any stored code index, API surface or repository manifest. The extractor and exclusion policy versions changed, the API surface extractor included, so old ones do not verify.
