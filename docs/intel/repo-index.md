# Commit-pinned repository indexing (INT-031, #1099)

**Status: provisional.** Session `DFS-20261219-INT-S11`. First audited at `main` `681edb54`; built and run at `main` `f547980433cfc4ecee29c80362bb74a8876bce40`.

| | |
|---|---|
| Code | `tools/intel/code/repo-index.mjs` |
| Policy (contract) | `tools/intel/contracts/repo-index-policy.v1.json` (`intel.repo-index-policy.v1`) |
| Output | `intel.repo-index.v1` manifest, and a snapshot for the code index |
| Test | `test/intel-repo-index.mjs` |
| Consumers | INT-035 code index (#1103) through its snapshot interface; INT-032 (#1100) and INT-033 (#1101) |

The indexer lists every tracked entry of **one commit** from git's object database (`git ls-tree`, `git cat-file --batch`), applies a versioned exclusion policy, and records the result. It never reads the working tree, the staging area or untracked files, never applies git filters, and never runs anything from the commit. It uploads nothing and provisions nothing.

## What it provides

```js
import { pinnedSnapshot, verifyManifest } from "tools/intel/code/repo-index.mjs";
import { build } from "tools/intel/code/index.mjs";

const snap = pinnedSnapshot(repo, "origin/main", { include: ["worker/", "tools/intel/"] });
const index = build(snap);        // the INT-035 code index, unchanged
const manifest = snap.manifest(); // intel.repo-index.v1, always the whole commit
verifyManifest(repo, manifest);   // { ok, problems }
```

`pinnedSnapshot` implements the interface that `tools/intel/code/index.mjs` consumes (`commit`, `paths()`, `blob(path)`, `read(path)`). It also offers `tree`, `excluded()` and `manifest()`. `read()` of an excluded path returns `undefined`; the content is never handed out. The existing `gitSnapshot` stays available for fixtures and scopes that do not need the policy or a manifest.

### Commit pinning

A revision is resolved once with `git rev-parse --verify --end-of-options <rev>^{commit}` (INT-035's `resolveCommit`). Option-looking revisions, tree ids, unknown ids and non-strings are refused. The manifest records only the full 40-hex commit and its tree, never the name that was asked for, so `HEAD`, a short id and the full id give the same bytes.

### Command line

```bash
node tools/intel/code/repo-index.mjs --rev origin/main --out ../intel-out/repo-index.json
```

```bash
node tools/intel/code/repo-index.mjs --verify ../intel-out/repo-index.json
```

`--out` must be outside the repository, so an index never becomes part of what it indexes. Exit codes: 0 ok; 1 refused or not verified; 2 usage.

## Manifest fields

| Field | Meaning |
|---|---|
| `schema`, `status`, `admission` | `intel.repo-index.v1`; `provisional`; `candidate` (see Governance) |
| `commit`, `tree` | The pinned commit and its tree id |
| `indexer`, `policy` | Indexer name and version; policy id, version and SHA-256 of the policy document |
| `files[]` | `path`, `mode`, `blob` (git's blob id), `sha256` of the exact bytes, `bytes` |
| `excluded[]` | `path` and the `rule` that excluded it. Never content. A path outside the safe set is recorded as a JSON string |
| `counts` | Totals, and exclusions per rule |
| `index_sha256` | SHA-256 of the canonical manifest without this field |

There is no timestamp, so indexing the same commit under the same policy gives identical bytes.

## Exclusions

The first matching rule names the exclusion.

| Rule | Excludes |
|---|---|
| `unsafe-path` | Absolute paths, empty, `.` or `..` segments, characters outside the safe set (a newline, for example) |
| `symlink`, `submodule`, `not-regular` | Anything that is not a regular tracked file |
| `secret-file` | In any letter case: `.env*`, `*.env`, `env.production` and the like, `.dev.vars*`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.vault-token`, files in `.aws/`, `.ssh/`, `.kube/` and `.gnupg/`, `.docker/config.json`, keys and certificates, SSH keys, Terraform state and variables, `*credentials*`, `*secret*` and `*service-account*` data files, and backups of these |
| `restricted-heldout` | Held-out evaluation material. The patterns equal `HELDOUT_PATHS` (INT-062, #1130), and a test keeps them equal. They include the script that writes the explanation answer key. A file that is an exact copy of a held-out file in the same commit is excluded with it, except for `package.json`, licence and git settings files, which are often identical |
| `vcs-or-dependency` | `node_modules/`, `.git/` |
| `generated` | Build output, lockfiles, minified files, source maps, generated CSS and generated fixtures |
| `vendored` | Third-party bundles and fonts, whose rights are not qualified for intelligence use (INT-023, #1091) |
| `oversize` | Files over `max_bytes` (512 KiB), by size, before reading |
| `binary`, `not-utf8` | Files with a NUL byte; files that are not valid UTF-8 |
| `content:<detector>` | Files whose text matches a definite credential detector of `intel-redaction/1` (INT-015, #1083) |

The `content:` screen excludes the **whole file**, so credential-shaped text never enters an index, a chunk or an embedding. It also catches files that only describe a credential format. At `f5479804` that includes `worker/lib/webhook.js`, whose comment spells out the URL-with-credentials form it rejects. A false positive like this can be admitted by a **waiver** in the policy: path, detector, the exact blob id, a reason and the reviewer. The waiver stops applying as soon as the file changes. Waivers are for a reviewer who did not write the file (INT-026); none are set.

## Provenance and failure modes

| Failure | Behaviour |
|---|---|
| Unknown, option-like, non-commit or non-string revision | Refused; nothing is written |
| Blob list and `cat-file` output disagree | `cat_file_mismatch`; no manifest |
| Unknown policy schema, detector or size limit; waiver without a reviewer | Refused before any entry is read |
| Manifest edited (even with its digest re-computed), moved to another commit, or made under another policy | `verifyManifest` re-indexes the commit and reports `index_sha256`, `index-mismatch`, `file:<path>`, `excluded-differs` or `policy-mismatch` |
| Commit missing from the clone (shallow clone) | `commit-unavailable`; never a pass |

## Governance

- Output is a **candidate**. Nothing here admits knowledge, signs a release or writes to D1 or R2. Admission (#1093, #1094), releases (INT-027, #1095) and revocation (#1097) apply to anything derived from it.
- The D1 metadata schema (INT-019, #1087) has no table for repository indexes. A mapping (`commit`, `policy.sha256`, `index_sha256` per release) is proposed to its owner, not created here.
- Runs locally on an engineer's machine or in a sandbox. No production resource, secret or customer data is involved.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-repo-index.mjs
```

Synthetic repositories cover: one planted file per exclusion rule; a symlink out of the tree, a submodule, a newline path and a configured git filter that must not run; dirty, staged and untracked changes that must not affect the result; two revisions whose difference equals `git diff` over indexed paths; tampering with and without a recomputed digest; policy and waiver refusals; INT-035 builds and incremental updates over pinned snapshots; the CLI's exit codes. A read-only run indexes and verifies this repository's HEAD.

The suite is in the `deferred` lane of `test/manifest.json` until its runner line is added (requested on #200).

## Limitations

- The content screen uses definite credential formats only. Assignments such as `token = …` are not used: they match ordinary code in 302 files of this repository. INT-015's record classification still applies to anything derived later.
- Generated and vendored paths are listed by hand in the policy. A new generated tree is indexed until a rule is added.
- `git` must be installed, and the commit must be present locally (full history for older commits).
- Not independently reviewed yet.
