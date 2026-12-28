# Repository comprehension specialist (INT-055)

`comprehendRepository()` returns cited observations about one repository at
one exact commit. It uses approved retrieval hits and the INT-052 context
assembler. INT-054 scores the synthetic held-out checks.

```js
const result = comprehendRepository({
  question: {
    repository: 'owner/repo',
    commit: '0123456789abcdef0123456789abcdef01234567',
    kind: 'change-impact',
    subject: 'src/format.js',
  },
  generation,
  hits,
  budget_tokens: 512,
  rights: (record, use) => evaluate(ledger, crosswalk, record.record_id, use, now).permitted,
  heldout,
});
```

An answered result contains `findings` with `relation`, `target_path` and
`citation_id`. The corresponding `citations` identify the repository, full
commit, source path, line range, record ID, excerpt digest and trust label.
The result contains structured observations and citation metadata. Callers
can retrieve the underlying excerpt through its cited record.

| Question | Subject | Supported observations |
|---|---|---|
| `architecture` | Component ID | Entry points, component files and dependency paths |
| `symbol` | Symbol ID, qualified by the caller when needed | Defining file |
| `change-impact` | Changed repository-relative path | Direct dependents that cite the importing file |

## Evidence and provenance

A generation record carries a `repository_fact` with `kind`, `subject`,
`relation` and `target_path`. Its `provenance` supplies the repository, commit,
source path and line range. The release producer extracts the relationship
and binds it and its source provenance into the verified release. The
specialist relies on that verification and on the producer for symbol
resolution and extraction. The specialist also checks that the excerpt itself
shows the fact: the symbol's name appears in it, or it imports the subject. A
record's digest covers its text and not its `repository_fact`, so a mislabelled
fact must not borrow a valid citation. INT-052 checks the excerpt digest, admission,
revocation, retrieval rights and held-out exclusions.

A fact for a different repository or commit is ineligible. A symbol or impact
fact must cite its target file. Only complete source ranges are used. If a
range was truncated to fit the budget, it cannot support a finding.

Two files can hold the same import line. INT-052 puts that text in the context
once, and each file still gets its own finding and citation.

An answer reports what it left out in `omitted`: `over_budget` counts matching
records that did not fit, and `withheld` counts those excluded by admission,
revocation, rights, held-out or safety rules. Neither names a record. A nonzero
count means the answer is partial.

Invalid questions and generations abstain with a reason. A valid question with
no remaining citation returns `no_citable_evidence`. This applies when the
matching records are missing, filtered or too large. Results describe the
observed evidence and do not establish that other dependencies or definitions
are absent.

## Producing facts from a pinned commit

`repositoryFacts(snapshot, { repository, components })` in
`tools/intel/code/repository-facts.mjs` turns the INT-032 code graph of an
INT-031 pinned snapshot into these records: symbol definitions, direct
dependents, and the files a component imports from outside its folder. Each
record quotes the source lines at the snapshot's commit. Held-out paths give no
record. Every record is a `candidate`. The producer admits nothing; INT-025
admission and an INT-027 release still decide what may be read.

A released record holds only flat values, so the fact travels in its `data`:

- `factRecordData(record)` gives that `data`: text, repository, commit, path, lines, and `fact_kind`, `fact_subject`, `fact_relation`, `fact_target_path`. Excerpts over 4000 characters are refused by the release.
- `releasedFacts(client, hits)` gives the verified generation of an INT-028 sync client with the facts of the hit records back in place. A fact is attached only when it comes from the same signed object. Ask again for each question.

The suite takes facts through real admission, a signed release, the sync client
and a revocation. **No reviewer role covers a knowledge kind for repository
facts** (`tools/intel/contracts/reviewer-authz.v1.json`), so the test uses
another kind. Until the owner adds one, nobody can admit these facts.

## Verification and limits

```bash
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/intel-repository-comprehension.mjs
```

The suite uses separately stored synthetic tasks and answers. It scores
architecture, symbol and impact citations and the expected abstention on
missing evidence through INT-054. These runs are harness checks using mock
inference and are ineligible as model capability evidence.

The suite also asks about every module under `tools/intel/` at the checkout's
own commit and compares the direct dependents with a separate scan that uses
`git` and a regular expression, not the graph. At `e8d43b92` all 129 modules
matched: 65 with dependents were answered, 64 without had to abstain, and all
133 citations were reproduced from `git`. The check was written alongside the
producer, on one repository, with every record admitted by the test. It shows
that the pipeline is correct on these questions. It is not a held-out or
independent evaluation and qualifies nothing.

Production integration needs admitted releases of these facts and a reviewer
role for them. The producer reads JavaScript only and does not see computed
imports. The specialist does not fetch or parse repositories and
does not infer transitive, dynamic or behavioral impact. The context budget
uses INT-052's default estimate.
