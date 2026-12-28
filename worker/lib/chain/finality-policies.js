// The finality rules the owner has approved (#208).
//
// Only the method is decided: the finalized tag, for Ethereum (decision D07 on
// #208, 2026-12-23). Every other chain is deferred. It has no row here, so
// `publishable` refuses it, and an alert scan keeps its present path there.
// No depth is written in code (test/finality-checkpoint.mjs holds that): a depth is
// the owner's to set. So this is less than the full policy row of `validatePolicy`,
// and nothing here may feed a checkpointer, which needs such a row.
export const APPROVED_RULES = new Map([
  ["ethereum", Object.freeze({ chain_id: "ethereum", method: "finalized_tag", status: "approved", approved_by: "role:owner", approved_at: Date.UTC(2026, 11, 23) })],
]);
