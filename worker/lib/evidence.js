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


export const EVIDENCE_TAXONOMY_VERSION = "2";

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
export const COMMON_OPTIONAL = Object.freeze(["sub_kind", "effective_at", "lineage", "live", "value", "subject_id", "definition", "dataset"]);

// #119 data-status words, STATUS_VERSION "1" (docs/data-status.md).
export const DATA_STATUSES = Object.freeze([
  "observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "unpriced", "demo", "conflicting",
]);
export const FINALITY = Object.freeze(["latest", "safe", "finalized", "unknown"]);

const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

// Credentials must never reach a locator, a log line or a stored envelope.
const CREDENTIAL_PATTERNS = [
  /[?&;#][\w-]*?(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|passwd|auth|signature|sig)=/i,
  // Alchemy-style key in the path (an address segment is not a key). The text
  // can be a body, an envelope or a sentence, so whatever follows the key is
  // irrelevant (#1352), and JSON may write the slashes as "\/", with more
  // backslashes when nested.
  /\/v[23](?:\\*\/)+(?!0x[0-9a-fA-F]{40}(?![0-9a-fA-F]))[A-Za-z0-9_-]{16,}/,
  /\/nft\/v3(?:\\*\/)+[A-Za-z0-9_-]{16,}/,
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
  // The same field holding a list, and a header kept as a [name, value] pair.
  /["'][\w-]*?(api[-_]?key|apikey|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd)["']\s*(?::\s*\[|,)\s*["'](?!0x[0-9a-fA-F]*["'])(?!<redacted>["'])(?=[^"']*\d)[^"'\s]{16,}["']/i,
  // A setting written as NAME=value or name: value. The value must be long and
  // hold a digit, so prose about a key is not one.
  /(?:^|[\s"'`({[])[\w-]*?(api[-_]?key|apikey|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd)\s*[=:]\s*(?!0x[0-9a-fA-F]+\b)(?=[\w+/.~-]*\d)[\w+/.~-]{16,}/i,
  // The same field in single quotes, e.g. a printed object in an error text.
  /'[\w-]*?(api[-_]?key|apikey|access[-_]?token|client[-_]?secret|secret[-_]?key|private[-_]?key|password|passwd)'\s*:\s*'(?!0x[0-9a-fA-F]*')(?!<redacted>')[^']{6,}'/i,
  // An Authorization header kept as a JSON field.
  /["']authorization["']\s*:\s*["'](?:basic|digest|token|apikey|key)\s+(?!<redacted>)[^"'\s]{6,}/i,
];

// A body can carry the same URL or field encoded: "\u0026" for "&" (the
// default of some JSON encoders), "\/" and "\"" in nested JSON, "%2F" in a
// URL passed as a parameter, or "&#x2F;" in HTML (#1352). One pass undoes one
// layer. An escaped line break or tab becomes a space, so a word after it still
// starts a word. Only printable ASCII is decoded; the rest stays as written. The
// lookbehind keeps a long run of backslashes linear.
const ENCODED = /(?<!\\)\\+(?:u00([0-9a-f]{2})|x([0-9a-f]{2})|(["'/])|([nrt]))|%([0-9a-f]{2})|&(?:#x0*([0-9a-f]{2})|#0*(\d{2,3})|(amp|quot|apos));/gi;
const NAMED = { amp: "&", quot: '"', apos: "'" };
function decodeLayer(s) {
  return s.replace(ENCODED, (m, u, x, ch, ws, pct, hex, dec, name) => {
    if (ch) return ch;
    if (ws) return " ";
    if (name) return NAMED[name.toLowerCase()];
    const code = dec ? Number(dec) : parseInt(u ?? x ?? pct ?? hex, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : m;
  });
}
const MAX_LAYERS = 4;

// True when test(text) holds for the text as written or under up to MAX_LAYERS
// layers of encoding. Decoding only adds matches: every layer is checked.
function atAnyLayer(s, test) {
  if (typeof s !== "string") return false;
  for (let layer = 0, text = s; ; layer++) {
    if (test(text)) return true;
    if (layer === MAX_LAYERS) return false;
    const next = decodeLayer(text);
    if (next === text) return false;
    text = next;
  }
}

/** True when the text holds something shaped like a credential. */
export function containsCredential(s) {
  return atAnyLayer(s, (text) => CREDENTIAL_PATTERNS.some((re) => re.test(text)));
}

/** True when the text holds one of these known secret values (6 characters or more), encoded or not. */
export function containsSecretValue(s, secrets) {
  const known = (secrets || []).filter((x) => typeof x === "string" && x.length >= 6);
  return known.length > 0 && atAnyLayer(s, (text) => known.some((x) => text.includes(x)));
}

const SECRET_PARAM = /(^|[_-])(api[-_]?key|apikey|key|access[-_]?token|token|secret|password|passwd|auth|signature|sig)$/i;
const SECRET_PARAM_CAMEL = /[a-z0-9](Key|Token|Secret|Password|Passwd|Auth|Signature|Sig)$/;
const ADDRESS_SEGMENT = /^0x[0-9a-fA-F]{40}$/;
function maskKeySegment(segment) {
  let s = segment;
  try { s = decodeURIComponent(segment); } catch { /* keep it as written */ }
  // An address stays: two wallets must not share one identity.
  return ADDRESS_SEGMENT.test(s) || !/^[A-Za-z0-9_-]{16,}/.test(s) ? segment : "<key>" + s.replace(/^[A-Za-z0-9_-]+/, "");
}

// Request identity without credentials: method, host, path with key-like
// segments masked, and only the query parameters that are not secrets
// (values kept, sorted, so two identical requests share a locator).
export function safeLocator(method, url) {
  const u = new URL(url);
  const path = u.pathname
    .replace(/(\/v[23]\/+)([^/]+)/g, (m, lead, segment) => lead + maskKeySegment(segment));
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !SECRET_PARAM.test(k) && !SECRET_PARAM_CAMEL.test(k))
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
// test/evidence-types.mjs fails when an outbound call site appears that is not
// here: fetch(), an injected fetchImpl(), or a caller of a transport wrapper
// (scripts/outbound-call-sites.mjs). `non_evidence` marks deliveries, billing and ops calls.
// A site whose type depends on the request names the rule in `by`.
// ---------------------------------------------------------------------------
export const CALL_SITES = Object.freeze({
  "worker/lib/providers.js#alchemyRpc": { type: "chain_state", by: "method: alchemy_* → chain_index (token_discovery); eth_* → chain_state" },
  "worker/lib/providers.js#alchemyBatch": { type: "chain_state", by: "method: alchemy_* → chain_index (token_discovery; alchemy_getAssetTransfers: transfer_history); eth_* → chain_state" },
  "worker/lib/providers.js#moralisGet": { type: "chain_index", sub_kind: "token_discovery" },
  "worker/lib/providers.js#etherscanCall": { type: "chain_state", by: "module=proxy or action=balance → chain_state; tokentx/txlist/getLogs → chain_index (transfer_history, event_logs)" },
  "worker/lib/providers.js#nodeRpc": { type: "chain_state", sub_kind: "contract_call" },
  "worker/lib/prices.js#priceTokens": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#priceNative": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#priceByLlama": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#nativesByLlama": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/prices.js#priceMultipleNatives": { type: "market_feed", sub_kind: "spot_price" },
  "worker/lib/nft.js#alchemyNftCollections": { type: "chain_index", sub_kind: "nft_ownership", mixed: "floorEth is a marketplace listed_ask riding in an ownership row" },
  "worker/lib/nft.js#moralisNftCollections": { type: "chain_index", sub_kind: "nft_ownership" },
  "worker/lib/nft.js#reservoirNftCollections": { type: "marketplace", sub_kind: "listed_ask", mixed: "ownership counts ride in a marketplace row" },
  "worker/lib/nft.js#tierFetch": { type: "chain_index", sub_kind: "nft_ownership", by: "timeout wrapper for the three NFT tiers above; each tier is a call site of its own" },
  "worker/lib/fx.js#getUsdFxRate": { type: "market_feed", sub_kind: "fx_rate" },
  "worker/lib/ingest-adapters.js#fetchObservations": { type: "market_feed", sub_kind: "spot_price", by: "per adapter (#144); the fixture adapter serves synthetic spot prices" },
  "worker/lib/ingest-market-sink.js#fetchTransport": { type: "market_feed", by: "per #162 dataset: price → spot_price; supply:* → supply" },
  "worker/lib/chain/egress.js#rpcCall": { type: "chain_state", by: "read-only JSON-RPC to a registry endpoint (#210): eth_getBalance → account_balance; eth_call, eth_getCode, eth_getStorageAt → contract_call; eth_getTransactionCount → tx_count; eth_blockNumber, eth_getBlockBy*, eth_chainId, net_version → block_tip; eth_getLogs → event_log; eth_getTransactionByHash, eth_getTransactionReceipt → chain_state with no sub-kind of their own" },
  "worker/lib/protocols.js#fetchTvl": { type: "protocol_aggregate", sub_kind: "tvl" },
  "worker/lib/protocols.js#loadMetadata": { type: "protocol_aggregate", sub_kind: "protocol_metadata" },
  "worker/lib/score.js#pillarGovernance": { type: "chain_index", sub_kind: "offchain_governance" },
  "worker/lib/sanctions.js#refreshSanctionsList": { type: "issuer_disclosure", sub_kind: "sanctions_list" },
  "worker/lib/etherscan-legacy.js#etherscanCall": { type: "chain_state", by: "as providers.js#etherscanCall" },
  "worker/handlers/onchain.js#getTokenPricesByContract": { type: "market_feed", sub_kind: "spot_price" },
  "worker/handlers/protocol-score.js#handleProtocolScore": { type: "protocol_aggregate", sub_kind: "protocol_metadata" },
  "worker/handlers/exposure.js#loadProtocolCatalog": { type: "curated_research", sub_kind: "catalog_entry" },
  "worker/handlers/gas.js#fetchGasPriceGwei": { type: "chain_state", sub_kind: "gas_price" },
  "worker/handlers/report-issue.js#handleReportIssue": { type: "non_evidence", note: "GitHub issue creation" },
  "worker/handlers/auth-google.js#googleSubject": { type: "non_evidence", note: "Google OAuth signing keys" },
  "worker/handlers/auth-google.js#handleGoogleCallback": { type: "non_evidence", note: "Google OAuth token exchange" },
  "worker/lib/email.js#getAccessToken": { type: "non_evidence", note: "email provider auth" },
  "worker/lib/email.js#send": { type: "non_evidence", note: "alert delivery" },
  "worker/lib/stripe.js#stripeRequest": { type: "non_evidence", note: "billing" },
  "worker/lib/telegram.js#getMe": { type: "non_evidence", note: "delivery channel check" },
  "worker/lib/telegram.js#send": { type: "non_evidence", note: "alert delivery" },
  "worker/lib/webhook.js#send": { type: "non_evidence", note: "alert delivery" },
});

// ===========================================================================
// Evidence items, stance and source documentation (#184, evidence half).
// Contract: docs/data-contracts/evidence-items.md. Versioned separately from
// the taxonomy above (EVIDENCE_ITEMS_VERSION); the taxonomy is unchanged.
//
// An evidence item is a dated document or reference attached to one subject
// and one dimension. It points at bytes in the immutable evidence store
// (evidence_objects.ref, #196) and never copies them. Its stance says whether
// it supports the rating, contradicts it, or is context. Contradicting items
// are first-class: the public payload returns them in the same response as
// supporting items.
//
// Source documentation is a set of fields, not a table: the "source registry"
// overlap on #200 is still open, and #184 must extend the one ruled table
// rather than create a second registry. The functions below take the
// documentation entries as input and check them, whatever table holds them.
// ===========================================================================

export const EVIDENCE_ITEMS_VERSION = "1";

export const STANCES = Object.freeze(["supports", "contradicts", "context"]);
// The `role` vocabulary the browser export already reads
// (assets/js/research-export.js: default "supporting"; the research fixture
// uses "counterevidence"). The payload carries both words.
export const STANCE_ROLE = Object.freeze({ supports: "supporting", contradicts: "counterevidence", context: "context" });
export const DOCUMENT_KINDS = Object.freeze(["attestation", "audit", "filing", "incident_report", "dossier", "catalog_entry", "observation"]);
// Stored decisions; `superseded` and `link_broken` are derived on read.
export const EVIDENCE_ITEM_STATES = Object.freeze(["submitted", "accepted", "rejected", "superseded", "link_broken"]);
export const REVIEW_DECISIONS = Object.freeze(["accepted", "rejected", "resolved"]);
// States a public reader sees. A submitted item is not yet evidence; a rejected one is not evidence.
export const PUBLIC_ITEM_STATES = Object.freeze(["accepted", "superseded", "link_broken"]);

const ROLE_RE = /^[a-z][a-z0-9_]*$/;           // a role id, never a person's name
const SHA_HEX_RE = /^[0-9a-f]{64}$/;
const REF_RE = /^sha256:[0-9a-f]{64}$/;

/** Problems with one evidence item; empty means storable. Stable machine strings. */
export function evidenceItemProblems(it) {
  const p = [];
  if (!it || typeof it !== "object") return ["not_an_object"];
  for (const k of ["subject_type", "subject_id", "dimension", "source_id"]) if (typeof it[k] !== "string" || !it[k]) p.push(`${k}_required`);
  if (!TYPE_NAMES.includes(it.evidence_type)) p.push("unknown_evidence_type");
  if (!DOCUMENT_KINDS.includes(it.document_kind)) p.push("unknown_document_kind");
  if (!STANCES.includes(it.stance)) p.push("unknown_stance");
  for (const k of ["published_at", "retrieved_at"]) if (it[k] == null || !ISO_RE.test(String(it[k]))) p.push(`${k}_required`);
  if (it.published_at && it.retrieved_at && ISO_RE.test(it.published_at) && ISO_RE.test(it.retrieved_at) && Date.parse(it.retrieved_at) < Date.parse(it.published_at)) {
    p.push("retrieved_before_published");
  }
  if (!SHA_HEX_RE.test(String(it.content_hash || ""))) p.push("content_hash_required");
  if (!REF_RE.test(String(it.storage_ref || ""))) p.push("storage_ref_required");
  else if (SHA_HEX_RE.test(String(it.content_hash || "")) && it.storage_ref !== `sha256:${it.content_hash}`) p.push("storage_ref_does_not_match_content_hash");
  if (!ROLE_RE.test(String(it.reviewer_role || ""))) p.push("reviewer_role_required");
  if (it.stance === "contradicts" && typeof it.material !== "boolean") p.push("contradiction_materiality_required");
  if (it.stance !== "contradicts" && it.contradicts_item_id != null) p.push("only_contradicting_items_name_a_target");
  if (it.summary != null && typeof it.summary !== "string") p.push("summary_not_text");
  if (typeof it.summary === "string" && containsCredential(it.summary)) p.push("credential_in_summary");
  return p;
}

/**
 * Whether an item's storage link still holds. `object` is its evidence_objects
 * row (or null); `read_state` is the evidence store's verify-on-read result
 * (READ_STATE in evidence-store.js) when the bytes were read.
 */
export function linkState(item, object, read_state = null) {
  if (!object) return { state: "link_broken", reason: "object_missing" };
  if (object.ref !== item.storage_ref || object.ref !== `sha256:${item.content_hash}`) return { state: "link_broken", reason: "hash_mismatch" };
  if (object.state === "expired") return { state: "link_broken", reason: "object_expired" };
  if (read_state && read_state !== "ok") return { state: "link_broken", reason: read_state === "tampered" ? "hash_mismatch" : `object_${read_state}` };
  return { state: "ok", reason: null };
}

/**
 * Effective state of each item: the latest review decision (accepted /
 * rejected), then `superseded` if a later accepted item names it in
 * `supersedes_id`, then `link_broken` if its storage link fails.
 * items: [{ ...item, item_id, reviews: [{decision, reviewer_role, at}], object, read_state? }]
 */
export function effectiveStates(items) {
  const supersededBy = new Map();
  const decided = (it) => {
    const d = (it.reviews || []).filter((r) => r.decision === "accepted" || r.decision === "rejected");
    return d.length ? d[d.length - 1].decision : "submitted";
  };
  for (const it of items) if (it.supersedes_id && decided(it) === "accepted") supersededBy.set(it.supersedes_id, it.item_id);
  return items.map((it) => {
    let state = decided(it), reason = null;
    if (state === "accepted" && supersededBy.has(it.item_id)) { state = "superseded"; reason = `superseded_by:${supersededBy.get(it.item_id)}`; }
    if (state === "accepted" || state === "superseded") {
      const l = linkState(it, it.object, it.read_state);
      if (l.state === "link_broken") { state = "link_broken"; reason = l.reason; }
    }
    const resolvers = new Set((it.reviews || []).filter((r) => r.decision === "resolved").map((r) => r.reviewer_role));
    return { ...it, state, state_reason: reason, resolved: it.stance === "contradicts" && resolvers.size >= 2 };
  });
}

/**
 * The published counterevidence rule, per dimension (generalises the RWA
 * rule in class-rwa.js; the rule is the same for every class):
 *   - only accepted items count; superseded and link-broken items do not;
 *   - an unresolved, material contradicting item makes the dimension
 *     `conflicting` (reason code `sources_in_conflict`). For a required
 *     dimension that is an abstention (bands-and-abstention.md);
 *   - otherwise any contradicting item (resolved by two distinct reviewer
 *     roles, or not material) lowers confidence by one level for that
 *     dimension, once, however many there are;
 *   - no contradicting item: no effect.
 * Returns { [dimension]: { effect: "none" | "confidence_lowered" | "conflicting", reason_code, contradicting_ids } }.
 */
export function counterevidenceEffect(itemsWithState) {
  const out = {};
  for (const it of itemsWithState) {
    if (!out[it.dimension]) out[it.dimension] = { effect: "none", reason_code: null, confidence_levels_lowered: 0, contradicting_ids: [] };
    if (it.stance !== "contradicts" || it.state !== "accepted") continue;
    const d = out[it.dimension];
    d.contradicting_ids.push(it.item_id);
    if (it.material && !it.resolved) { d.effect = "conflicting"; d.reason_code = "sources_in_conflict"; d.confidence_levels_lowered = 0; }
    else if (d.effect !== "conflicting") { d.effect = "confidence_lowered"; d.confidence_levels_lowered = 1; }
  }
  return out;
}

/**
 * The contradictions that make a dimension `conflicting` in a publication at
 * `as_of` (#184): the rule above, on the items recorded and the reviews made by
 * then, so a later review never changes an earlier cut-off. One marker per
 * dimension, in key order; empty when nothing conflicts.
 */
export async function contradictionsAsOf(db, subject, as_of) {
  const by = Date.parse(as_of);
  // Without a readable time nobody can say whether the evidence was known. Leaving it out would publish the rating it contradicts.
  const known = (t) => { const at = Date.parse(t); if (Number.isNaN(at) || Number.isNaN(by)) throw new EvidenceItemError("evidence_time_unreadable", String(Number.isNaN(by) ? as_of : t)); return at <= by; };
  const items = (await evidenceItemsFor(db, subject)).filter((it) => known(it.recorded_at)).map((it) => ({ ...it, reviews: it.reviews.filter((r) => known(r.at)) }));
  const effect = counterevidenceEffect(effectiveStates(items));
  const open = new Map(items.map((it) => [it.item_id, it]));
  return Object.keys(effect).filter((k) => effect[k].effect === "conflicting").sort()
    .map((dimension) => ({ dimension, reason_code: effect[dimension].reason_code, item_ids: effect[dimension].contradicting_ids.filter((id) => open.get(id).material).sort() }));
}

/** Dimensions with the markers applied: an assessed one that a marker names is `conflicting` and carries no severity. */
export function applyContradictions(dims, markers) {
  const named = new Set((markers || []).map((m) => m.dimension));
  return named.size ? dims.map((d) => (d.state === "assessed" && named.has(d.key) ? { ...d, state: "conflicting", severity: null } : d)) : dims;
}

/** Licence check, the same rule as the browser export: only a register entry saying "allowed" is redistributable. */
export function redistributable(register, source_id) {
  const e = register?.sources?.[source_id];
  return !!e && e.redistribution === "allowed";
}

/** The status shown beside a withheld value. `observed_zero` would state the value (#222). */
export const withheldStatus = (status) => (status === "observed_zero" ? "observed" : status);

/**
 * A lineage chain (lineage.js lineageChain) as a public read may show it: the
 * value of an observation goes only when its source is cleared now, and a
 * feature's value only when every source behind it is. Ids, times, statuses
 * and hashes stay, so the withheld value can still be named and checked by
 * someone who may hold it. Returns { chain, withheld }.
 */
export function licensedChain(chain, register) {
  if (!chain) return { chain, withheld: false };
  let withheld = false;
  const hide = (x, source_id) => {
    withheld = true;
    const e = register?.sources?.[source_id];
    return { ...x, status: withheldStatus(x.status), value_text: null, ...("disagreement" in x ? { disagreement: null } : {}), ...("raw_pointer" in x ? { raw_pointer: null } : {}),
      withheld_under_licence: true, licence: e ? e.licence : "not in the licence register" };
  };
  const features = chain.features.map((f) => {
    const observations = f.observations.map((o) => (o.value_text == null || redistributable(register, o.source_id) ? o : hide(o, o.source_id)));
    const out = { ...f, observations };
    if (f.value_text == null && f.disagreement == null) return out; // a conflicting feature has no value, but repeats its sources'
    const sources = f.observations.length ? f.observations.map((o) => o.source_id) : [null];
    const held = sources.find((s) => !redistributable(register, s));
    return held === undefined ? out : hide(out, held);
  });
  return { chain: { ...chain, features }, withheld };
}

/** One item as the public sees it: roles only, no storage key, licence-restricted text removed and named. */
export function publicEvidenceItem(it, register) {
  const base = {
    id: it.item_id, subject: `${it.subject_type}:${it.subject_id}`, dimension: it.dimension,
    stance: it.stance, role: STANCE_ROLE[it.stance], material: it.stance === "contradicts" ? !!it.material : null,
    contradicts: it.contradicts_item_id ?? null, resolved: it.stance === "contradicts" ? !!it.resolved : null,
    type: it.evidence_type, document_kind: it.document_kind, source: it.source_id,
    observed_at: it.published_at, ingested_at: it.retrieved_at,
    content_hash: it.content_hash, storage_ref: it.storage_ref,
    reviewer_role: it.reviewer_role, status: it.state, reason: it.state_reason ?? null,
    doc_url: it.doc_url ?? null,
  };
  if (!redistributable(register, it.source_id)) {
    const e = register?.sources?.[it.source_id];
    return { ...base, summary: null, withheld_under_licence: true, licence: e ? e.licence : "not in the licence register" };
  }
  return { ...base, summary: it.summary ?? null };
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Payload for GET /api/v1/assets/{id}/evidence (#222 creates the route; #184
 * extends its contract, it adds no route). Supporting and contradicting items
 * come back in one response, each with its stance. Submitted and rejected
 * items are not public.
 */
export function assetEvidencePayload({ subject_type, subject_id, items, register, as_of = null }) {
  const states = effectiveStates(items);
  const pub = states.filter((it) => PUBLIC_ITEM_STATES.includes(it.state)).map((it) => publicEvidenceItem(it, register)).sort(byId);
  const counts = Object.fromEntries(STANCES.map((s) => [s, pub.filter((x) => x.stance === s).length]));
  return {
    evidence_items_version: EVIDENCE_ITEMS_VERSION,
    subject: { subject_type, subject_id }, as_of,
    evidence: pub, counts,
    counterevidence: counterevidenceEffect(states),
    licence_register: register?.register_version ?? null,
  };
}

// ── source documentation ───────────────────────────────────────────────────

// The source classes of the class readiness gate (class-gate.js
// SOURCE_CLASSES; test/evidence.mjs keeps the two lists equal).
export const SOURCE_DOC_CLASSES = Object.freeze(["node_rpc", "indexer", "market_feed", "issuer_filing", "attestation", "marketplace", "curated_research"]);
export const SOURCE_DOC_FIELDS = Object.freeze(["source_id", "observes", "source_class", "method_summary", "cadence", "limitations", "licence_id", "hierarchy"]);

/** Problems with one source's documentation entry. */
export function sourceDocProblems(d) {
  const p = [];
  if (!d || typeof d !== "object") return ["not_an_object"];
  for (const k of ["source_id", "observes", "method_summary", "cadence", "licence_id"]) if (typeof d[k] !== "string" || !d[k].trim()) p.push(`${k}_required`);
  if (!SOURCE_DOC_CLASSES.includes(d.source_class)) p.push("unknown_source_class");
  if (!Array.isArray(d.limitations) || !d.limitations.length || d.limitations.some((l) => typeof l !== "string" || !l.trim())) p.push("limitations_required");
  if (!Array.isArray(d.hierarchy) || d.hierarchy.some((h) => !h || typeof h.class_label !== "string" || !Number.isInteger(h.position) || h.position < 1)) p.push("hierarchy_invalid");
  for (const k of Object.keys(d)) if (!SOURCE_DOC_FIELDS.includes(k)) p.push(`unknown_field_${k}`);
  for (const k of ["observes", "method_summary", "cadence"]) if (containsCredential(d[k])) p.push(`credential_in_${k}`);
  return p;
}

/**
 * The foreign-key check: every source id referenced by a stored observation
 * (observations.source_id), a stored evidence object
 * (evidence_objects.source_id) or an evidence item must have a documentation
 * entry. Returns the undocumented ids with where each was seen.
 */
export async function undocumentedSources(db, docs, { extraTables = [] } = {}) {
  const documented = new Set(docs.map((d) => d.source_id));
  const seen = new Map();
  const tables = [["observations", "source_id"], ["evidence_objects", "source_id"], ...extraTables];
  for (const [table, col] of tables) {
    const { results } = await db.prepare(`SELECT DISTINCT ${col} AS s FROM ${table} WHERE ${col} IS NOT NULL ORDER BY ${col}`).all();
    for (const r of results) {
      if (documented.has(r.s)) continue;
      if (!seen.has(r.s)) seen.set(r.s, []);
      seen.get(r.s).push(table);
    }
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([source_id, tables]) => ({ source_id, seen_in: tables }));
}

/** Payload for GET /api/v1/sources: documentation fields plus the licence name; an entry with problems is listed as such, never silently dropped. */
export function sourcesPayload(docs, register) {
  const sources = docs.map((d) => {
    const problems = sourceDocProblems(d);
    const e = register?.sources?.[d.source_id];
    return {
      source_id: d.source_id, observes: d.observes ?? null, source_class: d.source_class ?? null, method_summary: d.method_summary ?? null,
      cadence: d.cadence ?? null, limitations: d.limitations ?? [], licence_id: d.licence_id ?? null,
      licence: e ? e.licence : "not in the licence register", redistribution: e ? e.redistribution : "not_cleared",
      hierarchy: (d.hierarchy || []).map((h) => ({ class_label: h.class_label, position: h.position })),
      documentation_status: problems.length ? "incomplete" : "complete", problems,
    };
  }).sort((a, b) => (a.source_id < b.source_id ? -1 : 1));
  return { evidence_items_version: EVIDENCE_ITEMS_VERSION, sources, licence_register: register?.register_version ?? null };
}

// ── storage (migration 0049) ──
// Both tables are append-only. A review decision is a new row; a replacement
// item names the old one in supersedes_id. Nothing is updated in place.

export class EvidenceItemError extends Error {
  constructor(code, detail) { super(`${code}${detail ? `: ${detail}` : ""}`); this.code = code; this.detail = detail; }
}

const ITEM_ID_FIELDS = ["subject_type", "subject_id", "dimension", "stance", "storage_ref", "source_id", "published_at", "contradicts_item_id", "supersedes_id"];
/**
 * Item id from identifying fields only, so the same submission cannot be stored twice.
 * Web Crypto, not a package: test/lib/net-guard.mjs imports this module, and
 * scripts/score-mutants.mjs runs suites in a copy without node_modules.
 */
export async function evidenceItemId(it) {
  const key = ITEM_ID_FIELDS.map((k) => `${k}=${it[k] ?? ""}`).join("\u0000");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return "evi_" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

/** Store one item (state: submitted). Refuses invalid items, a target that does not exist, or a storage ref with no stored object. */
export async function recordEvidenceItem(db, it, { at }) {
  const problems = evidenceItemProblems(it);
  if (problems.length) throw new EvidenceItemError("evidence_item_invalid", problems.join(", "));
  if (Number.isNaN(Date.parse(at))) throw new EvidenceItemError("evidence_time_unreadable", String(at));
  const obj = await db.prepare("SELECT ref, state FROM evidence_objects WHERE ref = ?").bind(it.storage_ref).first();
  if (!obj || obj.state !== "stored") throw new EvidenceItemError("evidence_object_not_stored", it.storage_ref);
  for (const k of ["contradicts_item_id", "supersedes_id"]) {
    if (it[k] == null) continue;
    const t = await db.prepare("SELECT subject_type, subject_id, dimension FROM evidence_items WHERE item_id = ?").bind(it[k]).first();
    if (!t) throw new EvidenceItemError(`${k}_not_found`, it[k]);
    if (t.subject_type !== it.subject_type || t.subject_id !== it.subject_id || t.dimension !== it.dimension) throw new EvidenceItemError(`${k}_other_subject_or_dimension`, it[k]);
  }
  const item_id = await evidenceItemId(it);
  await db.prepare(`INSERT INTO evidence_items (item_id, subject_type, subject_id, dimension, evidence_type, document_kind, source_id, stance, material,
      contradicts_item_id, published_at, retrieved_at, content_hash, storage_ref, reviewer_role, summary, doc_url, supersedes_id, recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(item_id, it.subject_type, it.subject_id, it.dimension, it.evidence_type, it.document_kind, it.source_id, it.stance,
      it.stance === "contradicts" ? (it.material ? 1 : 0) : null, it.contradicts_item_id ?? null, it.published_at, it.retrieved_at,
      it.content_hash, it.storage_ref, it.reviewer_role, it.summary ?? null, it.doc_url ?? null, it.supersedes_id ?? null, at).run();
  return { item_id };
}

/** Append a review decision: accepted, rejected, or (for a contradicting item) resolved. Roles only. */
export async function reviewEvidenceItem(db, { item_id, decision, reviewer_role, reason, at }) {
  if (!REVIEW_DECISIONS.includes(decision)) throw new EvidenceItemError("unknown_decision", decision);
  if (!ROLE_RE.test(String(reviewer_role || ""))) throw new EvidenceItemError("reviewer_role_required");
  if (!reason || !String(reason).trim()) throw new EvidenceItemError("reason_required");
  if (Number.isNaN(Date.parse(at))) throw new EvidenceItemError("evidence_time_unreadable", String(at));
  const it = await db.prepare("SELECT stance FROM evidence_items WHERE item_id = ?").bind(item_id).first();
  if (!it) throw new EvidenceItemError("item_not_found", item_id);
  if (decision === "resolved" && it.stance !== "contradicts") throw new EvidenceItemError("only_contradicting_items_are_resolved");
  await db.prepare("INSERT INTO evidence_item_reviews (item_id, decision, reviewer_role, reason, at) VALUES (?,?,?,?,?)")
    .bind(item_id, decision, reviewer_role, String(reason).trim(), at).run();
}

/** Every item of one subject with its reviews and its evidence_objects row, ready for assetEvidencePayload. */
export async function evidenceItemsFor(db, { subject_type, subject_id }) {
  const { results } = await db.prepare(
    "SELECT * FROM evidence_items WHERE subject_type = ? AND subject_id = ? ORDER BY recorded_at, item_id",
  ).bind(subject_type, subject_id).all();
  const out = [];
  for (const r of results) {
    const { results: reviews } = await db.prepare("SELECT decision, reviewer_role, reason, at FROM evidence_item_reviews WHERE item_id = ? ORDER BY review_id").bind(r.item_id).all();
    const object = await db.prepare("SELECT ref, state FROM evidence_objects WHERE ref = ?").bind(r.storage_ref).first();
    out.push({ ...r, material: r.material == null ? undefined : r.material === 1, reviews, object });
  }
  return out;
}
