# Commercial history rights (#1872)

Parent: #1871. The Chain History API would sell chain data. This contract says when one answer may be given. **Today it refuses everything:** no right is recorded, and nothing deployed calls it.

- Record: [`commercial-history-rights.json`](../decisions/commercial-history-rights.json). Readable view and checklist: [`commercial-history-rights.md`](../decisions/commercial-history-rights.md).
- Decisions: `worker/lib/history/commercial-policy.js`. Order of checks: `worker/lib/history/rights-gate.js`.
- Tests: `test/commercial-history-rights.mjs`.

## Why a record of its own

| Existing record | What it decides | Why it gives no right here |
|---|---|---|
| Public terms, section 3 | Visitors may use data for personal, non-commercial purposes | It is a licence to visitors, not a right from a source |
| `rating-source-modes.json` | Which source may feed a rating | An input to a score is not a data feed for sale |
| `source-licences.json` (#195) | Showing and storing market data | No row covers selling chain data |
| `cloudflare-network-admission.json`, `gateway-eligibility.json` (#712, #785, #786) | The strict source mode | Unchanged. The same gateway needs separate rights here |

The module accepts only its own schema, so passing one of these records is refused.

### What the terms read on 29 December say about a paid feed

From the [licence reading](licence-terms-read-2026-12-29.md), as reported there. These sources are not in the record.

| Source in use | Point that matters here |
|---|---|
| PublicNode | Reselling access, "such as an RPC or data API service", needs written consent |
| Etherscan | Names "API proxy, gateway, relay" as prohibited |
| Moralis | The service may not be used "by a third party" |

**So none of these can supply the paid API without a written agreement.** The terms of the Cloudflare gateway, of archive clients and of snapshots have not been read.

## A grant

One row speaks for one part of one source on one chain: source, part, chain, environments, methods, data types, countries, seven rights, retention, handling after the end, dates, version, reviewer role and a public link to the decision.

- **Own nodes need two rows:** the client software and the snapshot. A node synchronised without a snapshot needs a row that records that.
- **Names, labels and prices** need an enrichment source with a row of its own.
- **There is no "all methods" and no open end.** A grant lists its methods and has an expiry date. `worldwide` must be written out.
- **A sandbox grant never serves production.** Production also needs all six release requirements.

## When an answer is refused

Every source of an answer must allow it. One refusal is enough.

| Case | Reason |
|---|---|
| Record invalid, or not approved | `policy_invalid`, `policy_not_approved` |
| No row, or nobody decided | `grant_missing`, `rights_unset`, `<right>_unset` |
| The answer is no | `<right>_refused` |
| Not started, expired or withdrawn | `grant_not_started`, `grant_expired`, `grant_withdrawn` |
| Only for tests | `sandbox_only` |
| Method, data type or country not listed | `method_not_granted`, `data_type_not_granted`, `territory_not_granted` |
| A source that does not say whether it is live or stored | `origin_not_stated` |
| Stored data whose own list of sources differs from what is offered | `parts_mismatch` |
| Production before the terms are ready | `release_requirement_open` |

## Order of checks

1. Decide for each possible source. If none is allowed, stop: **no cache entry is read, no source is called and nothing is charged.**
2. Read the cache. An entry counts only if its own sources are still allowed and a permitted source could have given the same answer.
3. Ask the sources in order. An alternative must be allowed itself.
4. Decide again with the current record, because a source takes time. Then charge, then deliver.
5. If a right ends while the charge is made, nothing is delivered and the result carries `reverse_charge`. #1882 must book it.

**The environment comes from the customer's key, never from the request.** A sandbox request skips the release requirements, so a request that could choose it would avoid them. This is a rule for the gateway (#1881).

## Stored data

Every cache entry, history generation and index keeps the sources, grants and versions it was made under. **Its own record counts,** never what a caller says about it.

- **A withdrawn grant** makes all its generations unpublishable. Publishing one again is refused.
- **A new version** of a grant does not bring them back. It does so only when it lists the earlier version in `covers_versions`.
- **Data stored before its grant began** is refused (`stored_before_grant`). It may be served only when a later version covers the version it was made under.
- **Disposal:** `keep`, `delete`, `keep_internal`, or `hold`. `hold` means that nobody decided: the data is not served and not destroyed.

## To record a right

The owner decides. Then one pull request fills the row, sets `status` and `approval` and runs:

```bash
node scripts/commercial-history-rights.mjs
```

To take a right back, set the row's `state` to `withdrawn`. Serving stops with the version that carries the record.

## Not done here

- No route, meter or storage uses this yet: #1873, #1879 to #1882.
- **Withdrawal needs a release,** because the record is part of the code. A faster switch needs a stored record and so a table, which waits for the migration hold.
- Terms, privacy text, refund rule, incident plan and support promise are not written. They need the answers on the checklist first.
