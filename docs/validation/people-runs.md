# Studies and reviews that need people

**None has been run. Every result is blank.** On 26 December 2026 the owner answered that participants may not be recruited yet. Preparing is allowed; contacting anyone is not.

This page says how each run goes once it is approved. Automated checks, invented answers and sessions cannot stand in for a person here.

## Which one first

| Order | Run | People | Contact with outsiders | Issue |
|---|---|---|---|---|
| 1 | [A second reader of the file format](#1-second-reader-803) | 1 developer | No, a colleague can do it | #803 |
| 2 | [Tenant separation review](#2-tenant-separation-review-822) | 1 security reviewer | No | #822 |
| 3 | [Rating written explanations](#3-rating-written-explanations-804) | 2 raters, 1 adjudicator | No | #804 |
| 4 | [Held-out evaluation](#4-held-out-evaluation-866) | 7 roles | No, but it needs a paid model run | #866 |
| 5 | [Permitted uses](#5-permitted-uses-823) | 1 qualified legal reviewer | Yes, paid | #823 |
| 6 | [Interviews](#6-interviews-801) | 12 participants | Yes | #801 |
| 7 | [Report comprehension](../design/issue-713/study-805-moderator.md) and [device and screen reader runs](device-test-packet.md) | See those pages | Yes | #805, #742 |
| 8 | [Pilot and renewal](#7-pilot-and-renewal-830-831-834) | 3 teams | Yes, with an offer | #830, #831, #834 |

The first three need no outside contact and no purchase.

## Rules for every run

- Before the first session, write down the date, the commit, this page's version and the roles. Change none of them until the run ends.
- Use roles and numbers in the repository (`P1`, `rater A`), never a name, an employer or a contact detail. Notes stay outside the repository.
- Record every attempt, also the declined, unfinished and unfavourable ones.
- Nobody reviews their own work. Someone who built or wrote the thing cannot rate it, settle a disagreement about it or sign it off.
- With participants: read [the consent note](../discovery/consent-and-data-handling.md) aloud first. Its legal review has not been obtained.
- A missing answer is "unknown". It is never counted as a yes or a zero.

## 1. Second reader (#803)

**Question:** can a developer rebuild the same review from our contract alone?

1. Give the developer only `validation/reconstruction/contract.md` and the fixtures. Send copies, not the folder: `answer-key.json` lies next to them. Do not show either existing reader.
2. They write a reader in any language, without help. Write down every question they ask: each one is a gap in the contract.
3. They return normalized records as JSON for all fixtures.
4. Another person compares the result with the expected results and lists each difference.

**Passes when** no critical field differs: asset, chain, deployment, scope, block, unit, exact amount, time, method, reason or rights. A blank or withheld amount read as zero fails the run at once.

**Settle first:** is a file that starts with a byte-order mark accepted? Is `1` a valid version name? What happens when a second delivery of an item disagrees with the first?

## 2. Tenant separation review (#822)

**Question:** can one customer see anything of another?

1. The reviewer reads the [validation record](risk/X2-822-tenant-assurance.md) and runs `node test/risk-tenant-assurance.mjs`.
2. They write ten attempts of their own before reading the test file: two each for page, API, queue, viewer and staff route. At least one per route asks for a count or a file name.
3. They run them in a local copy with invented tenants. Never against production.
4. For every release condition they write "accepted", "not accepted" or "cannot tell", with a reason.

**Passes when** no attempt returns another tenant's data, count or name, and no condition is "cannot tell". Report a finding through private vulnerability reporting, not in an issue.

**Limit:** the record tests one reference guard, not live routes. The review cannot qualify routes that do not exist yet.

## 3. Rating written explanations (#804)

**Question:** are the fixed-wording explanations correct and complete?

1. The coordinator makes the sheet with `raterPacket` (see [the data contract](../data-contracts/risk-explanations.md)) and keeps the key. Raters do not learn who or what wrote a draft.
2. Two raters work alone. For each claim they open the cited evidence and choose:

| Label | Use it when |
|---|---|
| Accepted | Amount, sign, unit, asset, time and method match the evidence, and the needed warning is there |
| Rejected | Any of these is wrong or missing, or the evidence does not say it |

3. They write down the minutes spent and a reason for each rejection. "Not sure" is a rejection with that reason.
4. The adjudicator sees only the claims where the raters differ.

**Report** for each case: supported claims, required facts present, wrong answers, needless refusals, and time per accepted draft. No accepted draft means no cost per draft.

**Useful improvement**, fixed in advance: 20% less cost per accepted draft with no loss of quality. The model arm stays "unrun" until a bounded model run is approved.

## 4. Held-out evaluation (#866)

**Question:** does a panel of models do better than one model, or than fixed wording?

The 120 cases in the repository are public, so they can only be a rehearsal. A real run needs a private set.

| Role | Does | May not |
|---|---|---|
| Coordinator | Keeps the folder, the salt and the join key | Write prompts, rate |
| Two key authors | Each write all 120 answers alone | See the other key before the freeze |
| Key settler | Decides the cases where the two keys differ | Be a key author |
| Two raters | Accept or reject each draft | See the key or which arm wrote it |
| Adjudicator | Settles their disagreements | Be a rater, or have written prompts |

1. The case writer, who can be the coordinator, makes 30 new incidents with four variants each: five incidents for each of the six categories, and 60 cases with a second question. The [registration](../models/heldout-eval-preregistration.md) has the categories. No case may come from the public set or from prompt development.
2. Put the files in a folder outside every git checkout, as described at the top of `scripts/validation/heldout-private.mjs`.
3. Freeze the set:

```bash
node scripts/validation/heldout-private.mjs freeze <folder>
```

4. Publish the digest it prints on #866 **before any model runs**. It reveals no case and no answer.
5. Give the model operator only `share/candidate-inputs.json` and `share/registration.json`.
6. After the approved run, put the drafts in `submissions.json` and make the blinded sheet:

```bash
node scripts/validation/heldout-private.mjs packet <folder>
```

7. Raters use the labels of run 3, with at most three minutes for each draft. There are 480 drafts, so plan about 24 hours for each rater.
8. Run `check` before scoring. If anything changed after the freeze, the run is void.

**Decision rule**, fixed in advance: the panel wins only with at least 5 percentage points over the best single model and an interval above zero. Otherwise the simpler approach stays. A made-up amount, an unauthorized disclosure or a double charge blocks that arm.

**Still to build before a real run:** the report function labels every model arm as a stub. It must not print a live result until the model route is qualified (#857).

## 5. Permitted uses (#823)

**Question:** which use of a rating is allowed, for whom and where?

1. The owner names the customer types and countries (#544). Without them the reviewer has nothing to review.
2. The reviewer gets the [record](risk/X3-823-permitted-use.md) and the list of uses: public rating, wallet score, personal report, client report, API redistribution, written explanation.
3. For each use and country they give one of: allowed, allowed with conditions, not allowed, not reviewed. Each has a date, an expiry date and an opaque reference.
4. The opinion itself stays private. Only the matrix goes into the repository.

**Passes when** every use that we want to switch on has a dated answer that has not expired. All others stay blocked. This page is not legal advice, and no session may fill in the matrix.

## 6. Interviews (#801)

**Question:** do advisers and risk teams have a repeated need that they would pay for?

The target, questions and exclusions are frozen in [the protocol](risk/S1-801-willingness-to-pay.md). Use the [interview guide](../discovery/interview-guide.md) for the first half.

| Minutes | What |
|---|---|
| 0 to 5 | Consent, role and type of organisation |
| 5 to 20 | "Show me or describe the last exposure review you did." When, how long, for whom, what went wrong. **No product shown yet** |
| 20 to 30 | How often it comes back, who approves it, which budget pays |
| 30 to 40 | The same invented decision three ways: a personal report, a team approval flow, a data feed. Which one, who may see it, what would stop you from buying |
| 40 to 45 | Anything we missed. May we contact you again? |

**Score each organisation on four points**, "yes", "no" or "unknown": a recent real example, a repeated problem, a named decision role, a believable budget route.

| First six eligible organisations | Outcome |
|---|---|
| Four or more have all four | Proceed to a priced offer (run 7) |
| Fewer than four | Narrow to the segment that did, or stop |
| Fewer than six seen | Inconclusive |

Keep four things apart: "would pay", accepted a scope, paid, renewed. Do not quote a price. **Stop the round** if a participant shares client data, if consent is unclear, or if the script changed.

## 7. Pilot and renewal (#830, #831, #834)

The gates are in [the pilot framework](../decisions/pilot-and-renewal.md). What the moderator does each week, for each team:

1. **Monday, before anything happens:** write down whether this week is eligible and why. A reason added later does not count.
2. **During the week:** log every reminder, attempt, failure and support contact. Do not start a review for a team.
3. **Friday:** for each review write down who started it, the decision, whether the evidence opened again, and the outcome. "No change" needs a reason.
4. **After four eligible weeks:** list missed events and false recovery alerts first. Only then look at how often teams came back.
5. **Renewal:** ask one question, "Do you want to continue at this price and scope?" Record paid, waiting on procurement, refused or unknown.

Try the calculator on invented records first: `node test/risk-pilot-economics.mjs`. Each product then needs its own sign-off (#834). A good pilot switches nothing on.

## Record

One row for each run. Leave a cell empty when it was not done.

| Run | Date | Commit | Roles | Attempts, with failures | Result | Link to the redacted record |
|---|---|---|---|---|---|---|
| | | | | | | |

## What the owner has to give

| For | Needed |
|---|---|
| Runs 1 to 3 | The people, by role. No budget |
| Run 4 | The people, an approved model run with a spending limit, and a qualified route |
| Run 5 | Customer types, countries, and a reviewer with a budget |
| Runs 6 and 7, #805 and #742 | Separate dated approvals for contact and for spending |
