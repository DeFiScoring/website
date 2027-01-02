# Human review of a research-assistant answer (#806)

A member who doubts an answer on `/dashboard/research-assistant/` can ask for a person to check it. A reviewer reads the answer with its evidence and records a decision. The member sees the decision with the answer.

**Off by default.** Until `ANSWER_REVIEW_ENABLED` is `"true"`, every path below is unknown and the page offers only the local copy.

**Turned off again:** nothing new can be sent, and the staff paths are unknown. What a member already sent stays readable to them (`accepting: false`) and can be taken back, so an answer that a reviewer withdrew stays hidden.

**No one is assigned to review.** The code gives nobody access. See "Before it is turned on".

## States

| State | Meaning | Next |
|---|---|---|
| `received` | Sent, nobody has it | `in_review`, `withdrawn` |
| `in_review` | One reviewer holds it | `decided`, `withdrawn`, or `in_review` by someone else after 72 hours |
| `decided` | Final | none |
| `withdrawn` | Taken back by the member. The copy and the note are erased | none |
| `expired` | Nobody decided in time. The daily job erased the copy and the note. Not in use until the owner sets the period | none. The member can send it again |

| Outcome | What the member sees |
|---|---|
| `stands` | The answer, and the explanation |
| `reworded` | The new wording of one statement, with the old one marked as past |
| `not_supported` | No figure from this answer, only the reason. No copy can be saved |
| `insufficient_evidence` | The answer, and that the evidence cannot settle it |

## Routes

| Route | Who | Body |
|---|---|---|
| `GET /api/v1/answer-challenges?run=scn_…` | the member | |
| `POST /api/v1/answer-challenges` | the member | `{ run_id, statement_id?, note?, share: true }` |
| `POST /api/v1/answer-challenges/{id}/withdraw` | the member | |
| `GET /api/admin/answer-reviews` | staff | |
| `GET /api/admin/answer-reviews/{id}` | staff | |
| `POST /api/admin/answer-reviews/{id}/take` | staff | `{ version }` |
| `POST /api/admin/answer-reviews/{id}/decide` | staff | `{ version, outcome, statement_id?, explanation, corrected_text? }` |

The staff page is `/admin/answer-reviews/`.

## Rules

- **The server rebuilds the answer.** A request names a stored run. The server recalculates it, checks it against the stored holdings and keeps the result with a hash. An altered run is `409 answer_not_verified`. A client cannot send wording or figures.
- **Agreement is explicit.** Without `share: true` nothing is stored (`422 consent_required`). The version of the wording the member agreed to is kept.
- **A reviewer sees an answer only while holding it.** The queue shows an id, times and a state. The content has the question, the statements, their evidence, the names and values of holdings shown there, and the note. It has no member id, wallet, email or portfolio id. Addresses and credential-shaped text are taken out of the note.
- **Nobody reviews their own answer.** The route and a database trigger both refuse it.
- **A reviewer cannot add a figure.** Every figure in the explanation and the new wording must already be in the answer or its evidence, with its sign, currency and unit. Amounts in words ("two hundred", "half", "doubles") are refused unless the answer uses the same word. So are links, addresses, trading advice and statements about eligibility. The check reads English words and digits; a vague phrase such as "far larger" passes.
- **A decision is final.** The history is append-only.
- **The audit log** gets one row for taking and one for deciding, in the same batch as the change. It holds ids and states only.
- **If the page cannot read the reviews,** it shows no figure, because the answer may have been withdrawn.
- **No model** reads, drafts or decides anything. Nothing here is used for training.
- **Limits:** one live request per statement of a run, 20 open and 20 a day per member.
- **Retention:** 180 days after the decision, the daily retention job erases the copy and the note. The decision and its explanation stay, so an answer that was withdrawn stays hidden. The explanation can hold figures from the answer. They go with the portfolio or the account. The same statement cannot be sent again. The job runs even when reviews are switched off. **A request that nobody decides is kept until the owner sets a period** (`ANSWER_REVIEW_UNDECIDED_DAYS`, now unset).
- **Erasure:** deleting the account or the portfolio removes the requests, copies and history. The account export includes them without a reviewer's id.

## Before it is turned on

These are the owner's. The options, exact wording and a table to fill in are in [the decision card](../decisions/answer-review.md).

1. Apply migration `0087`.
2. Name who reviews, and assign the role. The routes need `disposition.record`, which today only `analyst` has, and `AUTHZ_MODE` `dual` or `roles`. Reading a member's figures is new for that role, so please confirm it or name another permission.
3. Approve the agreement wording on the page and add this use to the privacy policy.
4. Name the retention period in the privacy policy: 180 days after the decision, built as above. Set the period for requests that nobody decides.
5. Say how quickly a member can expect an answer. The page promises no time.

## Tests

`test/answer-review.mjs` covers the store, both routes, roles, the limits and erasure. `test/research-assistant-browser.mjs` runs the whole path in Chromium at 1440, 390 and 320 px. Both use invented holdings and test accounts. **No person has reviewed an answer, and nothing was run on a phone or with a screen reader.**
