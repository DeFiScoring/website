# Chain History platform: isolated resources and the production connector (#1875)

**Status: design. Nothing here exists.** No Worker, database, bucket or queue was
created, and nothing may be created from it without the owner's approval of that
action. Parent: #1871.

The Chain History API sells read-only blockchain history. It must not be able to
damage the scoring site: no shared database, bucket, queue or public route, and
no way to take node capacity that scoring needs.

| Part | File |
|---|---|
| What each environment binds | `tools/history/infra/manifest.v1.json` |
| Wrangler configuration | `tools/history/infra/wrangler.jsonc` |
| Worker that refuses everything | `tools/history/worker/index.js` |
| Capacity pools | `tools/history/lib/pools.js` |
| Host agent | `tools/history/agent/agent.mjs` |
| Check | `scripts/history-infra-check.mjs` |
| Suite | `test/history-infra.mjs` |

## Wiring

The difference to today is this table. The left column of every row is new.

| Binding | Type | Today | + dev | + staging | + production | Holds |
| --- | --- | --- | --- | --- | --- | --- |
| `HISTORY_META` | d1 | — | `chain-history-meta-dev` | `chain-history-meta-staging` | `chain-history-meta-production` | segment manifests, watermarks, coverage and pending work; no chain payloads |
| `HISTORY_SEGMENTS` | r2 | — | `chain-history-segments-dev` | `chain-history-segments-staging` | `chain-history-segments-production` | immutable compressed segments under their digest |
| `HISTORY_EXPORTS` | r2 | — | `chain-history-exports-dev` | `chain-history-exports-staging` | `chain-history-exports-production` | customer downloads, rebuilt from segments |
| `HISTORY_INGEST` | queue | — | `chain-history-ingest-dev` | `chain-history-ingest-staging` | `chain-history-ingest-production` | references to new segments |
| `HISTORY_BACKFILL` | queue | — | `chain-history-backfill-dev` | `chain-history-backfill-staging` | `chain-history-backfill-production` | references to bounded height ranges |
| `HISTORY_PAYER` | durable_object | — | `HistoryPayer` | `HistoryPayer` | `HistoryPayer` | one object per payer: credits, caps and idempotency keys (#1882) |
| `HISTORY_CHAIN` | durable_object | — | `HistoryChain` | `HistoryChain` | `HistoryChain` | one object per chain: connector sessions, leases, fencing epoch and capacity pools |
| `HISTORY_AUTHORITY` | service | — | `chain-history-authority-dev` | `chain-history-authority-staging` | `defiscoring` | asks who may read what, before dispatch, on a cache hit and before release (#1881) |

- **Queues** each have a dead-letter queue, named `…-dlq-<environment>`. A message
  is a reference, never a block or a receipt.
- **The site's `wrangler.jsonc` does not change now.** Later it needs one line, a
  service binding to this Worker, and the site has to export `HistoryAuthority`,
  which answers who may read what. Neither exists. Both are shared-path changes
  that need the integrator and the owner.
- **Durable Objects** belong to this Worker. No object is shared with the site or
  with the node controller of #1713.

### What keeps the environments apart

| Risk | What stops it |
|---|---|
| Staging uses a production resource | The check refuses a resource that appears in two environments. At run time the Worker compares the identity stored in its database and buckets with its own environment |
| A production resource of the site is used | The check compares every name and id with `wrangler.jsonc` |
| A deploy without `--env` | The top level binds nothing, so that Worker refuses every request |
| A forgotten binding | The Worker names it and refuses |
| Somebody changes both files together | The manifest has rules of its own: switched off, on hold, one allowed shared service |
| Something becomes public | No route, no `workers.dev` address, no preview address, no schedule |

Queues, services and Durable Objects cannot carry an identity. For those, only the
reviewed configuration counts.

The manifest format of #257 has no Durable Object and no environment `dev`, so this
design has its own file. It uses the same identity marks (`cp_identity` in D1 and
the object `cp-identity` in R2) and the same observation code.

### Off by default

Three switches have to change before a single read leaves the Worker:

1. `hold` in the manifest, which needs every open decision below.
2. `HISTORY_DISPATCH`, which must be exactly `on`.
3. The binding check at run time.

`HISTORY_BACKFILL_STATE` stays `stopped` on its own, so that customer reads can
start without a backfill.

## The connector in production

`tools/connector/run-reference.mjs` talks to loopback addresses only. It stays as
it is, for rehearsals. The production agent is new and uses the same protocol.

```
private node ← host agent ── TLS WebSocket, outbound only ──→ gateway → HistoryChain (one object per chain)
```

| Requirement | Design | Shown by |
|---|---|---|
| The node stays private | The agent accepts only loopback and private addresses as its node. It opens no port | Suite |
| Identity | One Ed25519 key per endpoint, made on the host. The platform key is pinned | Suite, and [the connector design](node-connector.md) §2 |
| Another network | The agent reads network and genesis before it dials, and stops when they differ. The platform checks again | Suite |
| Session expiry | 6 hours, then drain and reconnect | `test/connector.mjs` |
| Reconnect | The wait doubles from 1 second to at most 1 minute, with a random part | Suite |
| A silent line | Given up after 15 seconds, then a new attempt | Suite |
| Replay | A recorded handshake opens no session. A recorded answer cannot answer a new read | Suite |
| Key rotation | The host holds two keys for a while, newest first. Either side may go first | Suite |
| Revocation | The next read ends the session. Without another key the agent stops and waits for a person | Suite |
| Bounded reads | 8 in flight, enforced by the platform and again by the host | Suite |
| A slow read | Does not hold up another one | Suite |
| Stale lease | A new fencing epoch. The late answer of the old host is refused | Suite, with the controller of #259 |
| Lost host | The other host serves. With both lost, the read is refused and no value is given | Suite |

### Capacity pools

One session has 8 slots. None of the pools borrows from another.

| Pool | Slots | Why |
|---|---|---|
| Scoring | 4 | Ratings and alerts come first |
| Customer reads | 3 | |
| Backfill | 1 | Also one queue consumer at a time |

These are proposals, to be set after a measurement (#1884). An idle scoring slot
stays idle. That is the price of a guarantee.

### Packaging the agent

**To be built** after the decisions below:

- **Runtime:** the repository's Node version, as an unprivileged service that is
  restarted after a crash. Exit because of `wrong_network`, `no_key` or
  `credential_revoked` must not restart it: a person has to look.
- **Files:** the key readable by that user only. The configuration holds the endpoint
  id, the platform address, the pinned platform key, the node address and the
  expected network. No secret in an argument or an environment variable.
- **Network:** outbound to one host on port 443, and to the node. Nothing inbound.
- **Release:** a version with a digest. One host at a time: drain, update, check,
  return.
- **Logs:** codes and session ids. No address, key or chain data.

### What is missing before a real session

1. **A public address for the connector.** An agent needs something to dial, and this
   Worker has no public route on purpose. Proposal: a small gateway Worker with its
   own host name that only passes the WebSocket on. It is a decision for the owner.
2. **The Durable Object code.** `HistoryChain` refuses everything today. It has to keep
   used nonces and the session across hibernation (review item H2 in
   [the connector design](node-connector.md)).
3. **The security review** of the connector, which is recorded there as not passed.
4. **Key names in the handshake.** The platform knows one key per endpoint. Rotation
   works without a name, at the cost of one refused attempt.

5. **Noticing a dead line.** A connection that dies without a close is seen only when
   the platform reads or the session expires. The gateway needs a ping.

## Deployment

There is none, and no workflow was added. When the owner approves it, the Worker goes
through the same publisher and change control as the site, one environment at a time,
with `--ready` as a required step before it. The configuration holds no account id.

## Cost

Read on 2 January 2027 from Cloudflare's pages for
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[R2](https://developers.cloudflare.com/r2/pricing/),
[Queues](https://developers.cloudflare.com/queues/platform/pricing/) and
[D1](https://developers.cloudflare.com/d1/platform/pricing/). Workers Paid plan. The
included amounts are shared with everything else on the account.

| Item | Price | What it means here |
|---|---|---|
| Durable Object time | 400,000 GB-s included, then $12.50 per million | See below |
| R2 storage | $0.0185 per GB and month. Subscriptions from before 2027 keep $0.015 until 15 March 2027 | 1 TB is about $18.50 a month. No charge for egress |
| R2 writes and reads | $4.50 and $0.36 per million | Many small segments cost more than few large ones |
| Queues | 1 million operations included, then $0.40 per million | About 3 operations per message |
| D1 | 25 billion rows read and 50 million written included, 5 GB, then $0.75 per GB and month | Metadata only |

**Sockets have to hibernate.** An object that cannot hibernate is charged all the time.
One object per chain, five chains, 30 days:

- 5 × 2,592,000 s × 0.125 GB = 1,620,000 GB-s
- less 400,000 included = 1,220,000, billed as 2 million
- **$25 a month for idle connections**, half of the $50 ceiling the owner approved for
  the whole data plane (#193)

With hibernation this part is close to zero. Timers in the session code prevent
hibernation today.

**Not known:** the size of the history per chain, the traffic, and the cost of the node
hosts. Archive nodes cannot run on Cloudflare, so those hosts are likely the largest
part. #1876 and #1884 measure them. No total is given here.

## Decisions before anything is created

Each is `null` in the manifest, and `--ready` refuses while one is.

| Decision | Options | Proposal |
|---|---|---|
| `region` | No restriction, or a jurisdiction (`eu`, `us`) for [Durable Objects](https://developers.cloudflare.com/durable-objects/reference/data-location/), [R2](https://developers.cloudflare.com/r2/reference/data-location/) and [D1](https://developers.cloudflare.com/d1/configuration/data-location/) | Decide with the privacy terms of #1872. Chain data is public, but the payer records are not. **D1 cannot be changed after it is created**, and a location hint is no guarantee |
| `connector_hostname` | A gateway Worker with its own host name, or a path on the site | The gateway: the site gets no new public surface |
| `monthly_ceiling_usd` | A number | After the first measurement. The $50 of #193 was approved for the scoring data plane, not for this |
| `backfill_daily_read_budget` | A number per chain | After #1876 |

## Draining one chain

One chain at a time. The others keep running.

1. Set the chain to draining, so that it takes no new backfill, then no new customer
   read. Scoring stays until the end.
2. Wait until nothing is in flight. A read that does not finish within its timeout
   ends as `unavailable` and is not charged.
3. Let the ingest queue empty. Look at the dead-letter queue and write down what is in it.
4. Write down the last contiguous block that is published. Coverage must not claim more.
5. End the session, or hand it to the other host.

To return: the agent reconnects, network and checkpoint are compared again, and the
chain opens in the opposite order.

## Backing out

| Situation | Step | Lost |
|---|---|---|
| Wrong data on one chain | Drain that chain and mark its generation as stale | Nothing. Segments are never changed |
| Node capacity needed for scoring | `HISTORY_BACKFILL_STATE` to `stopped`, then `HISTORY_DISPATCH` to `off` | Nothing. Queued references stay until the queue's retention ends, and can be made again from the metadata |
| Worker at fault | Deploy the previous version. Durable Object classes are only ever added, so the previous version still fits | Nothing |
| Key exposed | Revoke the endpoint's key. Its session ends at the next read | One source until the new key is enrolled |
| Leave the product | Switch off, settle open reservations, export what customers are owed, then ask the owner before anything is deleted | What the owner approves |

Turning off this Worker does not touch the site: nothing of the site depends on it.

## Checks

```bash
node scripts/history-infra-check.mjs --ready
```

It lists what blocks provisioning and ends with 1 while anything does.

```bash
npx wrangler deploy -c tools/history/infra/wrangler.jsonc --env=staging --dry-run
```

A dry run bundles the Worker and prints its bindings. It needs no credential and sends
nothing. The suite does this for every environment.

**Not tested:** real WebSockets and hibernation, a real node, Cloudflare itself, and
load. The leases and the lost host use the controller that is on `main`; #1713 changes it.
