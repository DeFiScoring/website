# Pro recipient path: revocation, retention and restore semantics (#751)

Status: **not enabled in production**. The Pro tables are in
`migrations/0070_pro_reports.sql`, and the flags that write to them are off.

Code: `worker/lib/pro/distribution.js`, `worker/lib/pro/books.js` and
`worker/lib/pro/issuance.js`.
Tests: `test/pro-revocation-restore.mjs` (69 checks) plus the existing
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
| `correct(kind: "withdrawal")` | the copy and every link to it close | `artifact` (with detail) |
| `correct(kind: "correction")` | the copy stays readable, labelled superseded, and links to its replacement | `correction` (with detail) |
| `revokeMandate` | the member loses book access | `mandate` |
| `revokeConsent(client_share, book)` | the consent closes, and **every live link on the book is revoked** | `consent` per receipt, plus `grant` per link |
| `revokeConsent(archive, book)` | a queued or rendering archived job ends `denied` / `archive_consent_withdrawn` at its next recheck | `consent` per receipt |

Revoking the links on a `client_share` withdrawal is deliberate. Without
it, a later consent would silently re-open every old link. After
re-consent, only links created after it work.

The log holds opaque ids and times, and the detail of a correction or
withdrawal: `{ correction_id, replacement_id, reason }`. It holds no token,
recipient, client alias, wallet or e-mail. The reason is the owner's own
text, so it must not name a person; the form that asks for it says so.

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
     unreadable correction or withdrawal detail). A withdrawal with an
     unreadable detail still closes the copy.
4. `restoreReport(...)` produces the offline record: affected objects per
   class, reads checked and denied, unauthorized open reads, copies served
   before revocation, corrected and withdrawn copies with their links
   and pending notices, and elapsed time.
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

**Records and notices (#781).** A correction or withdrawal made after the
backup comes back with its id, reason, time and pending notices:

- After the whole log is applied, each link that the copy had at that time and that is not revoked gets a `pending` row under its original id, `nt_<correction id>_<grant id>`. A link that the log closes gets none.
- A notice already in the database keeps its state, `shown` included. Replaying the log again adds nothing.
- Links made after the backup are not in the restored database. They do not open and get no notice, so the counts are lower bounds.
- If the replacement was issued after the backup, the copy is marked superseded with the reason and notices, and no replacement is named.
- Withdrawal entries written before they carried a detail still close the copy. Their reason and notices cannot be rebuilt. They do not block `resume_allowed`; the report counts them as `without_record`.
- A copy that is not in the restored database (erased with its account, or issued after the backup) is counted as `not_in_database`. Its links, notices and downloads are unknown, so a zero there does not mean that nobody had it.
- A replacement is written back only when it is a copy of the same book.

`restoreReport` returns `notices_restored`, and `corrected` and `withdrawn`,
each with:

| Field | Counts |
|---|---|
| `copies` | copies the log marks, whether or not they are in this database |
| `links` | links not revoked before the copy was marked. One person with two links counts twice: each link is made for a new recipient id, so people cannot be counted |
| `pending_notices` | notices still to show, on links that are not revoked |
| `downloaded_links` | links through which the file was downloaded, links revoked before the copy was marked included, because those files are still with their readers |
| `without_record` | copies in this database whose entry gave no readable record |
| `not_in_database` | copies that are not in this database |

Nothing in the report says that a downloaded copy
was deleted: such copies stay with their recipients.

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
| Revocation log | append-only, never pruned while any backup older than the entry can still be restored | — | kind, opaque id, time, correction or withdrawal detail |
| Downloaded copies | **outside service control** | cannot be recalled; correction notices mark them superseded | counted in `restoreReport.unresolved_copies` (a lower bound, because receipts written after the backup point are not in the restored D1) |

Still owner decisions (#751 criterion 4): protected holds, enforcement
deadlines, the retention period for withdrawn bytes, and eligibility for
training or evaluation. They are not decided here.
