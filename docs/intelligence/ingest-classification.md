# Intelligence ingestion: secret detection, redaction and classification

INT-015 (#1083). Module: `workers/intelligence-ingest/classify.js`.
Contract: `intel-ingest-classification/1`. Tests: `test/intel-classify.mjs`.

This is part of the internal engineering intelligence system. It is not a
customer-facing feature, and neither it nor its tests touch production data.
Every canary in the tests is synthetic, assembled at run time.

## Where it sits

```
request → authenticate (INT-013) → validate (INT-014) → classify (this) → quarantine store (INT-016)
                                                                       ↘ release-eligible set
```

Classification runs on records that already passed validation
(`docs/intelligence/ingest-validation.md`). It never sees an unvalidated
payload, and it never decides whether a caller may ingest.

## Classes

| Class      | Meaning                                                        |
|------------|----------------------------------------------------------------|
| `public`   | Safe to publish. Only when the caller sets it as the base.     |
| `internal` | Default for CI artifacts: fine for the team, not for the web.  |
| `personal` | Held a personal identifier (redacted in the output).           |
| `secret`   | Held a credential or an uncertain high-entropy token.          |

A record's class is the highest of its base class and every finding. The
class describes what was **in** the record; the redacted value no longer
contains it.

## Dispositions

| Disposition       | When                                                     | Released? |
|-------------------|----------------------------------------------------------|-----------|
| `accept`          | No findings.                                             | Yes       |
| `accept_redacted` | Only definite findings, each replaced by a marker.        | Yes, redacted value |
| `quarantine`      | Any uncertain finding, a finding in a **key**, or a record deeper than 32 levels. | No, waits for review |

`releasable(results)` returns the redacted values of `accept` and
`accept_redacted` results, and nothing else. A quarantined record is never in
it, redacted or not.

## Detectors

Markers have the form `[REDACTED:<detector>]`. For three detectors the
prefix is kept so the line still reads: the URL scheme, the header name, and
the variable name.

| Detector               | Class    | Matches |
|------------------------|----------|---------|
| `private_key`          | secret   | PEM `BEGIN … PRIVATE KEY` blocks, also unterminated |
| `github_token`         | secret   | `gh[pousr]_…`, `github_pat_…` |
| `aws_access_key_id`    | secret   | `AKIA`/`ASIA` + 16 |
| `slack_token`          | secret   | `xox?-…` |
| `stripe_key`           | secret   | `sk_/rk_/pk_` + `live_/test_` |
| `google_api_key`       | secret   | `AIza` + 35 |
| `npm_token`            | secret   | `npm_` + 36 |
| `jwt`                  | secret   | three base64url segments starting `eyJ` |
| `url_credentials`      | secret   | `scheme://user:password@` (scheme kept) |
| `authorization_header` | secret   | `Authorization: Bearer/Basic/Token …`, `Bearer …` |
| `secret_assignment`    | secret   | `NAME=value` where NAME mentions secret/token/password/api key/access key/private key/credential |
| `secret_field`         | secret   | Any string or number in a field named like a secret (`api_key`, `clientSecret`, `password`, `session`, `cookie`, …). Counters such as `token_count` are kept. |
| `email`                | personal | Addresses, except reserved domains (`example.com/org/net`, `.invalid`, `.test`, `.localhost`) |
| `ipv4_public`          | personal | Public IPv4. Private, loopback, CGNAT, link-local and documentation ranges are kept. |
| `wallet_address`       | personal | `0x` + 40 hex |
| `high_entropy`         | secret, **quarantine** | A token of 32+ characters with at least three character classes and Shannon entropy ≥ 4.0 that no definite detector claimed. Commit ids, sha256 digests, UUIDs and paths made of short lowercase words and digests (`intake/v1/<sha256>.json`) are not tokens; a mixed-case token split by slashes still is. |
| `key_<detector>`       | as found, **quarantine** | Any detector firing on an object key. The key is redacted everywhere, including in the paths of findings beneath it. |
| `too_deep`             | secret, **quarantine** | Nesting over 32 levels (validation already caps depth at 8–16). |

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

1. A record that is quarantined, or redacted where it should not have been,
   stays in the quarantine store (INT-016, #1084). It is not released.
2. A reviewer authorised under INT-026 (#1094) inspects it in the quarantine
   store. The original is never copied into an issue, a PR or a log.
3. If the finding is a false positive, the reviewer adds an **allow rule**
   `{detector, path, reason, reviewer, expires}`. `path` is an exact field
   path or a regular expression over paths, and is as narrow as possible.
   Rules are reviewed like code, and the classifier receives them via
   `opts.allow`. Today it reads `detector` and `path`; storing the other
   fields is the job of the review tooling.
4. The record is re-classified under the new rule and, if it is now
   `accept`, it becomes releasable.

Limits on waivers, which tests enforce:

- No rule can waive a `secret`-class detector, `secret_field` or a key
  finding. A false positive there costs a redaction; a wrong waiver leaks a
  credential. A legitimately secret-shaped fixture has to be renamed or
  regenerated instead.
- A rule applies only at its path, never to sibling or parent fields.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-classify.mjs
```

The suite covers each detector both ways, false positives on ordinary CI data
(commit ids, digests, UUIDs, reserved e-mail domains, private IPs, version
strings), secret-named fields and keys, quarantine of uncertain tokens, allow
rules (and that secret detectors cannot be waived), `releasable`, the logger,
a seeded 2,000-case fuzz of canaries wrapped in noise and structure, and a
global check that no canary issued during the run reached any log line or
released value. It also checks that the module has no imports and that the
production `worker/` does not import it.

Each guard was checked by mutation. Removing any one of the following makes
the suite fail: the secret-waiver guard, secret-field redaction, the logger
scan, the release filter, key quarantine, key redaction in paths, the entropy
check, and the depth guard.

## Limitations

- Detection is pattern-based. Secrets that are encoded (base64 of a token),
  split across fields or lines, or glued inside a longer word with no
  separator are not guaranteed to be found. The entropy check catches some
  of these and quarantines them.
- IPv6 addresses, phone numbers and names are not detected. CI artifacts
  rarely carry them; add detectors if INT-007 schemas allow such fields.
- When two keys in one object redact to the same marker, only the last value
  is kept in the redacted copy. Such a record is always quarantined, so the
  copy is never released; the original stays in quarantine.
- The detector list is versioned with the contract. Adding a detector is a
  minor change; changing a marker or a disposition rule changes the
  contract version.
