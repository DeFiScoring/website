# Pro recipient path: revocation, retention and restore semantics (#751)

Status: **fixture contract**. The Pro tables are the proposed schema in
`test/fixtures/pro-reports/proposed-pro-reports.sql`. No migration slot is
taken, and none of this is enabled in production.

Code: `worker/lib/pro/distribution.js`, `worker/lib/pro/books.js` and
`worker/lib/pro/issuance.js`.
Tests: `test/pro-revocation-restore.mjs` (45 checks) plus the existing
`pro-review`, `pro-acceptance`, `pro-product` and `pro-reports` suites.

Scope: issued report copies, recipient links (grants), mandates and consent
receipts. Sessions, API keys, wallet links and identities are covered by
#941's R2 revocation ledger and the `restore-export/1` manifest. They are
not covered here.

## 1. When a recipient may read

A recipient token is readable only while **all** of these hold. They are
checked in one query on every request (`grantRefusal`), conditional
requests included:

| Condition | Refusal code (internal only) |
|---|---|
| The grant exists | `unknown_grant` |
| The grant is not revoked | `grant_revoked` |
| The grant has not expired | `grant_expired` |
| The copy is not withdrawn | `artifact_withdrawn` |
| The grant names the copy's own book | `book_mismatch` |
| The book row exists | `book_unknown` |
| The book's **owner** holds an unrevoked `client_share` consent for **that book** | `share_consent_absent` |

The reader always gets the same `404` with no body and no `etag`. A stale
`If-None-Match` never yields a `304` after access ends. Responses are
`no-store, private`.

`createGrant` refuses to issue a link when the copy is not in the named
book (`artifact_not_in_book`) or when consent is absent
(`share_consent_required`).

## 2. Withdrawal semantics

| Action | Immediate effect | Logged to `pro_revocation_log` |
|---|---|---|
| `revokeGrant` | that link closes | `grant` |
| `correct(kind: "withdrawal")` | the copy and every link to it close | `artifact` |
| `correct(kind: "correction")` | the copy stays readable, labelled superseded, and links to its replacement | `correction` (with detail) |
| `revokeMandate` | the member loses book access | `mandate` |
| `revokeConsent(client_share, book)` | the consent closes, and **every live link on the book is revoked** | `consent` per receipt, plus `grant` per link |
| `revokeConsent(archive, book)` | a queued or rendering archived job ends `denied` / `archive_consent_withdrawn` at its next recheck | `consent` per receipt |

Revoking the links on a `client_share` withdrawal is deliberate. Without
it, a later consent would silently re-open every old link. After
re-consent, only links created after it work.

The log holds opaque ids and times only: no token, recipient, client
alias, wallet or e-mail.

## 3. Replay

A job ends in exactly one terminal state (`finalized`, `withdrawn` or
`denied`), and its `last_error` carries the reason. Processing it again
returns `duplicate: true`, issues nothing, stores nothing and charges
nothing. Approval and archive consent are both rechecked before render and
again before release.

**Recorded limitation:** if a withdrawal lands *during* render, the R2
object written by that render stays in the bucket with no `pro_issued` row
pointing to it. It is never served, because reads go through `pro_issued`.
It needs a sweep, which is not built (owner item).

## 4. Restore

Restoring a D1 backup brings back every row as it was at the backup point.
Every revocation made after that point must therefore be re-applied before
recipient traffic resumes.

1. The procedure keeps the log's head (`{ count, digest }` from
   `revocationLogDigest`) **outside the restored D1**. #941's append-only R2
   ledger is the intended home.
2. `reconcileAfterRestore(db, log, { attested })` applies every recognised
   entry. Applying an entry only narrows access, so even an unverified log
   is applied.
3. It returns `ok: true` only when:
   - the log matches the attested head;
   - its sequence is strictly increasing;
   - no entry was refused (unknown kind, missing reference, invalid time,
     unreadable correction detail).
4. `restoreReport(...)` produces the offline record: affected objects per
   class, reads checked and denied, unauthorized open reads, copies served
   before revocation, and elapsed time.
5. **The restore fence may be lifted only when `resume_allowed` is true**:
   the log is verified and there are zero unauthorized open reads.

| Log state | `ok` / `resume_allowed` | Reason |
|---|---|---|
| matches the attested head | true (if no open reads) | — |
| no attested head | false | `no_attested_head` |
| fewer entries than attested (older copy) | false | `log_older_than_attested` |
| more entries than attested (stale attestation) | false | `attestation_older_than_log` |
| same count, different content | false | `log_digest_mismatch` |
| out of order | false | `log_order_invalid` |
| an entry refused | false | `entries_rejected` |
| not an array | false | `log_unreadable` |

The attestation is what catches a lost entry. If the consent withdrawal is
missing from the log, no affected read looks open, because the link is not
even known to be affected. Only the head comparison refuses to resume
(test section 6).

## 5. Retention per object class

| Class | Kept | Removed or closed | Residual metadata allowed |
|---|---|---|---|
| Issued copy (R2 + `pro_issued`) | while issued or superseded | withdrawal closes all reads; bytes remain until a retention sweep (owner decision, not built) | artifact id, digest, status, times |
| Recipient grant | until expiry or revocation | never re-opened; a new link is a new grant | grant id (token digest), expiry, revoked_at |
| Access receipts | append-only | — | grant id, time, outcome (`served`, `denied`, `not_modified`) |
| Consent receipt | append-only; `revoked_at` set on withdrawal | a later consent is a new receipt | receipt id, scope, wording digest, times |
| Revocation log | append-only, never pruned while any backup older than the entry can still be restored | — | kind, opaque id, time, correction detail |
| Downloaded copies | **outside service control** | cannot be recalled; correction notices mark them superseded | counted in `restoreReport.unresolved_copies` (a lower bound, because receipts written after the backup point are not in the restored D1) |

Still owner decisions (#751 criterion 4): protected holds, enforcement
deadlines, the retention period for withdrawn bytes, and eligibility for
training or evaluation. They are not decided here.
