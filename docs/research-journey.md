# Signed-out research journey (#136)

This is the build record for the public research path: home, then the asset
index, an asset detail page, and a peer comparison. It is taken from the Claude
Design frames on #216 (page "2 · Public research": Home, Index, Detail and
Compare, each at desktop and 390px). Wherever this document and those frames
disagree, the frames win and this document is wrong.

**Status:** the pages are built on dated demo fixtures in the stack
#267 → #372 → #323 → #339. The entry points are in #376, behind the
`research_entry` flag, which is **off** by default. Turning it on is the owner's
decision. Live data waits on #111, #110, #112 and #113.

## Routes

| Route | Page | Issue | Layout | Indexed |
|---|---|---|---|---|
| `/` | Home: the wallet action, "See how it works", then "Preview the asset index (sample data)" as a secondary button (flag) | #136 | `landing` | yes |
| `/dashboard/` (signed out) | Connect option, plus "Preview the asset index (sample data)" (flag) | #136 | `dashboard` | — |
| `/research/` | Asset index for one cohort snapshot | #217 | `default` | no (`noindex`, outside the sitemap) |
| `/research/asset/` | Asset detail: rating, drivers, evidence, timeline, peers | #218 | `default` | no |
| `/research/compare/` | Two to four assets side by side, with comparability checks | #219 | `default` | no |
| `/methodology/#asset-risk` (also `#ranking`, `#peer-groups`, `#sources`) | Demo model, scale, tie policy | #220 | `default` | yes |

The research pages use the `default` layout. It does not load
`onboarding.js`, so the onboarding dialog cannot open on them. The journey test
checks this.

**Not decided here:** whether these pages stay under `/research/` or move to
`/assets/{id}/` and `/compare/`. `/assets/` currently collides with the static
asset folder, so the decision belongs on #216 and #157. Pages routing is #86's.

## URL parameters

Every view is reproducible from its URL, and reloading it restores the view.

