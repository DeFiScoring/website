# Source eligibility (#195, #114, #161)

Code: `worker/lib/source-eligibility.js`. Register: [`source-licences.json`](source-licences.json). Tests: `test/source-eligibility.mjs`.

`sourceEligibility(register, source, { now, channels, attests })` answers one question: may this provider's data be published? By default it asks about the two places a published rank is served, `page` and `api`.

| Status | Meaning | Register rows that give it |
|---|---|---|
| `licensed` | In force and covers every channel asked for | `active` or `expiring`, inside its dates, with a wide enough `redistribution` |
| `restricted` | A decision exists but does not cover this use now | `redistribution` too narrow, or the end date has passed |
| `under_review` | Nobody has decided | `proposed`, `under_review`, not yet in force, not in the register, or an invalid register |
| `rejected` | The owner said no, or ended the licence | `rejected`, `terminated` |

- **It grants nothing.** `licensed` is exactly what the publication gate accepts; the test compares the two over every state, class and date.
- **Several rows for one source:** the worst one decides, because the gate needs all of them to permit. When a licence is replaced, remove the old row.
- **`rejected` is a new register state.** It needs a `decision_ref` and `redistribution: none`.

## Boundaries reported with the status

- **Redistribution:** `channels` lists `page`, `export` and `api`, each `permitted` or with the reason it is not. `attributions` is the text to show where the data appears.
- **Freshness:** `freshness` gives, per input the source supplies, when a value is stale and when it is withheld, from `worker/lib/freshness.js`. `approved: false` means nobody has signed the number off. An input with no budget is `null`.
- **Independence:** `independentCount(register, sources)` is the largest number of sources that share no upstream. Two names for one upstream count once.

## Using it when storing provider data

Ingestion (#144, #114) may ask with `channels: ['page']`, or any other list, before it treats a source as publishable. Storing raw responses is a separate right (requirement R6 in [source-licences.md](source-licences.md)). The register does not record it, so no status here allows it.
