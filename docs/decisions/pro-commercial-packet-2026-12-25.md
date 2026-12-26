# Pro reporting: approval register (25 December 2026)

**Nothing here is decided.** "Recommended" is an engineering suggestion, not an approval. Every switch named below is
off, and no price, plan, billing product or customer record was changed.

**To answer:** reply with the number and the choice, for example "R1 yes, R2 A, R3 365". Any subset is fine. A row
without an answer stays off. Earlier versions of this page numbered the same decisions 1 to 20; those numbers are in
the "Was" column.

| # | Was | Decision | Recommended | Unblocks |
|---|---|---|---|---|
| R1 | 1 | `pro_reports` is the one switch for personal reports | yes | #1019 closes |
| R2 | 2 | Who gets personal reports first | A: named accounts, then everyone on a paid plan | #743, #834 |
| R3 | 3 | Days a saved report is kept | 365 | #234: saving on the server |
| R4 | 4 | A health factor just under 1 | A: round down near the limit | #871 |
| R5 | 5 | How a client report reaches the server to be signed | A: the author sends it with the request | #780: the renderer can be built |
| R6 | 6 | Signing key, queue and private bucket | none: may cost money | #780, #781 |
| R7 | 7 | Accounts that may open client books | none | #779, #782 |
| R8 | 8 + new | Longest life of a recipient link, and when it closes early | 90 days; close early: yes | #781 |
| R9 | 9 | Keep a deleted reviewer's opaque ID in the approval record | yes | #779 |
| R10 | 10 | Where treasury and performance figures are kept | A: on the member's device | #783, #784 |
| R11 | 11 | Accept the model licence and provider terms | none: needs authority | #857 |
| R12 | 12, 13 | A spending limit for a paid trial, then the customer rate | none: this is spending and pricing | #857, then charging |
| R13 | 14 | Approve the access map | yes | #223 |
| R14 | 15 | Limits for `portfolio.imports` and `reports.stored` | none: this is pricing | #223, #229, #234 |
| R15 | 16 | Where refused requests are counted | A: Analytics Engine | #223 |
| R16 | 17 | Rights terms for each data source | none | #744 |
| R17 | 18 | Name the independent reviewers | none | #750, #803 |
| R18 | 19 | Three rules for files read by other systems | one of three, below | #803 |
| R19 | 20 | Permission and budget for a customer study | none | #801, #805 |

**Fastest useful reply:** R1, R3, R4, R5, R8 and R9 cost nothing and need no outside party.

## Personal reports

**R1. One switch.** The published table, the plan rights and the server already read `pro_reports`, and a test compares
all three for every plan and action. Confirming the name does not turn reports on.

**R2. Rollout.**
- A. A few named accounts, then all Pro, Plus and Enterprise members
- B. All of them at once
- C. Not yet

Not tested whichever you choose: a real phone, a screen reader and a paper print. The steps for those are in
`docs/validation/pro-reports-s35/protocols.md`.

**R3. Retention.** Until `REPORT_RETENTION_DAYS` is set, nothing is saved on the server. A member can delete a report
at any time.

**R4. Rounding.** A value of 0.99999999 prints as "1.0000" beside "Breach".
- A. Round down near the limit, so it prints "0.9999" and agrees with the status
- B. Keep the normal rounding and add a note

## Client reports

**R5. How the report reaches the server.** The server holds only the report's fingerprint, so it has nothing to turn
into a file.
- A. The author sends the report with the request. The server checks it against the approved fingerprint, makes and
  signs the file, and keeps only the file
- B. The server uses the author's synced copy. This stores every client report on the server
- C. The author's device makes the file and the server signs it. The server then vouches for a file it did not make

**R6. Services.** Nothing has been created. An authorized operator would need to provide, in this order:

| Item | Setting | Requirement |
|---|---|---|
| Private bucket | `PRO_REPORTS_R2` | No public address. Files are served only through the permission check |
| Queue | `PRO_REPORTS_QUEUE` | One consumer; a message holds only the job's ID |
| Signing key | `PRO_REPORTS_SIGNING_KEY`, `PRO_REPORTS_SIGNING_KEY_ID` | A new Ed25519 key, stored as a secret and used for nothing else. Never sent in a chat or an issue |
| Older public keys | `PRO_REPORTS_PUBLIC_KEYS` | Kept after a key change, so earlier copies can still be checked |
| PDF renderer | a browser-rendering binding | After R5 |
| Who may issue | `PRO_ISSUANCE_ACCOUNTS` | Account list. Unset means nobody |
| Copies a month for each | a number per account or plan | Yours to set |

Please also state a monthly spending limit. While any item is missing, issuing is refused and nothing is charged.

**R7. Client books.** The list goes in `PRO_CLIENT_BOOK_ACCOUNTS`. Unset means nobody.

**R8. Recipient links.** Two answers:
- The longest life. The code allows 90 days today.
- **New:** should a link also close when the reviewer leaves or loses the role, when the approval ends, or when the
  owner's plan lapses? [#1652](https://github.com/DeFiScoring/website/pull/1652) does this, and the link opens again
  if that is restored. The other choice is to keep an issued copy readable until its link expires, unless it is
  withdrawn, revoked or consent ends.

**R9. Reviewer identity.** An approval without its reviewer proves nothing. The ID names nobody.

**R10. Treasury and performance figures.**
- A. On the member's device: nothing new is stored
- B. On the server: they appear on every device

## Paid AI

Charging stays impossible until R11 and both parts of R12 are answered. The code refuses it whatever the other switches say.

**R11. Terms.** Someone with authority accepts the licence and provider terms for the two models. Record:
`docs/data-contracts/workers-ai-usage.md`.

**R12. Trial and rate.**
- First, a trial of real calls with a fixed spending limit. The rates in the code are synthetic, and only a trial can
  compare the provider's token counts with its invoice.
- Then, the customer's rate and terms. Collection and top-ups stay off either way.

## Access, limits and evidence

**R13. Access map.** `docs/access-classes.md` describes what the code does today.

**R14. Limits.** Give a number per plan for each, or drop them.

**R15. Refusal counts.**
- A. Analytics Engine: a flood of refusals cannot load the database
- B. A table in the database

**R16. Source rights.** Which fields may be shown, exported or passed on. A field without terms stays withheld. The
tests use invented terms.

**R17. Reviewers.** #803 needs a person outside the project. #750 needs two people for six cases. An AI does not count.

**R18. File rules.**
- A file that starts with a byte-order mark: accept or refuse?
- Is `1` a valid version name?
- A second delivery that disagrees with the first: recommended, keep the first and report the conflict.

**R19. Study.** It needs permission to contact people, and a budget. Until it is run, nothing may claim that customers
validated the product.
