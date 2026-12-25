# Owner decisions from the #713 design work

**Status:** draft for the owner, 22 Dec 2026. **No decision is recorded here.** Recommendations are
proposals.
**Source:** the D1 to D14 list in [`docs/design/issue-713/README.md`](../design/issue-713/README.md),
checked against main `1baa42c4`.

Seven decisions are open. Four more look settled by later designs and need only a yes. D1, D8 and D12
are already resolved.

| Order | Decision | Recommended | What it unblocks |
|---|---|---|---|
| 1 | [D14](#d14-customer-research) Customer research | C, limited to the #805 study first | Every session with a participant |
| 2 | [D2](#d2-report-exports-by-plan) Report exports by plan | A, Pro and above | Releasing Pro reports; the last undecided plan design (U078) |
| 3 | [D3](#d3-advisor-plan-and-enterprise-price) Advisor plan and Enterprise price | A, keep it as a test idea | Removing test prices from the designs |
| 4 | [D4](#d4-policy-values-that-are-still-blank) Blank policy values | B, set them feature by feature | Final wording on plans, help and account screens |
| 5 | [D13](#d13-public-research-index) Public research index | B, turn on with real data | Links to `/research/` |
| 6 | [D9](#d9-moving-between-prototype-screens-in-a-study) Moving between prototype screens | B, moderator opens screens | Fixing the study build |
| 7 | [D11](#d11-tablet-overview) Tablet overview | B, treat it as a variant | Nothing; tidies the coverage list |

To answer, reply with the letters, for example: `D14 C, D2 A, D3 A, D4 B, D13 B, D9 B, D11 B, confirm the four`.
D14 also needs the details listed under it.

## D14. Customer research

Should we start talking to customers, and how? The options come from the
[#542 decision card](customer-discovery.md). No session has been run.

| Option | What happens | Cost or risk |
|---|---|---|
| A. Defer | Nothing runs | Designs stay untested with people |
| B. Interviews | Conversations only | Doesn't test whether the designs are understood |
| **C. Interviews and task tests** | B, plus participants using the prototype | Recruiting time, and possibly spend |

**Recommended: C, starting with the #805 study only.** Its prototype, two matched books and moderator
sheet are ready. It asks for 8 users from at least 4 organizations, and 4 analyst and reviewer pairs.

**Also needed from you:** which segments, how many sessions each, who does outreach, any spend, approval of the
consent note, and approval of the task wording in
[`study-805-moderator.md`](../design/issue-713/study-805-moderator.md).

## D2. Report exports by plan

Which plans can export a personal report as PDF, CSV or JSON?

What is true now:
- The live pricing page lists PDF report export for Plus and Enterprise only.
- The same page already has a second version, behind the `pro_reports` switch (off), that gives Pro, Plus and
  Enterprise PDF, CSV and JSON.
- The rules the server uses follow the same switch (#1019). While it is off, they match the live page. When it is on,
  they include personal reports in Pro, as #774 asks.
- Local research exports are a separate feature. They stay open to every plan under each option.

| Option | Effect | Cost or risk |
|---|---|---|
| **A. Pro and above** | Matches #774, the prepared page and the server rules | Plus loses PDF as a reason to upgrade |
| B. Plus and above | Matches today's page | #774, the prepared page and the server rules must change |
| C. Pro gets CSV and JSON; Plus adds PDF | Keeps a reason to choose Plus | New rule; nothing is built for it |

**Recommended: A.** It is already built. Choosing it settles the rule; it does not turn on `pro_reports`, which stays a
separate release decision. Until then the live page keeps saying Plus and Enterprise.

## D3. Advisor plan and Enterprise price

The designs show an Advisor plan with a test price per seat. It isn't on the live page. Enterprise shows `[NOT SET]`
in the designs, while the live page says "Priced per contract".

| Option | Effect | Cost or risk |
|---|---|---|
| **A. Keep Advisor as a test idea** | Stays in research prototypes only, marked not approved | No date for a decision |
| B. Approve an Advisor plan | Needs a price, seat limit and book limit from you | No customer evidence yet |
| C. Drop it | Advisor screens move under Enterprise or Plus | Redraws the plan and advisor boards |

**Recommended: A, and use "Priced per contract" for Enterprise in the designs.** Decide on Advisor after D14.
[`pricing-strategy.md`](../pricing-strategy.md) proposes new consumer and developer prices but no Advisor
plan, so read the two together.

## D4. Policy values that are still blank

The boards hold about 100 different bracketed placeholders. Some are policy, such as `[RETENTION RULE]`. Others are not
decisions: `[RESET DATE]` comes from the account, and `[REDACTED]` is deliberate.

| Option | Effect | Cost or risk |
|---|---|---|
| A. Set them all now | Designs are complete | Commits you to rules for features that don't exist |
| **B. Set each one before its feature is released** | Only real promises get made | Placeholders stay in the prototypes for now |
| C. Leave them all blank | No work | Customers could reach a screen with no answer |

**Recommended: B.** These come first, because plans, help and account screens depend on them:

| Value | What you would decide |
|---|---|
| Retention and deletion | How long reports and account data are kept, and how soon deletion completes |
| Support | Hours, and the response time to promise. The live page says sales "typically replies within 1 business day" |
| Billing changes | Proration, grace period, and what happens to reports after cancellation |
| Enterprise service terms | Whether any availability target is published, or only agreed by contract |

Retention and billing terms may need legal review.

## D13. Public research index

`/research/` exists but nothing links to it: `research_entry` is off. The page shows demo data and asks search engines
not to index it.

| Option | Effect | Cost or risk |
|---|---|---|
| A. Link it now | Visitors can browse without a wallet | Public links lead to demo data |
| **B. Link it after the first published snapshot** | The first visit shows real, dated data | Waits for that release |
| C. Keep it off with no trigger | No change | The page stays unused |

**Recommended: B.** By the existing rule, the switch also needs a commit whose research-journey checks pass, and
your recorded decision.

## D9. Moving between prototype screens in a study

Some study tasks cross groups of screens that don't link to each other.

| Option | Effect | Cost or risk |
|---|---|---|
| A. Link every group | Participants move freely | More design work, and it changes screens that are already checked |
| **B. The moderator opens each start screen** | Ready now; the protocol already works this way | Recorded as help with navigation |

**Recommended: B.** The #805 study is one linked flow, so its main tasks don't depend on this.

## D11. Tablet overview

One board shows the Overview at 768 px. It has no check of its own.

| Option | Effect | Cost or risk |
|---|---|---|
| A. Add a check | Tablet is tracked separately | One more item to test and maintain |
| **B. Treat it as a variant of the Overview checks** (U042 to U047) | No new item | Tablet has no separate status |

**Recommended: B.** Either way, the board says "Data gap" without saying that a gap is not zero. That needs a small fix.

## Confirm these four

Later boards answer these in design. None of them is proof that the product does it.

| Item | Question | Answer now in the designs |
|---|---|---|
| D5 | Does first-run recovery keep the chosen book and scope? | Yes. `P02` keeps the book, filter and sort when setup is dismissed |
| D6 | Do links and Back restore the view? | Yes. The link carries book, view and sort, and Back restores filters and focus (`P02`, `P13`). The older `R13` boards don't show it |
| D7 | Can an alert be reassigned? | Yes. `P05` has a reassign step with confirmation |
| D10 | Is there a report template gallery? | Yes. `P08` and `K4BTemplates`; U068 is marked designed |

## Outcome (owner fills in)

| Decision | Choice | Date | Notes |
|---|---|---|---|
| D14 | | | Segments, sessions, outreach, spend: |
| D2 | | | |
| D3 | | | |
| D4 | | | |
| D13 | | | |
| D9 | | | |
| D11 | | | |
| D5, D6, D7, D10 confirmed | | | |
