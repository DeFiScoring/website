## Unreleased — Chain qualification: refuse inputs that used to pass (#1384, #785, #787, #788, #789)

Fixture-only modules. No route, binding, migration or network changes, and no source is admitted.

- #785: an admitted network with no routing revision is no longer live. It answers `routing_revision_missing`. Only the decision `admitted` admits: `refused`, `pending` or a missing decision used to pass. A network other than Ethereum also needs its approved Cloudflare-native source.
- #787: a chain-1 reader refuses an adapter configured for another network. Pinned reads check the header's height and hash. Paged logs refuse a range whose history changed between pages, logs from outside the page, and two hashes for one block. A partial answer now counts pages, not logs.
- #788: the same block hash with different events is refused and recorded for review; it was silently dropped. A changed filter version on a recorded window is refused; its events were never processed. Inverted, negative, fractional and hashless windows are refused.
- #789: a competing block at the tip's own height is a reorg; it was reported as no fork. A fork below the tip now retracts every held block above the ancestor. A rebuild that mixes two branches, a candidate from an older generation, a missing authority epoch, and a range answer that omits, repeats or adds a block are all refused. The backfill runner also refuses pages that belong to two branches.
- The fixture qualification record counts six more header reads, from the paged-log check. Nothing else in it changed.
- After a reorg, the ingestion outbox can take back the replaced windows and accept the new branch. It used to refuse the new branch for good, and could still apply work queued for the old one.
