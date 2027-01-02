# Pro report capabilities and `/api/v2/reports` (#774, #779–#782)

## Capabilities (`pro-capabilities/1`, #774)

Module: `assets/js/pro/capabilities.js`. The UI, the plan comparison (`assets/js/pro/plans.js`) and the Worker handler all call this one resolver. The Worker resolves from its own records (the subscription row and mandates), never from the client.

| Group | Actions | Decided by |
|---|---|---|
| Public | `public_read`, `rwa_local_export` | Unchanged current rules. Allowed for everyone, anonymous included. |
| Personal | `create`, `edit`, `local_save`, `reopen`, `render_preview`, `export_pdf`, `export_csv`, `export_json` | The `pro_reports` switch, then the plan's `personal_reports` (Pro, Plus, Enterprise), book ownership, and source use `personal`. **Never** a seat count or an AI balance. |
| Restricted | `sync`, `client_review`, `sign`, `archive`, `share` | Each needs its own flag (all off by default), a paid plan in good standing, its own grant and, when metered, a readable quota counter. A plan purchase never grants one, and a move to Free ends them. |

Denial reasons are typed:

- `not_authenticated`
- `plan_required`, `plan_required_pdf`, `plan_expired`, `plan_unknown`
- `permission_unknown`: a consent or role record could not be read. It is not a refusal: nothing is recorded as denied, and the same request can be sent again
- `membership_revoked`, `not_book_owner`
- `purpose_not_permitted`, `source_restricted`
- `grant_missing`, `feature_disabled`
- `quota_unknown`, `quota_exhausted`

**Inheritance and activation.** Plus and Enterprise inherit the personal actions from Pro. Restricted actions are inherited by no plan. Each is activated by its flag in `env.PRO_REPORT_FLAGS` (JSON: `report_sync`, `client_books`, `report_issuance`, `report_sharing`, `consent_center`, all `false`) and by a per-account grant. Allowances in `PLAN_CATALOG[plan].allowances` stay `null` (not offered) until the owner approves values.

