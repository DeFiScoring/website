## Unreleased — The lending pilot refuses inputs that gave a wrong answer quietly (#791)

An independent check of the offline pilot modules found cases where a bad or incomplete input produced an ordinary-looking result. No published score, page or API response changes: none of these modules is wired into a route.

- **Outcome cohort (#794).** Residual debt is now what the *last* liquidation left. Before, a first liquidation that left nothing hid a later one that left debt. A position that fell back into distress after a top-up was counted as rescued, and a position listed twice was counted twice.
- **Exact position (#791).** Health factor, LTV and threshold displays are rounded once. A health factor of 1.01499999999 showed as 1.02, and 0.99499999999 as 1.00. The methodology version is `position-math/1.0.1`; the exact values and the above/at/below relation are unchanged.
- **Aave replay (#790).** The pinned contract code must cover every replayed block, not only the cutoff. A missing pin, an executed rule change with no threshold, and a price round with no block each have a reason and withhold what depends on them.
- **Alert comparison (#792).** Lead time runs from the warning still standing when the position became eligible, not from one that had cleared. Retracting an older price no longer undoes a newer one.
- **Morpho and hub fixtures (#795, #796).** A zero or negative quote, a vault holding more than its market issued, a deficit above a spoke's draw, a metric with no price and a rollback dated the same as an admission are refused.
- **Backfill and cost model (#789, #793).** A backfill stops when part of a split block is silent and pauses when the head lag is unknown. Negative usage is refused, and a grant that expires before the first month no longer fails.
- **Checkpoint follower, interactive reads (#208).** A short reorg no longer stops the follower when the replacement blocks are already final, and a reorg during an outage no longer makes it refuse every honest backup. A source that disagrees with a block known to be final is still refused. Published reads are unchanged.
- **HTTPS node adapter (#212).** A state read at the hash of a replaced block returned the state of the block that took its place, under the old hash. It is now refused, as is a block replaced during an interactive read and a log outside the request. An interactive state read costs one more node call.
- **Ingestion queue (#788).** The simulated queue gave up after five deliveries. Cloudflare counts five retries after the first delivery, so it now gives up after six.
- **Source activation (#785).** A required owner decision recorded twice blocks activation, also when both records permit it.
