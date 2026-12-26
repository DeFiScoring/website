# Decision card: commercial packaging

**State:** undecided. Live plans and prices stay as they are.
**Deciding role:** the designated owner.
**Prepared:** 2026-12-23, Session 16, from `main` at `266da9dd`.
**Related:** #542 (discovery), #223 (tiers and quotas), #801 (buyer study), #830 and #831 (pilot and renewal), #834 and #873 (release decisions), #857 to #861 (paid AI use).

This card gathers packaging choices that sit in several documents. It decides nothing and changes no price, plan, checkout or page.

## What is true today

| Fact | Where |
|---|---|
| Four plans: Free, Pro at $15 a month, Plus at $49 a month, Enterprise priced per contract | `worker/lib/tiers.js` |
| Whether live billing charges those prices has not been checked | B1 in [`live-config-verification.md`](live-config-verification.md) |
| The live page lists PDF report export for Plus and Enterprise. The server rules already include personal reports in Pro, behind a switch that is off | D2 in [`design-owner-decisions-2026-12-22.md`](design-owner-decisions-2026-12-22.md) |
| No buyer has been interviewed, no scope has been priced to a buyer, and no pilot has run | [`customer-discovery.md`](customer-discovery.md) |
| Paid AI use is off. All six conditions for turning it on are unmet | [`launch-matrix.md`](launch-matrix.md) |
| Four billing routes exist in the Worker with no row in the launch matrix | S18-F15 in the [verification report](../verification/2026-12-18-s18-independent-verification.md) |

## Decisions

Each one stands alone. Answer any of them without the others.

### P1. Which plans export a personal report?

This is D2, already waiting for an answer. **A.** Pro and above. **B.** Plus and above. **C.** Pro gets CSV and JSON, Plus adds PDF.
Recommended there: A, because it is already built. It does not switch reports on.

### P2. Is there an Advisor plan?

This is D3. **A.** Keep it as a test idea. **B.** Approve it, with a price, seat limit and book limit. **C.** Drop it.
Recommended there: A, until there is buyer evidence.

### P3. Do self-serve prices and limits change?

| Option | Effect | What it rests on |
|---|---|---|
| **A. Keep $15 and $49 until there is evidence** | No change | #801 or a priced pilot has to report first |
| B. Adopt the consumer ladder in [`pricing-strategy.md`](../pricing-strategy.md) | Pro moves to $19 with higher limits; annual prices appear | The author's judgement. That document marks its competitor prices as recalled, not checked |

Recommended: A. The proposal has no customer evidence, and #801 requires live pricing to stay unchanged during the study.

### P4. Is there a separate developer price list?

| Option | Effect | What it rests on |
|---|---|---|
| **A. Not yet** | API access stays inside the current plans | Redistribution rights for market data are undecided (#195) |
| B. Adopt the developer ladder in `pricing-strategy.md` | New paid API plans | Needs #195, the #831 interview gate and an uptime figure nobody has measured (#254) |

Recommended: A. Selling API output needs a right to redistribute it, and no licence row allows that today.

### P5. Do the existing billing routes need a release row?

| Option | Effect |
|---|---|
| **A. Add one row for existing subscription billing** | Its rollback, owner and review date are recorded like every other launch decision |
| B. Record it as outside #873 | #873 stays about portfolio intelligence only |

Recommended: A. The same question applies to the four routes that call the older `llama-3.1-8b-instruct-fast` model.

## Rules under every option

- A price or plan change is its own pull request. It updates `test/claims.mjs` and the #223 fixtures in the same change.
- Live prices are checked (B1) before any new pricing copy is published.
- A trial, a positive reaction or a stated intention is not a sale.
- Nothing here switches on `pro_reports`, paid AI use or a new checkout.

## Outcome (owner fills in)

| Decision | Option | Date | Note |
|---|---|---|---|
| P1 | | | |
| P2 | | | |
| P3 | | | |
| P4 | | | |
| P5 | | | |