| Page | Parameter | Values | Default |
|---|---|---|---|
| index | `cohort` | `fungible`, `rwa`, `nft` with the sample; `fungible`, `rwa-distributed`, `rwa-represented`, `nft` with the read API | `fungible` |
| index | `as_of` | a snapshot date in the manifest | latest |
| index | `class` | a class present in the snapshot | all |
| index | `chain` | a chain of an asset in the snapshot, for example `eip155:1` | all |
| index | `band` | `low` `moderate` `elevated` `high` `severe` `none` | all |
| index | `status` | `rated` `partially_assessed` `withheld` `pending_review` `not_published` | all |
| index | `q` | name, ticker or identifier substring | — |
| index | `sort` | `rank` `-rank` `name` `-name` `severity` `-severity` | `rank` |
| index | `page` | 1… (25 rows per page) | 1 |
| index | `compare` | up to four asset IDs, comma-separated, in pick order | — |
| detail | `id` | `ast_` + 26 base32 characters (#266) | required |
| detail | `symbol` | a ticker; the page lists every match and never picks one | — |
| detail | `as_of` | a date; shows the snapshot in force on that date | latest |
| detail | `snapshot` | the identifier of one published rating; needed because a rating can be published again for the same date | the one in force on `as_of` |
| compare | `ids` | two to four IDs, comma-separated; order kept; extras trimmed with a notice | — |
| compare | `as_of` | a date | latest |

## Wireframes

### Desktop (1280px)

```
Home        [Logo] Features · How it works · Research · Methodology · Pricing · Account / Sign in | Open dashboard
            H1 …   [Open dashboard]  (See how it works)  (Preview the asset index (sample data))
            Sample gauge — "wallet credit score, not an asset risk rating"

Index       Research › Asset index
            Notices, one line each, "Details" opens the rest: demo data · historical · stale · partial
            Snapshot, one line: date · assets ranked · rated share · model · corrections; "Details": universe, ties, each correction
            Search  [Search] [Clear filters]
            Filters: cohort, snapshot, class, chain, band, status (each applies when it is changed)
            "30 assets, showing 1–25 (page 1 of 2)."                                              [Views]
            One line on what Confidence and Inputs covered mean
            Table: Rank | Asset (links to the detail page) [Compare ☐] [Watch] | Classes | Cap (USD, as-of) | Risk severity (0–100, higher = more risk) | Confidence | Inputs covered | Status
                   The header says what the severity number means; a row shows the number, its band and the dated citation
            Pager · downloads · sticky compare tray: picks, Remove, [Compare N assets]

Detail      Research › Aurelia (AUR)
            Demo data, one line · Snapshot [2026-12-01 ▾]
            Rating, first: 18 /100 risk severity ○ Low risk · "From 0 to 100: higher means more risk."
                   One line: asset rating · as-of · model · horizon. Then Confidence and Inputs covered, each with its meaning
                   "About this rating" opens the rest: identifiers, direction, snapshot, permalink · citation
            [Watch] · Facts: rank, cap (as-of), classes, deployments, issuer
            What drives this rating: lead sentence; dimension table → evidence anchors
            Evidence table · Peers (group, definition, Compare per peer) · Timeline (dated list, gaps, filters)

Compare     Research › Compare
            Comparability checks ✓/✕ (subject type, peer group, model version, as-of spread)
            Warning block for each failed check · Add picker (peers first, then non-peers with the reason)
            Table: measures as rows, assets as columns, first column pinned, "Differs" only when comparable
```

### 390px

```
Home        Hamburger nav (Research in the drawer) · H1 · three stacked actions, one primary · gauge with its subject label
Index       Search always shows; the filters open under [Filters], which says how many are on ("Filters (2 on)"): cohort, snapshot, class and chain take a full row each, band and status share one
            Table rows become cards: rank and asset, identifiers with Watch and "More", cap on one line, severity on one line, citation
            Sticky compare tray at the bottom, with scroll padding so a focused row is never hidden under it
Detail      The rating box fits the first screen · sections stack · each dimension and evidence item becomes a card (severity, weight, contribution on one line) · peer list as cards
Compare     Checks and warnings first · the first column stays and as many whole assets as fit stand beside it (two at 390px, one at 320px) · scrolling sideways stops at whole assets, and a line above the table says there are more · no page scroll
```

## The question each step answers

No step needs a wallet, an account or a dialog.

| Step | Question | Fields that answer it |
|---|---|---|
| Home | Where can I look up an asset? | The link itself |
| Index | Which assets are largest, and which have a rating? | `rank`, `rank_status`, `circulating_market_cap`, `rating.value`, `rating.status` |
| Filter and sort | Which assets fit what I am looking for? | `class`, `rating.band`, `rating.status`, `rank` |
| Asset | How risky is this asset, as of when, and under which model? | `rating.value`, `rating.band`, `rating.as_of`, `rating.model_version` |
| Driver | What contributes most to that rating? | `dimensions[].severity`, `.weight`, `.contribution`, `.status` |
| Evidence item | What was observed, by whom and when? | `evidence[].source`, `.observed_at`, `.ingested_at`, `.status` |
| Timeline | What changed, and what period is not covered? | `events[].type`, `.occurred_at`, `.record`, `coverage.gaps` |
| Add to compare | Which assets are true peers? | `peer_group.id`, `peer_group.name`, `definition` |
| Comparison | Is the comparison fair, and where do the assets differ? | `comparability.checks[]`, `dimensions[].value` |
| Share | Will someone else see the same thing? | The page address (see "URL parameters") |

## Fields each screen reads

**Served** means a public read route returns the field today. **Demo** means that
no route serves it: the page reads it from the demo fixture, and with live reads
on it says "not served" instead of a value. Status words are those of #119 (`docs/state-vocabulary.md`)
unless the row lists its own.

### Index: `GET /api/v1/rankings/{cohort}`

| Field | Type | Unit | Null | Values | Owner | Source |
|---|---|---|---|---|---|---|
| `subject` | object | | no | `subject_type`, `subject_id` | #110 | served |
| `display_name`, `ticker` | text | | yes, `null_reasons` | | #110 | served |
| `class` | text | | yes, `null_reasons` | classification codes | #110 | served |
| `rank` | integer | position in the cohort | yes, `reason` | | #111 | served |
| `rank_status` | text | | no | `ranked`, `withheld`, `excluded`, `tombstoned`, `pending`, `not-catalogued` | #111 | served |
| `tie` | boolean | | no | | #111 | served |
| `circulating_market_cap` | object | USD, exact decimal text | value yes, `reason` | never zero for missing | #111 | served |
| `indicative_value` | object | USD, exact decimal text | value yes, `reason` | NFT cohort only, never called a market cap | #111 | served |
| `rating.value` | integer | severity 0–100, higher is more risk | yes, `withheld_reason` | | #112 | demo |
| `rating.status` | text | | no | `rated`, `partially_assessed`, `withheld` | #112 | demo |
| `rating.confidence` | text | | yes | `high`, `medium`, `low` | #112 | demo |
| `rating.coverage` | decimal text | share, 0–1 | yes | | #112 | demo |

`meta.as_of`, `meta.known_at` and `meta.methodology_url` come with every answer.

### Asset and evidence

| Field | Type | Unit | Null | Values | Owner | Source |
|---|---|---|---|---|---|---|
| `rating.band` | text | | yes | `low`, `moderate`, `elevated`, `high`, `severe` | #112 | demo |
| `rating.as_of` | ISO time | UTC | no | | #112 | demo |
| `rating.model_version` | text | | no | | #113 | demo |
| `rating.horizon` | ISO duration | | yes | | #112 | demo |
| `dimensions[].severity` | integer | severity 0–100 | yes, `reason` | | #112 | demo |
| `dimensions[].weight` | decimal text | share, 0–1 | no | | #113 | demo |
| `dimensions[].contribution` | decimal text | points | yes | | #112 | demo |
| `evidence[].id`, `.type`, `.source` | text | | no | | #112 | demo |
| `evidence[].observed_at`, `.ingested_at` | ISO time | UTC | no | | #112 | demo |
| `evidence[].status` | text | | no | #119 | #112 | demo |

With live reads on, the asset page also reads `/api/v1/assets/{id}`,
`/capitalization`, `/capitalization/history`, `/evidence` and `/corrections`.
Their fields are in `docs/data-contracts/read-api-v1.md`.

### Timeline: `GET /api/v1/assets/{id}/timeline`

| Field | Type | Null | Values | Owner |
|---|---|---|---|---|
| `events[].id`, `.type`, `.summary` | text | no | | #112 |
| `events[].occurred_at`, `.recorded_at` | ISO time | no | | #112 |
| `events[].snapshot_id`, `.model_version` | text | yes | | #112 |
| `events[].attribution` | object | yes: no cause was stored | true or false for `model_change`, `input_change`, `coverage_change` | #112 |
| `events[].evidence_ids[]` | text | no, may be empty | | #112 |
| `events[].status` | text | no | `recorded` is the only value today | #112 |
| `coverage.from`, `.to` | ISO time | yes: the asset is in no published snapshot | | #112 |
| `coverage.gaps[]` | object | no, may be empty | | #112 |

### Peers and comparison: `GET /api/v1/assets/{id}/peers`, `GET /api/v1/compare`

| Field | Type | Null | Values | Owner |
|---|---|---|---|---|
| `peer_group` | object | yes, `reason` | `id`, `name` | #113 |
| `peer_group.definition`, `.definition_url` | text | no | on the peers route | #113 |
| `subjects[].status` | text | no | `ok`, `not_found`, `tombstoned` | #110 |
| `comparability.comparable` | boolean | no | true only if every check passes | #113 |
| `comparability.checks[].key` | text | no | `subject_type`, `peer_group`, `model_version`, `as_of_spread` | #113 |
| `comparability.checks[].ok`, `.label`, `.detail` | boolean, text, text | no | | #113 |

## Rules that a test can check

**Rating citation**

1. No element shows a rating without its subject type, as-of date and model version beside it.
2. Every rating has a link to its own record and a link to the methodology.
3. A rating without a readable date says "date unavailable". It never shows today's date.
4. A withheld rating shows a reason and no number, in the page, its title and its share text.

`test/rating-citation.mjs` checks these rules for each script that shows a rating.

**Five quantities, five labels**

| Quantity | Label | Unit |
|---|---|---|
| Risk severity | "Severity" | 0–100, higher is more risk |
| Model confidence | "Confidence" | a word, never a percentage |
| Coverage of one rating | "Inputs covered" on the index and the asset page, "Coverage, of required inputs" in the comparison | percent of the model's inputs |
| Market size | "Market cap", or the cohort's own measure | USD |
| Wallet creditworthiness | "Wallet credit score" | 300–850, higher is better |

No two share a label or a unit, and none is converted into another.

**True peers**

- The published peer-group definition decides who is a peer. The page and the reader do not.
- An asset with no published group says "No peer group is published" and suggests nobody.
- Assets that are not true peers can still be opened side by side. The page then
  says "Not true peers" above the table and does not mark differences.

## States and where to see them

Each cell is a state of the built page. The named suite opens it at 1280px and 390px.
"—" means that the state cannot occur on that screen.

| State | Index | Asset and timeline | Comparison |
|---|---|---|---|
| Loading | index suite | asset suite | compare suite |
| Loaded | `/research/` | Aurelia (AUR) | AUR with Halcyon (HLC) |
| Empty | an empty snapshot | no evidence yet: MIN | no assets chosen |
| Zero matches | `?q=zzzz` | — | — |
| Withheld | the withheld row | FLX | AUR with FLX |
| Unranked | page 2 | MIN | — |
| Partial | the demo cohort | TBL26 | AUR with TBL26 |
| Stale | the Tidewater row | TWC | AUR with TWC |
| Unavailable | failed snapshot | failed record | failed records |
| Demo label | every page | every page | every page |
| Not found | a date before the first snapshot | an unknown identifier | an unknown identifier |
| Retired identifier | — | link to the successor | link to the comparison with the successor |
| No peer set | — | CVO | CVO with AUR |

The suites are `test/research-{index,asset,compare}-a11y.cjs`.

## Keyboard and reading order

Read from the built pages in Chromium on 26 December 2026. The order is the same
at 1280px and 390px, except that each index row has one more control at 390px ("More about …").

| Screen | Order |
|---|---|
| Index | breadcrumb → heading → notices and snapshot line (each opens) → search, Search, Clear filters → cohort, snapshot, class, chain, band, status (at 390px behind Filters) → saved views → link to how ratings work (not at 390px) → table caption → sort buttons → each row: asset link, compare box, watch, rating citation (opens), rating record, methodology → pager → downloads → compare tray |
| Asset | breadcrumb → heading → sample-data notice (opens) → snapshot → **Rating** (About this rating, citation, rating record, methodology) → watch → **What drives this rating** (table, each driver links to its evidence) → **Evidence** (table) → **Peers** (each with its rating and a compare link) → **Export this snapshot** → **Timeline** → **Registry record** (only once the registry is live) |
| Comparison | breadcrumb → heading → saved views → comparability checks and warnings → asset picker → table (each asset: link, watch, remove; then its rating) → link to this view |

- Every list is a table or a list, and every figure is text. No screen depends on a chart.
- A driver links to its evidence row. Wide tables scroll inside a named region that takes focus.
- `test/research-journey-a11y.cjs` walks from `/` to the comparison and back by keyboard only.

This is the order in the document. No screen-reader session has been run (#140).

## Copy for each state

These come from the shared vocabulary in `docs/state-vocabulary.md` (#138).
Labels never depend on colour, and an outage never reads as a zero.

| State | Where | Copy |
|---|---|---|
| Loading | all | "Loading · Asset index" (region `aria-busy`) |
| Empty | index (cohort has no assets) | "This snapshot has no assets in the cohort." |
| Zero matches | index | "No asset matches "{search}" in {cohort}, snapshot {date}. Search covers name, ticker and ast_ identifier, not contract addresses." Without a search: "No asset matches the filters in …" + Clear filters. A band or status the lists do not have comes first: "There is no severity band "{word}"."; the list then shows its "all" choice |
| Filter cleared | index (another cohort or snapshot) | after the count: "Class filter cleared: not available in this cohort." Band, status and search are kept |
| Download failed | index, detail | beside the buttons and announced: the reason, "Nothing was downloaded. Press the button to try again." |
| Partial | index | "Partial · 3 of 30 assets have no overall rating." Details: they stay listed, each with its reason |
| Partial | detail | "Partial … Figures cover only the sources that did" + what is missing |
| Stale | index, detail or cap | "Stale" badge + "as of" date; banner names the budget |
| Unavailable | all | "The rankings service did not answer … No ranks or ratings are shown rather than guessed." + last complete snapshot |
| Not found | detail | "Asset not found" + back to the index; a ticker is not an identifier. A name or ticker in the link adds "Search the index for "{text}"" |
| No snapshot | detail (the asset exists) | "No snapshot on or before {date}", "Date not understood" or "Snapshot not found" + "Open the most recent snapshot". Live, an asset with no record at that date: "No record on or before {date}" + "Look it up without a date" |
| Rating newer than the date | detail | "No rating of this asset was published on or before {date}." + "Open the most recent rating, dated {date}", only when the answer names one |
| Withheld | detail or compare | "Not scored" + "Withheld by a reviewer while evidence is checked"; no number anywhere |
| Demo | index, detail | "Demo data · Invented assets and figures, not market data. Nothing here is a live rating." ("Invented asset" on the detail page.) Always in view; Details: the date of the sample data set |
| Demo | the other pages | "Demo data · Invented assets and figures, not market data." |
| Historical | all | "Historical view … as published on or before {date}" + link to the latest |
| Not true peers | compare | "Failed: Same peer group. Not true peers: …" (a visible block, not a tooltip) |
| Too many | compare | "Only 4 assets can be compared. … left out: {id}." |

Each score on the path names its subject:
- the home gauge says "wallet credit score";
- the index and detail say "asset", with severity 0–100 where higher means more risk;
- protocol safety stays on its own pages.

Every figure carries an as-of date.

## Tests

| Suite | Runs in | What it covers |
|---|---|---|
| `test/research-entry.mjs` | `npm test` | every `/research/` link sits behind the flag; methodology anchors; the activation guard (#597) |
| `test/research-{index,detail,compare}.mjs` | `npm test` | fixture rules, #119 status words, adapter behaviour |
| `test/research-{index,asset,compare}-a11y.cjs` | CI site job | every state at 1280px, 390px and 200% zoom |
| `test/research-axe-a11y.cjs` | CI site job | axe-core WCAG 2.x A/AA rules on index, rated and withheld detail, compare, rating, changelog and the methodology hub at 1280px and 390px. Fails on more violations than `test/fixtures/a11y/axe-baseline.json` records, and on fewer (lower the baseline when fixed) (#217) |
| `test/research-journey-a11y.cjs --expect-off` | control, default build | passes only on the flag-off refusal; a flag-on build or a missing page fails |
| `SITE_DIR=<flag-on copy> node test/research-journey-a11y.cjs` | rehearsal, flag-on copy | the keyboard-only journey from `/` to compare and back, plus the signed-out dashboard: exactly 20 checks at 1280px, 390px and 200% zoom |
| `SITE_DIR=<flag-on copy> node test/{onboarding,access-state}-a11y.cjs` | rehearsal, flag-on copy | the neighbouring browser suites on the same candidate |

### Control and rehearsal (#597)

`_config.yml` keeps `research_entry: false`. The rehearsal builds a second
copy with the flag on through an extra config file, into its own directory,
so the default `_site/` and every other browser step are unchanged:

```bash
printf 'research_entry: true\n' > "$RUNNER_TEMP/flag-on.yml"
SITE_OUT="$RUNNER_TEMP/site-research-on" SITE_CONFIG=_config.yml,"$RUNNER_TEMP/flag-on.yml" node scripts/build-site.mjs --target worker
SITE_DIR="$RUNNER_TEMP/site-research-on" node test/research-journey-a11y.cjs
```

Each run prints one `run:` line (and appends it to the step summary): browser
and version, Playwright version, builder (`SITE_BUILDER`, else read from the
build's release.json: `node-worker` / `node-pages`), flag state and a
digest of the build it served. The two builds have different digests, so a
log shows which candidate each result belongs to.

**Activation rule.** The flag is turned on only from a commit whose CI
control (`--expect-off`) and rehearsal steps are green, on the lockfile's
Chromium with the Node build, and only by the owner's recorded decision.
`test/research-entry.mjs` fails if `research_entry` is true without those
steps in `tests.yml`, or if any one of them is removed once present. A
passing rehearsal does not turn the flag on.
