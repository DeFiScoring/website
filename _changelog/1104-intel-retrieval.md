## Unreleased — Hybrid retrieval with file and line provenance (#1104)

- `tools/intel/code/retrieve.mjs` searches one INT-035 index revision with BM25, a local embedder and import-graph expansion, fused by reciprocal rank. Every hit cites its path, lines, commit, blob and chunk digest, and `verifyCitation` re-reads the lines.
- Searches name their commit. Rights for `rag` are default deny. Revoked or denied chunks are removed before scoring and re-checked on every hit.
- Held-out tasks live where the index never reads. On 20 synthetic tasks the hybrid reaches recall@5 0.9, MRR 0.7242 and citation accuracy 1. The shipped embedder is hashed n-grams, not a learned model. Status: provisional; nothing qualified.
- Rights are checked at the time of each search, so a right that has ended stops being served. A citation without whole line numbers no longer verifies.
- A citation whose text is not the cited lines is refused (`text_mismatch`).
- A heading that repeats a symbol name no longer counts as its definition, and one file can no longer fill the results with copies of a name.
