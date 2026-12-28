# Intelligence redaction and data classification

INT-015 (#1083). Module: `tools/intel/lib/redaction.js`.
Contract: `intel-redaction/2`, pinned by `tools/intel/contracts/redaction.v1.json`
(`intel.redaction.v1` in the INT-001 interface contract). Tests:
`test/intel-redaction.mjs`.

This is part of the internal engineering intelligence system. It is not a
customer-facing feature, and neither it nor its tests touch production data.
Every canary in the tests is synthetic, assembled at run time.

## Where it sits

The architecture (#1069, `docs/intel/architecture.md`) runs this twice:

1. **In the ingestion Worker (INT-013).** Records that have passed
   validation are classified before anything is stored. A batch with
   customer data is refused and nothing is written. Otherwise the batch goes
   to quarantine, with every credential replaced. The findings are not stored:
   the response and the log line hold their counts, and the processor
   classifies the stored bytes again.
2. **In the processor (INT-017).** The processor redacts before writing
   evidence. Only `accept` and `accept_redacted` records may go on towards
   admission. It writes the redacted value, never the input.

The logger (`createLogger`) is used by both, and is the only way either of
them logs.

## Classes

These are the architecture's data classes.

| Class           | Meaning here                                                  | Stored | Released |
|-----------------|---------------------------------------------------------------|--------|----------|
| `ci-public`     | No finding, with a base class of public (set by the caller)    | quarantine, D1, evidence | after admission |
| `ci-internal`   | No finding (the default base), or only on-chain addresses (redacted) | quarantine, evidence | after admission, redacted |
| `restricted`    | A credential, definite or uncertain, anywhere in the record    | quarantine only, until expiry | **never** |
| `customer-data` | An e-mail address or a public IP                               | **nowhere**: the batch is refused | **never** |

A record's class is the highest of its base class and of every finding. It
describes what was **in** the record, not what remains after redaction.

## Dispositions

| Disposition       | When                                                       |
|-------------------|------------------------------------------------------------|
| `accept`          | No findings.                                               |
| `accept_redacted` | Only `ci-internal` findings, each replaced by a marker.    |
| `quarantine`      | Any `restricted` finding, including an uncertain token, a finding in a **key**, or nesting deeper than 32. |
| `refuse`          | Any `customer-data` finding.                               |

`releasable(results)` returns the redacted values of `accept` and
`accept_redacted` results, and nothing else. A `restricted` record is never
released, even redacted. This follows the architecture's rule that anything
in which a secret was detected stays in quarantine until it expires.

## Detectors

Markers have the form `[REDACTED:<detector>]`. For three detectors the
prefix is kept so the line still reads: the URL scheme, the header name, and
the variable name.

A token is found when it is joined to a name with `_` (`KEY_<token>`,
`<token>_old`). A format with its own prefix is found anywhere in a word.
Every pattern takes time linear in the text, which comes from outside; the
test suite times each on its worst cases.

| Detector               | Class    | Matches |
|------------------------|----------|---------|
| `private_key`          | restricted | PEM `BEGIN … PRIVATE KEY` blocks, also unterminated |
| `github_token`         | restricted | `gh[pousr]_…`, `github_pat_…` |
| `gitlab_token`         | restricted | `glpat-…`, `glrt-…`, `gldt-…`, `glcbt-…` and the other GitLab prefixes + 20 or more |
| `aws_access_key_id`    | restricted | `AKIA`/`ASIA` + 16 or more |
| `slack_token`          | restricted | `xox?-…` |
| `stripe_key`           | restricted | `sk_/rk_/pk_` + `live_/test_` |
| `google_api_key`       | restricted | `AIza` + 35 or more |
| `npm_token`            | restricted | `npm_` + 36 or more |
| `jwt`                  | restricted | three or more base64url segments, the first with `eyJ` in it |
| `url_credentials`      | restricted | `user:password@` or `:password@` after a URL scheme (scheme kept) |
| `authorization_header` | restricted | `Authorization: Bearer/Basic/Token …`, also as a quoted JSON name and value; `Bearer …` |
| `secret_assignment`    | restricted | `NAME=value`, `NAME: value` or JSON `"NAME":"value"` where NAME mentions secret/token/password/api key/access key/private key/credential; also `NAME => "value"` and `NAME := "value"`. A quoted value runs to its closing quote or the end of the line, spaces included. |
| `secret_field`         | restricted | Any string or number in a field named like a secret (`api_key`, `clientSecret`, `password`, `session`, `cookie`, …). Counters such as `token_count` are kept. |
| `email`                | customer-data | Addresses, also with letters outside ASCII or `%40` for `@`, except reserved domains (`example.com/org/net`, `.invalid`, `.test`, `.localhost`) |
| `ipv4_public`          | customer-data | Public IPv4. Private, loopback, CGNAT, link-local and documentation ranges are kept. |
| `wallet_address`       | ci-internal | `0x` + 40 hex |
| `high_entropy`         | restricted, **quarantine** | A token of 32+ characters with at least three character classes and Shannon entropy ≥ 4.0 that no definite detector claimed. Commit ids, sha256 digests, UUIDs and paths made of short lowercase words and digests (`intake/v1/<sha256>.json`) are not tokens; a mixed-case token split by slashes still is. |
| `key_<detector>`       | as found (quarantine, or refuse for customer data) | Any detector firing on an object key. The key is redacted everywhere, including in the paths of findings beneath it. |
| `too_deep`             | restricted, **quarantine** | Nesting over 32 levels (validation already caps depth at 8–16). |

Findings carry `{detector, class, action, path}` only. A path is built from
field names as redacted, so it never holds a matched value.

## Logging

The ingestion Worker logs only through `createLogger(sink)`:

- the event name must match `^[a-z][a-z0-9_.]{0,63}$`, otherwise it becomes `invalid_event`;
- fields must be in `LOG_FIELDS` (identifiers, counts, codes, class and
  disposition, object key); there is no free-text field;
- strings must be short identifiers (`[A-Za-z0-9<>[\]._:/-]`, at most 128),
  and are then scanned. A string that triggers any detector is dropped;
- numbers must be finite. Objects, errors and anything else are dropped;
- dropped fields are counted in `dropped_fields`, never printed.

So a request body, an exception message or a header can never reach a log
line, even by mistake.

## False-positive review path

**Quarantined records** (`restricted`):

1. The record is stored in redacted form in the quarantine store (INT-016,
   #1084) until it expires under INT-006's retention. It is never released.
   The original is not kept (owner decision of 2026-12-22, CI24-05), so a
   reviewer works from the source artifact, the finding's detector and path.
   A credential marker already in the input keeps a record `restricted`, with
   action `none`, so the stored copy cannot be released later.
2. A reviewer authorised under INT-026 (#1094) inspects them there. The
   original is never copied into an issue, a PR or a log; a finding names a
   detector and a field path only.
3. If an **uncertain** finding (`high_entropy`) is a false positive, the
   reviewer adds an **allow rule** `{detector, path, reason, reviewer,
   expires}`. `path` is an exact field path or a regular expression over
   paths, kept as narrow as possible. Rules are reviewed like code, and the
   classifier receives them through `opts.allow`. It reads `detector` and
   `path` today; storing the other fields belongs to the review tooling.
4. The stored copy stays `restricted`: its original text is gone. The source
   artifact is collected and ingested again under the new rule, while the
   artifact still exists. If the record is now `accept`, it can go on to
   admission.

**Refused batches** (`customer-data`) are never stored, so there is nothing
to inspect in quarantine:

1. The producer receives the reason, the line and the field path (never the
   value).
2. A maintainer fixes the source, for example by using a reserved domain
   such as `example.com` in fixtures. If the value is not personal data, they
   add an allow rule for that detector and path, reviewed like code.
3. The producer resubmits.

**Limits on waivers**, which the tests enforce:

- No rule can waive a definite credential detector (class `restricted`),
  `secret_field`, or a credential found in a key. A false positive there
  costs a redaction; a wrong waiver leaks a credential. A fixture that
  legitimately looks like a secret has to be renamed or regenerated. Names of
  checks are withheld by the test runner itself (`ci-instrumentation.md`).
- A rule applies only at its own path, never to sibling or parent fields.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-redaction.mjs
```

The suite covers each detector both ways, false positives on ordinary CI data
(commit ids, digests, UUIDs, reserved e-mail domains, private IPs, version
strings), secret-named fields and keys, quarantine of uncertain tokens, allow
rules (and that credential detectors cannot be waived), dispositions and `releasable`, the logger,
a seeded 2,000-case fuzz of canaries wrapped in noise and structure, and a
global check that no canary issued during the run reached any log line or
released value. It also checks that the module has no imports and that the
production `worker/` does not import it, and that the contract file and the module agree.

Each guard was checked by mutation. Removing any one of the following makes
the suite fail: the credential-waiver guard, the refuse and quarantine disposition rules, secret-field redaction, the logger
scan, the release filter, key quarantine, key redaction in paths, the entropy
check, and the depth guard.

## Limitations

- Detection is pattern-based. Secrets that are encoded (base64 of a token),
  split across fields or lines, or split by invisible characters are not
  guaranteed to be found. The entropy check catches some
  of these and quarantines them.
- On-chain addresses are redacted but not refused. In this project's CI
  they are almost always fixtures or public contracts, so they are not
  treated as customer data; a wallet linked to a person in a record would be.
  The architecture's owner should confirm this (#1069).
- `0x` + 64 hex is not detected: a private key and a transaction hash have the
  same shape. A seed phrase, a cookie, a command-line `--password value` and a
  URL password that holds a `/` are not detected in free text either.
- A random hex string alone (32 or 48 characters, say) is not detected: it looks
  like a digest. Behind a name such as `api_key=` it is. The same goes for a
  bearer value under 12 characters.
- IPv6 addresses, phone numbers and names are not detected. CI artifacts
  rarely carry them; add detectors if INT-007 schemas allow such fields.
- When two keys in one object redact to the same marker, only the last value
  is kept in the redacted copy. Such a record is always quarantined or
  refused, so the copy is never released.
- The detector list is versioned with the contract. Adding a detector is a
  minor change; changing a marker or a disposition rule changes the
  contract version.
