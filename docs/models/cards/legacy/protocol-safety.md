# Model card: protocol · protocol-safety@legacy-2026

Owner: S04 (legacy scoring), issue #524. This card describes the Protocol Safety Score as served today. It changes no weight, band or value.

## Coverage
Protocols listed on DeFiLlama, by slug: subject type `protocol`, registry class label `_protocol`. Registry version `protocol-safety@legacy-2026`, registered without a readiness review.

Served by `GET /api/score/{slug}`. It is also read by the exposure scanner (`POST /api/exposure`) and by the protocol score view.

**The served model has moved on from the registered one.** Since 2026-12-14, an unobserved input earns no points and the score is withheld below a coverage threshold. The registry still names `legacy-2026`, and the payload carries no model id. Registering the served model as a version of its own is not decided yet.

## Question and quantity
How many basic, observable safety signals does this protocol show right now: age, audits, TVL relative to market cap, TVL stability, and verified non-proxy source? Quantity: `risk_severity` on a legacy 0 to 100 scale. Unlike the asset ratings, a higher number means safer.

## Direction, horizon and bands
`higher_is_safer`, horizon `point_in_time`. The score is `round(0.4·Trust + 0.3·Liveness + 0.3·Security)`.

Bands are inclusive floors with no hysteresis:

| Band | Floor |
| :--- | ---: |
| `green` | 80 |
| `yellow` | 50 |
| `red` | 0 |

## Dimensions and features
Three pillars, each 0 to 100:

| Pillar | Weight |
| :--- | ---: |
| `trust` | 0.4 |
| `liveness` | 0.3 |
| `security` | 0.3 |

They are built from six components. Each component's weight in the composite is its pillar's weight times its share of the pillar:

| Component | Pillar | Max points | Weight |
| :--- | :--- | ---: | ---: |
| `age` | trust | 50 | 0.2 |
| `audits` | trust | 50 | 0.2 |
| `tvl_ratio` | liveness | 50 | 0.15 |
| `tvl_stability` | liveness | 50 | 0.15 |
| `source_verified` | security | 60 | 0.18 |
| `non_proxy` | security | 40 | 0.12 |

**Component rules**, as in the methodology ([trust](/methodology/#trust--40), [liveness](/methodology/#liveness--30), [security](/methodology/#security--30)):
- `age`: linear over the first 730 days.
- `audits`: 50 for two or more audits, 25 for one.
- `tvl_ratio`: TVL to market cap, capped at 2. A non-zero TVL without a market cap earns 25 and is labelled `partial`.
- `tvl_stability`: 50 when flat or growing, falling to 0 at a 20% seven-day decline.
- `source_verified`: 60 when the source is verified.
- `non_proxy`: 40 when the contract is not a proxy.

## Required and optional inputs
Every component reports a data status, and an unobserved component earns no points. Coverage is the summed weight of the usable components.

| Coverage, or upstream state | What is served | Cached? |
| :--- | :--- | :--- |
| below `MIN_COVERAGE` (0.5) | `score: null`, `band: null`, `status: insufficient`, `reason: coverage_below_minimum` | no |
| at or above 0.5, below 1 | the points actually earned, `status: partial` | 6 hours |
| upstream body unreadable | HTTP 502, `unavailable` | no |

The 0.5 threshold is provisional.

## Intended use
A coarse first screen of public, observable signals about a protocol, read with its pillars, components, coverage and status.

## Uses it must not be put to
- **Not a security review or audit:** it does not analyse admin keys, timelocks, oracle design, governance distribution or contract logic.
- **Not a probability:** not a probability of exploit, loss or failure.
- **Not advice:** not advice to deposit, hold or list.
- **Different scale:** it is not on the wallet scale and not comparable with wallet scores or asset risk ratings.
- **Labelling:** a green band means the listed signals were observed and favourable, nothing more.

## Exclusions
- **Unknown slug:** a slug DeFiLlama does not list gets no score.
- **Unreadable upstream:** answers 502 `unavailable` (`upstream_null_body`, `upstream_malformed_body`, timeout, HTTP error).
- **Coverage below the minimum:** withheld with `coverage_below_minimum`.
- **No primary contract:** a protocol with no primary contract on DeFiLlama has no age and no source components (`no_primary_contract`). It is therefore at most 0.5 coverage.

## Known limitations and failure modes
- **Few signals:** it reads four public signals, so a young, unaudited but sound protocol reads red.
- **Explorer outage:** when DeFiLlama answers and the explorer does not, the route returns a `partial` score at exactly 0.5 coverage and caches it for six hours.
- **Status not carried downstream:** the exposure scanner reads that cached score without its status.
- **Failed read looks like nothing found:** a failed explorer read and an explorer answer of "nothing found" currently look the same.
- **Not pinned by boundary tests:** the component thresholds are not covered by a test of each boundary.

## Fixture summary
This is a legacy model outside the gate, so it has no gate `fixtures` artifact. On main `2bef7707`:

| Suite | What it checks | Result |
| :--- | :--- | :--- |
| `test/protocol-score-status.mjs` | name-only, malformed, null, array, timeout, HTTP 500, observed zero, partial, cache and recovery | 80/80 |
| `test/unavailable-inputs.mjs` | the shared failure table | 97/97 |
| `test/api-contract.mjs` | replays the documented example | 99/99 |

## Validation status
Not yet validated against outcomes. The pillar weights, component points, band floors and the 0.5 coverage threshold are rules chosen by design. They were not fitted to, or tested against, any record of exploits, insolvencies or losses. The score is a rule-based index of observable signals. It does not state a probability of default, loss or exploit.

## Change history
- `legacy-2026`: the fixed-weight composite.
- 2026-12-14: unobserved components earn no points, and the score is withheld below 0.5 coverage. This is served, but not yet registered as its own version.
- This card was added 2026-12-14.

## For maintainers
- The abstaining model is #119 (PR #265). Registering it as a new version is open decision 3 in `docs/data-status.md`; the 0.5 threshold is decision 2 and the partial-score cache decision 8.
- `band()`, `PILLAR_WEIGHTS`, `COMPONENT_WEIGHTS` and `MIN_COVERAGE` are in `worker/lib/protocol-score.js`. `legacy-2026` was registered by #176; its direction was fixed by #180.
- The exposure scanner reading a score without its status is #124. Boundary tests are limited to what #592 covers.
- Outcome validation is #118 and #248. This card was added by #524.
