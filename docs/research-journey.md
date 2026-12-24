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
| `/` | Home: the wallet action plus "Browse the asset index" (flag) | #136 | `landing` | yes |
| `/dashboard/` (signed out) | Connect option, plus "Browse the asset index (no wallet needed)" (flag) | #136 | `dashboard` | — |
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
| index | `cohort` | `fungible`, `nft` | `fungible` |
| index | `as_of` | a snapshot date in the manifest | latest |
| index | `class` | a class present in the snapshot | all |
| index | `band` | `low` `moderate` `elevated` `high` `severe` | all |
| index | `status` | `rated` `partially_assessed` `withheld` | all |
| index | `q` | name, ticker or identifier substring | — |
| index | `sort` | `rank` `-rank` `name` `-name` `severity` `-severity` | `rank` |
| index | `page` | 1… (25 rows per page) | 1 |
| index | `compare` | up to four asset IDs, comma-separated, in pick order | — |
| detail | `id` | `ast_` + 26 base32 characters (#266) | required |
| detail | `symbol` | a ticker; the page lists every match and never picks one | — |
| detail | `as_of` | a date; shows the snapshot in force on that date | latest |
| compare | `ids` | two to four IDs, comma-separated; order kept; extras trimmed with a notice | — |
| compare | `as_of` | a date | latest |

## Wireframes

### Desktop (1280px)

```
Home        [Logo] Features Methodology Pricing Research | Open App
            H1 …   [Connect Wallet]  [Browse the asset index]
            Sample gauge — "wallet credit score, not an asset risk rating"

Index       Research › Asset index
            [Demo data · as of 2026-12-01]  [banners: historical / stale / partial / corrections]
            Snapshot strip: cohort · as-of · universe · rated share · ties · model
            Filters: cohort, snapshot, class, band, status, search  [Apply] [Clear]
            "30 of 30 assets, page 1 of 2."
            Table: Rank | Asset [Compare ☐] | Classes | Cap (USD, as-of) | Severity (0–100, higher = more risk, band, as-of) | Confidence | Coverage | Status
            Pager · sticky compare tray: picks, Remove, [Compare N assets]

Detail      Research › Aurelia (AUR)                       Snapshot [2026-12-01 ▾]
            Facts: identifier, classes, deployments, issuer, rank, cap (as-of)
            Rating: 18 /100 ○ Low risk · subject asset · horizon · model · as-of · permalink
            What drives this rating: lead sentence; dimension table → evidence anchors
            Evidence table · Peers (group, definition, Compare per peer) · Timeline (dated list, gaps, filters)

Compare     Research › Compare
            Comparability checks ✓/✕ (subject type, peer group, model version, as-of spread)
            Warning block for each failed check · Add picker (peers first, then non-peers with the reason)
            Table: measures as rows, assets as columns, first column pinned, "Differs" only when comparable
```

### 390px

```
Home        Hamburger nav (Research in the drawer) · H1 · two stacked actions · gauge with its subject label
Index       Filters stack two per row · table rows become cards (asset first, then cap, severity, details under "More")
            Sticky compare tray at the bottom, with scroll padding so a focused row is never hidden under it
Detail      Sections stack · wide tables scroll inside a focusable region · peer list as cards
Compare     Checks and warnings first · the table scrolls in its own region with the first column pinned · no page scroll
```

## Copy for each state

These come from the shared vocabulary in `docs/state-vocabulary.md` (#138).
Labels never depend on colour, and an outage never reads as a zero.

| State | Where | Copy |
|---|---|---|
| Loading | all | "Loading · Asset index" (region `aria-busy`) |
| Empty | index (cohort has no assets) | "This snapshot has no assets in the cohort." |
| Zero matches | index | "No asset in this snapshot matches the filters." + Clear filters |
| Partial | index or detail | "Partial … Figures cover only the sources that did" + what is missing |
| Stale | index, detail or cap | "Stale" badge + "as of" date; banner names the budget |
| Unavailable | all | "The rankings service did not answer … No ranks or ratings are shown rather than guessed." + last complete snapshot |
| Not found | detail | "Asset not found" + back to the index; a ticker is not an identifier |
| Withheld | detail or compare | "Not scored" + "Withheld by a reviewer while evidence is checked"; no number anywhere |
| Demo | all | "Demo data · Invented assets and figures from the research demo fixture, not market data." |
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
