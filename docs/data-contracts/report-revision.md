# Report revision, preview and local exports (#775, #777, #778)

Modules (dependency-free ES modules, shared by the browser, the Worker and the tests):

| Module | Role |
|---|---|
| `assets/js/pro/canon.js` | canonical JSON, synchronous SHA-256, exact decimal strings |
| `assets/js/pro/revision.js` | `report-revision/1`: build, verify, lending metrics, coverage |
| `assets/js/pro/composer.js` | layout (order, notes, settings) and `report-preview/1` |
| `assets/js/pro/export.js` | `report-export/1` JSON, typed CSV, print HTML, delivery outcomes |

Tests: `test/pro-reports.mjs` (node, in-process) and `test/pro-ui.cjs` (Chromium, needs `_site/`).
Fixture: `test/fixtures/pro-reports/ex-104.json` (synthetic; mirrored by `assets/js/pro/sample.js`, which `test/pro-ui.cjs` checks byte for byte).

## `report-revision/1`

One frozen object drives the preview, print, CSV, JSON, review and issuance. Nothing re-reads page text or makes a new observation.

| Field | Meaning |
|---|---|
| `schema` | `"report-revision/1"` |
| `book_id` | opaque id (`[A-Za-z0-9_.:-]{1,120}`): never an address, name or email |
| `audience` | `owner` \| `client` \| `reviewer` \| `public` |
| `currency`, `fx{ccy: {rate, as_of, evidence_id}}` | report currency and dated rates |
| `cutoff`, `observed_at` | ISO-8601 UTC |
| `mode` | `current` \| `historical` |
| `evidence[]` | `{id, digest, status: current\|stale\|retracted, observed_at}`, sorted by id |
| `positions[]` | `{id, kind: collateral\|debt\|holding, section, chain, asset, market_id, quantity, unit_scale, price, value, liquidation_threshold, status, reason, evidence_ids[], observed_at, extension, optional_absent}`, sorted by id |
| `scenarios[]` | `{id, shock (decimal string), label}` |
| `notes[]` | `{id, text, visibility: owner\|recipient}` |
| `sections[]` | the **selection** in canonical order. Display order lives in the composer layout and never changes the revision. |
| `methods[]`, `model`, `policy_versions` | method and model versions |
| `exclusions[]` | every non-assessed position `{position_id, status, reason}` |
| `parent_revision`, `template_id` | lineage |
| `state`, `qualifications[]` | see below |
| `subtotals[]` | `{section, kind, value_assessed, coverage{assessed,total,missing,excluded,unsupported,label}, position_ids}` |
| `coverage` | book-wide counts, for example `"3 of 5 assessed"` |
| `lending{baseline, <scenario id>}` | per market `{ltv, health_factor, buffer, collateral_value, debt_value, breach, at_threshold, status, coverage}` |
| `digest` | `sha256:` over the canonical JSON of every field above |
| `revision_id` | `rev_` + the first 24 hex characters of the digest |

Values are decimal strings. A JavaScript number is refused, and only division rounds (half-even). Coverage is always a **count** ("1 of 3 assessed"), never a share of value.

### Refused inputs (#871)

`buildRevision` returns `{ ok: false, error, field }` and builds nothing when an input would produce a wrong figure:

| Input | Error |
|---|---|
| a repeated position id or evidence id | `duplicate_position_id`, `duplicate_evidence_id` |
| a time that is not ISO 8601 UTC, or evidence without one | `invalid_time`, `evidence_undated` |
| an evidence status outside `current`, `stale`, `retracted` | `invalid_evidence_status` |
| a scenario id that is missing, repeated or `baseline` | `invalid_scenario_id`, `duplicate_scenario_id` |
| a shock that is not a decimal, or is below −1 | `scenario_shock_not_decimal`, `scenario_shock_below_total_loss` |
| a scenario limited to a wallet the report does not hold | `scenario_unknown_account` |
| negative collateral or debt | `negative_lending_value` |
| a collateral liquidation threshold outside 0 to 1 | `liquidation_threshold_out_of_range` |

These checks do not change the digest of an accepted input.

### States

| State | When |
|---|---|
| `withheld` | retracted evidence, an FX rate that is unknown or not above zero for a non-USD currency, or a position or evidence item observed after the cutoff (compared as instants). No figures are printed. |
| `historical` | `mode: historical` (dated; stale evidence allowed) |
| `exceptions_only` | any missing, excluded or unsupported row, stale evidence in current mode, a missing required input, an assessed row naming evidence the revision does not hold (`evidence_missing`), or an empty book |
| `complete` | none of the above |

