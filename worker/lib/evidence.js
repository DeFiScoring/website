// worker/lib/evidence.js — evidence-type taxonomy and observation envelope
// validator (#194). Contract: docs/data-contracts/evidence-types.md.
// ----------------------------------------------------------------------------
// A balance read from a node, a token list from an indexer, a vendor price,
// an NFT asking price, an issuer's statement and a curated dossier are
// different kinds of evidence. Every observation carries an envelope that
// says which, so downstream code can require the right kind per factor and
// never treat an asking price as a sale or two figures from one upstream as
// independent corroboration.
//
// Changing anything here is a contract change: bump
// EVIDENCE_TAXONOMY_VERSION and add a changelog entry to the contract doc
// (test/evidence-types.mjs enforces both).
// ----------------------------------------------------------------------------

export const EVIDENCE_TAXONOMY_VERSION = "1";

export const EVIDENCE_TYPES = Object.freeze({
  chain_state: {
    can_attest: "contract or account state at a specific block, and the logs a block emitted",
    cannot_attest: "market value; any legal claim; that an event was an incident",
    sub_kinds: ["account_balance", "contract_call", "tx_count", "block_tip", "gas_price", "event_log"],
    required: ["chain_id", "block_number", "block_hash", "finality"],
  },
  chain_index: {
    can_attest: "a third party's derived view of history (transfers, token discovery, ownership, off-chain signed votes)",
    cannot_attest: "completeness; finality",
    sub_kinds: ["token_discovery", "transfer_history", "nft_ownership", "event_logs", "offchain_governance"],
    required: [],
  },
  market_feed: {
    can_attest: "a vendor's aggregated price, supply or rate",
    cannot_attest: "executable liquidity; independence from other figures of the same vendor",
    sub_kinds: ["spot_price", "fx_rate", "supply", "identifier_lookup"],
    required: [],
  },
  protocol_aggregate: {
    can_attest: "a vendor's computed aggregate (e.g. TVL)",
    cannot_attest: "the holdings of any party",
    sub_kinds: ["tvl", "protocol_metadata"],
    required: [],
  },
  marketplace: {
    can_attest: "listed asks, executed sales and bids — each a separate sub-kind",
    cannot_attest: "the value of a specific token; freedom from wash trading",
    sub_kinds: ["listed_ask", "executed_sale", "bid"],
    required: ["sub_kind", "venue"],
  },
  issuer_disclosure: {
    can_attest: "what an issuer or attestor stated on a date",
    cannot_attest: "that the statement is true; current state",
    sub_kinds: ["filing", "attestation", "sanctions_list"],
    required: ["document_date", "document_hash", "publisher", "reviewer"],
    never_live: true,
  },
  curated_research: {
    can_attest: "a reviewed human entry with reviewer and date",
    cannot_attest: "live state",
    sub_kinds: ["dossier", "catalog_entry"],
    required: ["reviewer", "reviewed_at"],
    never_live: true,
  },
  derived: {
    can_attest: "a computation over cited inputs",
    cannot_attest: "anything its inputs cannot",
    sub_kinds: ["score", "capitalization", "aggregate"],
    required: ["inputs"],
  },
});

export const TYPE_NAMES = Object.freeze(Object.keys(EVIDENCE_TYPES));

// Envelope fields every observation carries. `raw_ref` (#196) and
// `licence_id` (#195) are mandatory keys; until those stores exist, null /
// "unregistered" are accepted with a warning.
export const COMMON_REQUIRED = Object.freeze([
  "evidence_type", "source_id", "licence_id", "observed_at", "ingested_at", "unit", "locator", "raw_ref", "status",
]);
export const COMMON_OPTIONAL = Object.freeze(["sub_kind", "effective_at", "lineage", "live", "value", "subject_id", "definition"]);

// #119 data-status words, STATUS_VERSION "1" (docs/data-status.md).
export const DATA_STATUSES = Object.freeze([
  "observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting",
]);
export const FINALITY = Object.freeze(["latest", "safe", "finalized", "unknown"]);

const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

// Credentials must never reach a locator, a log line or a stored envelope.
const CREDENTIAL_PATTERNS = [
  /[?&;][\w-]*?(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|passwd|auth|signature|sig)=/i,
  /\/v[23]\/(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))[A-Za-z0-9_-]{16,}(\/|$)/, // Alchemy-style key in the path (an address segment is not a key)
  /\/nft\/v3\/[A-Za-z0-9_-]{16,}/,
  /\bbearer\s+[A-Za-z0-9._-]+/i,
  /\b(x-api-key|x-cg-pro-api-key|authorization)\s*[:=]/i,
  /\/\/[^/\s:@]+:[^/\s@]+@/,                      // user:password@host
  // Token shapes that carry no parameter name, e.g. echoed in a response body.
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,  // JWT
  /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}/,                                // Stripe secret / restricted key
  /\b(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/,       // GitHub token
  // A secret-named JSON field with a literal value. 0x-hex (addresses,
  // hashes) and an already redacted value are not credentials.
  /"[\w-]*?(api[-_]?key|apikey|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd)"\s*:\s*"(?!0x[0-9a-fA-F]*")(?!<redacted>")[^"]{6,}"/i,
];

