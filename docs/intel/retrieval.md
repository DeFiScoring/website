# Hybrid retrieval with file and line provenance (INT-036, #1104)

**Status: provisional.** Session `DFS-20261219-INT-S12`, audited at `main` `681edb54f7464e1d98710e9273fdd44efe4f5d99`.

| | |
|---|---|
| Code | `tools/intel/code/retrieve.mjs` |
| Input | One INT-035 index revision (`docs/intel/code-index.md`) |
| Output | `intel.retrieval.v1` |
| Test | `test/intel-retrieval.mjs` |
| Fixtures | `test/fixtures/intel-retrieval/corpus.json` (synthetic code), `test/fixtures/intel-retrieval/heldout/tasks.json` (held-out tasks) |

Retrieval runs locally over the chunks of **one** published code-index revision. Every hit is a citation:
- `path`, `start_line` and `end_line`;
- `commit` and `blob`;
- the chunk `digest`.

`verifyCitation` re-reads those lines from a snapshot of that commit. No network call is made, and no model is downloaded or run.

## Retrievers and fusion

| Mode | What it scores |
|---|---|
| `lexical` | BM25 (k1 1.2, b 0.75) over tokens of the chunk's path, symbol and text. Identifiers are split at camelCase, `_` and `$`, and the whole identifier is kept as a token too. |
| `semantic` | Cosine similarity of embeddings from an injected embedder |
| `graph` | (a) Chunks that define a symbol whose exact name appears in the query: code definitions only, never document headings, and at most five per file. (b) Chunks of files one import edge away from the top three lexical and top three semantic files. |

The modes are combined by reciprocal rank fusion: score = Σ 1/(60 + rank) over the modes asked for, using each mode's top 50. Ties are broken by corpus order, so a search is deterministic.

**The shipped embedder is not a learned model.** `hashed-ngram` v1 hashes character trigrams of the tokens into 512 dimensions and L2-normalises them. It captures spelling overlap, not meaning: "standard deviation" does not find `stddev`. It is declared `learned: false` and stands in until a model is qualified, which is the job of INT-051 (registry and licence qualification) and INT-054 (benchmarks). Any object with `{ name, version, dim, embed(text) }` can replace it. Acquiring, installing or running a model is out of scope here.

## Filters: revision, rights, revocation

Filters run when the retriever is built, **before** any statistic is computed, and run again on every hit before it is returned.

