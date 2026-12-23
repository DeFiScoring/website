## Unreleased — Treasury coverage counts borrowed money once (#766)

- Two bills due early could both be shown as covered by the same incoming claim. They now share it.
- A claim pledged to several facilities backs none of them until the pledge is settled, and the reason is listed.
- An unreviewed claim, or one listed with conflicting amounts, no longer backs a facility.
- An unknown cash amount leaves a bill unresolved, with a range. Before, it was read as zero and the gap looked certain.
