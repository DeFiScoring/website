## Unreleased — Quote the exact analysis plan the member selected (#1021, #862)

A quote is now built from the compiled plan and carries its hash. Plan and quote
use the same price book revision, so their maximums agree. A plan whose price,
evidence, permissions or prompt changed needs a new plan and a new quote. A
quote accepted for one plan cannot reserve budget for another.

A quote with a damaged price book, allowance or expiry is refused with a reason.
Before, some of these stopped with an error, and a blank allowance was read as
zero.
