## Unreleased — Treasury coverage counts borrowed money once (#766)

- Two bills due early could both be shown as covered by the same incoming claim. They now share it.
- A claim pledged to several facilities backs none of them until the pledge is settled, and the reason is listed.
- An unreviewed claim, or one listed with conflicting amounts, no longer backs a facility.
- An unknown cash amount leaves a bill unresolved, with a range. Before, it was read as zero and the gap looked certain.

- When several sources share one limit, more money for an early bill can leave less for a later one. The range for each bill now covers every value of the unknown amounts, and a bill is called covered only when none of them leaves it short.
- A limit shared by several sources can now be given as a range. A limit that cannot be read counts as no money.
- The settled cash total counts each source once, and a fee never takes from another source's money.
- Cash that exists only in a what-if is never called settled.
- The margin ceiling and the leverage loop give no figure for an unknown or impossible input, and name what they could not follow.
- Research modules and prototypes only. No live page or API changes.
