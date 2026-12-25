## Unreleased — Model monitoring compares a model with its own asset class (#1617, #526)

- In a snapshot with several asset classes, the band-shift indicator compared one model's subjects with every subject in the previous snapshot. It could report a large shift when nothing had moved, and misstate a real one. It now compares the same class. No stored rating is affected, and no limit is set yet.
