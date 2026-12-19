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

The controls hold only as far as the right-hand column: a control is not a
guarantee where its dependency is not met.

| Threat | Control | Depends on |
|---|---|---|
| Forged request | Ed25519 signature over the canonical request; the verifier holds public keys only, so a leaked keyring cannot mint requests | the private key staying in the signer's secret store |
| Tampered body, path, method, query or Content-Type | All bound into the canonical string; body bound by SHA-256 of the exact bytes | the caller passing the path, query and Content-Type the service actually routes and parses on (see "Wiring rules") |
| Identity spoofing (collector claims to be release) | Each key id is bound to exactly one identity in the keyring; the header identity must match it | a keyring loaded with `loadKeyring` |
| Cross-audience reuse (a request for the release endpoint replayed at the ingest Worker) | Audience is signed and must equal the verifier's own audience exactly | each service configuring its own audience |
| Replay | Timestamp window plus a single-use nonce per key id | a nonce store whose `reserve` is atomic across every instance that shares the keyring (the in-memory store is per process only; the shared store is INT-019) |
| Nonce burning (attacker sends junk with a victim's nonce) | Nonce is reserved only after the signature verifies | — |
| Stale or compromised keys | Keys carry `not_before`/`not_after` and a status; `revoked` fails as soon as the updated keyring is deployed | the keyring deployment, not the library |
| Weak keys in the keyring | Small-order and non-canonical public keys are refused by `validateKeyring` and at verification | — |
| Signature malleability | Scalars `S >= L` are rejected before WebCrypto is called | — |
| Canonicalisation ambiguity / injection | Every field validated; query canonical form is injective over the parsed pairs; the path is signed exactly as received; line breaks, `//`, `..`, dot segments, percent-encoded dots/slashes, non-ASCII and spaces in the path are rejected | — |
| Verifier misconfiguration (window from an unset env var, wrong audience) | Windows must be integers in `[0, 900]`, audience a token, keyring an object, clock parsable; otherwise `invalid_config` before the request is examined | — |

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

The request's own `content-type` header is also bound (canonical line
`content_type`). It is optional: a request without one binds the empty line.
`signRequest({ content_type })` returns the `content-type` header it signed and
the sender must send exactly that. There is deliberately no separate
`x-intel-content-type` header: a second copy could disagree with the
`Content-Type` the service actually parses the body as. `verifyRequest` reads
`content-type` from `headers` unless an explicit `content_type` is passed.

## Canonical request

Twelve lines joined with `\n`, in this fixed order: scheme, version, method,
path, query, audience, identity, key id, timestamp, nonce, content type, body
digest.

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
application/json
9f2c...64 hex chars...
```

Rules (the contract file is authoritative):

- method is uppercased and must be GET, HEAD, POST, PUT, PATCH or DELETE
  (`fetch` normalises the standard methods to uppercase the same way, so
  `post` verifies as `POST`);
- path is signed exactly as received, never rewritten. It starts with `/`,
  printable ASCII without spaces; no CR/LF, backslash, `?`, `#`, `//`
  (repeated slashes are rejected, not collapsed: routers and URL parsers
  disagree about them), `.` or `..` segments, no `..` anywhere, no
  percent-encoded dot, slash or control byte;
- query: see "Query canonical form" below;
- content type: the lowercased `type/subtype`, optionally followed by
  `;charset=<lowercased value>`; any other parameter (for example
  `boundary`) or an unparsable value is `malformed`; empty when absent.
  `application/json` and `application/json; charset=utf-8` are different
  bindings;
- audience, identity and key id are lowercase tokens `[a-z0-9][a-z0-9._-]{0,63}`.
  There is no case or whitespace folding: `Intel-Worker` or `intel-worker `
  is rejected as `malformed`, a different token as `wrong_audience`;
- the empty body digest is the SHA-256 of zero bytes
  (`e3b0c442...b855`).

### Query canonical form

The canonical query is built from the `[name, value]` pairs the service will
read, so that two queries share a canonical form **if and only if** the
service reads the same values, in the same order, for every name.