| Filter | Rule | Default |
|---|---|---|
| Revision | `search(q, { commit })` must name the index's commit, or the search is refused (`revision_mismatch`). A deleted file or symbol is absent from a later revision, by INT-035. | Refused when `commit` is missing |
| Rights | `rights("code:<path>", "rag", at)` must return `permitted: true`, exactly. The adapter has the same shape as INT-023 `evaluate` (#1091, in #1150): rights for another use, such as `indexing`, do not permit `rag`. | **Deny**: without an adapter nothing is retrievable |
| Revocation | `revoked(chunk)` must be false. `revocationList({ paths, blobs, digests })` builds one; INT-029 (#1097) supplies the real list. | Nothing revoked |

A chunk that fails a filter is not in the corpus at all:
- it adds nothing to IDF;
- it is no embedding neighbour;
- it is no graph node.

A query that only a denied file would match therefore finds nothing. Hits are re-checked when they are returned, at the time of the search. A revocation recorded, or a right that ended, after the retriever was built therefore applies to the next search. Pass `at` to `createRetriever` or `search` to check rights at a fixed time instead.

**Held-out isolation.** INT-035 never indexes `heldout/`, `held-out/` or `eval-answers/` directories. The test offers the tasks file to the snapshot at its real path and checks three things:
- the scope drops it;
- its canary string is in no chunk;
- no query appears verbatim in the corpus.

## Refusals and citation failures

| Reason | When |
|---|---|
| `revision_mismatch` | The search names no commit, or another commit |
| `bad_query` | An empty query, or one over 2,000 characters |
| `bad_modes` | No mode, or an unknown one |
| `wrong_commit` | (citation) The snapshot is another commit |
| `missing_file` | (citation) The path is not in the snapshot |
| `blob_mismatch` | (citation) The file's blob differs from the cited blob |
| `line_range` | (citation) The lines are missing, not whole numbers, or outside the file |
| `digest_mismatch` | (citation) The cited lines no longer hash to the digest |
| `text_mismatch` | (citation) The text carried by the hit is not the cited lines |

## Held-out evaluation

`evaluate(retriever, tasks, { snapshot, k, modes })` takes tasks of the form `{ query, expected: [{ path, line }] }`. A hit answers an expected location when it has the same path and its lines contain that line. It reports:

| Metric | Definition |
|---|---|
| `recall_at_k` | Tasks with an expected location in the top k |
| `location_recall_at_k` | Expected locations covered, over all tasks |
| `citation_accuracy` | Returned hits that verify against the snapshot of their commit |
| `citation_precision` | Returned hits that contain an expected location |
| `mrr` | Mean reciprocal rank of the first correct hit (0 when none) |

The 20 tasks were written by hand against the synthetic corpus before the retriever was run on them. Each expected location is a code snippet that occurs exactly once in its file. Two probes, one for a revoked file and one for a denied file, are kept apart from the recall tasks.

### Measured (2026-12-19, Node 22.23.5, the suite's own output)

| Modes | k | Recall | Citation accuracy | Citation precision | MRR |
|---|---|---|---|---|---|
| lexical | 5 | 0.85 | 1 | 0.2361 | 0.725 |
| semantic (hashed n-grams) | 5 | 0.85 | 1 | 0.17 | 0.6342 |
| graph | 5 | 0.4 | 1 | 0.0941 | 0.3375 |
| lexical + semantic | 5 | 0.95 | 1 | 0.19 | 0.6867 |
| lexical + semantic + graph | 1 | 0.65 | 1 | 0.65 | 0.65 |
| lexical + semantic + graph | 3 | 0.75 | 1 | 0.25 | 0.6917 |
| lexical + semantic + graph | 5 | 0.9 | 1 | 0.18 | 0.7242 |

How to read these numbers:
- **Citation accuracy is 1 in every configuration** because citations come from the index and are re-verified. It measures provenance integrity, not relevance. Relevance is citation precision.
- **Graph expansion is a trade-off.** At k = 5 it raises MRR (0.6867 to 0.7242) but lowers recall (0.95 to 0.9): its neighbour chunks displace one lexical or semantic hit. The default stays all three modes because MRR matters for context assembly (INT-052). This is a choice for review, not a finding about other corpora.
- **What the hybrid misses at k = 5:**
  - `t12` ("sample standard deviation"): no token overlap with `stddev`, which only a learned model would bridge.
  - `t02`: the CSV-escaping line is outranked by other `csv.js` and export chunks.
- **These numbers apply to 20 tasks on a 15-file synthetic corpus.** They are regression floors (`hybrid recall@5 ≥ 0.90`, `MRR@5 ≥ 0.70`). They say nothing about retrieval quality on this repository and **qualify nothing**: capability qualification is INT-064's.
- **The retriever was not tuned on the held-out tasks.** The numbers above are its first run. Changing the retriever to raise them would make these tasks training data. A new task set is needed before tuning.

## Commands

```bash
node --import ./test/lib/net-guard.mjs test/intel-retrieval.mjs
```

## Limitations

- **Semantic retrieval is a stand-in** (above).
- **Graph retrieval uses imports and symbol names only.** It uses no call graph, no type information and no test links; INT-034 links could add test-to-source edges later.
- **The `rights` and `revoked` adapters here are synthetic.** To use the INT-023 ledger and INT-029 revocations, pass `(ref, use, at) => evaluate(ledger, xw, ref, use, at)` and a check over the revocation list. Without `revoked`, nothing counts as revoked.
- **The retriever holds the admitted corpus in memory.** It suits one repository's scope, not many.
- **Retrieved text is repository content, not admitted knowledge.** Using it as knowledge goes through INT-025 admission and INT-027 signed releases.