**The `pro_reports` switch (#1019).** Off by default. While it is off the answer matches the published pricing table: `export_pdf` for Plus and Enterprise, `plan_required_pdf` for other plans, and `feature_disabled` for every other personal action. The rule lives in `assets/js/pro/personal-report-rights.js`; see [entitlements](entitlements.md).

**Lapse between preview and download.** A revision whose digest was previewed while the account was entitled (`authorized_local`) can still be reopened and exported locally after a lapse or a downgrade, while the plan is unknown, or after `pro_reports` is turned back off. Nothing new starts. A quota counter that cannot be read gives `quota_unknown`; no remaining amount is ever invented.

## Routes

Handler: `worker/handlers/reports-v2.js`, routed in `worker/index.js` after the CSRF guard (`test/reports-v2-route.mjs`). Every response is `no-store`. While a route's flag is off it answers `404 feature_disabled` before any `pro_*` query, so the routes are safe to serve before the storage migration below is applied.

| Route | Flag | Auth | Notes |
|---|---|---|---|
| `GET /api/v2/reports/capabilities[?book=]` | — | session | A book outside the caller's mandates returns `404 not_found`, the same as a missing one. |
| `POST /api/v2/reports` | `report_issuance` | session + book `issue` | Body `{idempotency_key, book_id, review_id, formats[], archive}`. The review must be `approved` and its reviewer still authorized. The same key with the same payload returns the same job; a refused (`denied`) or `failed` job is queued again under the same id, after every condition is checked anew; the same key with a different payload returns `409`. |
| `GET /api/v2/reports/{job_id}` | `report_issuance` | session + book member | Returns the job state. |
| `POST /api/v2/reports/{review_id}/approve` | `client_books` | session, reviewer | Body `{expected_version, revision_digest}`, both required. Compare-and-set; whoever wrote or submitted the report gets `403 self_approval`. |
| `GET /api/v2/reports/consents` | `consent_center` | session | The current wording and digest per scope, and the member's own receipts, withdrawn ones included. |
| `POST /api/v2/reports/consents` | `consent_center` | session, and book owner when a book is named | Body `{scope, book_id?, text_digest}`. `client_share` and `ai` need a book. An outdated digest returns `409 consent_wording_changed`. Giving the same consent twice returns the open receipt. |
| `DELETE /api/v2/reports/consents/{scope}[?book=]` | `consent_center` | session | Withdraws that scope for that book, or the account-wide one without `book`. Book membership is not needed. Withdrawing `client_share` also ends the book's live links. |
| `GET /api/v2/reports/{artifact}/files/{format}` | `report_sharing` | `Authorization: Bearer <token>` | Permission is checked on every request, `If-None-Match` included, and again, at the new time, after the file is read from storage. Every refusal returns the same `404` with no body and no ETag. See [what a signed copy needs](#what-a-signed-copy-needs). |
| `GET /api/v2/reports/{artifact}/history` | `report_sharing` | bearer | The token alone decides which copy is read; the page sends `shared` as `{artifact}`. Returns `format`, `manifest`, `signature` and `public_key` (`null` when the key is not known), the original `issued_at`, status, `replacement`, corrections, pending notices and the downloaded-copy limitation. See [what a reader learns about the replacement](#what-a-reader-learns-about-the-replacement). |

The workspace page (`assets/js/pro/consent-live.js`, built only with `pro_shell` on) uses the three consent routes and `GET /books`, which lists the books the member can give a permission for. It hides the section on `404`, and never shows a `401` or `503` as a permission that is off. After each change it reads the list again and reports what the server recorded (`test/consent-live-a11y.cjs`).

The personal capabilities route can advertise `commentary_available` and an opaque `account_ref` when a verified commentary provider is configured. With `?revision=<sha256 digest>` it asks that provider for the authenticated owner's current acceptance on that revision. Only `id`, `text`, `method`, `evidence_ids`, `accepted_receipt`, `revision_digest` and `authorized` can be returned. The live router leaves the provider unset pending the verification release gate. Preview and export of the frozen facts remain personal plan actions. [#871 verification](../design/issue-713/multi-wallet-reports/README.md)

### Client workflow routes

Handler: `worker/handlers/client-books.js`. Tests: `test/client-books.mjs`, through the real router. All need a session. A storage failure is `503`, never an empty list. The server keeps digests, roles and decisions here, never report figures.

| Route | Flag | Who | Notes |
|---|---|---|---|
| `GET /books` | `client_books` | any member | Books this person can open now. A client viewer does not get the owner's label. |
| `POST /books` | `client_books` | accounts in `PRO_CLIENT_BOOK_ACCOUNTS` | Body `{client_alias}`. The list is a JSON array of account ids. Unset means nobody; a plan alone never grants it. |
| `GET`, `POST /books/{id}/members` | `client_books` | owner | Body `{user_id, role, expires_at}`; role is `analyst`, `reviewer` or `client_viewer`. A new role replaces the old one. |
| `DELETE /books/{id}/members/{user_id}` | `client_books` | owner | Ends every role that person holds on the book. The owner's own role is fixed. |
| `POST /books/{id}/reviews` | `client_books` | owner, analyst | Body `{revision_digest, manifest_digest, replaces?}`. `replaces` ends the approval of the edited revision, also one given at the same moment. A revision this book does not have returns `404 replaced_report_not_found` and starts nothing. |
| `GET /books/{id}/reviews` | `client_books` | owner, analyst, reviewer | Every review of one book, newest first, at most 200. |
| `GET /reviews`, `GET /reviews/{id}` | `client_books` | members | The inbox; one review with its history. `usage_figures` is `true` only while review usage is recorded (#802). |
| `POST /reviews/{id}/opened` | `client_books` | members | Body `{revision_digest, manifest_digest}`. The file of an approved report was opened and matched. Counted once per approval; returns `{recorded}`. |
| `POST /reviews/{id}/state` | `client_books` | by role | Body `{to, expected_version, revision_digest, reason?, outcome?}`. The version and the revision must be the ones on screen. |
| `GET /books/{id}/issued` | `client_books` and `report_issuance` | members | A client viewer also needs the owner's `client_share` consent, and sees only the copies a recipient's link could open now. |
| `POST /issued/{id}/corrections` | `report_issuance` | owner | Body `{kind, reason, replacement_id?}`. Readers of a replaced copy see the reason; a withdrawn copy has no readers. A copy is replaced once, by a current copy. The approval behind a wrong copy ends. |
| `GET`, `POST /issued/{id}/links` | `report_issuance` and `report_sharing` | owner | Body `{expires_at}`, at most 90 days ahead. Needs the `client_share` consent and a copy that may be read now. The token is returned once and never stored. |
| `DELETE /links/{id}` | `report_sharing` | owner | Closes the link for good. |
| `GET`, `POST /schedules` | `report_sync` | Pro member | Body `{cadence, tz, template_id or layout, book_id?}`. `layout` is a list of section ids, see [recurring drafts](#recurring-drafts-782). Needs the `sync` consent. Without `book_id` it is a personal draft. The same book, rhythm, time zone and template as a schedule that is not cancelled is `409 already_scheduled`, so a repeated request after a lost answer adds nothing. |
| `POST /schedules/{id}/state` | `report_sync` | its owner | Body `{action: pause, resume, skip or cancel, period_key?}`. Skipping a period that already has its draft is `409 already_prepared`. |
| `GET /drafts/{draft_id}` | `report_sync` | the schedule's owner | `{draft: {draft_id, period_key, cutoff, book_id, cadence, tz, template_id}}`, no figures. Plan, `sync` consent and book access are checked on every request: `403` with the reason when one has ended, `404` for anyone else. |

Investment policies and limit exceptions of a book have their own routes: [risk-mandate.md](risk-mandate.md#routes).

Paths are under `/api/v2/reports`. The limits (50 books, 20 members, 20 schedules, 90-day links) are engineering defaults in `LIMITS`, not plan allowances.

`runSchedules(env)` in `worker/handlers/reports-v2.js` is the daily recurring run. It checks plan, consent and book access for every schedule and pauses one that fails, with the reason. When one of these cannot be read, the schedule stays active and the next run asks again. It prepares an id for the period and nothing else: the member's device builds the report when they open it, at `/dashboard/reports/?scheduled=<draft_id>`. The daily cron calls it as the job `report-drafts`, which is recorded as skipped while `report_sync` is off.

### Screens

| Page | What it does |
|---|---|
| `/dashboard/client-reports/` | Clients, people, permissions, reviews, issued copies, links and corrections. Linked from Reports only when `client_books` is on in `_config.yml`. |
| `/dashboard/report-periods/` | Compares two saved reports, keeps a reminder on this device, and manages server schedules. Comparison and reminder send nothing. |
| `/trust/shared-report/#<token>` | The recipient's page: status, history, download and a check of a file they already have. |

- The server never receives a report's figures, so the author gives the reviewer a **review file** (`report-review-file/1`). The page compares it with the digest under review and keeps approval closed until it matches. The server cannot know that the reviewer opened it.
- Opening another client replaces everything held for the previous one and drops answers still on their way.
- The link's token follows `#`, so no server log holds it. The page removes it from the address and keeps it for the tab only.
- The file check runs in the browser. "Signature not checked" (unknown key, or a browser without Ed25519) is never shown as altered or as verified. The public key comes from the same server as the file, so the check proves the copy is unchanged since issue, not who runs the server. `PRO_REPORTS_PUBLIC_KEYS` (`{"key id": "public key in hex"}`) keeps retired keys checkable.

### What a reader learns about the replacement

The owner of the book names the copy that replaces another, so its readers may know which file that is. `replacement` holds
`artifact_id`, `format`, `sha256` (the file's fingerprint), `issued_at` and `status`, and nothing else:

- It never holds the file, a link, the report revision, a reason, a later replacement, or anything about other readers. Opening the replacement needs a link of its own.
- `status` is read at each request:
  - `issued`: the copy is current, and its own plan, approval and reviewer checks pass now.
  - `superseded` or `withdrawn`: the copy itself was replaced or withdrawn.
  - `unavailable`: the copy was not replaced or withdrawn, but no link to it could open now, for example because its approval was withdrawn. The reason is not given.
  - `unconfirmed`: those checks could not be made just now.
- It is `null` when the named copy is not of the same book, is not in the database, or has a damaged record. `replaced_by` and the `replacement_id` of a correction are then `null` too.
- A reader whose link is refused, or whose own copy was withdrawn, gets the same empty `404` as before.

The page tells the reader to ask for a link to the other copy only while `replacement.status` is `issued`. In every other state it says what is known and sends the reader to the sender. It never calls a copy newer or earlier, because the owner may choose a replacement that was issued before the copy it replaces.

Tests: `test/client-work.mjs` and `test/client-reports.cjs` (Chromium against the real router).

## Storage (`migrations/0070_pro_reports.sql`)

The tables stay empty while the restricted flags are off.

| Table | Purpose |
|---|---|
| `pro_books`, `pro_mandates` | client books; role, purpose, expiry and grant revision per user |
| `pro_reviews`, `pro_review_events` | review state machine, one row per (book, revision digest). Events are **append-only** (triggers). |
| `pro_consent_receipts` | `sync`, `client_share`, `ai` and `archive`, each with a digest of the exact wording |
| `pro_issue_jobs`, `pro_issued` | idempotent jobs (`UNIQUE(org_id, idempotency_key)`), at most one artifact per (job, format), `usage_charged` set once |
| `pro_access_grants`, `pro_access_receipts`, `pro_revocation_log` | recipient tokens (digest only), receipts, and revocations replayed after a restore. The log holds grant, artifact (withdrawal), mandate and correction entries; the `detail` of a correction or withdrawal carries its record id, replacement and reason, so a restore brings back the record and its pending notices. |
| `pro_corrections`, `pro_notices` | correction and withdrawal chain, one notice per active grant |
| `pro_schedules`, `pro_schedule_periods` | recurring drafts. The primary key `(book_id, schedule_id, schedule_version, period_key)` makes ticks idempotent, and a new outcome is written only when the period has none under any version. |

Personal reports (#774–#778) need **none** of these tables.

**The database refuses these, whatever the code asks** (`test/pro-storage.mjs`):

- An issued copy cannot change its bytes' digest, revision, manifest, signature, key or issue time. A correction issues a new copy.
- A withdrawn copy, a revoked link, a revoked role or a withdrawn consent cannot be reopened. New access is a new row.
- Approval history and the revocation log cannot be updated, deleted or replaced. Approval history can be deleted only while its whole book is being erased.

**Account export** returns the member's own books with their reviews, issued copies, corrections and links, plus the member's access to other books, consents and schedules. It leaves out link digests, file locations, signatures and other members' ids.

**Account deletion** removes the member's own books and everything in them, the archived files first. If a file cannot be removed, nothing is deleted and the member can retry. In another owner's book, only the member's access and consents are removed.

Two things stay. They hold opaque ids and, in the second, the owner's reasons. How long to keep them is an **owner decision**:

1. The approval record in another owner's book still names the id of a reviewer who deleted their account. Recommended: keep it, because the owner relies on that record.
2. The revocation log stays whole, because a restore needs it to keep access closed (#751). The reason of a correction or withdrawal is part of its entry, so a reason must not name a person. The form says so.

If a queued job stores a file while its account is being deleted, the consumer finds the job gone and removes the file.

## Review states (#779)

`worker/lib/pro/books.js` defines the transitions:

- `draft → submitted`
- `submitted → changes_requested | rejected | approved | withdrawn | draft` (return to author)
- `changes_requested → submitted | draft`
- `approved → withdrawn`
- any approved or submitted revision → `invalidated` when a new revision or an evidence correction replaces it

Each transition checks the role. Two reviewers racing on one version get one accepted transition and one `409 stale_version`.

## Issuance (#780)

### What a signed copy needs

`worker/lib/pro/release-gate.js` holds the one rule. Everything is read from the database again, at the current time, at each step:

| Condition | Before each file is made, before signing, before release | In the final database write | Before and after a file is read |
|---|---|---|---|
| The owner's paid plan is in force | yes | yes | yes |
| The approval stands, for exactly this revision | yes | yes | yes |
| The approving reviewer still has a reviewer role that has not ended | yes | yes | yes |
| The requester still owns the book | yes | yes | — |
| The issuance grant and flags | yes | — | flags |
| Archive consent for this book (stored copies) | yes | yes | — |
| Client sharing consent | — | — | yes |
| The recipient's link is open and in time | — | — | yes |
| The copy is not withdrawn | — | — | yes |
| The stored records agree with each other | the job | — | the copy, its manifest and signature |

- **"Cannot tell" is not "no".** If the plan cannot be read, a job waits as `unavailable` and uses no attempt, and a reader gets `503`. A refusal is final for a job and `404` for a reader.
- **A replaced copy** stays readable and marked `superseded`, although its own approval ended with the correction. Everything else still applies to it.
- **A damaged record** never yields a file. A job that differs from the request that was accepted ends as `job_record_damaged`; a copy that differs from its manifest or signature is `503 record_damaged`. A signature is checked when this server knows the key.
- **Consequence for the owner to confirm:** links also close when the reviewer leaves or their role ends, when the report is edited after issue, and when the owner's plan lapses. They open again if the reviewer or the plan is restored. Nothing can recall a file already downloaded.

`worker/lib/pro/issuance.js` runs these steps:

1. Check that the job is the request that was accepted, then every condition above.
2. Render (bounded, injected). A Browser Run binding is used where configured; otherwise `unavailable`. The conditions are checked again before each further file.
3. Hash the bytes.
4. Store in R2, only with archive consent, and confirm by `head` and checksum.
5. Check the conditions again, then sign an `issued-manifest/1` with ed25519.
6. Check again, right before release.
7. Finalize in one D1 batch, which repeats the conditions itself.
8. Charge usage once.

Failures are recorded as recoverable job states: render failure, storage failure, missing object, checksum mismatch, interrupted signing and unavailable renderer, storage or key. An attempt that finds a service unavailable does not count; otherwise a job has 3 attempts, including attempts that crash. Any condition that ends before finalization releases nothing, and the stored file is removed. So is the file of a job that has no attempts left.

**One delivery at a time.** A claim takes a 15-minute lease and a new attempt number. Every later write names that attempt, so a delivery that lost its lease can release nothing.

**The queue.** `runIssueQueue(batch, env)` in `worker/handlers/reports-v2.js` is the consumer. A message holds only the job id. Each run reads the review, archive consent, role, plan and issuance grant again. Sending the same request again is the retry for a job that is waiting or failed. Without a queue, `POST /v2/reports` answers `503 issuance_unavailable` and creates no job.

`worker/lib/pro/report-store.js` reads and writes the private bucket. Account deletion removes files from it directly.

**Not connected yet:**

- the queue, the bucket and the signing key (`PRO_REPORTS_QUEUE`, `PRO_REPORTS_R2`, `PRO_REPORTS_SIGNING_KEY`, `PRO_REPORTS_SIGNING_KEY_ID`), which only the owner can create;
- a renderer. The server holds a report's digest, not the report, so nothing can be rendered until the owner decides how the report reaches the server. Until then a job ends as `renderer_unavailable`.

The signing key belongs to the issuance service alone. Without it, jobs are `unavailable`.

Grants for the restricted actions come from server-side records only, never from the request body (`grantsFor` in `worker/handlers/reports-v2.js`):

- **Issuance grant:** the account is listed in `env.PRO_ISSUANCE_ACCOUNTS`, a JSON array of user ids. It is unset by default, which means nobody has the grant. Setting it is an owner action.
- **Archive consent:** an active `archive` receipt in `pro_consent_receipts` for exactly that book. A request without a book needs an account-wide receipt; neither kind covers the other.
- **Sync consent:** an active `sync` receipt, matched the same way. It is read only while `report_sync` is on.

If the receipts cannot be read, a restricted action is refused and the consent routes answer `503 consent_unavailable`. No server feature reads the `ai` receipt yet: the research assistant (`worker/lib/risk/research-assistant.js`) has no route, and whoever adds one must pass it the state from `activeConsent`.

`archive: true` in the request asks for the `archive` action as well as `sign`. Both must pass: the grant, the flag and the metered allowance (`issued.reports`, `archive.bytes`). The plan's paid period follows `getSubscription()`: once `current_period_end` has passed, a `past_due` or cancel-at-period-end plan counts as `expired`.

`verifyIssued` returns one of `verified`, `unknown_key`, `bad_signature` or `bytes_mismatch`. It also states the limited attestation: the issuer attests provenance, not correctness.

## Recurring drafts (#782)

`worker/lib/pro/schedules.js`:

- `periodOf` computes the closed period in the schedule's time zone. Cutoffs are exact local midnights across DST changes.
- A failed permission check pauses the schedule with a reason. History is never changed.
- Resume starts a new schedule version. A period still has **one outcome** across all versions: a draft, a skip, or `paused` when it closed during a pause. The period that closed last is still prepared after a resume.
- `status()` reports the last successful cutoff and the missed periods: the newest six in `missed`, the number of older ones in `missed_earlier`. Periods count from when the schedule was made. The period that closed just before that is prepared by the first daily run, and is reported as missed only when there is no draft a day after the schedule was made. It carries a note that nothing is monitored between runs.

**Templates.** `template_id` holds a built-in template, or the member's own section order spelled out as `layout/1:summary,loans,coverage,methodology`. Only known sections are accepted, each once, with Summary, Coverage and Methodology always present. The page offers the member's own templates and the section orders of reports saved on the device. The name of the layout, titles, units, paper size and scenarios are not sent or stored. A schedule cannot be edited: cancel it and add another.

**Opening a prepared draft** (`assets/js/pro/scheduled-draft.js`). The Reports page asks the server first, then builds the report from figures saved on the device:

- Figures count for the period when their cutoff lies after its start and not after its end. The newest of the draft's book are used. The report opens as a dated historical report, because its period is closed. A personal draft never takes a client's figures. Reports saved from the sample pages, and reports without positions, are never figures.
- Figures nearer the start of the period than its end are used only when the member chooses them. Whenever figures are a day or more older than the end of the period, the page says by how many days.
- With two books in the period, or only figures of another date, the member chooses. Figures of another date give a report with that date.
- Without figures the page says so and creates nothing.
- If the member has opened a report or is typing when the server answers, nothing is replaced and focus stays. The page offers the draft with a button, which waits until unsaved work is saved or dropped.
- The report is saved on the device as a draft under the same id, so opening it again gives the same report. Notes, history and approval of the earlier report are not carried over. Nothing is sent or approved.
- Local reports are not linked to a client's book yet, so a draft for a client finds no figures on any device, and the page says that. The page adds personal schedules only.

Comparisons (`assets/js/pro/compare.js`) pin two digests and attribute changes to `market`, `holdings`, `coverage_changed`, `new_unsupported_holding` and `model_revision`. A trend percentage is suppressed whenever the two periods differ in denominator, model, currency, coverage completeness or unresolved rows, and the reasons are listed.

## Page hand-off (`report-handoff/1`)

Another page starts a report by writing `sessionStorage["defiscoring.pro.handoff"]` and linking to `/dashboard/reports/?from=<source>`. Nothing is sent to the server.

```
{ "schema": "report-handoff/1",
  "view":  { "source", "route", "book_id", "cutoff", "selected": [{ "id", "kind", "label" }], "excluded": [] },
  "input": <a buildRevision input; input.book_id === view.book_id> }
```

The Reports page reads the key once and removes it, then drops `?from=` from the address. A missing or malformed hand-off shows a notice; it never falls back to sample data. `assets/js/pro/handoff.js` (`portfolioHandoff`) builds one from the `/api/portfolio` response. Its rules are in the handoff record of 2026-12-15.

Screens that hand off: the portfolio page (`?from=portfolio`) and the risk inbox's loan comparison (`?from=inbox&template=lending_stress`, built by `comparisonDraft` in `assets/js/pro/inbox.js`).
