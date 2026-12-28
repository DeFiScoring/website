# Master Register export import and reconciliation (INT-021, #1089)

Status: **provisional**. Interface `intel.register-export`. This is part of the
internal engineering intelligence system only.

| | |
|---|---|
| Importer | `tools/intel/lib/register.mjs` |
| Contract | `tools/intel/contracts/master-register.v2.json` (expected sheets, columns, types, deviation severities, row policy) |
| Storage | migration `tools/intel/infra/migrations/0003_intel_register.sql` (`ei_register_*`); raw bytes via `cas.mjs` (#1088) in the evidence bucket |
| Tests | `test/intel-master-register.mjs`; fixtures in `test/fixtures/intel-register/{v1,v2,deviant}` |

## What is and is not known about the register

The Local AI Intelligence Master Register is a Google Sheet outside this
repository. No Google credentials may be used here, so this repository never
reads it. On 2026-12-22 the owner's browser session read the sheet names, the
header rows and the row counts. No cell values were read. Contract version 2
uses those headers; version 1 had assumed columns and matched no real sheet.

| Sheet | Id column | Data rows on 2026-12-22 |
|---|---|---|
| Evidence Log | `Entry ID` | 1179 |
| Test Inventory | `Test ID` | 0 |
| Regression Library | `Fixture ID` | 0 |
| Verification Oracles | `Oracle ID` | 0 |
| Research Gaps | `Gap ID` | 12 |
| Agent Evaluations | `Evaluation ID` | 10 |

Two sheets from version 1 are left out (`sheets_not_imported` in the contract):

- **Coverage Intelligence** exists, but it has no id column, so its rows can't be reconciled by id. It had no data rows.
- **Domain Intelligence** doesn't exist in the register.

The register has 95 sheets. The others are outside this contract.

**Column types and required columns are still assumed**, because no values were
read. A wrong type is a warning, and the row is still imported. A missing
required column blocks its sheet.

The importer reports every difference between an export and the contract as a
schema deviation. To see them without writing anything, run:

```bash
node tools/intel/lib/register.mjs check <export-dir>
```

## Getting an export (no credentials in this system)

**Method `offline-export`** (the only one implemented):

1. **The owner exports each sheet** with File, then Download, then CSV.
2. **The owner writes a `manifest.json` beside the CSVs:**

   ```json
   {
     "schema": "intel.register-export-manifest", "version": 1,
     "register_id": "local-ai-intelligence-master-register",
     "method": "offline-export",
     "exported_at": "2026-12-19T09:00:00Z",
     "exported_by": "owner",
     "contract_version": 2,
     "sheets": [ { "name": "Evidence Log", "file": "evidence-log.csv", "sha256": "<hex>", "rows": 3, "bytes": 412 } ]
   }
   ```

   - `rows` counts the data rows that aren't blank.
   - `sha256` is `sha256sum` of the exact file.
3. **The importer verifies the bundle before reading any row.** It refuses:
   - a file whose bytes don't match its digest;
   - a missing file, or a file the manifest doesn't list;
   - file names with directories or `..`;
   - non-UTF-8 content;
   - oversize files;
   - unknown fields;
   - and any credential-like field anywhere in the manifest (`token`, `secret`, `password`, `credential`, `private_key`, `api_key`, `client_id`, `auth`).

**Method `restricted-identity`** is **not implemented**. The importer only
accepts it as a label in the manifest. If the owner ever approves a live fetch,
these are the rules:

- **Identity:** a dedicated read-only identity limited to this one spreadsheet (`spreadsheets.readonly`, or `drive.file` on a single file).
- **Where it runs:** it runs in the collector, not in the intelligence Worker. Its key stays in the collector's secret store.
- **What is never allowed:** a user's Drive credential, or domain-wide delegation.
- **Output:** the same manifest and CSV bundle, so the import path doesn't change.
- **Tests:** a test checks that `register.mjs` contains no network, Google API or environment-variable code.

## Import

`importSnapshot({ db, cas, bundle, contract })` runs these steps:

1. **Same export already imported?** The `manifest_digest` is already recorded, so the result is `already-imported`. Nothing is written to R2 or D1.
2. **Plan** with `planImport`, a pure function:
   - parse each CSV (RFC 4180: quotes, escaped quotes, embedded newlines, CRLF, BOM);
   - scan for secrets;
   - check the header against the contract;
   - check each row.
3. **Refuse** if any cell looks like a secret: a private key, or a GitHub, AWS, Slack, Google, Stripe or service-account token.
   - Nothing is stored at all, not even the raw file.
   - The report names the pattern and location, never the value. It holds nothing else from the sheets, so a secret in a header or an id is not repeated either.
   - A sheet that does not parse is scanned as raw text.
   - A secret anywhere in the manifest is refused earlier, by `loadExport` (`manifest-credential`).
4. **Raw snapshot:** the manifest and every CSV, byte-identical, go into the evidence bucket through `storeArtifact`. That writes the R2 object first, then the `ei_artifacts` row. Unchanged files deduplicate.
5. **One atomic D1 batch** writes:
   - the snapshot;
   - one row per sheet (digest, declared, parsed and accepted counts, header);
   - a new `ei_register_rows` version for each changed or new row only;
   - membership of every accepted row in this snapshot;
   - every deviation.

   If the batch fails, D1 keeps nothing, and the raw files are already recorded. A concurrent import of the same export loses on `UNIQUE(manifest_digest)` and returns `already-imported`.

Rows are never updated. A changed row gets version n+1, and a D1 trigger
refuses a "new" version identical to the latest. Each row's `content_digest`
is SHA-256 of its canonical JSON, with keys sorted, so a column reorder alone is
not a change.

### Row policy

| Situation | Effect |
|---|---|
| Blank id, or an id over 200 characters | The row is rejected and counted. |
| Duplicate id | Every row with that id is rejected and counted. A row that is refused for another fault still counts as sharing the id. |
| Id with spaces around it | The row is rejected (`id-whitespace`) and its id is listed. An id is never trimmed or repaired; correct it in the register. |
| Ragged row (wrong number of cells) | The row is rejected. |
| Type mismatch, required value blank | The row is imported as exported, and the deviation is recorded. |
| Formula-like cell (`=`, `@`, `+`/`-` not a number, tab) | Imported as text, never evaluated, deviation recorded. |
| Required column missing, duplicate column, unparseable CSV | **The sheet is blocked.** No rows come from it, and its previous rows are *not* treated as removed. |
| Sheet not in the contract | The raw file is kept, no rows are imported, and a deviation is recorded. |
| Contract sheet missing from the export | Its previous rows are kept, not removed. |
| Export older than one already imported | Imported, with an `export-older-than-previous` warning. Differences show up as new versions. |
| Secret-like value | The whole snapshot is refused, and nothing is written. |

### Deviation codes

The severities are in the contract.

- **`blocking`:**
  - `missing-required-column`
  - `duplicate-column`
  - `csv-malformed`
  - `secret-like-value`
- **`warning`:**
  - `missing-sheet`, `unknown-sheet`
  - `missing-column`, `renamed-column` (a case or punctuation difference, matched by normalized name)
  - `type-mismatch`, `required-blank`
  - `blank-id`, `duplicate-id`, `id-whitespace`, `ragged-row`
  - `formula-cell`
  - `row-count-mismatch`
  - `export-older-than-previous`
- **`info`:**
  - `extra-column`
  - `reordered-columns`
  - `empty-sheet`

## Reconciliation report

Each import returns `{ schema: "intel.register-reconciliation", version: 1,
status, snapshot_id, manifest_digest, totals, counts_reconcile, sheets[],
deviations[] }`.

Each sheet entry reports:
- its status;
- `rows_declared` (from the manifest), `rows_parsed`, `rows_accepted`, `rows_rejected` and `blank_rows`;
- the accepted `ids`;
- `rejected_ids`: ids that are in the export but were not imported (a duplicate id or a ragged row);
- `added`, `changed` and `removed` ids, and the `unchanged` count. An id in `rejected_ids` is never listed as removed. Once it is accepted again, it is reported as `added`, with its version history intact.

These are measured against the last snapshot in which **that sheet** was imported.

`counts_reconcile` is true when both of these hold:
- the manifest's row count equals the parsed count;
- the parsed count equals accepted plus rejected.

## Identities and duplicates

`linkRegister(store, { plan, manifest, contract })` in `tools/intel/lib/register-crosswalk.mjs` gives every imported row an identity in the INT-022 crosswalk. It writes to the crosswalk store only.

- **Stable.** A row keeps its canonical id across exports. A changed row is a new revision, also when it returns to earlier text, and an unchanged row adds nothing. A row that disappears keeps its identity and history.
- **Duplicates.** The importer rejects rows that share an id. Rows with the same content under different ids are both imported, and `duplicates` lists each pair by sheet and row id for a reviewer. Only a reviewer's decision merges them, and a wrong merge can be split (#1166).
- **Not linked.** `not_linked` lists every blocked sheet and rejected row id with a reason. A row with a blank id cannot be named; the reconciliation report counts it.
- **Rights.** The `Rights / restrictions` column is text and grants nothing. A row has no usage right until a rights steward records one.

The crosswalk's event log is a stream of `ei_event_log` in the intelligence database. `createKnowledge({ db }).linkRegister({ plan, manifest, contract })` links an export and saves the whole register in one transaction. `tools/intel/local/register.mjs` runs both on a local workspace ([local.md](local.md)):

```bash
node tools/intel/local/register.mjs init --workspace <dir>
```

```bash
node tools/intel/local/register.mjs import --workspace <dir> --export <export-dir>
```

```bash
node tools/intel/local/register.mjs link --workspace <dir> --heads <another-dir>
```

`link` never reads an export directory. It reads each stored snapshot back from the evidence bucket, checks the digests, plans the rows again and compares them with the database. A snapshot that differs in anything is refused, and then nothing is linked.

No command or schedule runs either of them on a hosted database.

### Contract for a hosted import

| | |
|---|---|
| Where | The processor's side (`intel-engine`), which alone writes `INTEL_DB` and `INTEL_EVIDENCE` ([identities.md](identities.md)). The Worker has no route for it today |
| Input | The same manifest and CSV files, handed over by the owner. No Google credential |
| Steps | `loadExport`, `importSnapshot`, then the comparison in `storedSnapshot` and `createKnowledge({ recorded }).linkRegister`, then the new heads are recorded ([log-heads.md](log-heads.md)) |
| Repeating | Safe at any step: a known manifest digest is `already-imported`, and an unchanged row adds no event |
| Refusals | A secret-like value, a digest that differs, another contract version, a log that does not hold the recorded heads |
| Needs the owner | A first export of the real register, and an id column for Coverage Intelligence |

## Tests

```bash
node test/intel-master-register.mjs
```

`test/intel-local-register.mjs` covers the local commands.

What the suite covers:

- **The CSV parser:**
  - valid input, malformed input;
  - formula and secret detection.
- **Bundle refusals:**
  - digest, missing, unlisted and traversal cases;
  - credential fields, version, method and encoding.
- **The v1 import** reconciles counts and ids against an independent read of the fixture files.
- **Idempotency:** re-importing writes nothing to R2 or D1.
- **v2:**
  - one row added (EL-004), one changed (EL-002's claim, which has quotes and a newline) and one removed (EL-003);
  - only two new versions;
  - only two R2 writes.
- **An older export imported later:**
  - flagged;
  - reverting a row creates a new version.
- **The deviant fixture:**
  - every recoverable code is reported;
  - deviations are stored one for one;
  - blocked and missing sheets are not counted as removals.
- **A secret cell:**
  - refused, with zero writes;
  - the value is not echoed.
- **Failures and races:**
  - a failing batch writes nothing, and a retry succeeds;
  - concurrent imports of the same export write once.
- **D1 guards and plans:**
  - the version trigger, the update and delete guards, and foreign keys;
  - the 0002 → 0003 upgrade keeps prior rows;
  - index use on hot lookups.
- **The live register's shape:**
  - header-only sheets, the unkeyed Coverage Intelligence sheet;
  - the contract's columns equal the live header rows.
- **Static checks:**
  - no network, Google or environment code;
  - the CLI;
  - contract consistency.

## Limitations and owner actions

- **Owner:** run `check` on a first approved export. It confirms the assumed types and required columns against real values.
- **Owner decision, Coverage Intelligence:** add an id column to the sheet, or approve a key built from `Run reference` + `Commit` + `File`. Until then an export that includes it keeps the raw file and imports no rows.
- **Not covered:** the other register sheets, including Knowledge Records and the resource sheets. Adding one means adding its header row to the contract.
- **If columns change meaning later:** bump `version` and replace the fixtures' columns.
- **Size limits:** 8 MiB per file and 20,000 rows per sheet. Each import is one D1 batch; a very large register may need chunking, which is not implemented.
- **Not exercised:** a real D1, R2 or Google Sheet; only the D1 shim and the R2 double were used. Nothing is provisioned (#1070).
