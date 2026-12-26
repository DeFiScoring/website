# Outbound node connector: design (#207)

**Status:** option A limits in §1 were read from Cloudflare's documentation on
2026-12-16 (Europe/Istanbul). Option B and C facts and the hibernation billing
rule were read on 2026-12-18 (UTC). An independent review is recorded in
[`docs/verification/2026-12-18-connector-security-review.md`](../verification/2026-12-18-connector-security-review.md)
(S26). It withholds one low-severity finding for private security triage, so
the review is **not passed**. The design stays not accepted until that finding
is triaged and resolved (see §10).

**Reference implementation:** #213 (`worker/lib/chain/connector/protocol.js`,
`worker/lib/chain/adapters/connector.js`, `tools/connector/reference.mjs`,
`test/connector.mjs`).

A private node never opens an inbound port and never exposes an RPC URL.
Instead, a small connector process beside the node dials out to the platform,
which runs on Cloudflare. It authenticates as exactly one registry endpoint
(#204) and serves only the typed read-only operations (#205).

Today the only way to add a source is a URL that the Worker calls directly,
with a generic JSON-RPC body and no identity check
(`worker/lib/providers.js:168-198` at `bc3abb18`).

## 1. Topology and transport options

**Platform limits read 2026-12-16 (Europe/Istanbul)** from the pages linked
below. These are the published limits on that date, not a capacity plan.
Where a figure will be needed for a real deployment it still reads "to be
set after baseline measurement" (#202).

| Limit | Published value | Source |
|---|---|---|
| WebSocket message size (received) | 32 MiB | [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Durable Object CPU per request | 30 seconds default, configurable to 5 minutes of active CPU | same |
| Simultaneous outgoing connections per request | 6 | same |
| Durable Object storage (SQLite, per object) | 10 GB on Workers Paid | same |
| Workers CPU per HTTP request | 10 ms (Free); 5 minutes, default 30 seconds (Paid) | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Subrequests per invocation | 50 (Free); 10,000, configurable up to 10,000,000 (Paid) | same |
| WebSocket hibernation | Hibernation API is the recommended Durable Object WebSocket API; idle objects can sleep without disconnecting clients | [Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) |
| Plan | Durable Objects are on Workers Free (SQLite backend only) and Workers Paid | Durable Object limits |

A hard cap on concurrent WebSockets per Durable Object is not stated on the
limits page read above. The WebSocket guide says one object can connect
thousands of clients. That is not a budget for this design.

**Hibernation and billing (read 2026-12-18 UTC):**

| Fact | Source |
|---|---|
| Duration is billed while an object is active or idle but unable to hibernate. Calling `accept()` (standard WebSocket API) bills for the whole time the socket is connected. The Hibernation API stops duration charges once handlers finish. | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| An object hibernates only when no `setTimeout`/`setInterval` callback is pending, no I/O is unfinished, no outbound connection is open, the standard WebSocket API is not used, and no request is in progress. It hibernates after about 10 seconds idle. In-memory state is discarded, and hibernated WebSockets stay connected. | [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) |
| Hibernation applies only when the object is the WebSocket server, which is the case for option A: the connector dials in. | [Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) |

Consequence for the wiring slice (review item H2): session attachment and the
nonce window must be persisted in Durable Object storage. Timers must be
cleared when the session is idle, or the object never hibernates.

### Option A: connector-initiated long-lived session (selected)

The connector holds an outbound WebSocket to a Worker route. A Durable Object
per endpoint owns the session (binding type per #193).

- **How requests reach the connector:** they are sent down the open socket.
- **On disconnect:** in-flight reads fail as `unavailable`, and the router (#205)
  falls back to another source.
- **Ordering:** each request carries a correlation id, so responses may arrive
  out of order.
- **Back-pressure:** an in-flight cap per session.
- **To confirm:**
  - the WebSocket message size limit (received and sent);
  - WebSocket hibernation support and how idle connections are billed;
  - concurrent WebSockets per Durable Object;
  - Durable Object CPU and duration limits;
  - plan availability.
- **Docs to read:**
  - https://developers.cloudflare.com/durable-objects/best-practices/websockets/
  - https://developers.cloudflare.com/durable-objects/platform/limits/
  - https://developers.cloudflare.com/workers/platform/limits/

### Option B: connector polls a work queue

The connector polls for pending reads over HTTPS (for example from Queues or
from Durable Object storage) and posts results back.

- **On disconnect:** work waits until its deadline, then times out.
- **Back-pressure:** the poll batch size.
- **Latency:** at least one poll interval per read. That is acceptable for batch
  ingestion, not for interactive reads.
- **Published limits (read 2026-12-18 UTC, [Queues limits](https://developers.cloudflare.com/queues/platform/limits/)):**
  - message size 128 KB, below this protocol's 256 KiB frame, so the frame
    limit would have to fall (review item H3);
  - consumer batch at most 100 messages; batch wait at most 60 s;
  - 5,000 messages per second per queue, including pull consumers over
    HTTP (changelog 2025-04-17);
  - retention configurable up to 14 days on Workers Paid, fixed at 24 hours
    on Workers Free;
  - consumer wall time 15 minutes, CPU configurable to 5 minutes;
  - pull-consumer visibility timeout up to 12 hours.
- A pull consumer outside Cloudflare authenticates with a Cloudflare API token
  that has queue read and write permissions. That would put an account-level
  token on the owner's host, which is broader than this design's per-endpoint
  key.

### Option C: a Cloudflare-provided private connectivity product

Examples are a tunnel daemon beside the node, or private-network access from
Workers. The platform calls the node through the product.

- This removes the custom session layer.
- In exchange it adds a product dependency, and reachability broader than one
  typed operation set unless it is restricted separately.
- **What the documentation says (read 2026-12-18 UTC):**
  - [Workers VPC](https://developers.cloudflare.com/workers-vpc/) lets a
    Worker reach private services through a Cloudflare Tunnel (`cloudflared`
    beside the service, outbound only). It is available on Free and Paid
    plans. It is **in beta**, and features and APIs may change before
    general availability.
  - A [VPC Service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/)
    binding is scoped to one host and port. A [VPC Network](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)
    binding reaches anything behind the tunnel, with the destination chosen at
    run time.
  - Creating VPC Services needs the Connectivity Directory Admin role; binding
    to one needs Connectivity Directory Bind.
- A VPC Service narrows reachability to one host and port. It still forwards
  every JSON-RPC method the node exposes, so the typed operation set would
  have to be enforced by the Worker alone. A per-request limits page for
  Workers VPC was not found on this date.

### Decision

**Option A is selected.** It is the only option that:

- needs no inbound connectivity and no extra product;
- keeps the allowlist enforced on both sides;
- serves interactive reads with no poll latency;
- runs end to end against the simulator in-process.

**Option B is kept** as the fallback if hibernation or the Durable Object limits
rule out long-lived sockets on the chosen plan.

**Option C is rejected** for now, for four reasons:
- it grants network reachability (one host and port at best) rather than an
  operation set;
- the Worker-side product (Workers VPC) is in beta;
- it adds a product dependency before any private node exists;
- it cannot be exercised offline.

It is recorded in #115 as a later prerequisite to re-evaluate.

## 2. Identity and authentication

**One connector identity per provider-chain endpoint.** A key enrolled for
chain X cannot authenticate as chain Y's endpoint (tested).

**Long-lived key:** an Ed25519 key pair generated on the connector host.
- The private key never leaves that host.
- Only the public key is enrolled (#210, #214 enrollment). It is stored by
  reference, like other credentials.

**Platform key:** an Ed25519 key held as a Worker secret. Its public key is
pinned in the connector configuration at enrollment.

**Mutual authentication.** Payloads are domain-separated by direction, so a
signature cannot be reflected:

```
C→P hello     { v, endpointId, connectorNonce, ts }
P→C challenge { sessionId, platformNonce, ts, sig_P("challenge"|endpointId|connectorNonce|platformNonce|sessionId|ts) }
C→P auth      { sessionId, network{networkId,genesisHash}, ts, sig_C("auth"|endpointId|connectorNonce|platformNonce|sessionId|networkId|genesisHash|ts) }
P→C ready     { sessionId, limits }
```

**Session credential.** The session *is* the authenticated socket. There is no
bearer token that could be replayed elsewhere. A new connection always
re-authenticates.

**Network identity binding.** The auth message signs the network id and genesis
hash that the node reports. A mismatch with the registry's expected values
closes the session as `wrong-network`.

**Replay protection:**
- The connector nonce is single-use within a TTL of twice the skew window.
- The platform nonce is fresh per challenge and bound into the auth signature
  together with the session id.

**Clock skew:** `ts` must be within ±60 s on both sides. The connector checks
the challenge's `ts`, and the platform checks hello and auth.

## 3. Authorization

**Operation set:** the platform sends only the typed operations from #205's
`OPERATIONS` (`worker/lib/chain/interface.js`). The set is cross-referenced
there, not restated here.
- The connector enforces the same set locally, minus the index operations,
  which a plain node cannot answer.
- Anything else is answered `unsupported` and never reaches the node.

**Target:** the connector forwards to ONE local node address from its own
configuration. A request carrying any target-like key (`TARGET_KEYS`) is
refused on both sides.

**Protocol limits.** These are this design's own values, set below any platform
limit once that limit is confirmed:

| Limit | Value |
|---|---|
| Message size | 256 KiB |
| In-flight requests per session | 8 |
| Request timeout | 10 s |
| Handshake timeout | 10 s |
| Session duration | 6 h, then drain and reconnect |

**Rate:**
- Platform side: the egress budget per endpoint (#210).
- Connector side: the in-flight cap; the node is never asked more than the
  platform sends.

## 4. Revocation and rotation

**Revoking one endpoint's credential** (#210):
- closes that endpoint's live session immediately;
- fails its in-flight reads as `unavailable/revoked`;
- refuses the next hello before any challenge is sent.

The credential state is re-checked:
- at hello;
- at auth;
- on every request, so a revocation recorded by another isolate takes effect
  on the next read.

Other endpoints' sessions are untouched (tested with two chains).

**Rotation:** enrol the new public key as a new credential version, then revoke
the old one. The connector reconnects with the new key.

## 5. Lineage and integrity

Every result carries:
- the endpoint id;
- the block number and hash (from #205 pinning);
- the session id, through `onObservation`.

Session start and end are recorded as events containing ids, state and reason
only.

After a disconnect, the interrupted read is retried on the new session. Stored
block ranges are then contiguous, with no gap or overlap, and each range names
the session that supplied it (tested).

Logs never contain key material or node URLs (pattern scan in
tests).

Connector values are untrusted:
- #205's shape and pinning checks apply;
- an unknown error code becomes `malformed`;
- free-text detail is replaced.

Correctness against a lying node comes from shadow comparison (#214), not from
trust.

## 6. Failure behaviour

| Failure | Outcome |
|---|---|
| Disconnect | In-flight reads → `unavailable`, the router falls back, the connector reconnects with backoff. |
| Slow node | `timeout` per request; the late response is ignored. |
| Saturated session | `rate_limited`, retryable. |
| Partial or garbled response | `malformed`. |
| Oversized response | The connector answers `malformed/oversized`. A connector that sends an oversized frame anyway is in protocol violation: the frame is dropped unparsed and the session ends. |
| Wrong network after a node rebuild | Refused at the next auth, and on every read through the identity check. The endpoint is quarantined (#204). |

Staleness reaches users through endpoint health (#209), and checkpoint failover
follows #208.

## 7. Threat model

| Threat | Mitigation | Residual risk |
|---|---|---|
| Stolen connector key | Revocation (§4). The key is per endpoint, so the blast radius is one chain. The key can only serve reads, not request them. | Reads from the attacker's node until revoked. Shadow comparison (#214) catches diverging data. |
| Malicious or compromised node returning false data | Pinned results, the identity binding, and shadow and canary comparison before serving (#214). | A node that is consistent but wrong on unshadowed reads; its exposure is limited by traffic share. |
| Compromised platform credential (Worker secret) | The connector pins the platform key and serves only allowlisted reads to one local address. | The attacker can read through the connector's chain data, which is public data. |
| Replay | Nonces, the session-bound signature, and the skew window. | Within one Durable Object instance, none identified. Across hibernation or eviction, the in-memory nonce window is lost until the wiring slice persists it (review H2). A replayed hello then yields only a fresh challenge, because the auth signature binds the new platform nonce. |
| Denial of service | In-flight cap, message size cap, timeouts, and router fallback. | Loss of one source's availability. |
| Relay abuse (using the connector to reach other hosts) | One fixed local target, target keys refused on both sides, and no write, debug or admin methods. | None identified. |

Sensitive findings go to private security triage, not to this document.

## 8. Operational footprint for the owner

**Beside the node:**
- the connector process (Node.js, the reference implementation);
- its key file, with permissions restricted to the connector user;
- a configuration holding:
  - the endpoint id;
  - the platform URL and pinned public key;
  - the local node address.

**No secret goes in a committed file.** The key is generated on the host at
enrollment, and only the public half is sent.

**Upgrades:** upgrade, restart and reconnect. A planned drain (#259) moves
traffic first.

## 9. Walk-throughs (each asserted in `test/connector.mjs`)

| # | Scenario | Expected outcome |
|---|---|---|
| 1 | Clean session | `serving`; #205 conformance kit passes; parity (#215) with the simulator adapter at the finalized block; reads attributed to endpoint and session. |
| 2 | Disconnect mid-request, then reconnect | The in-flight read is `unavailable/disconnected`; the retry after reconnect gives contiguous block ranges, each naming its session. |
| 3 | Revoked while serving | The in-flight read is `unavailable/revoked`; the session ends as `revoked`; reconnect is refused at hello; a revocation recorded only in the store is enforced on the next read. |
| 4 | Wrong genesis at connect | The session ends as `wrong-network`; no data read is forwarded. |
| 5 | Replayed handshake | A replayed hello gives `nonce_replay`; a captured auth replayed after a fresh hello gives `bad_signature`; a skewed clock is refused; an impostor platform is refused by the connector. |
| 6 | Oversized response | `malformed/oversized` from the connector, and the session keeps serving. A frame over the platform limit ends the session. |
| 7 | Non-allowlisted operation | The platform cannot express it; the connector refuses it locally; nothing reaches the node. |
| 8 | Caller-supplied target | Refused by the platform before sending, and by the connector for every target key. |
| 9 | Two connectors for two chains, one revoked | The other stays `serving` with unchanged results. One chain's key cannot authenticate as the other endpoint. |
| 10 | Connector as its own process over loopback TCP | The handshake completes across the process boundary; a read equals the simulator at the same block; revocation closes the session and the process exits; a new process with the revoked identity is refused before serving; the process log names ids and reasons only. |

Limits are also tested: back-pressure, timeout, drain and session duration.
`test/connector.mjs` checks this table against itself: every row has at least
one check whose name starts with its number, and every numbered check has a row.

## 10. Open items

- Cloudflare limits for option A are recorded in §1 (read 2026-12-16). Option B
  and C facts and the hibernation rules were read on 2026-12-18.
- **Independent review: recorded, not passed** (S26, 2026-12-18,
  `docs/verification/2026-12-18-connector-security-review.md`).
  - One low-severity finding is withheld for private security triage. The
    owner filed it through private security triage on 2026-12-18.
  - Hardening items H1–H3 are public and are tracked in the review record.
  - The design is accepted only once the withheld finding is resolved and the
    review is marked passed.
- **Durable Object wiring must persist session state across hibernation**
  (review item H2): session attachment, nonce window, and no idle timers.
- **Platform wiring in a later slice** (through #200 and #193):
  - the Worker route and Durable Object binding, in non-production
    configuration first;
  - `docs/ops/connector-local.md`.
- Real deployment prerequisites (host packaging, a TLS endpoint name, key
  storage on the owner's host) go to "Later infrastructure prerequisites" in
  #115.
