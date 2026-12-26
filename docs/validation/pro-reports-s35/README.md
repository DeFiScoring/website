# Pro report cross-format acceptance (DFS-20261218-S35)

Base `main` @ `6aa93c70`. Branch `claude/serene-einstein-wbvnzo`. Synthetic fixture only: `test/fixtures/pro-reports/ex-104.json`. No network, AI, billing, signing, upload or deploy. `pro_reports` and `pro_shell` stay off.

## What was tested

`test/pro-export-parity.mjs` builds every case the same way the Reports page does: revision sections come from the layout, and template scenarios replace the input's. It then renders print (PDF) HTML, CSV and JSON and compares the three row by row.

| Axis | Values |
|---|---|
| Template | Blank, Personal risk review, Lending stress, Multi-asset exposure, Exceptions only |
| Book state | complete, exceptions-only (one unpriced and one excluded holding), historical, withheld (retracted evidence) |
| Audience | owner; recipient (quantity restricted) |
| Presentation | USD in units; EUR in thousands (dated FX 0.92) |

That gives 5 × 4 × 2 × 2 = **80 cases**. The shared builder is `scripts/validation/pro-report-matrix.mjs`.

## Results

| Check | Cases | Result |
|---|---|---|
| All cases build and preview | 80 | pass |
| JSON and CSV seals verify offline | 80 | pass |
| One revision digest in JSON, on every CSV row, in the print Verification line and in all file names | 80 | pass |
| Same output-mode label in all three formats | 80 | pass |
| Same currency and unit in all three formats; FX rate and date in all three when converted | 80 | pass |
| JSON section list equals the print section order | 60 ready | pass |
| Every locked disclosure in all three formats | 80 | pass |
| Positions: same ids, states, reasons and values (print display or "not valued") | 60 ready | pass |
| Subtotals: same values and coverage labels | 60 ready | pass |
| Scenarios: every market row, buffer, health factor and breach state | 60 ready | pass |
| Coverage exceptions: same rows | 60 ready | pass |
| No zero-fill for the unpriced holding | 60 ready | pass |
| **Section scope:** data outside the layout is in no format | 80 | **fixed**, then pass |
| **Section scope:** every format names what the layout left out | 80 | **new**, pass |
| Recipient: no quantity and no owner-only note | 40 | pass |
| Withheld: no figure in any format | 20 | pass |
| Complete, exceptions-only and historical are labelled differently, file names included | 60 | pass |
| Byte-identical rebuild from a fresh copy of the fixture | 80 | pass |
| No network request and no AI call | all | pass |
| No remote resource in print; no AI, billing, seat or grant field in any file | all | pass |
| Committed examples equal a fresh render; manifest digests match | 9 cases, 28 files | pass |

`pro-export-parity`: **26/26** checks over 80 cases.

When the scope fix is disabled (`layoutScope` returns the model unchanged), 5 checks fail. These are positions, subtotals, scenarios, zero-fill and section scope.

## Defect found and fixed

**The files carried what the preview did not show.** The on-screen preview *is* `toPrintHTML(model)`, which renders only the sections in the layout. `toJSON` and `toCSV`, however, wrote every position, subtotal, scenario and note whatever the layout. Observed on `main` for the recipient audience:

| Template | Print shows holdings | CSV position rows (valued) | CSV scenario rows |
|---|---|---|---|
| Blank | no | 5 (3) | 3 |
| Lending stress | no | 5 (3) | 3 |
| Exceptions only | no | 5 (3) | 3 |

So a user who chose a layout without Exposure still sent every holding value in the CSV or JSON. This breaks the `export.js` contract ("rendered … from the exact preview that was shown") and the #743 criterion "all restricted data out of the file".

**Fix** (`assets/js/pro/export.js`, one helper plus one line per exporter, renderers unchanged): `layoutScope(model)` applies the same section rule to all three formats. What it leaves out is named in JSON `left_out_by_layout`, in a CSV `meta` row and in a print line under the header. An empty list therefore never reads as "nothing held". The contract is in `docs/data-contracts/report-revision.md` ("Section scope").

`test/pro-ui.cjs` asserted the old behaviour: it expected the `h2` holding in a Lending stress CSV. That assertion now checks the scoped file and the left-out row. The suite passes 37/37 against a local `_site/` build.

## Recorded, not changed

1. **Withheld rows.** Print replaces the body with "No figures are printed". JSON and CSV keep each row's id and state with a null value. This holds no figure, and it is pinned as intentional.
2. **Source identity** (snapshot hash, membership version, view hash) is in JSON and CSV for every layout. Print shows it only in the Appendix. It is identity, not holdings.
3. **`TEMPLATES[].output_mode` is never read.** The Exceptions-only template stores `output_mode: "exceptions_only"` in the draft, but the label follows the revision state. On a complete book it therefore prints "Complete report" with every figure left out. The new left-out line makes this visible. Whether the template should set the label is a #777 decision.

## Examples

`examples/` holds 9 cases × (print HTML, CSV, JSON) and `manifest.json` with each file's sha256. Open an `.html` in a browser and print to PDF: it is the same document the Reports preview shows. To regenerate or check:

```bash
node scripts/validation/pro-report-examples.mjs --check
```

## Not run

- No real device or screen reader was used. Print-to-PDF pagination was not rasterised; `test/pro-ui.cjs` covers the browser path at 390 px.
- `test/pro-shell.cjs` passes 156/156 on a local flag-on build. `npm test` passes 363/363 suites (19,281 checks); the new suites run standalone until S03 adds their runner lines.
