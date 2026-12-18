# Restricted cash allocator (R7, #766)

Module `worker/lib/risk/cash-allocator.js` (`cash-allocator/1`); test `test/risk-cash-allocator.mjs`. Single currency, read-only, exact.

**Inputs.**
- Sources are `cash`, `receipt`, `claim` and `facility`, each with `amount` (a value, `{low, high}` or null for unknown), `uses` (restriction), `available_at` or `bank_credit_at`, `fee` and `scenario`.
- Bills carry `category`, `amount`, `due_at`/`cutoff_at`, `beneficiary_eligible` and an optional versioned priority `{version, order}`.

**Rules.**
- A source can pay a bill only if it is settled by the bill's cutoff and its restriction allows the bill's category. A receipt counts from its **bank credit** time; provider completion does not count.
- Conditional sources count only in their named scenario. Unreviewed claims are excluded.
- Claims that secure a facility are excluded as spendable (`pledged_to_facility`). They set the facility's borrowing base, counting only claims due by each bill's cutoff, and they repay the facility. A nonrenewable facility gives a single capacity `min(limit, base)`.
- Allocation is lexicographic by priority: an incremental max-flow over exact rationals. Sink flows never decrease, so earlier bills keep their coverage, and source capacities prevent double spending. `exhaustiveCoverage()` is the brute-force reference.
- Unknown amounts give `shortfall_range {low, high}`. Status is `covered_settled`, `covered_conditional`, `short` or `unresolved_bound`.
- Fees reduce the usable amount. An ineligible recipient is excluded with `recipient_ineligible`.
- `localInstant(date, "HH:MM", tz)` builds DST-safe settlement cutoffs.
- `freezeDecision()` makes an immutable per-bill record. `measureOutcomes()` counts false coverage, late settlement and unresolved outcomes separately at maturity.
