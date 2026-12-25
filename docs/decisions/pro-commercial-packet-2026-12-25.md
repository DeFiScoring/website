# Pro reporting: decisions for the owner (25 December 2026)

Nothing here is decided. Every switch named below is off, and no price, plan, billing
product or customer record was changed. Checked on `main` at `bab31889e`. The routes for
client books, copies and links (decisions 5 to 9) are in
[#1478](https://github.com/DeFiScoring/website/pull/1478), not yet on `main`.

**To answer:** reply with the number and the letter, for example "1 yes, 2 A, 3 365".

## Needed to release personal Pro reports

### 1. Is `pro_reports` the one switch for personal reports? (#1019)
Recommended: **yes**. The published table, the plan rights and the server already read it, and a
test compares all three for every plan and action. Confirming the name closes #1019. It does not
turn reports on; that is decision 2.

### 2. Who gets reports first, and when? (#743, #834)
- A. A few named accounts, then all Pro, Plus and Enterprise members (recommended)
- B. All of them at once
- C. Not yet

Still untested whichever you choose: a real phone, a screen reader and a paper print.

### 3. How many days is a saved report kept? (#234)
Recommended: **365**, and a member can delete one at any time. Until `REPORT_RETENTION_DAYS` is
set, nothing is saved on the server.

### 4. How is a health factor just under 1 shown? (#871)
A value of 0.99999999 prints as "1.0000" beside "Breach".
- A. Round down near the limit, so it prints "0.9999" (recommended: the number then agrees with the status)
- B. Keep the normal rounding and add a note

## Needed for client reports

### 5. How does a report reach the server when a copy is issued? (#780)
The server holds only the report's fingerprint, so it has nothing to turn into a file.
- A. The author sends the report with the request. The server checks it against the approved
  fingerprint, makes and signs the file, and keeps only the file (recommended)
- B. The server uses the author's synced copy. This stores every client report on the server
- C. The author's device makes the file and the server signs it. The server then vouches for a
  file it did not make

### 6. The services for issuing (#780)
Needed: a signing key, a queue, a private bucket, the accounts that may issue, and how many copies
a month each may issue. Creating them may cost money, so no session has done it.

### 7. Who may open client books? (#779)
A list of accounts in `PRO_CLIENT_BOOK_ACCOUNTS`. Unset means nobody. No recommendation.

### 8. The longest life of a recipient link (#781)
Recommended: **90 days**, which is what the code allows today.

### 9. When a reviewer deletes their account, does their opaque ID stay in another owner's approval record? (#779)
Recommended: **yes**. An approval without its reviewer proves nothing. The ID names nobody.

### 10. Treasury and performance figures (#783, #784)
- A. Keep them on the member's device (recommended: nothing new is stored)
- B. Store them on the server, so they appear on every device

## Needed for paid AI commentary

### 11. Model terms (#857)
Someone with authority must accept the licence and provider terms for the two models.
Record: `docs/data-contracts/workers-ai-usage.md`.

### 12. A paid trial of real calls (#857)
The rates in the code are synthetic. Real charging stays impossible until a trial compares the
provider's token counts with its invoice. The trial spends money, so it needs a limit from you.

### 13. The customer rate for AI (#860)
Not set. No recommendation: this is pricing. Collection and top-ups stay off either way.

## Access and limits

### 14. Approve the access map (#223)
Recommended: **yes**. `docs/access-classes.md` describes what the code does today.

### 15. Two limits with no value (#223, #229, #234)
`portfolio.imports` and `reports.stored`: give a number per plan, or drop them. No recommendation:
this is pricing.

### 16. Where counts of refused requests are kept (#223)
- A. Analytics Engine (recommended: a flood of refusals cannot load the database)
- B. A table in the database

## Evidence only people can give

### 17. Rights terms for each data source (#744)
Which fields may be shown, exported or passed on. A field without terms stays withheld. The
tests use invented terms.

### 18. Independent review (#803, #750)
#803 needs sign-off by a person outside the project. #750 needs two real reviewers for six cases.
No reviewer result exists today.

### 19. Three rules for files read by other systems (#803)
- A file that starts with a byte-order mark: accept or refuse?
- Is `1` a valid version name?
- A second delivery that disagrees with the first: recommended, keep the first and report the conflict.

### 20. Customer study (#801, #805)
Not run. It needs separate permission to contact people and to spend. Until then nothing may
claim that customers validated the product.
