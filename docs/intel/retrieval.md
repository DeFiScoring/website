# Hybrid retrieval with file and line provenance (INT-036, #1104)

**Status: provisional.** Not independently reviewed.

| | |
|---|---|
| Code | `tools/intel/code/retrieve.mjs` (ranking, filters, citations), `released.mjs` (signed, admitted knowledge), `cli.mjs search` |
| Input | One INT-035 index revision (`docs/intel/code-index.md`), and for admitted knowledge the INT-028 sync client (`docs/intel/sync.md`) |
| Output | `intel.retrieval.v1` |
| Test | `test/intel-retrieval.mjs` |
| Fixtures | `test/fixtures/intel-retrieval/corpus.json` (synthetic code), `test/fixtures/intel-retrieval/heldout/tasks.json` (held-out tasks) |

Retrieval runs locally at **one** commit. There are two corpora:

| Corpus | What is searched | Trust |
|---|---|---|
| Source | The chunks of the code index | Repository content. Not admitted knowledge |
| Released | The passages of admitted records in a signed release | Admitted (INT-025), signed (INT-027), checked by the client (INT-028) |

Every hit is a citation:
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
| Rights | `rights("code:<path>", "rag", at)` must return `permitted: true`, exactly. `rightsFromLedger(ledger, crosswalk, { repository })` asks the INT-023 ledger, which also requires `storage` and `indexing`. A file is the crosswalk resource with system `git` and uri `repo://<owner>/<name>/<path>`. A file the crosswalk does not know has no right. | **Deny**: without an adapter nothing is retrievable |
| Revocation | `revoked(chunk)` must be false. For released records it comes from the signed INT-029 notice. For source, a withdrawn right is a revocation in the ledger; `revocationList({ paths, blobs, digests })` adds a list by hand. | Source without a list: nothing revoked, and the result says `revocation_checked: false` |

A chunk that fails a filter is not in the corpus at all:
- it adds nothing to IDF;
- it is no embedding neighbour;
- it is no graph node.

A query that only a denied file would match therefore finds nothing. Hits are re-checked when they are returned, at the time of the search. A revocation recorded, or a right that ended, after the retriever was built therefore applies to the next search. Pass `at` to `createRetriever` or `search` to check rights at a fixed time instead.

**Held-out isolation.** INT-035 never indexes `heldout/`, `held-out/` or `eval-answers/` directories. The test offers the tasks file to the snapshot at its real path and checks three things:
- the scope drops it;
- its canary string is in no chunk;
- no query appears verbatim in the corpus.

## Signed, admitted knowledge

`searchReleased(query, { client, index, snapshot, rights, commit, k, release })` searches the records of a release generation. `client` is the INT-028 sync client, made with INT-029 `revocationHooks`. Nothing is decided here. For every search it asks the client again, which checks the signature, the expiry, every object digest and the applied notice.

1. A revoked record, and every record that depends on one, is removed.
2. A record must name a passage in its signed data: `text`, `path`, `commit`, `line_start` and `line_end`. Without one there is nothing to cite.
3. The passage must be at those lines in the commit that is asked about. An edited, moved or deleted passage drops out; nothing is re-located by guessing. Line endings may differ.
4. Rights are asked for the record id.

A hit has the same citation as a source hit, at the commit that was asked about, plus `record_id`, `title`, `object_digest` and `admission`. The hits go into `assembleContext()` ([context.md](./context.md)) as they are. The result also gives `release` and, in `excluded`, the number of records left out: `no_passage`, `revision`, `revoked`, `rights`, `heldout`.

A refusal is `{ ok: false, reason }`. The reason is the client's (`stale`, `manifest-expired`, `local-tampered`, `revoked`, `no-generation` and so on) or `release_not_held`. `sync.md` and `revocation.md` list them.

## Historical retrieval

The same query, at the same commit, gives the same bytes later. Each result has a `basis` with everything else the answer depends on: the index digest, the exclusion policy, the scope, the extractor, the embedder and the retriever version. When two answers differ, the basis or the exclusions say why.

- **Source.** An older commit is loaded from the store, or built from git again.
- **Released.** Pass `release: { generation, manifest_sha256 }` from the earlier result. The client keeps three generations by default. A release it no longer holds is refused (`release_not_held`), and so is an expired one. The active release is never used in its place.
- **Revocation is not historical.** Rights and revocations are checked as they are now. An item revoked since then is gone from the old answer too, and the scores of other hits can change with it.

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
node tools/intel/code/cli.mjs search --store /tmp/code-index --rights rights.json --repository owner/name \
  --commit <40-hex commit> --include tools/ "where is the notice verified"
node tools/intel/code/cli.mjs search --store /tmp/code-index --rights rights.json --repository owner/name \
  --release <client directory> --keyring keyring.json --channel <name> --generation 3 "retry limit"
```

`rights.json` is `{ "crosswalk": [events], "rights": [events] }`: the two logs that `createKnowledge().load()` returns (`xw.log` and `ledger.log`). The command does not check who exported them. Without a file it refuses with `rights_required`; other refusals are `bad_rights_file`, `bad_repository` and `no_release_directory`. Every citation is checked against git before it is printed (`citation_failed` otherwise). `--release` reads the client directory and never the network.

## Limitations

- **Semantic retrieval is a stand-in** (above).
- **Graph retrieval uses imports and symbol names only.** It uses no call graph, no type information and no test links; INT-034 links could add test-to-source edges later.
- **No rights are recorded for this repository's files yet.** Until a rights steward records them, a search of the source finds nothing. Whether one record may cover a whole repository is the owner's decision; now each file needs its own.
- **No release exists yet.** The released path is tested with the real admission, release, sync and revocation modules, throw-away keys and synthetic records.
- **A withdrawn `indexing` or `storage` right stops retrieval, not storage.** The text stays in stored index objects until those revisions are dropped and collected (`drop`, `gc`).
- **The retriever holds the admitted corpus in memory.** It suits one repository's scope, not many.
- **Retrieved text is repository content, not admitted knowledge.** Using it as knowledge goes through INT-025 admission and INT-027 signed releases.
