# R15/R16 sections in the shared Pro report export (#783, #784)

This document covers how a frozen treasury schedule (R15) or performance attribution (R16) section reaches the shared personal report outputs:
- print-to-PDF;
- CSV;
- JSON.

The outputs are generated in the browser. Nothing is uploaded, and there is no second report generator.

| Piece | File |
|---|---|
| Frozen section (`pro-report-section/1`) | `worker/lib/risk/pro-report-sections.js`, contract [`risk-pro-report-sections.md`](risk-pro-report-sections.md) |
| Section → report attachment | `assets/js/pro/risk-sections.js` |
| Revision (attachment kinds `treasury_schedule`, `performance_attribution`) | `assets/js/pro/revision.js`, contract [`report-revision.md`](report-revision.md) |
| Preview, print, CSV, JSON | `assets/js/pro/composer.js`, `assets/js/pro/export.js` |
| Tests | `test/pro-risk-exports.mjs` (node), `test/pro-risk-print.cjs` (Chromium) |
| Sample reports and export fixtures | `test/fixtures/pro-reports/risk-sections/`, written by `scripts/build-pro-risk-samples.mjs` |

## Flow

```
allocate() / returns()                         worker/lib/risk (deterministic)
  → treasurySection() / performanceSection()   frozen, hashed: section_hash
  → treasuryAttachment() / performanceAttachment()   one row per material value, copied verbatim
  → buildRevision({ ..., attachments })        the revision digest covers every row
  → previewModel()                             the one model that preview, print, CSV and JSON render
  → toPrintHTML() / toCSV() / toJSON()
  → reconcileSectionExports()                  JSON, CSV and print are checked row by row against the attachment
```

All kinds render in the **Exposure** section, after the book's own tables. If a layout leaves out Exposure, the figures are not printed, and every output lists Exposure under `omitted_sections`.

## Attachment produced from a section

`treasuryAttachment(section, { book_id, report_currency })` and `performanceAttachment(section, { book_id, report_currency, as_of })` return `{ ok: true, attachment }` or `{ ok: false, reason }`.

| Refusal `reason` | When |
|---|---|
| `not_a_frozen_section` | `schema` is not `pro-report-section/1` |
| `wrong_section_kind` | a performance section passed as a treasury schedule, or the reverse |
| `section_unhashed` | no `section_hash` |
| `section_empty` | no rows |
| `currency_mismatch` | the section's currency differs from the report's. A frozen section is never converted. |
| `section_undated` | no `as_of` time. Performance sections must be given the time their window was frozen, because the window itself may be date-only. |

The revision then applies the rules that hold for every attachment: `attachment_after_cutoff`, `attachment_other_book`, `attachment_row_after_cutoff`, and only the six row fields `label`, `value`, `state`, `at`, `evidence_id` and `reason`.

### Multi-currency annex rows (#829)

`fxTreasurySection(views, { as_of, obligations, evidence_ids })` freezes `obligationView()` results. `fxTreasuryAttachment(section, { book_id })` copies them. It takes no report currency: each bill stays in its own, and nothing is added up across currencies.

| Row label | `value` | `state` | `reason` |
|---|---|---|---|
| `<bill> · original rates` or `restated rates` ` · amount due (<ccy>)` | the bill | `due` | UTC deadline and the cutoff for rates and receipts |
| `… · settled`, `guaranteed by deadline`, `conditional`, `restricted`, `late`, `unknown` | the amount | the word, with "not spendable" where that holds | rounded text for an exact fraction |
| `… · spendable by the deadline` | settled plus guaranteed | `spendable` | — |
| `… · shortfall` | the shortfall; empty when an amount could not be valued | `covered`, `short` or `withheld` | why it is withheld |
| `… · from <leg>` | the converted amount | its bucket, or `not valued` | reason, rate, side, rate version and date, fee |

The section is refused when two views have one key, a view has no single matching bill, or a rate or cutoff is dated after `as_of`. The server route `POST /api/v1/report-sections` does not make this kind yet.

### Treasury schedule rows

| Row label | `value` | `state` | `reason` |
|---|---|---|---|
| `Recorded schedule (baseline)` or `Scenario: <label> (hypothetical)` | — | `baseline` / `scenario` | policy version, allocator version, currency |
| `<bill> · amount due (<ccy>)` | bill amount | bill status, in words | local due time, UTC due time, settlement time zone, scenario |
| `<bill> · covered (<ccy>)` | covered amount | `settled` only when `settled_display` is true, otherwise the status | sources and amounts |
| `<bill> · shortfall (<ccy>)` | shortfall | bill status | the range, when capacity is unknown |
| `<bill> · shortfall, lowest` / `highest` | range bounds | `range_low` / `range_high` | only when the bounds differ |
| `Evidence cited` | — | `cited` | — (`evidence_id` set) |
| `Excluded: <source or bill>` | — | `excluded` | allocator reason |
| `Frozen section hash` | — | `original` / `correction` | `section_hash`, plus `; revises <old hash>` for a correction |

