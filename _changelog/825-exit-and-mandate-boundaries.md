## Unreleased — Exit depth and investment limits: refuse unusable claims and exceptions (#825, #827)

- A negative or conflicting claim no longer raises the capacity left for others, and cash with no known time is never usable.
- A confirmation after the deadline is reported as late.
- New assumptions grid: usable cash by horizon for each combination of outage, pause, cap and price limit.
- An exception excuses a breach only for its own policy, with the required review on record and within the policy's expiry limit. A rejection overrides an approval.
- Policies must state an expiry limit and a required review.
- Research modules and prototype only. No live page or API changes.
