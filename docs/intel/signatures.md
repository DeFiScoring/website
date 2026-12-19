# Signed requests and replay protection (INT-018)

Tracking issue: DeFiScoring/website#1086. Scope: the isolated internal
engineering-intelligence pipeline only. Nothing here is a customer-facing
feature, and no production code under `worker/` uses it.

| Artefact | Path |
|---|---|
| Library (Worker-compatible, WebCrypto only) | `tools/intel/lib/signature.js` |
| Versioned contract | `tools/intel/contracts/signed-request.v1.json` |
| Tests (positive, negative, adversarial, contract drift) | `test/intel-signature.mjs` |

Run the tests offline:

```
node --import ./test/lib/net-guard.mjs test/intel-signature.mjs
```

## What it protects against

The pipeline is GitHub Actions → trusted collector → authenticated intel Worker
(INT-013, DeFiScoring/website#1081) → quarantine → processing → signed releases
→ local sync. Each hop between pipeline identities (`collector`, `processor`,
`reviewer`, `release`, `sync`; INT-004, DeFiScoring/website#1072) is a signed
request.

| Threat | Control |
|---|---|
| Forged request | Ed25519 signature over the canonical request; the verifier holds public keys only, so a leaked keyring cannot mint requests |
| Tampered body, path, method or query | All bound into the canonical string; body bound by SHA-256 of the exact bytes |
| Identity spoofing (collector claims to be release) | Each key id is bound to exactly one identity in the keyring; the header identity must match it |
| Cross-audience reuse (a request for the release endpoint replayed at the ingest Worker) | Audience is signed and must equal the verifier's own audience exactly |
| Replay | Timestamp window plus a single-use nonce per key id, reserved atomically |
| Nonce burning (attacker sends junk with a victim's nonce) | Nonce is reserved only after the signature verifies |
| Stale or compromised keys | Keys carry `not_before`/`not_after` and a status; `revoked` fails immediately |
| Canonicalisation ambiguity / injection | Every field validated; line breaks, `..`, dot segments, percent-encoded dots/slashes, non-ASCII and spaces in the path are rejected before signing or verifying |

## Headers

| Header | Content |
|---|---|
| `x-intel-signature` | base64url (no padding) Ed25519 signature, 64 bytes |
| `x-intel-key-id` | key id in the keyring, lowercase token |
| `x-intel-identity` | pipeline identity, must match the key's identity |
| `x-intel-audience` | the receiving service, lowercase token, exact match |
| `x-intel-timestamp` | unix seconds, decimal integer |
| `x-intel-nonce` | base64url of at least 16 random bytes (128 bits) |
| `x-intel-content-sha256` | lowercase hex SHA-256 of the exact body bytes |

Header names are case-insensitive. A header that appears twice (two spellings,
an array value, or a comma-joined `Headers` value) is `malformed`.

## Canonical request

Eleven lines joined with `\n`, in this fixed order: scheme, version, method,
path, query, audience, identity, key id, timestamp, nonce, body digest.

```
intel-ed25519-v1
1
POST
/intel/v1/ingest
batch=42
intel-worker
collector
collector-2026-12
1797000000
q9b0yJk3S2mWd8n1Xv4ZtA
9f2c...64 hex chars...
```

Rules (the contract file is authoritative):

- method is uppercased and must be GET, HEAD, POST, PUT, PATCH or DELETE;
- path starts with `/`, printable ASCII without spaces; no CR/LF, backslash,
  `?`, `#`, `.` or `..` segments, no `..` anywhere, no percent-encoded dot,
  slash or control byte; repeated slashes collapse to one;
- query pairs are decoded, re-encoded per RFC 3986 and sorted by key then
  value (empty line when there is no query);
- audience, identity and key id are lowercase tokens `[a-z0-9][a-z0-9._-]{0,63}`.
  There is no case or whitespace folding: `Intel-Worker` or `intel-worker `
  is rejected as `malformed`, a different token as `wrong_audience`;
- the empty body digest is the SHA-256 of zero bytes
  (`e3b0c442...b855`).

Changing any of this is a new contract version and a new scheme id; the
version 1 contract is never edited in place. `test/intel-signature.mjs` fails
if the module constants drift from the contract file.

## Verification order

`verifyRequest` returns `{ ok: true, identity, key_id, nonce, timestamp }` or
`{ ok: false, reason }`. Steps, in order:

1. **parse** — every header present (`missing_header`) and well-formed,
   canonical string buildable, signature 64 bytes (`malformed`);
2. **key lookup and state** — `unknown_key`, `key_revoked`,
   `key_not_yet_valid`, `key_expired`;
3. **identity bound to key** — `identity_key_mismatch`;
4. **audience** — `wrong_audience`;
5. **timestamp window** — `timestamp_in_future` (beyond `skew_s`, default 300 s),
   `timestamp_expired` (older than `max_age_s`, default 300 s);
6. **body digest** — `body_digest_mismatch`;
7. **signature** — `bad_signature`;
8. **nonce reservation** — `replay`, or `nonce_store_unavailable` if the store
   throws, rejects or is not configured (fail closed).

The reason is the only detail returned. Callers should log it with the key id
and identity and answer the client with a generic 401, not the reason.

### Why the nonce is reserved last

If the nonce were reserved before the signature check, anyone who saw a nonce
(or guessed the format) could send a junk request with it and make the genuine
request fail as a replay. Reserving only after the signature verifies means only
the holder of the private key can consume a nonce. The test suite proves that a
bad signature, wrong audience or body mismatch leaves the nonce unused and the
genuine request then succeeds exactly once.

### Atomicity

`reserve(key_id + ":" + nonce, expires_at, now)` must be a single
create-if-absent: it returns `true` only for the first caller. Two concurrent
verifications of the same request therefore produce one success and one
`replay` (tested with 25 concurrent calls). Only the literal `true` accepts.

`memoryNonceStore()` provides this within one process and is for tests and
local emulation only. Production needs a shared store with an atomic insert —
a D1 table with the reservation id as primary key (`INSERT` fails on
conflict), or a Durable Object per key id. Choosing and provisioning that store
belongs to INT-019 (DeFiScoring/website#1087) and an owner decision; nothing is
provisioned by this change.

Reservations are kept until `timestamp + max_age_s + skew_s`. After that the
timestamp window alone refuses the request, so expired reservations can be
swept.

## Clock skew

Defaults: 300 s forward skew and 300 s maximum age. Signers must run with a
synchronised clock (GitHub-hosted runners and Workers do). Tighten `max_age_s`
for hops that are always immediate; do not widen either value without also
widening nonce retention, which the library derives from them.

## Keyring and rotation

The verifier is configured with a keyring of public keys only:

```json
{
  "collector-2026-12": {
    "identity": "collector",
    "public_key": "<32-byte raw Ed25519 public key, base64url>",
    "not_before": "2026-12-01T00:00:00Z",
    "not_after": "2027-03-01T00:00:00Z",
    "status": "active"
  }
}
```

`public_key` may also be a public JWK `{ "kty": "OKP", "crv": "Ed25519", "x": ... }`.
`validateKeyring` rejects unknown identities and fields, inverted or missing
windows, a public key reused under two key ids, and any private material (a JWK
`d` member or any field named `private*`, `secret*` or `seed*`).

| Status | Signs | Verifies |
|---|---|---|
| `active` | yes | inside `[not_before, not_after)` |
| `retiring` | no | inside `[not_before, not_after)` — the overlap window |
| `revoked` | no | never |

`rotationPlan(keyring, now)` lists keys as `signing`, `verify_only`, `pending`,
`expired` and `revoked`, per identity, and warns when an identity has no signing
key, more than one signing key, or a key ending within seven days or less.

### Rotation runbook

1. **Generate** a new Ed25519 key pair offline or inside the CI secret store
   for the identity (WebCrypto `generateKey({ name: "Ed25519" })`, or any
   Ed25519 tool). The private key goes only into the signer's secret store
   (for example a GitHub Actions secret for the collector). It is never
   committed, pasted into an issue or placed in the keyring.
2. **Publish the public key** in the verifier keyring as `active` with a
   `not_before` no earlier than now and a `not_after` (90 days suggested).
   Run `validateKeyring` and review `rotationPlan` in the change.
3. **Mark the old key `retiring`** in the same change, keeping its
   `not_after` at least one deployment cycle plus `max_age_s` ahead so
   in-flight requests still verify.
4. **Switch the signer** to the new key id and private key.
5. **Watch** for `key_expired` / `bad_signature` on the old key id; once
   none arrive, let the old key pass `not_after` or remove it.
6. Remove expired entries from the keyring on the next change.

### Compromise response

1. Set the compromised key's status to `revoked` and deploy the keyring.
   Revocation takes effect on the next verification; no window applies.
2. Generate and publish a replacement (steps 1–4 above) — there is no overlap
   for a compromised key, so the identity is unavailable until the signer has
   the new secret.
3. Rotate the secret in the signer's store and audit where it was exposed.
4. Review requests accepted under that key id since the suspected exposure
   (identity, key id and nonce are returned on success for logging) and
   re-quarantine anything they delivered.

## Limitations

- Signatures authenticate the hop, not the content's truth: quarantine and
  review still apply to everything a valid identity sends.
- Replay protection is only as strong as the nonce store. The in-memory store
  is per process; a multi-instance Worker needs the shared atomic store from
  DeFiScoring/website#1087 before this is relied on.
- Response signing and release-artefact signing are not covered by this
  request contract.
- The identity list follows the INT-004 claim (DeFiScoring/website#1072),
  which is not merged; if it changes, this contract gets a new version.
- No HTTP wiring is included; the intel Worker (DeFiScoring/website#1081)
  calls `verifyRequest` with its own audience, keyring and nonce store.

## Dependencies

- DeFiScoring/website#1069 — intel pipeline architecture and boundaries.
- DeFiScoring/website#1072 (INT-004) — pipeline identities.
- DeFiScoring/website#1081 (INT-013) — authenticated intel Worker that calls the verifier.
- DeFiScoring/website#1087 (INT-019) — storage, including the production nonce store.
