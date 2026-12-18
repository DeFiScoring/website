# DFS-20261218-S31 handoff: methodology hub (#220), verification of nine research issues

Base: `main` @ `2e6340fa`. Branch `claude/wonderful-dirac-pevhrh`. One cloud session, Linux container, Chromium only. Synthetic and repository records only. Nothing was deployed, bought, switched on or published as a rating. Claim: [#200 comment 7826866397](https://github.com/DeFiScoring/website/issues/200#issuecomment-7826866397).

## 1. Built: the public methodology hub (#220, scope item 1)

| What | Where |
|---|---|
| Hub page, `/methodology/models/` | `methodology/models/index.html` (generated) |
| One page per rating-model card (11) | `methodology/models/<card>/index.html` (generated) |
| Generator; `--check` fails on drift | `scripts/methodology-hub.mjs` |
| Styles (research.css plus `--ds-*` tokens) | `assets/css/methodology-hub.css` |
| Data, drift, claims and link-safety suite (runner) | `test/methodology-hub.mjs`: 88/88 |
| Browser suite (tests.yml step) | `test/methodology-hub-a11y.cjs`: 390/390 |
| Link from the wallet methodology | `methodology.md` section 7, one sentence |

**Sources, never typed by hand.** The generator reads the model cards (`docs/models/cards/*.md`, `legacy/*.md`), `docs/models/gate-status.md` (which `test/class-gate.mjs` keeps equal to the registry), each class's `params.draft.json`, `LEGACY_MODELS` and `SCORE_MODEL_VERSION`. It refuses to generate when they disagree. Tested cases: a card version that differs from its parameter document; a wallet card that differs from the registry and from `SCORE_MODEL_VERSION`; a class with no gate row. A passed gate flips the hub to "1 of 6", and that class is no longer shown as withheld.

**What the pages say today:** 0 of 6 asset classes have passed the readiness gate. Every overall asset rating is withheld (`class_model_not_ready`). Three scores are registered outside the gate (wallet credit, wallet health legacy, protocol safety). `rwa-asset-heuristic@browser-2026` is listed as retired with no card. Each card page shows coverage, question and quantity, direction/horizon/bands, dimensions, required inputs, intended use, prohibited uses, exclusions, known limitations, validation status and change history.

**Deliberately left out:**
- The fixture summary (a test record). It stays in the card.
- The card preamble (internal ownership lines).
- The network evidence profile. It produces no rating, and `test/class-network.mjs` forbids "network score/rating/rank" wording in site copy, negations included.
- Links to repository files. They render as text, because the site does not link its source repository (`test/claims.mjs`). Each page names its card path in plain text instead.

**Checks run on this branch:**
- `npm test`: 357/357 suites, 18,792 checks.
- `build-isolation`: 20/20.
- `node scripts/parity.mjs`, Jekyll `_site/` against Pages `dist/`: 2,462 files, 0 differing.
- `node scripts/methodology-hub.mjs --check`: up to date.

**Browser (`methodology-hub-a11y`):**
- Widths: 320, 390 and 1280px, plus 200% zoom (640×450 at scale 2).
- Layout: no sideways scroll on any page.
- Tables: captions, column and row headers. Index tables reflow into labelled blocks below 760px. Card tables scroll inside focusable, labelled regions.
- Keyboard: Tab reaches the first model link with a visible outline, Enter opens it, Back returns, and contents links move to their sections.
- Mobile tap targets: at least 24px.
- Pages are in the sitemap and linked from `/methodology/`.
- A gap this suite found and fixed: mobile model links were 16px tall.

**Not applicable:**
- Loading and error states: the pages are static and fetch nothing.
- Missing data: shown as text ("Not in the class gate", "No model card", "Withheld: class model not ready"), never as a blank or a number.

**Shared-file edits** (one each, in the style of earlier sessions):
- `test/run.mjs` SUITES line
- `test/manifest.json` (two entries)
- `.github/workflows/tests.yml` (one step)
- `test/site-build.mjs` PUBLIC routes
- `docs/claims/register.json`: two rows, `model-hub-card-negation-default` and `-loss`. These cover the cards' negated "not a probability of default/loss" sentences, all verified as negations.

Screens: `screens/` holds the hub and two cards at 320, 390 and 1280px. These are Chromium 2× captures, with no real device and no screen reader.

**Still open on #220** (not claimed, unchanged):
- The public `/changelog/`, which waits on #112 transition records so that no invented entry goes public.
- The `/api/v1/ratings/{snapshot_id}` and `/api/v1/methodology/changes` routes (S03).
- The final permalink route (#216).
- The `methodology.md` version text (draft PR #932).

## 2. Verified, not rebuilt: the other nine issues

All counts are on this branch (main plus the hub). Main's suites are unchanged.

| Issue | State on main | Verified here | Open, and who it waits on |
|---|---|---|---|
| #170 expansion to 100 | `cohort-expansion.js` with recorded steps 25→50→100, 7-day period (owner, 15 Dec). **Every gate threshold is unset**, so every step is refused `gate-not-set`. | cohort-expansion 25/25 | No measured #169 baseline, so no thresholds. **100-asset coverage is not qualified and is not claimed.** #911 records the owner decisions (open). |
| #182 scheduled collection, first 25 | Evidence manifest; cohort evidence collection blocks; no public path fetches. | evidence-manifest 42/42, risk-cohort-evidence 56/56, risk-cohort-public-reads 14/14 | Collectors not built. All 10 licence rows `under_review`. Freshness budgets unset (#146). Schedule in #936 (open). |
| #183 first snapshot and reconstruction | Mixed-class synthetic snapshot, export-only reconstruction, reviewer packet. | risk-cohort 36/36, risk-cohort-reconstruction 66/66, risk-cohort-packet 31/31 | **Human independent review not performed.** The independent oracle is in #930 (draft). No rated native class (#187). No approved real cohort. |
| #184 sources, counterevidence, overrides | Overrides need reason, evidence and expiry; withhold or less favourable only. Max duration 90 days (owner, 16 Dec). | overrides 79/79 | Date-validation fix and the 90-day constant are in #932 (draft). The `evidence_items` table needs a migration slot. Evidence and counterevidence are served by #934 (draft). |
| #216 analyst journey | `/research/` index, asset, compare, rating, export on dated demo fixtures. | research-asset-a11y 183/183 | Live `/api/v1` data, the first published snapshot, the final public route, and usability sessions (none run). |
| #217 public index by cap | `/research/` signed out, `noindex`, demo-labelled. | research-index-a11y 143/143 | Live rankings (#111/#110/#112); nav and sitemap inclusion held while the data is demo. |
| #219 true-peer compare | `/research/compare/` with comparability checks, refusing cross-cohort and withheld picks. | research-compare-a11y 138/138 | #113 peer groups, #112 dimensions; manual screen-reader pass (#140). |
| #222 evidence endpoint and exports | Page JSON/CSV export with parity and injection safety; cohort export. | research-export-a11y 45/45, research-rating-a11y 117/117 | The server endpoint, server export and channel-register licence gate are in #934 (draft). Under the channel register every value is withheld until grants are recorded. |
| #230 look-through | `lookthrough.js` conserves value, counts wrappers once, guards cycles and depth, keeps unresolved exposure opaque. | lookthrough 41/41, portfolio-analysis-a11y 105/105 | Read shapes and stored runs in #896 (draft; conflicts with #900 on `view-state`, S08). Gross/net confirmation (owner). Routes and migration slot (S03). |

## 3. Coverage report

| Quantity | Value | Basis |
|---|---|---|
| Asset classes with a passed readiness gate | 0 of 6 | `docs/models/gate-status.md`, checked against the registry by `test/class-gate.mjs` |
| Published asset risk ratings | 0 | Follows from the above. No published snapshot exists. |
| Qualified expansion step | none (cohort 25 is a synthetic fixture; 50 and 100 are not reached) | Every gate threshold is unset (`docs/methodology/cohort-expansion.md`) |
| Source licences cleared for redistribution | 0 of 10 | `docs/data-contracts/source-licences.json`: every row `under_review` |
| Model cards published on the hub | 11 (8 class, 3 outside the gate) | `scripts/methodology-hub.mjs` |

## 4. Unresolved source permissions and publication blockers

1. **Licences:** all 10 sources are `under_review`. The source ids are coingecko, defillama (coins and api), alchemy-nft, moralis, reservoir, etherscan family, public RPC, snapshot hub and the sanctions feed. Under the channel register, the evidence endpoint (#934) withholds every value until grants are recorded.
2. **Gate thresholds:** no class gate has passed, and the expansion thresholds are unset until the #169 baseline is measured.
3. **Independent review:** the #183 human reconstruction and the risk-research review have not been performed (owner).
4. **Routes and slots (S03):**
   - the evidence, sources, ratings and methodology-changes routes;
   - the look-through and concentration routes;
   - migration slots for `evidence_items` and the stored look-through runs.
5. **Owner decisions:**
   - gross/net for #230;
   - the final public route for research pages (#216);
   - whether draft and shadow versions stay listed publicly (`docs/models/registry.md`). The hub lists the draft cards and states that they publish no rating.

## 5. Research register

The Local AI Intelligence Master Register is not in this repository and was not reachable from this session, so it was not updated and no copy was made. Other sessions recorded the same on #200 (including S18 on #986).
