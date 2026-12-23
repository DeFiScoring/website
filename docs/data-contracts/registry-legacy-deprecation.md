# Legacy catalog readers: deprecation plan (#159)

The registry (#150) is seeded from the lists below by `scripts/seed-registry.mjs`. The seed report is `registry-seed-report.md`. Until each reader below switches to the registry, its legacy list stays authoritative for that reader. `test/registry-parity.mjs` enforces three things meanwhile:
- the protocol YAML and its hand-mirrored module agree entry by entry;
- the committed seed report matches the lists;
- the seeded registry matches the lists field by field (`registryFieldParity` in `worker/lib/registry-seed.js`). For each token it checks the chain reference, contract, decimals, ticker, display name, issuer and that no underlying link was made. Decimals must be null, because the lists carry none. Issuer means one `issued_by` link, or none when the issuer string names several parties. Underlying is never linked from a ticker. For each protocol it checks the display name and the exact set of contract mappings. One mutation per list (chains, protocols, yield tokens, RWA tokens) and two registry-side mutations (an invented decimals value, a closed contract mapping) must each be reported as drift naming the list, key and field.

No reader is switched by #159. Each switch is its own change, owned by the epic below. The owner epics and milestones are proposals: the epic owners confirm or move them.

| Legacy source | Reader | What it reads | Owner epic | Target milestone |
|---|---|---|---|---|
| `_data/protocols.yml` (via Jekyll's `/assets/data/protocols.json`) | `worker/handlers/exposure.js` catalog fetch and KV cache | Protocol slugs, names, categories, contracts | #116 | M2 |
| `worker/lib/protocols-data.js` (`PROTOCOLS`) | Worker exposure mapping and protocol scoring | Contract → protocol slug; DefiLlama slugs | #116 | M2 |
| `worker/lib/chains.js` (`CHAINS`) | Every chain-aware reader; provider vocabularies | Chain strings → chain ids and provider names | #204 (the chain registry, `0017_provider_registry`) | M2 |
| `worker/lib/defi-protocols.js` (`YIELD_TOKENS`) | `worker/lib/defi.js` re-classification | Yield and receipt token contracts, ticker-named underlyings | #111 | M2 |
| `assets/js/rwa-asset-score.js` (`RWA_TOKENS`) | Browser RWA scoring | RWA token contracts, issuers, categories | #111 and #108 | M2 |
| `watchlists.item` (D1, `0002_watchlists`) | Watchlist endpoints | Stored legacy keys: protocol slug or `chain:contract` | #111 | M2. Resolved on read through `crosswalkLegacy`; stored rows are never rewritten. |
| `_data/scores.yml` | None in the Worker | An empty bootstrap | #84 decides its consumers | n/a |

## Rules until a reader is switched

- A change to a legacy list also needs `node scripts/seed-registry.mjs --report`, because CI fails on a stale report.
- A change to `_data/protocols.yml` must be mirrored in `protocols-data.js`, because CI fails on drift and names the differing slug and field. This check replaces the old "remember to mirror" comment.
- Rows the seed cannot map cleanly stay `mapped-with-warning` or `unmapped`, with the reason in the report. Examples: an underlying named only by ticker, an issuer string naming two parties, a category outside the #151 vocabulary. A steward resolves them (#117); the seed never guesses.
- Rollback: seeded rows carry `recorded_by = seed:registry-159` and event keys `seed159:*`. Nothing outside the registry references them yet.
