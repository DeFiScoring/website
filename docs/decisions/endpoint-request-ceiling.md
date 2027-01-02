# Proposal: a daily request ceiling per endpoint, shared by all Worker instances (#212, scope 5)

**Status: proposal, 2 January 2027. Nothing here is decided, stored or deployed.**

## What works without this

`worker/lib/chain/request-limits.js` applies the limits of the registry row to every request of the chain reader, for
own and hosted nodes and for the managed providers. A limit that nobody set is not enforced, and the endpoint's status
names it under `limits.unset`.

| Limit | Registry field | Counted |
|---|---|---|
| Rate | `rate_requests`, `rate_interval_s`, `rate_burst` | in each Worker instance |
| Concurrency | `rate_concurrency` | in each Worker instance |
| Batch size | **none** | no run-time path sends a batch to an endpoint, so there is nothing to bound yet |
| Daily ceiling | **none** | needs a counter that all instances share; **none exists** |

Many instances run at once. So a rate or a concurrency limit is a limit per instance, not for the endpoint as a whole.

The code already reads `daily_request_ceiling` and `batch_max` from the row, and takes a counter. A ceiling without a
counter that answers counts as spent, and the next source is asked.

## What needs a migration

1. Two nullable fields on `provider_endpoints`: `daily_request_ceiling` and `batch_max`, each above 0. No default, no
   value for existing rows. They also go into the fields an operator may change, so a change is audited.
2. A shared counter, in one of these forms.

| | A table in D1 | A Durable Object per endpoint |
|---|---|---|
| How | one row per endpoint and UTC day; one statement adds and returns the total | one object adds in memory and stores |
| New resource | a table | a binding and a class |
| Cost per request | one more D1 write; egress already makes one or more reads | one more subrequest |
| Could also hold | the counts for cost tracking (#118) | a rate and a concurrency limit for the whole endpoint |
| Weak point | many writes to one row at busy times | a new kind of deployment step to approve |

KV is not suitable: it has no atomic add, and another location can read an old value for a while.

**Recommendation: the table.** It needs one migration and no new resource, and the same rows give the daily counts for
cost tracking. If a ceiling for rate and concurrency over all instances is wanted too, the Durable Object is the better
choice.

## Questions for the owner

1. Table or Durable Object?
2. Which ceiling has each endpoint? None is proposed here. It follows from the contract with the provider.
3. A managed provider has one key for all chains, but one registry row per chain. Is the ceiling per row enough, or must
   it be for the key?

The migration waits for the migration hold, and its number is given out on #200.
