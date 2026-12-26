# Restricted cash allocator (R7, #766)

Module `worker/lib/risk/cash-allocator.js` (`cash-allocator/3`); test `test/risk-cash-allocator.mjs`. Single currency, read-only, exact.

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
- An input that cannot be read is never taken as good. A source with an unreadable date (`invalid_date`), a negative or unreadable amount, fee or range (`invalid_amount`), or another `currency` (`other_currency`) pays nothing and is listed in `excluded_sources`. A bill with no readable due date or amount, or two bills with one id, makes `allocate()` throw: leaving the bill out would hide what is owed.
- `localInstant(date, "HH:MM", tz)` builds DST-safe settlement cutoffs.
- `freezeDecision()` makes an immutable per-bill record. `measureOutcomes()` counts false coverage, late settlement and unresolved outcomes separately at maturity.

## Residual additions (S15, 2026-12-16)

Each canonical source id is counted once; a repeat listing lands in `excluded_sources` with `duplicate_source_id`. One id listed with different terms is refused in full (`conflicting_source_id`), whatever the order. Sources sharing a `resource_id` route through one node capped at `input.resources[id].cap`, or at the largest member cap when no cap is declared, so shared liquidity is allocated once (`shared_resources` reports cap and use, and `remaining` never shows a route more than its resource has left). Bill output carries `due_at` and `cutoff_at`.

## Version 2 (2026-12-23): borrowed money counted once

- Bills that share a cutoff share the claims due by it. Version 1 let each bill draw the whole base, so two early bills could both be covered by one claim.
- A claim named twice by one facility counts once. A claim pledged to several facilities backs none of them (`pledged_to_several_facilities`).
- An unreviewed claim, or one listed with conflicting terms, cannot back a facility.
- A claim's amount may be a range or unknown, like any other. An unknown amount gives a range from no gap to the whole gap.

## Version 3 (2026-12-25): what an unknown amount can do to later bills

- `shortfall_range` holds the smallest and largest shortfall over **every** value of the unknown amounts. Version 2 took all of them low, then all of them high. Behind a shared resource or a facility's limit, more money for an earlier bill can leave a later one with less. Such a bill was called covered, with a range that ran from high to low.
- `status` follows the range. A bill is covered only when no value leaves it short.
- `covered`, `shortfall`, `sources` and `remaining` are one allocation, with every unknown amount at its low end. `shortfall` can therefore be below `shortfall_range.high`.
- Unknown amounts behind a shared limit are tried at both ends, up to 256 cases. Above that, or with an unknown facility on a resource without a declared cap, the result carries `range_not_narrowed: true`: no bill is promised cover, and the range is wider than it need be.
- A shared limit (`resources[id].cap`) may be a range `{low, high}`, and the bills' ranges cover it. With a negative or unreadable limit, the sources that draw on it pay nothing (`invalid_resource_cap`).
- `settledCashAt()` gives the least that is certainly there. A source listed twice counts once, conflicting or unreadable listings count as nothing, a range counts at its low end, and a fee never takes from another source's money.
- Cash that belongs to a scenario is `covered_conditional`, never `covered_settled`.