### Lending metrics

- HF = Σ(collateral × LT) ÷ debt
- LTV = debt ÷ collateral
- buffer = Σ(collateral × LT) − debt

A shock multiplies every collateral value by (1 + shock). Debt of 0 gives `status: no_debt` and `health_factor: null`, never Infinity. Any unassessed leg in a market withholds that market's metrics.

EX-104 (12,500 collateral at LT 0.8, 8,000 debt):

| Scenario | LTV | HF | Buffer |
|---|---|---|---|
| Baseline | 0.64 | 1.25 | 2,000 |
| −15% | — | 1.0625 | 500 |
| −20% | — | 1 | 0 (at threshold) |

### Extension sections

These sections are `wallet`, `protocol`, `collateral`, `stablecoin`, `lending`, `vault`, `rwa` and `nft`. Each defines `required` fields, checked for assessed rows, and `optional` dimensions, which may be absent with a reason in `optional_absent`. Eligible units (`quantity` with `unit_scale`), grouped exposure (`subtotals`) and net ownership (look-through, `assets/js/pro/exposure.js`) are kept separate.

### Accounts, sources, flows and commentary (#844–#852, #871)

These fields are optional. They are added to the digest only when present, so revisions made without them keep their digest.

- **Accounts.** A position may carry `account_id`, an opaque ref matching `OPAQUE`, and `account_label`, an alias.
  - `lendingMetrics` groups by `account_id|market`, so two accounts are never netted into one health factor.
  - A scenario with `accounts: [...]` shocks only those accounts.
  - `content.account_subtotals` lists, per account: `holdings_value_assessed`, `debt_value_assessed`, `coverage` and `position_ids`.
  - `wallet_scope` records opaque account refs, safe aliases and included, excluded and unread counts for the selected membership snapshot. A verified empty wallet counts as included. An unread wallet remains a coverage gap. The scoped report records consolidated assessed holdings and known debt, each calculated from the assessed rows.
- **Sources.** `content.sources` holds `membership_version`, `snapshot_hash`, `view_hash`, `job_id`, `cutoff`, `policy_revision`, `view_status` and `missing_partitions`. It describes one sealed `portfolio-view/1`.
  - Any field missing gives `source_basis_incomplete`.
  - `comparePeriods` attributes a change of `membership_version` or `snapshot_hash` to `membership_revision` and suppresses the trend (`membership_changed`).
- **Flows.** `content.flows.economic` records what the member gave and received, per transaction: `{id, kind, gave, received, hops}`.
  - `venue_detail.pool_leg_inputs_total` is labelled "venue activity, not member volume" and is never a total of the member's trades.
  - `counts`, `unresolved`, `quarantine`, `manifest_hash` and `branch` come from `worker/lib/flow-reconcile.js`.
  - When reconciliation supplies account attribution, the revision records the giving and receiving scope refs. Outputs display the approved aliases. An attribution outside the scoped membership is refused.
- **Commentary.** Commentary is not part of the revision. The preview includes it only when all of these hold:
  - the owner left it on;
  - it is `authorized`;
  - it is bound to this `revision_digest`;
  - it has text, an acceptance receipt, a method and evidence IDs still available on the frozen revision;
  - it contains nothing that looks like a wallet address.

