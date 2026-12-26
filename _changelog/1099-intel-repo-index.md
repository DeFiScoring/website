## Unreleased — Commit-pinned repository index for the internal intelligence system (#1099)

- `tools/intel/code/repo-index.mjs` indexes the tracked files of one exact
  commit from git objects, applies `tools/intel/contracts/repo-index-policy.v1.json`
  and writes a reproducible manifest (`intel.repo-index.v1`). It plugs into
  the existing code index (#1103) through its snapshot interface.
- Secret, held-out, generated, vendored, binary and oversize files are
  excluded, and so is any file whose text matches a credential format.
  Excluded content never reaches the manifest or the code index.
- Internal, offline and provisional: no production resource, no deployment,
  no change to the site. `test/intel-repo-index.mjs`: 55 checks.
- Docs: `docs/intel/repo-index.md`.
- Local `refs/replace` entries can no longer substitute another commit's
  content for a pinned one: every git read switches object replacement off.
- Held-out evaluation paths are excluded in any letter case (policy version 3: manifests must be rebuilt).
- More files that hold credentials are left out of the index, in any letter case and also inside longer names. A byte-order mark no longer changes what a file is read as (policy version 4: manifests must be rebuilt).
- The script that writes the explanation answer key, and any exact copy of a held-out file, are left out of the index (policy version 5: manifests must be rebuilt).
- Files that are often identical, such as `package.json` or a licence, are not excluded as copies.
