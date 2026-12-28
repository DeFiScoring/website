## Unreleased — Internal intelligence: usage rights with default deny and revocation plans (#1091)

- `tools/intel/lib/rights.js` tracks storage, indexing, RAG, training, commercial and redistribution rights separately for each crosswalk item. A use with no record is denied. No use implies another. Rag needs indexing, and every use needs storage.
- Rights follow crosswalk identity. An alias cannot escape a denial, a copy at another uri inherits nothing, and a merged group takes its strictest record. A derived item never exceeds its parents.
- `revoke()` denies a use from its time on, and returns the canonical ids, aliases and derived items to purge or re-check, with an action for each use. Any authorized steward can re-enable a revoked use, but only with a grant that starts after the revocation and cites a licence not revoked for it. `docs/intel/rights.md` covers the model. `test/intel-rights.mjs` (120 checks) is listed as deferred.
- A right recorded on a merged group covers only the members it was recorded for, so a merge can tighten rights but never extend them (`member_not_covered`). A revocation is lifted only by a grant recorded and effective after it.
- A denial of a merged group keeps applying to the side that was not re-granted after a split, also when the two are merged again. Before, the second merge revived the older grant.
- A rights steward can record that an item was derived from others (`record_derivation`), so that it never gets more rights than they have.
