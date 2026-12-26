# Ranking readiness: 25 and 100 assets (#169, #170, #111, #110)

Code: `worker/lib/ranking-readiness.js`. Tests: `test/source-eligibility.mjs`.

```bash
node scripts/ranking-readiness.mjs --size 100
```

The script lists every record the ranking of that size needs, whether it is there, and who can supply it. `--json` prints the same as data, with every source's [eligibility](source-eligibility.md). `--require` exits 1 while anything is missing.

| Check | Met when | Who |
|---|---|---|
| `declaration.valid` | [`rank-publications.json`](rank-publications.json) has no problem | engineering |
| `declaration.cohort` | The cohort is declared at this size, with a decision | owner |
| `source.<input>.named` | A source is declared for price and for circulating supply | owner |
| `source.<input>.licensed` | Every declared source of that input is `licensed` for the page and the API | owner |
| `source.price.independent` | Enough licensed price sources share no upstream; the number is the source policy's | owner |
| `source.class-matches-register` | No source is declared publishable that the register does not license | engineering |
| `policy.calibrated` | The source policy has no unset threshold | owner |
| `freshness.*` | The price and supply age limits are approved | owner |
| `gates.publication` | Each publication threshold is set, with a decision | owner |
| `expansion.25-50`, `expansion.50-100` | The smaller ranking met every growth threshold for 7 days in a row | owner, then measurement |
| `runtime.*` | Storage for immutable copies, ingestion and the snapshot job are configured and scheduled | owner, engineering |

- **`ready` is not permission to publish.** It means a snapshot may be put to the publication gate. The gate still needs, for that exact content, an independent person's reconstruction and the owner's approval.
- **The script reads this checkout only.** A setting kept outside the repository shows as `not-configured`, even if it exists.
- **Bridged assets:** an asset with a bridged deployment stays withheld until its escrow is recorded (#164). That lowers coverage and does not stop a ranking, so it is not a check here.
- No threshold, source or approval is set by this file, the module or the script.
