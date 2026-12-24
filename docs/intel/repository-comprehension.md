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
resolution and extraction. INT-052 checks the excerpt digest, admission,
revocation, retrieval rights and held-out exclusions.

A fact for a different repository or commit is ineligible. A symbol or impact
fact must cite its target file. Only complete source ranges are used. If a
range was truncated to fit the budget, it cannot support a finding.

Invalid questions and generations abstain with a reason. A valid question with
no remaining citation returns `no_citable_evidence`. This applies when the
matching records are missing, filtered or too large. Results describe the
observed evidence and do not establish that other dependencies or definitions
are absent.

## Verification and limits

```bash
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/intel-repository-comprehension.mjs
```

The suite uses separately stored synthetic tasks and answers. It scores
architecture, symbol and impact citations and the expected abstention on
missing evidence through INT-054. These runs are harness checks using mock
inference and are ineligible as model capability evidence.

Production integration needs a verified repository-fact producer and the
retrieval adapter. The specialist does not fetch or parse repositories and
does not infer transitive, dynamic or behavioral impact. The context budget
uses INT-052's default estimate.
