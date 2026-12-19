## Unreleased — Internal intelligence: usage rights with default deny and revocation plans (#1091)

- `tools/intel/lib/rights.js` tracks storage, indexing, RAG, training, commercial and redistribution rights separately for each crosswalk item. A use with no record is denied. No use implies another. Rag needs indexing, and every use needs storage.
- Rights follow crosswalk identity. An alias cannot escape a denial, a copy at another uri inherits nothing, and a merged group takes its strictest record. A derived item never exceeds its parents.
- `revoke()` denies a use from its time on, and returns the canonical ids, aliases and derived items to purge or re-check, with an action for each use. Any authorized steward can re-enable a revoked use, but only with a grant that starts after the revocation and cites a licence not revoked for it. `docs/intel/rights.md` covers the model. `test/intel-rights.mjs` (94 checks) is listed as deferred.