Accepted inputs (anything else, including `Map`, objects with a non-plain
prototype, array values and non-string values, is `malformed` — a query is
never silently dropped):

| Input | Parsed as |
|---|---|
| string | the raw query, with or without one leading `?`, parsed with `application/x-www-form-urlencoded` rules exactly as `URLSearchParams` reads it |
| `URLSearchParams` | its entries, in order |
| array | `[name, value]` pairs of strings |
| plain object | own keys with string values (prototype `Object.prototype` or `null`) |

String parsing follows `URLSearchParams`, so the signed view equals the
server's parsed view:

- `+` is a space (`q=a+b` is `a b`, `q=a%2Bb` is `a+b`);
- `k` and `k=` are both the pair `["k", ""]` and canonicalise identically,
  because the server cannot tell them apart either;
- empty pairs (`a=1&&b=2&`) are skipped, as `URLSearchParams` skips them;
- unlike `URLSearchParams`, a malformed percent escape (`%zz`, `%2`) or
  invalid UTF-8 (`%C3`) is `malformed` instead of passed through or replaced.

Every name and value is then re-encoded with one strict encoding (RFC 3986
unreserved `A-Z a-z 0-9 - . _ ~` kept, every other UTF-8 byte as `%XX` with
uppercase hex), joined as `name=value` with `&`, and **stably sorted by encoded
name only**. Repeated names keep their relative order:
`limit=10&limit=1000` and `limit=1000&limit=10` are different requests
(`URLSearchParams.get` returns the first). Different names may be
interleaved in any order. The test suite checks this property over 4000
random pair lists, and checks string, `URLSearchParams` and pair-list inputs
against `URLSearchParams`' own parse.

Changing any of this is a new contract version and a new scheme id; the
version 1 contract is never edited in place. (Version 1 was revised during
review, before it was ever deployed or released: the content type line, strict
query encoding, raw paths and window ceilings were added then. It keeps
version 1 because no signer or verifier ever used the earlier draft.) `test/intel-signature.mjs` fails
if the module constants drift from the contract file.

## Verification order

`verifyRequest` returns `{ ok: true, identity, key_id, nonce, timestamp }` or
`{ ok: false, reason }`. Steps, in order:

0. **config** — `skew_s` and `max_age_s` integers in `[0, 900]`, audience a
   lowercase token, keyring an object, clock parsable; otherwise
   `invalid_config` (fail closed, nothing about the request is examined and no
   nonce is consumed);
1. **parse** — every header present (`missing_header`) and well-formed,
   canonical string buildable (query, path and content type included),
   signature 64 bytes with scalar `S < L` (`malformed`);
2. **key lookup and state** — `unknown_key`, `key_revoked`,
   `key_not_yet_valid`, `key_expired`;
3. **identity bound to key** — `identity_key_mismatch`;
4. **audience** — `wrong_audience`;
5. **timestamp window** — `timestamp_in_future` (more than `skew_s` ahead,
   default 300 s), `timestamp_expired` (more than `max_age_s` old, default
   300 s). Both bounds are inclusive: `t + skew_s` and `t - max_age_s` are
   accepted, one second beyond is rejected;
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

Reservations are kept until `timestamp + 1800` s — the contract ceilings
(`max_age_s` ≤ 900 plus `skew_s` ≤ 900), **not** the local verifier's window.
Verifiers with different windows may share one store: a request accepted by a
tight verifier (say 10 s) must still be a replay for a default (300 s)
verifier after the tight one has swept. The extra `skew_s` ceiling covers
verifier clocks that disagree. After that point no conforming verifier
accepts the timestamp, so expired reservations can be swept.

## Clock skew

Defaults: 300 s forward skew and 300 s maximum age. Both must be integers
between 0 and the contract ceiling of 900 s; anything else — a string from an
environment variable, `NaN`, `undefined` coerced with `Number()`, a negative
or fractional value, or more than 900 — makes every request fail with
`invalid_config`. Signers need a synchronised clock (NTP); GitHub-hosted
runners and Workers normally have one, but this is an assumption, not
something the library checks. Tightening `max_age_s` for hops that are always
immediate shrinks the replay window; it does not change nonce retention,
which is fixed by the ceilings. Widening beyond 900 s requires a new contract
version.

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