`commentary_omitted` records `turned_off`, `different_revision`, `not_authorized`, `incomplete`, `evidence_unavailable` or `wallet_address`. Spend and grant fields are dropped. Toggling commentary rebuilds the preview from the already frozen revision. The Reports page checks the current account-bound capability before including or exporting commentary, or the refusal of it. Owner-only notes are excluded from print. [#871 browser and PDF evidence](../design/issue-713/multi-wallet-reports/README.md)

**AI text is named as AI text.** The composer sets `commentary.origin` to `"ai_generated"` on every accepted explanation and ignores any other value it is given. The preview and the PDF print "AI-generated text, not written by the author of this report" above it. JSON carries `commentary.origin`; the CSV `commentary` row has `origin=ai_generated` in `reason`. A preview without the field exports with the same label. A note is the owner's own words: it has `kind` `commentary` and no `origin`.

**Refused text.** An explanation is left out whole when its text, id, method or receipt holds one of these forms: `0x` and 40 hex characters; 40 hex characters alone; a run of 32 to 44 characters shaped like a base58 address; or a bech32 address, such as `bc1…`. `_` and other punctuation end a run. Other address forms are not detected. An alias with one of these forms is replaced too. The figures do not change. The Reports page says why beside the checkbox and in the export status. The preview and the PDF say why; JSON has `commentary_omitted: "wallet_address"` and the CSV a `meta` row `commentary_omitted`. The other reasons are not written to a file.

The bridge `worker/lib/pro/portfolio-report.js` (`reportInputFromPortfolio`, `portfolio-report/1`) builds these inputs from a sealed view and refuses mixed bases. Its refusals are listed in `docs/handoffs/2026-12-16/pro-acceptance.md`.

### Attached sections (#811, #813–#815, #852, #855)

`input.attachments[]` is optional. It is added to the digest only when non-empty, so revisions made without it keep their digest. Each attachment is a section frozen from another screen and is built by `assets/js/pro/attachments.js`:

| `kind` | Report section | Built from |
|---|---|---|
| `incident` | `incidents` | the alert case (`alert-cases.js`, `reportSection`): original time and evidence, replacements, gaps, recoveries, assignment and blocked delivery |
| `protocol_evidence` | `appendix` | the protocol dossier (`dossier.js`) |
| `class_section` | `appendix` | the asset-class section (`asset-sections.js`), with peers ranked or unranked by the shared fields |
| `lookthrough` | `appendix` | the look-through (`exposure.js`): every path, unresolved claims, shared capacity, availability and the tranche waterfall |
| `flow_trace` | `appendix` | the flow explorer (`flow-view.js` over the reconcile and trace contracts): flows in view with token units, fees, boundary reasons and left-out receipts (#852) |
| `news_incident` | `incidents` | the news impact view (`news-impact.js`): effective and proposed impacts kept apart, the side-by-side comparison and dissent (#855) |
| `treasury_schedule` | `exposure` | the R15 treasury schedule (`risk-sections.js` over `pro-report-sections.js`): per-bill amount, covered, shortfall and its range, cutoffs, evidence, exclusions and the frozen section hash (#783); see [risk-pro-report-export.md](risk-pro-report-export.md) |
| `performance_attribution` | `exposure` | the R16 return bridge: opening, flows, closing, investor outcome (money) and time-weighted return (exact ratio) kept apart, LP owed, collected and outstanding, withheld marks and suspended rankings (#784) |
| `fx_treasury_annex` | `exposure` | the multi-currency annex (`risk-sections.js` over `fx-treasury.js`): each bill in its own currency with what is settled, guaranteed, conditional, restricted, late and unknown, original and restated rates side by side (#829); see [risk-pro-report-export.md](risk-pro-report-export.md) |

An attachment has `{id, kind, title, as_of, book_id, source_route, rows[], notes[]}`. A row may hold only `label`, `value`, `state`, `at`, `evidence_id` and `reason`. `buildRevision` refuses the attachment, and so the revision, when any of these is true:

| Problem | Error |
|---|---|
| duplicate id | `attachment_duplicate_id` |
| unknown kind | `attachment_unknown_kind` |
| `as_of` missing or not ISO | `attachment_undated` |
| `as_of` after the cutoff | `attachment_after_cutoff` |
| another book | `attachment_other_book` |
| no title | `attachment_untitled` |
| no rows | `attachment_empty` |
| a row field outside the list | `attachment_row_unknown_field` |
| a row time not ISO | `attachment_row_invalid_time` |
| a row time after the cutoff | `attachment_row_after_cutoff` |

An attachment selects its section. `source_route` must be a same-site path, otherwise it is set to `null`. Attachments are sorted by id. The preview keeps only those whose section the layout shows. Every export carries them: the JSON as `attachments`, the CSV as `attachment`, `attachment_row` and `attachment_note` records, and the print HTML as a "frozen in this revision" table. `computedFacts` includes them, so a changed attachment breaks the seal.

What a reader may see of an attachment is decided at preview (`attachmentFor`); the frozen attachment does not change. For anyone but the owner, an `incident` loses the notes on its events, the people who acknowledged or were assigned to it, and the names of delivery destinations. With `quantity` withheld, look-through units and flow amounts are withheld. With `value` withheld, every attached figure and note is withheld. Each item left out is listed in `redactions`.

The screens hand an attachment to Reports through `sessionStorage["defiscoring.pro.handoff"]` (`attachmentHandoff`) and open `/dashboard/reports/?from=<inbox|dossiers|flows>&template=personal_risk_review`. Where storage is blocked, the screen says so and nothing is saved. Pinned by `test/pro-attachments.mjs` and the browser checks in `test/pro-shell.cjs`.

### Field-to-evidence map

| Output field | Evidence |
|---|---|
| position `value` | `quantity × price`, or the stated `value`. `evidence_ids[]` of that position |
| `fx` rate | `fx[ccy].evidence_id` |
| subtotal | the `position_ids[]` it sums (assessed only) |
| lending metric | the market's collateral and debt positions, plus each collateral's `liquidation_threshold` |
| `state` and `qualifications[]` | evidence `status`, positions' `observed_at` against `cutoff`, and FX presence |

A personal revision carries no reviewer approval or signature field. The `personal_unsigned` disclosure says so in every output.

### Compatibility

Additive fields are minor changes. A renamed or removed field, or a change to the digest rule, needs `report-revision/2`. `test/pro-reports.mjs` pins the following:

- the digest of the published fixture;
- the same digest for reordered rows;
- a new digest for a changed input, section selection, audience or model;
- the same digest when only the section order changes.

## Preview (`report-preview/1`)

`previewModel(revision, layout, {audience, mode, currency, output_mode, restricted_fields, now, maxAgeHours, notes, simulated})` returns one of these statuses:

- `ready`
- `withheld`
- `choose_historical_or_refresh`: in current mode, evidence marked stale, or older than `maxAgeHours` (24) at `now`. A book without evidence records is dated by its positions. A withheld revision stays `withheld` at any age.
- `fx_unknown`: the currency switch is refused

Rules for the figures:

- An amount is converted and scaled exactly, then rounded once. Totals are summed from the frozen rows before conversion, so they reconcile in every currency.
- **Rounding.** `value` is the converted amount rounded half-even to 2 places. The shown figure has 2 places in units, and 3 in thousands or millions. `value` never depends on the display unit.
- **An amount that is not zero never reads as zero.** If `value` would round to zero, it is the exact converted amount instead, for example `"0.004"` or `"-0.004"`. If the shown figure would round to zero, it is `<0.01 USD` for a positive amount and `>-0.01 USD` for a negative one; in thousands and millions, `<0.001` and `>-0.001`. Only an exact zero has `value` `"0"` and shows `0.00`. This holds for positions, subtotals and loan buffers, in print, CSV and JSON.
- A group with rows but nothing assessed has no value. It is never shown as zero. An account's debt is zero only when every row of that account was read.
- When `value` is restricted, every total, loan figure and attached value is withheld too. When `quantity` is restricted, flow amounts and costs are withheld.
- Two wallets with the same alias are shown as `Main` and `Main 2`. A row without a wallet, in a report that has wallets, reads `No wallet recorded`.

The library's Exceptions-only template passes `output_mode: "exceptions_only"` to the preview. This narrows the presentation of a complete book; it never changes financial facts or the frozen digest. Historical and withheld revision states take precedence. A historical Exceptions-only selection states both limitations. All three file formats and the preview use the same label and existing section-scope rules.

Preview as recipient removes owner-only notes and `restricted_fields` **before** rendering, and records `redactions[]`. The four mandatory disclosures are locked. Notes are `commentary`; every other section is `computed`. An owner-only note is in the owner's CSV and JSON but never on the printed page, which says how many were left out.

### The Reports page

- **Changes after a preview.** Title, period, paper, unit, currency, logo space and notes reach the open preview and every later export at once.
- **Each report has its own state.** A report opens for its owner, never as recipient. Its currency is the one saved with it, or else the currency of its book. It opens as historical only if it was last previewed that way.
- **Age.** The page passes the current time for every real book in current mode, and checks again when a file is asked for. A sample keeps its fixed date and is not blocked: the built-in one, and the book `bk_sample` that the Risk inbox, Flows and Dossiers pages hand over. `simulated` labels it in the preview, print, CSV (`meta` row `simulated`) and JSON (`simulated`). A report made only of attached sections has no evidence of its own; each section prints its own date.
- **Lapsed plan.** A report already previewed on this device still opens. Once its data is old it opens under its own date. Saving records a digest only for a report whose figures were shown. The digest always matches the layout saved with it, also when the layout changed while the page was asking about old data.
- **Refresh.** A saved single-wallet portfolio report that is out of date offers "Refresh into a new report". The page writes `sessionStorage["defiscoring.pro.refresh"]` = `{ schema: "report-refresh/1", draft_id, book_id, parent_revision }` and opens the portfolio page. That page's usual hand-off then starts a new draft with the earlier layout, settings and notes, but not the period label, and with `parent_revision` set to the earlier digest. The record is read once, so the page asks before an unsaved refresh is left. A saved currency without a dated rate in the new data falls back to the book's currency, and the page says so. For another wallet the new report is not linked, and the page says so. The earlier draft is never written. For any other source the page says where to load the data again.
- **Notes.** The owner's own notes are saved with the draft and passed to the preview as `notes: [{ id, text, visibility }]`. They are not part of the revision, so they change neither a figure nor the digest, and they are not in a review file. The owner-only rule below applies; a note without a visibility is owner-only. Turning notes on adds a notes section to a layout that has none. A withheld report leaves all notes out of every file, and the page says so. A template with notes off hides written notes, keeps them with the draft and says so.
- **Logo space.** `logo_placeholder` prints a marked empty box. There is no upload and no image.
- **Personal templates.** `library.js` keeps named layouts on this device, per account: section order, settings, currency and scenarios. They hold no book, figure, note, period label or recipient. A saved currency applies only where the book has a dated rate for it.

## Exports (`report-export/1`)

| Format | Shape |
|---|---|
| JSON | `value` is always a full amount in `currency`, so `unit` is `"1"`. `display_unit` is the unit the layout shows and scales only the `display` text. The file holds the preview's figures, exclusions, coverage, model, methods, digest and disclosures |
| CSV | UTF-8 with a BOM and CRLF, RFC 4180 quoting. Columns are `record_type, section, id, kind, chain, asset, status, reason, value, currency, unit, quantity, unit_scale, as_of, coverage, detail, revision_digest, account`. `account` is the wallet alias; it was added at the end, and files sealed before it still verify. `value` is a full amount, so `unit` is always `1`; a `display_unit` row names the layout's unit when it differs. Record types are `meta` (including `title`, `period`, `left_out_by_layout` when the layout leaves data out, one `qualification:<code>` row per reason, and `redactions`), `flow_count`, `position`, `subtotal`, `account_subtotal`, `source`, `flow`, `scenario`, `exclusion`, `note`, `commentary`, `disclosure` and a closing `integrity` row. Flow rows include economic transactions (with `evidence=` source receipts in `detail`) and `cost` rows for fees (#852). A text cell starting with `= + - @ \t \r` is prefixed with `'`; decimal values are not. An unvalued row has an empty `value`, never `0`. Notes have `kind` `commentary`, in JSON too. |
| Print | Positions name their wallet when the report has wallets. A self-contained HTML document with `@page` A4 or Letter, repeating table headers and no remote fonts, images, scripts or styles. Disclosures sit in a footer that is never clipped, and the footer ends with a Verification line that names the revision and its digest. Dates, states and reasons are in words (`stateText` in `export.js`, `readable.js`), while JSON and CSV keep the stored codes and times. An exceptions-only document says why under its label, such as "2 of 5 positions have no value", and a coverage exception names its asset. Words are never broken inside a cell; only a run of 25 characters or more, such as a hash, may wrap. On a screen up to 700 px wide, each row of a wide table becomes a card. |
| Filename | `defiscoring-<kind>-<cutoff day>-<digest 12 hex>.<ext>`, with no book, address or name |
| Section scope (S35) | Every format carries only what the layout shows. Holdings, subtotals, account subtotals and flows need `exposure`. Baseline loans need `loans`, and stress rows need `scenarios`. Exclusions need `coverage`, and notes and the accepted explanation need `notes`. A shown scenario table with no stress scenarios says "This report has no stress scenarios"; "No lending positions" means that no loan was recorded. Data the layout leaves out is named in JSON `left_out_by_layout`, in a CSV `meta` row `left_out_by_layout` and in a print line under the header (`data-left-out`). Identity (revision id, digest, sources, disclosures) is in every file. `test/pro-export-parity.mjs` checks this across all 80 template × state × audience × currency cases. |
| Seal (#870) | JSON ends with `integrity: { schema: "export-integrity/1", content_digest }`, a SHA-256 over the canonical JSON of everything else. CSV ends with one `integrity` row whose `detail` is `rows=<n>;sha256=<hex>` over every line above it. `verifyExport(text)` returns `ok`, or `modified` or `truncated`, offline and with no key. |

Delivery is recorded only for a confirmed saved download. The browser adapter can request a download but cannot confirm that the user saved it: the outcome is `requested`, with `delivered: false`, and the draft stays unchanged. Cancel, blocked or unsupported also leaves the draft unchanged and offers the on-screen document. A print dialog never records delivery.

Local mode makes no report-bearing network request. The Reports page's only requests are `GET /api/v2/reports/capabilities` and `GET /api/auth/me`, and neither carries report content. `test/pro-ui.cjs` asserts this during export.
