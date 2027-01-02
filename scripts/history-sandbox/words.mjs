// Plain words for the codes that the page shows (#1883).
export const READ = Object.freeze({
  eth_getBlockByNumber: "Block by height", eth_getBlockByHash: "Block by hash", eth_getTransactionByHash: "Transaction", eth_getTransactionReceipt: "Receipt", eth_getLogs: "Events", transfers: "Transfers of an address",
  eth_getBalance: "Balance", eth_getTransactionCount: "Transaction count", eth_getCode: "Contract code", eth_getStorageAt: "Storage word",
});
export const DATA = Object.freeze({
  headers: "Block headers", bodies: "Blocks", transactions: "Transactions", receipts: "Receipts", logs: "Events", state: "Balances and contract state",
  "transfers.native": "Transfers of the native coin", "transfers.erc20": "Token transfers (ERC-20)", "transfers.erc721": "NFT transfers (ERC-721)", "transfers.erc1155": "Multi-token transfers (ERC-1155)",
});
export const GAP = Object.freeze({ not_ingested: "not loaded", source_pruned: "deleted by the source", sources_disagree: "sources disagree", no_right: "no right to supply it", expired: "right has ended", not_checked: "stored, but no second source has checked it" });
export const AGE = Object.freeze({ current: "recent", stale: "stale", not_judged: "no age limit is decided", not_measured: "not measured" });
export const SOURCE = Object.freeze({ licensed_upstream: "contracted provider", owned_node: "own node", managed_gateway: "managed gateway", enrichment: "added data" });
export const LINE = Object.freeze({ credits_bought: "Credits bought", credits_refunded: "Credits refunded", payment_disputed: "Payment disputed", dispute_won: "Dispute won", answer: "Answer", charge_reversed: "Charge given back" });
export const ADVICE = Object.freeze({ repeat_same_key: "Repeat it with the same Idempotency-Key. You are not charged twice.", try_again_later: "The same request can work later.", change_or_ask: "Repeating it will not help. Change the request or ask us." });
export const ACTION = Object.freeze({ see_coverage: "See networks and ranges", see_spend: "See use of limits", manage_keys: "Create and end keys", see_requests: "Look up requests", set_budget: "Set limits and alerts", see_statement: "See and download statements", manage_members: "Change members and close projects" });
export const CHARGE = Object.freeze({ captured: "charged", reversed: "given back in full", released: "free, nothing was sent", held: "not settled yet", unknown: "not known" });
export const SAY = Object.freeze({
  not_allowed: "This role may not do that.", not_found: "Not found.", invalid_label: "Give the key a short name without < or >.", chain_not_covered: "Choose at least one network.", method_not_covered: "Choose at least one kind of read.",
  invalid_expiry: "The end date is not possible.", draft_ended: "That took too long. Start again.", already_rotated: "This key is already being replaced.", last_owner: "The last owner cannot be removed.",
  invalid_cap: "Enter a whole number from 0.", invalid_alerts: "Enter up to five whole percentages from 1 to 100, in rising order.", ledger_stopped: "The books are being checked, so there is no statement now.", books_differ: "The books do not agree, so there is no statement now.", not_charged: "There is no charge to give back.",
});