export function containsCredential(s) {
  return typeof s === "string" && CREDENTIAL_PATTERNS.some((re) => re.test(s));
}

// Request identity without credentials: method, host, path with key-like
// segments masked, and only the query parameters that are not secrets
// (values kept, sorted, so two identical requests share a locator).
export function safeLocator(method, url) {
  const u = new URL(url);
  const path = u.pathname
    .replace(/\/(v[23])\/(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))[A-Za-z0-9_-]{16,}(?=\/|$)/, "/$1/<key>") // keep address segments: two wallets must not share one identity
    .replace(/\/nft\/v3\/[A-Za-z0-9_-]{16,}/, "/nft/v3/<key>");
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !/(^|[_-])(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|auth|signature|sig)$/i.test(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const q = params.length ? "?" + params.map(([k, v]) => `${k}=${v}`).join("&") : "";
  return `${String(method || "GET").toUpperCase()} ${u.host}${path}${q}`;
}

/**
 * Validate one observation envelope.
 * Returns { result: "valid" | "rejected" | "accepted-with-warning", reasons, warnings }.
 * Each rejection reason is a stable machine string.
 */
export function validateEnvelope(env) {
  const reasons = [];
  const warnings = [];
  if (!env || typeof env !== "object") return { result: "rejected", reasons: ["not_an_object"], warnings };
  const t = EVIDENCE_TYPES[env.evidence_type];
  if (!t) return { result: "rejected", reasons: ["unknown_evidence_type"], warnings };

  for (const k of COMMON_REQUIRED) if (!(k in env)) reasons.push(`missing_${k}`);
  for (const k of t.required) {
    if (env[k] == null || env[k] === "" || (Array.isArray(env[k]) && !env[k].length)) reasons.push(`${env.evidence_type}_missing_${k}`);
  }
  if (env.sub_kind != null && !t.sub_kinds.includes(env.sub_kind)) reasons.push("unknown_sub_kind");
  if ("status" in env && !DATA_STATUSES.includes(env.status)) reasons.push("unknown_status");
  for (const k of ["observed_at", "ingested_at", "effective_at", "document_date", "reviewed_at"]) {
    if (env[k] != null && !ISO_RE.test(String(env[k]))) reasons.push(`invalid_${k}`);
  }
  if (typeof env.source_id === "string" && !env.source_id) reasons.push("missing_source_id");
  if (typeof env.locator !== "string" || !env.locator) {
    if ("locator" in env) reasons.push("missing_locator");
  } else if (containsCredential(env.locator)) {
    reasons.push("credential_in_locator");
  }

  if (env.evidence_type === "chain_state") {
    if (env.block_hash != null && !HASH_RE.test(env.block_hash)) reasons.push("chain_state_invalid_block_hash");
    if (env.block_number != null && !(Number.isInteger(env.block_number) && env.block_number >= 0)) reasons.push("chain_state_invalid_block_number");
    if (env.finality != null && !FINALITY.includes(env.finality)) reasons.push("chain_state_invalid_finality");
    if (env.chain_id != null && !Number.isInteger(env.chain_id)) reasons.push("chain_state_invalid_chain_id");
  }
  if (env.evidence_type === "issuer_disclosure" && env.document_hash != null && !/^(0x)?[0-9a-fA-F]{64}$/.test(env.document_hash)) {
    reasons.push("issuer_disclosure_invalid_document_hash");
  }
  if (env.evidence_type === "derived" && env.inputs != null && !Array.isArray(env.inputs)) reasons.push("derived_inputs_not_a_list");
  if (t.never_live && env.live === true) reasons.push(`${env.evidence_type}_labelled_live`);

  // Mandatory keys whose stores do not exist yet.
  if (env.raw_ref === null) warnings.push("raw_ref_pending_196");
  if (env.licence_id === "unregistered") warnings.push("licence_pending_195");
  const known = new Set([...COMMON_REQUIRED, ...COMMON_OPTIONAL, ...t.required,
    "chain_id", "block_number", "block_hash", "finality", "venue", "document_date", "document_hash", "publisher", "reviewer", "reviewed_at", "inputs"]);
  for (const k of Object.keys(env)) if (!known.has(k)) warnings.push(`unknown_field_${k}`);

  if (reasons.length) return { result: "rejected", reasons, warnings };
  return { result: warnings.length ? "accepted-with-warning" : "valid", reasons, warnings };
}

// Two observations corroborate each other only if their lineage shares no
// upstream source. `lineage` lists every upstream source id; the envelope's
// own source_id always counts.
export function lineageOf(env) {
  return new Set([env.source_id, ...(Array.isArray(env.lineage) ? env.lineage : [])].filter(Boolean));
}
export function independent(a, b) {
  const la = lineageOf(a);
  for (const s of lineageOf(b)) if (la.has(s)) return { independent: false, shared: s };
  return { independent: true, shared: null };
}