`public_key` may also be a public JWK `{ "kty": "OKP", "crv": "Ed25519", "x": ... }`
with optional `alg` (`EdDSA` or `Ed25519`), `use` (`sig`), `kid` and
`key_ops` (`["verify"]` only); any other member or value is rejected.
`validateKeyring` rejects unknown identities and fields, inverted or missing
windows, a public key reused under two key ids (raw or JWK), non-canonical
key encodings, small-order points (all-zero, the identity `01 00…00` and the
other points of order 2, 4 and 8), and any private material (a JWK `d` member
or any field named `private*`, `secret*` or `seed*`).

**Load keyrings with `loadKeyring(keyring)`.** `verifyRequest` does not run
`validateKeyring` on each request: it fails closed on entries it cannot use
(unknown status, unparsable window, unsupported or weak key → `unknown_key`),
but it does not detect a key reused across identities or stray private
material. `loadKeyring` validates, throws with the full error list on any
problem, and returns a deep-frozen copy so the keyring cannot be changed after
loading. Load once at startup and pass the result to every `verifyRequest`.

| Status | Signs | Verifies |
|---|---|---|
| `active` | yes | inside `[not_before, not_after)` |
| `retiring` | no | inside `[not_before, not_after)` — the overlap window |
| `revoked` | no | never |

`rotationPlan(keyring, now)` lists keys as `signing`, `verify_only`, `pending`,
`expired`, `revoked` and `invalid`, per identity, and warns when an identity has
no signing key, more than one signing key, a key ending within seven days or
less, or an `invalid` entry (unknown status, missing, unparsable or inverted
window). An invalid entry is never classified as `signing`.

### Rotation runbook

1. **Generate** a new Ed25519 key pair offline or inside the CI secret store
   for the identity (WebCrypto `generateKey({ name: "Ed25519" })`, or any
   Ed25519 tool). The private key goes only into the signer's secret store
   (for example a GitHub Actions secret for the collector). It is never
   committed, pasted into an issue or placed in the keyring.
2. **Publish the public key** in the verifier keyring as `active` with a
   `not_before` no earlier than now and a `not_after` (90 days suggested).
   Run `loadKeyring` (or `validateKeyring`) and review `rotationPlan` in the
   change.
3. **Mark the old key `retiring`** in the same change, keeping its
   `not_after` at least one deployment cycle plus `max_age_s` ahead so
   in-flight requests still verify.
4. **Switch the signer** to the new key id and private key.
5. **Watch** for `key_expired` / `bad_signature` on the old key id; once
   none arrive, let the old key pass `not_after` or remove it.
6. Remove expired entries from the keyring on the next change.

### Compromise response

1. Set the compromised key's status to `revoked` and deploy the keyring.
   Revocation takes effect for every verification after the updated keyring
   is deployed; no overlap window applies.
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

### Wiring rules for the caller

- Pass `path` as `new URL(request.url).pathname` and `query` as
  `new URL(request.url).search` (or its `searchParams`): the values the router
  and handler use. Do not pass a pre-normalised path.
- Pass `headers` as `request.headers` so the `content-type` the handler parses
  is the one verified; reject request types the handler does not expect
  before or after verification as the endpoint requires.
- Pass `body` as the exact bytes read once (`await request.arrayBuffer()`) and
  parse that same buffer afterwards.
- Read `skew_s` / `max_age_s` from configuration as integers; an unset value
  must be omitted (defaults apply), not coerced with `Number()`.
- Answer every failure with a generic 401 and log the reason; treat
  `invalid_config` and `nonce_store_unavailable` as operational alerts.

## Dependencies

- DeFiScoring/website#1069 — intel pipeline architecture and boundaries.
- DeFiScoring/website#1072 (INT-004) — pipeline identities.
- DeFiScoring/website#1081 (INT-013) — authenticated intel Worker that calls the verifier.
- DeFiScoring/website#1087 (INT-019) — storage, including the production nonce store.