Bill status words:
- `covered_settled` reads "covered, settled funds";
- `covered_conditional` reads "covered, not yet settled";
- `unresolved_bound` reads "unresolved (depends on unknown capacity)";
- `short` reads "short".

Bill due times appear only in `reason`. They are usually after the report cutoff, and `at` may not be.

### Performance attribution rows

| Row label | `value` | `state` |
|---|---|---|
| `Window <from> to <to>` | — | `frozen window` (`reason`: currency, benchmark, FX version) |
| `Opening value`, flows, `Closing value` (`<ccy>`) | amount | `ledger`, or `withheld` with "missing mark: not valued, never zero" |
| `Investor outcome (<ccy>)` | money amount | `money` (`reason`: the money denominator) |
| `Strategy return (time-weighted ratio, not money)` | exact frozen value, such as `2/25` | `ratio` (`reason`: "exactly +8%" or "approximately … (rounded)", plus the denominator) |
| `LP principal and fees owed`, `LP actually collected`, `LP outstanding` | amounts | `owed` / `collected` / `outstanding` |
| `Withheld: …`, `Ranking suspended: …`, `Excluded: …` | — | `withheld` / `suspended` / `excluded` |
| `Frozen section hash` | — | `original` / `correction` |

The time-weighted ratio is never written into the CSV `value` (money) column. Its exact value is in `detail` as `<label>: 2/25`. `ratioText` gives an exact percentage when one exists, and otherwise marks the rounded figure as rounded.

## Output encoding

- **JSON** (`report-export/1`): `attachments[]` carries `{ id, kind, section, title, as_of, source_route, rows, notes }`. `attachments_basis: { currency, unit }` states that frozen rows are in the revision's currency at unit 1.
- **CSV:** one `attachment` row, one `attachment_row` per row (`id` is `<attachment id>#<n>`) and one `attachment_note` per note. In an `attachment_row`:
  - `value` holds decimals only;
  - text values go in `detail` after the label;
  - `status` holds `state` and `reason` holds `reason`;
  - `as_of` holds `at` or the attachment's `as_of`.

  `currency` and `unit` on attachment rows are the attachment basis, not the display choice. Formula-like text is guarded by `csvCell`, and the closing `integrity` seal covers every line.
- **Print:** an attached table titled with the attachment title, with columns Item, Value, State, Time, Evidence and Reason. Short numbers and exact ratios are right-aligned and never wrap. When the display currency or unit differs from the basis, the tag line says "values as frozen in USD, unit 1: not converted to EUR or scaled to unit 1000".

### Display currency and unit (fix in this change)

Before this change, the CSV wrote the layout's display currency and unit on every attachment row, although attachment values are never converted or scaled. A USD 80,000 bill in a report shown in EUR at unit 1000 was exported as `80000, EUR, 1000`, which reads as 80 million EUR. This applied to every attachment kind (#811, #813–#815, #852 as well). Attachment rows now carry `attachments_basis`, and the print tag states it.

## Reconciliation

`reconcileSectionExports(section, attachment, { json, csv, html })` returns `{ ok, checked, rows, mismatches }`:

1. **Completeness.** Every material value of the frozen section (`sectionValues`) must appear in the attachment row that must carry it, found by label. Decimals must match a whole field or token, so `300` is not found inside `3000`.
2. **JSON:** the attachment rows equal the expected rows, field by field.
3. **CSV** (read back with `parseCSV`, an independent RFC 4180 parser): row *n* has the expected value, state, reason, time and label.
4. **Print:** row *n* of the attached table has the expected six cells.

A value that is edited, dropped or moved to another row is reported with its format, row number, field, the value found and the value expected. The tests check the following tamper cases:
- shortfall 30000 → 3000;
- amount due and covered swapped between rows;
- closing 918 → 981;
- LP outstanding removed from print;
- a missing section.

## Not covered here

- An attachments-only draft has no book positions. By the composer's existing rule (#777), it prints as "Exceptions-only report — not a complete book" with an `empty_book` qualification. A complete report needs book positions in the same revision.
- Narrow State columns can still break a short word in print, for example "outstand-ing". Numbers do not break. Design follow-up for the report design sessions.
- The real PDF is made by the browser's print dialog. `test/pro-risk-print.cjs` checks the print HTML at A4 and Letter widths and generates a PDF in headless Chromium. Paper review is owner work.
- Server routes (`/api/v2/reports*`), the `test/run.mjs` line and the workflow step for the print check are S03 integration items (#200).