// ---------------------------------------------------------------------------
// Classification of every outbound call site in worker/ (file#function).
// test/evidence-types.mjs fails when a fetch() call site appears that is not
// here. `non_evidence` marks deliveries, billing and ops calls.
// A site whose type depends on the request names the rule in `by`.
// ---------------------------------------------------------------------------
export const CALL_SITES = Object.freeze({
  "worker/lib/providers.js#alchemyRpc": { type: "chain_state", by: "method: alchemy_* → chain_index (token_discovery); eth_* → chain_state" },
  "worker/lib/providers.js#alchemyRpcBatch": { type: "chain_state", by: "method: alchemy_* → chain_index (token_discovery); eth_* → chain_state" },
  "worker/lib/providers.js#moralisGet": { type: "chain_index", sub_kind: "token_discovery" },
  "worker/lib/providers.js#etherscanCall": { type: "chain_state", by: "module=proxy or action=balance → chain_state; tokentx/txlist/getLogs → chain_index (transfer_history, event_logs)" },
  "worker/lib/providers.js#ethCall": { type: "chain_state", sub_kind: "contract_call" },
  "worker/lib/prices.js#priceTokens": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#priceNative": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#cgIdForSymbol": { type: "market_feed", sub_kind: "identifier_lookup" },
  "worker/lib/prices.js#priceBySymbols": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#usdToFiatRate": { type: "market_feed", sub_kind: "fx_rate" },
  "worker/lib/prices.js#priceByLlama": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#nativesByLlama": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#priceMultipleNatives": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/nft.js#alchemyNftCollections": { type: "chain_index", sub_kind: "nft_ownership", mixed: "floorEth is a marketplace listed_ask riding in an ownership row" },
  "worker/lib/nft.js#moralisNftCollections": { type: "chain_index", sub_kind: "nft_ownership" },
  "worker/lib/nft.js#reservoirNftCollections": { type: "marketplace", sub_kind: "listed_ask", mixed: "ownership counts ride in a marketplace row" },
  // Pre-classified for open PRs so their merge does not trip the coverage test.
  "worker/lib/nft.js#tierFetch": { type: "chain_index", sub_kind: "nft_ownership", by: "timeout wrapper for the three NFT tiers above" },
  "worker/lib/fx.js#getUsdFxRate": { type: "market_feed", sub_kind: "fx_rate" },
  "worker/lib/ingest-adapters.js#fetchObservations": { type: "market_feed", sub_kind: "spot_price", by: "per adapter (#144); the fixture adapter serves synthetic spot prices" },
  "worker/lib/ingest-market-sink.js#fetchTransport": { type: "market_feed", sub_kind: "spot_price", by: "per dataset (#162): price → spot_price, supply:* → supply; the envelope is built by #354 writeRecord" },
  "worker/lib/protocols.js#fetchDefillamaTvl": { type: "protocol_aggregate", sub_kind: "tvl" },
  "worker/lib/score.js#pillarGovernance": { type: "chain_index", sub_kind: "offchain_governance" },
  "worker/lib/sanctions.js#refreshSanctionsList": { type: "issuer_disclosure", sub_kind: "sanctions_list" },
  "worker/index.js#etherscanCall": { type: "chain_state", by: "as providers.js#etherscanCall" },
  "worker/index.js#getTokenPricesByContract": { type: "market_feed", sub_kind: "spot_price" },
  "worker/index.js#handleProtocolScore": { type: "protocol_aggregate", sub_kind: "protocol_metadata" },
  "worker/index.js#loadProtocolCatalog": { type: "curated_research", sub_kind: "catalog_entry" },
  "worker/index.js#ethCall": { type: "chain_state", sub_kind: "contract_call" },
  "worker/index.js#fetchSnapshotVotes": { type: "chain_index", sub_kind: "offchain_governance" },
  "worker/index.js#fetchGasPriceGwei": { type: "chain_state", sub_kind: "gas_price" },
  "worker/index.js#handleReportIssue": { type: "non_evidence", note: "GitHub issue creation" },
  "worker/handlers/auth-google.js#googleSubject": { type: "non_evidence", note: "Google OAuth signing keys" },
  "worker/handlers/auth-google.js#handleGoogleCallback": { type: "non_evidence", note: "Google OAuth token exchange" },
  "worker/lib/email.js#getAccessToken": { type: "non_evidence", note: "email provider auth" },
  "worker/lib/email.js#send": { type: "non_evidence", note: "alert delivery" },
  "worker/lib/stripe.js#stripeRequest": { type: "non_evidence", note: "billing" },
  "worker/lib/telegram.js#getMe": { type: "non_evidence", note: "delivery channel check" },
  "worker/lib/telegram.js#send": { type: "non_evidence", note: "alert delivery" },
  "worker/lib/webhook.js#send": { type: "non_evidence", note: "alert delivery" },
});
