## Unreleased — Ten owner decisions recorded; an answer that says no no longer clears the activation gate (#1457, #712, #785, #787, #793, #794)

No network is admitted, no source is enabled and nothing is provisioned.

- Recorded on 2026-12-23: the strict Cloudflare-only policy for the pilot (opt-in), the 25 network decisions as they stood, Sepolia test access, the finalized-tag rule for Ethereum only, receipts without `eth_getProof`, a spending ceiling of zero with costs in USD only, node hardware figures as not applicable, and synthetic data only for cohorts and deployments.
- `eth_getTransactionReceipt` is on the RPC read list. No operation sends it yet.
- The pilot packet for #832 records the owner's direction, *narrow*: Ethereum fixtures and Sepolia test access. It is not a signature, and the outcome stays `not_yet_decidable`.
- The activation gate used to clear a decision once it had a date. It now blocks when the answer withholds permission, when its effect is missing, or when a finality rule belongs to another network. It also blocks when the packet, one of its six required decisions or a gate is missing, when a date is in the future or not a real day, and when a gate has no reviewer, review date or expiry. All of these used to pass.
- The qualification record counts a finality rule as approved only when the owner's answer permits it for that network. A date alone used to be enough.
- An offline rehearsal joins the whole network pipeline on synthetic Sepolia data, with a reorg, crashes and a dead letter, and counts what it uses. A dossier for the go, narrow or stop decision links the evidence. It is unsigned.
