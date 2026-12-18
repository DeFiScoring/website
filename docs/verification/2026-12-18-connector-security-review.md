# Independent security review: outbound node connector (#207, #213)

**Reviewer:** session DFS-20261218-S26. It did not author the design or the
reference implementation (session 08 did, in #421 and #688).
**Date:** 2026-12-18. **Base:** `main` @ `2e6340fa`.
**Scope:**
- `docs/architecture/node-connector.md` (design, §1–§10);
- `worker/lib/chain/connector/protocol.js` (platform session);
- `worker/lib/chain/adapters/connector.js` (#205 adapter over a session);
- `tools/connector/reference.mjs` (reference connector);
- `test/connector.mjs` (walk-throughs).

**Method:** reading the code against the design's claims, plus offline
reproductions on synthetic keys and the #206 fixture chain. No node, tunnel,
credential, Cloudflare resource or network host was used.

**Outcome:** the design's structure holds: outbound only, per-endpoint Ed25519
identity, a typed read-only allowlist, one fixed local target, revocation
re-checked on every read, and lineage per session. **One finding is withheld
for private security triage.** It is low severity. Its details are not in this file, the issue threads or
any public branch. It could not be filed from this session, because the session's
GitHub proxy refuses writes to the security-advisory API. **The repository
owner files it** through the repository's private vulnerability reporting,
which is enabled, using the draft prepared by this session. Until that advisory
is triaged and resolved, the review is **not passed**, and the design stays
*not accepted* under #207's acceptance.

## Claims checked

| Design claim | Where | Result |
|---|---|---|
| No inbound connectivity to the owner's network | §1, `reference.mjs` (caller supplies an outbound connection) | Holds |
| One identity per provider-chain endpoint; a key for chain X cannot act as Y | §2, `onHello` endpoint check, `test/connector.mjs` scenario 9 | Holds |
| Platform authenticates the connector (signature over both nonces, session id, network identity, time) | §2, `onAuth` | Holds |
| Connector authenticates the platform (pinned key) | §2, `reference.mjs` | Withheld pending private triage |
| Replay protection | §2, nonce store, platform nonce bound into the auth signature | Holds within one Durable Object instance. See H2 for state across eviction |
| Operation allowlist identical to #205 | §3, `OPERATIONS`, `LOCAL_ALLOWLIST` | Holds (cross-referenced, not restated) |
| Caller-supplied target refused on both sides | §3, `TARGET_KEYS`, `hasTargetKey` | Holds for the listed keys. Hardening H1 |
| Revocation closes the session and is re-checked on every read | §4, `request()` | Holds. A revocation recorded while idle takes effect at the next read, or immediately through `revoke()` |
| Connector values are untrusted | §5, `adapters/connector.js` closed error set, token-shaped detail, #205 shape and pinning checks | Holds |
| Logs carry no key material or URLs | §5, event fields; `test/connector.mjs` log scan | Holds |
| Each threat has a mitigation or a residual-risk statement | §7 | Holds. §7's "Replay: none identified" now reads "see H2" |

## Hardening items (not vulnerabilities; public)

- **H1. The request shape is a denylist.** `request()` forwards the caller's
  object except for nine named target keys. The local side ignores unknown
  keys and its address is fixed, so nothing can be redirected today. An
  allowlist of request fields per operation, taken from `OPERATIONS[op]`,
  would keep it that way if a later local adapter honoured a new field.
- **H2. Session state across Durable Object hibernation.** The selected
  option A relies on the Hibernation WebSocket API. Cloudflare's lifecycle
  page says hibernation discards in-memory state while the socket stays
  connected. It also says pending `setTimeout` callbacks prevent hibernation.
  Today the platform session keeps its state, `servingAt`, pending reads and
  the nonce store in memory, and it uses timers for the handshake, the
  per-request timeouts and the drain poll. The platform wiring slice must
  persist the session attachment (session id, endpoint id, serving time)
  and the nonce window in Durable Object storage. It must also treat a
  woken socket with no attachment as unauthenticated. The design now
  records this in §1 and §10.
- **H3. Option B message size.** Queues caps a message at 128 KB, below this
  protocol's 256 KiB frame. If option B is ever used, the frame limit must
  fall to fit, or responses must be stored by reference.

## Not covered by this review

- No penetration test, and no review of a deployed Worker route or Durable
  Object. Neither exists (#200, #193).
- No review of connector packaging, key storage on the owner's host, or TLS
  termination. These are infrastructure prerequisites in #115 and #202.
- Simulated compatibility only. Nothing here verifies a live network or a
  real node.
