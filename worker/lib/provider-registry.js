// worker/lib/provider-registry.js
// ----------------------------------------------------------------------------
// Chain and provider registry (#204). Contract: docs/data-contracts/provider-registry.md
//
// Pure rules (no I/O) plus a thin D1 layer for reading the registry and for
// versioned, attributed writes. In the request path it is read only by the
// chain reader (lib/chain/reader.js, #212), which is off by default.
//
// Rules this module owns:
//   * routability — an endpoint carries scoring traffic only when its chain
//     and provider are active, its observed network and genesis equal the
//     chain's expectation, its last verification passed, every capability
//     the read needs is `verified`, and (in production) it is not a simulator;
//   * deterministic ordering — priority, then unit cost, then endpoint id;
//   * coverage — a chain with no routable endpoint for a capability makes a
//     dataset needing that capability `unavailable`, never silently partial;
//   * history — every change to a chain, provider or endpoint writes a version
//     row with actor and reason (updateChain / updateProvider / updateEndpoint),
//     and a past read can be attributed to the configuration in force at its time;
//   * free text — names, versions, regions, units, licence ids and reasons never
//     carry a URL, host, IP or credential-shaped value (assertFreeText);
//   * family gaps — capabilities a chain family cannot offer are explicit
//     (FAMILY_CAPABILITY_PROFILES) and fail closed in routability (#211).
// ----------------------------------------------------------------------------

export const CAPABILITIES = Object.freeze([
  "latest_block", "finalized_block", "archive", "logs", "state_at_block",
  "index_token_discovery", "index_transfer_history", "index_first_tx",
]);
// The six capability kinds of the contract; indexer support has three features.
export const CAPABILITY_KINDS = Object.freeze({
  latest_block: "latest_block",
  finalized_block: "finalized_block",
  archive: "archive",
  logs: "logs",
  state_at_block: "state_at_block",
  index_token_discovery: "indexer",
  index_transfer_history: "indexer",
  index_first_tx: "indexer",
});
export const CAPABILITY_STATES = Object.freeze(["declared", "verified", "failed_verification", "not_offered"]);
export const ENDPOINT_STATES = Object.freeze(["registered", "verifying", "shadow", "canary", "serving", "quarantined", "retired"]);
export const TRAFFIC_STATES = Object.freeze(["canary", "serving"]);

/**
 * States an endpoint may enter a traffic state from (#214). Traffic is reached
 * only through shadow: canary from shadow (or serving, stepping back), serving
 * from canary. Leaving traffic is never restricted, so quarantine stays fast.
 * Migration 0054 enforces the same rule in the database.
 */
export const TRAFFIC_ENTRY_FROM = Object.freeze({
  canary: Object.freeze(["shadow", "canary", "serving"]),
  serving: Object.freeze(["canary", "serving"]),
});

/** null when the move is allowed, otherwise the refusal code. */
export function enrollmentTransition(from, to) {
  if (from === to || !Object.hasOwn(TRAFFIC_ENTRY_FROM, to)) return null;
  if (TRAFFIC_ENTRY_FROM[to].includes(from)) return null;
  return to === "canary" ? "enrollment_shadow_required" : "enrollment_canary_required";
}
export const PROVIDER_KINDS = Object.freeze(["managed", "https_rpc", "connector", "simulator"]);

/**
 * Capabilities a chain family cannot offer by construction (#211). Data, not
 * a branch: a family with no entry has no structural restriction. Listed here
 * so that a non-EVM chain's gaps are explicit in the registry instead of being
 * an absent row that reads like "not declared yet":
 *   * finalized_block — the UTXO profile has no native `finalized` head; its
 *     finality is a #208 `confirmation_depth` policy over `latest_block`;
 *   * logs — the UTXO profile has no contract event logs.
 * Every other key stays `undetermined` for the family until the owner records
 * the first non-EVM network (#187) and its read source passes licence review
 * (#195); nothing network-specific is assumed here.
 */
export const FAMILY_CAPABILITY_PROFILES = Object.freeze({
  utxo: Object.freeze({
    unsupported: Object.freeze({
      finalized_block: "no_native_finalized_tag",
      logs: "no_contract_event_logs",
    }),
  }),
});

/** Each of the eight capability keys for a family: supported | unsupported (with why) | undetermined. */
export function familyCapabilities(family) {
  const prof = FAMILY_CAPABILITY_PROFILES[family] || null;
  return CAPABILITIES.map((capability) => {
    const why = prof && prof.unsupported[capability];
    return why
      ? { capability, kind: CAPABILITY_KINDS[capability], status: "unsupported", reason: why }
      : { capability, kind: CAPABILITY_KINDS[capability], status: prof ? "undetermined" : "per_endpoint", reason: null };
  });
}

/**
 * The explicit `not_offered` capability rows an endpoint on this family must
 * carry, so the registry states the gap rather than leaving it undeclared.
 */
export function familyNotOfferedRows(family, endpointId) {
  const prof = FAMILY_CAPABILITY_PROFILES[family];
  if (!prof) return [];
  return Object.keys(prof.unsupported).map((capability) => ({ endpoint_id: endpointId, capability, state: "not_offered" }));
}

// ---- free-text guard ----------------------------------------------------------------
//
// Free-text columns (names, versions, regions, units, licence ids) and change
// reasons are shown in the admin console and copied into version snapshots,
// so they must never carry an endpoint location or a credential. Those live
// behind `bind:` / `cred:` references only (#210). The guard refuses, naming
// the field and the rule but never echoing the value:
//   control characters, values longer than the field's limit, URLs (any
//   scheme), host:port, IPv4/IPv6 literals and `localhost`, bearer tokens,
//   key=value credential assignments, and long opaque tokens. Columns also
//   refuse a bare dotted hostname; reasons may mention file names, so they do
//   not apply that rule, and a 0x-prefixed hex hash is allowed in a reason.
export const FREE_TEXT_LIMITS = Object.freeze({
  "chains.family": 32, "chains.native_unit": 16,
  "providers.name": 64, "providers.licence_id": 64,
  "provider_endpoints.client_version": 128, "provider_endpoints.region": 64,
  reason: 500, actor_label: 120,
});
const FREE_TEXT_RULES = [
  ["control_character", /[\u0000-\u001f\u007f]/],
  ["url", /[a-z][a-z0-9+.-]*:\/\//i],
  ["url", /\bwww\.[a-z0-9-]/i],
  ["host_port", /\b(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}\b/i],
  ["ip_literal", /\b\d{1,3}(?:\.\d{1,3}){3}\b/],
  ["host_port", /\b[a-z][a-z0-9-]*:\d{2,5}\b/i],
  ["ip_literal", /[0-9a-f]*::[0-9a-f]*|\b(?:[0-9a-f]{1,4}:){4,}[0-9a-f]{1,4}\b/i],
  ["localhost", /\blocalhost\b/i],
  ["bearer_token", /\bbearer\s+\S{8,}/i],
  ["credential_assignment", /\b(?:api[_-]?key|apikey|key|access[_-]?key|secret|token|password|passwd|pwd|auth)\s*[:=]\s*\S/i],
  // A run of 32+ key characters with a digit and a letter, unless it is a
  // 0x hash or a hyphenated slug of short words (every piece under 20).
  ["opaque_token", { test: (v) => (v.match(/[A-Za-z0-9_-]{32,}/g) || []).some((run) =>
    /\d/.test(run) && /[A-Za-z]/.test(run) && !/^0x[0-9a-fA-F]+$/.test(run) &&
    !(run.includes("-") && run.split("-").every((piece) => piece.length < 20))) }],
];
const HOSTNAME_RULE = ["hostname", /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/i];

/**
 * Refuse a free-text value that looks like a location or a credential.
 * `field` is a FREE_TEXT_LIMITS key; null/undefined pass (nullable columns).
 * Throws RegistryError("free_text_rejected", { field, rule }).
 */
export function assertFreeText(field, value) {
  if (value == null) return;
  const limit = FREE_TEXT_LIMITS[field];
  if (!limit) throw new RegistryError("free_text_field_unknown", { field });
  if (typeof value !== "string") throw new RegistryError("free_text_rejected", { field, rule: "not_text" });
  const rules = field === "reason" || field === "actor_label" ? FREE_TEXT_RULES : [...FREE_TEXT_RULES, HOSTNAME_RULE];
  for (const [rule, re] of rules) if (re.test(value)) throw new RegistryError("free_text_rejected", { field, rule });
  if (value.length > limit) throw new RegistryError("free_text_rejected", { field, rule: "too_long", limit });
}
const FREE_TEXT_COLUMNS = Object.freeze({
  chain: ["family", "native_unit"].map((c) => [c, "chains." + c]),
  provider: ["name", "licence_id"].map((c) => [c, "providers." + c]),
  endpoint: ["client_version", "region"].map((c) => [c, "provider_endpoints." + c]),
});
/**
 * Retirement is terminal (#214): no registry path may move a retired endpoint
 * to another state, give it traffic or a locator again (S12 criteria 42/47).
 * A replacement is registered as a new endpoint.
 */
function assertNotUnretired(cur, patch) {
  if (!cur || cur.enrollment_state !== "retired") return;
  const leaves = ("enrollment_state" in patch && patch.enrollment_state !== "retired")
    || (Number(patch.traffic_bps) > 0) || (patch.locator_ref != null);
  if (leaves) throw new RegistryError("endpoint_retired", { from: "retired" });
}

function guardPatch(entityType, patch, reason, actor) {
  for (const [col, field] of FREE_TEXT_COLUMNS[entityType]) if (col in patch) assertFreeText(field, patch[col]);
  if (reason != null) assertFreeText("reason", reason);
  if (actor && actor.label != null) assertFreeText("actor_label", actor.label);
}

const sameHash = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** Identity check: does the endpoint answer for the network the chain expects? */
export function identityProblems(chain, endpoint) {
  const out = [];
  if (!chain.expected_genesis_hash) out.push("chain_genesis_unrecorded");
  else if (!endpoint.observed_genesis_hash) out.push("genesis_unobserved");
  else if (!sameHash(chain.expected_genesis_hash, endpoint.observed_genesis_hash)) out.push("wrong_genesis");
  if (!endpoint.observed_network_id) out.push("network_unobserved");
  else if (endpoint.observed_network_id !== chain.expected_network_id) out.push("wrong_network");
  return out;
}

/**
 * Can this endpoint serve a read needing `required` capabilities?
 * `need` may carry { block } for archive reads and { logRange } for log reads.
 * Returns { ok, reasons } — reasons are stable machine strings.
 */
export function routability({ chain, provider, endpoint, capabilities = [] }, required = [], need = {}, { profile = "production" } = {}) {
  const reasons = [];
  if (!chain || !provider || !endpoint) return { ok: false, reasons: ["missing_row"] };
  if (chain.status !== "active") reasons.push("chain_" + chain.status);
  if (provider.status !== "active") reasons.push("provider_" + provider.status);
  if (provider.kind === "simulator" && profile === "production") reasons.push("simulator_in_production");
  if (!TRAFFIC_STATES.includes(endpoint.enrollment_state)) reasons.push("state_" + endpoint.enrollment_state);
  if (!(endpoint.traffic_bps > 0)) reasons.push("no_traffic_allocation");
  if (endpoint.last_verification !== "pass") reasons.push("verification_not_passed");
  reasons.push(...identityProblems(chain, endpoint));
  const caps = new Map(capabilities.map((c) => [c.capability, c]));
  for (const r of required) {
    if (!CAPABILITIES.includes(r)) { reasons.push("unknown_capability:" + r); continue; }
    const unsupported = (FAMILY_CAPABILITY_PROFILES[chain.family] || { unsupported: {} }).unsupported[r];
    if (unsupported) { reasons.push("capability_unsupported_for_family:" + r); continue; }
    const c = caps.get(r);
    if (!c) reasons.push("capability_undeclared:" + r);
    else if (c.state !== "verified") reasons.push(`capability_${c.state}:` + r);
    else if (r === "archive" && need.block != null &&
             (c.earliest_block == null || Number(need.block) < Number(c.earliest_block))) reasons.push("archive_before_earliest_block");
    else if (r === "logs" && need.logRange != null && c.max_log_range != null &&
             Number(need.logRange) > Number(c.max_log_range)) reasons.push("log_range_exceeds_limit");
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Deterministic order among candidate endpoints:
 *   1. priority ascending (lower preferred);
 *   2. unit_cost_micros ascending, unknown cost after any known cost;
 *   3. endpoint id, by code-unit comparison (locale-independent).
 * Equal-priority endpoints therefore never depend on insertion or query order.
 */
export function compareEndpoints(a, b) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const ca = a.unit_cost_micros, cb = b.unit_cost_micros;
  if (ca != null || cb != null) {
    if (ca == null) return 1;
    if (cb == null) return -1;
    if (ca !== cb) return ca - cb;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Routable candidates for (chain, required capabilities), in routing order. */
export function candidates(registry, chainId, required, need, opts) {
  const chain = registry.chains.find((c) => c.id === chainId);
  return registry.endpoints
    .filter((e) => e.chain_id === chainId)
    .map((e) => ({
      endpoint: e,
      check: routability({
        chain, endpoint: e,
        provider: registry.providers.find((p) => p.id === e.provider_id),
        capabilities: registry.capabilities.filter((c) => c.endpoint_id === e.id),
      }, required, need, opts),
    }))
    .filter((x) => x.check.ok)
    .map((x) => x.endpoint)
    .sort(compareEndpoints);
}

/**
 * Dataset availability on a chain: `available` when at least one endpoint is
 * routable for every capability the dataset needs, otherwise `unavailable`
 * with the reason per endpoint (never a silent partial answer).
 */
export function datasetAvailability(registry, chainId, required, need, opts) {
  const routable = candidates(registry, chainId, required, need, opts);
  return routable.length
    ? { status: "available", endpoints: routable.map((e) => e.id) }
    : { status: "unavailable", endpoints: [], reason: "no_routable_endpoint" };
}

// ---- D1 layer -----------------------------------------------------------------

/** Whole registry (small: tens of rows). */
export async function loadRegistry(db) {
  const [chains, providers, endpoints, capabilities] = await Promise.all([
    db.prepare("SELECT * FROM chains ORDER BY id").all(),
    db.prepare("SELECT * FROM providers ORDER BY id").all(),
    db.prepare("SELECT * FROM provider_endpoints ORDER BY id").all(),
    db.prepare("SELECT * FROM provider_endpoint_capabilities ORDER BY endpoint_id, capability").all(),
  ]);
  return {
    chains: chains.results || [], providers: providers.results || [],
    endpoints: endpoints.results || [], capabilities: capabilities.results || [],
  };
}

// Columns an operator may change through updateEndpoint. Identity and
// version columns are not in the list; credentials are never columns.
const ENDPOINT_MUTABLE = [
  "locator_ref", "rate_requests", "rate_interval_s", "rate_burst", "rate_concurrency",
  "client_version", "region", "cost_class", "unit_cost_micros", "priority",
  "max_head_lag_blocks", "enrollment_state", "traffic_bps", "observed_network_id",
  "observed_genesis_hash", "last_verified_at", "last_verification",
  "hosting",   // 0038: on_prem | private_vm | external_rpc | NULL (not recorded)
];

export class RegistryError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/**
 * Change one endpoint and record the new version, attributed.
 *
 *   await updateEndpoint(db, {
 *     id, baseVersion, patch: { priority: 5 }, actor: { id, label }, reason, now,
 *   });
 *
 * Refuses: unknown columns, a missing reason or actor, a stale baseVersion
 * (concurrent edit → `version_conflict`), and any change that would put
 * traffic on an endpoint that is not routable for its declared capabilities
 * (`not_routable` with reasons). Returns the new row.
 */
export async function updateEndpoint(db, { id, baseVersion, patch = {}, actor, reason, now = Date.now(), profile = "production" }) {
  if (!actor || !actor.id) throw new RegistryError("actor_required");
  if (typeof reason !== "string" || !reason.trim()) throw new RegistryError("reason_required");
  const keys = Object.keys(patch);
  const bad = keys.filter((k) => !ENDPOINT_MUTABLE.includes(k));
  if (bad.length) throw new RegistryError("immutable_or_unknown_field", bad);
  if (!keys.length) throw new RegistryError("empty_patch");
  guardPatch("endpoint", patch, reason.trim(), actor);

  const cur = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first();
  if (!cur) throw new RegistryError("endpoint_not_found");
  if (baseVersion !== cur.version) throw new RegistryError("version_conflict", { live: cur.version });
  assertNotUnretired(cur, patch);
  const next = { ...cur, ...patch };
  if (Object.hasOwn(patch, "enrollment_state")) {
    const refusal = enrollmentTransition(cur.enrollment_state, patch.enrollment_state);
    if (refusal) throw new RegistryError(refusal, { from: cur.enrollment_state, to: patch.enrollment_state });
  }

  if (TRAFFIC_STATES.includes(next.enrollment_state) || next.traffic_bps > 0) {
    const [chain, provider, caps] = await Promise.all([
      db.prepare("SELECT * FROM chains WHERE id = ?").bind(cur.chain_id).first(),
      db.prepare("SELECT * FROM providers WHERE id = ?").bind(cur.provider_id).first(),
      db.prepare("SELECT * FROM provider_endpoint_capabilities WHERE endpoint_id = ?").bind(id).all(),
    ]);
    const capabilities = caps.results || [];
    // An endpoint may only carry traffic for capabilities it has verified;
    // anything merely declared must be verified or withdrawn first.
    const required = capabilities.filter((c) => c.state === "declared" || c.state === "verified").map((c) => c.capability);
    const check = routability({ chain, provider, endpoint: { ...next, traffic_bps: Math.max(1, next.traffic_bps) }, capabilities }, required, {}, { profile });
    if (!check.ok) throw new RegistryError("not_routable", check.reasons);
  }

  let res;
  try {
    res = await db.batch(endpointUpdateStatements(db, { cur, patch, actor, reason: reason.trim(), now }));
  } catch (e) {
    if (/cas_conflict/.test(String(e && e.message))) throw new RegistryError("version_conflict");
    throw e;
  }
  const changed = res[0]?.meta?.changes ?? 0;
  if (!changed) throw new RegistryError("version_conflict");
  return db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first();
}

/**
 * The statements that move endpoint `cur` to `cur + patch` as version
 * cur.version + 1 and record that version, attributed. Every statement after
 * the first is conditional on the first having applied (compare-and-swap on
 * the version), and the second aborts the whole batch with `cas_conflict` if it
 * did not (migration 0035's batch_guards), so callers can put them in a larger
 * batch — for example with an audit row (#214) — and nothing in it commits on
 * a lost race.
 */
export function endpointUpdateStatements(db, { cur, patch, actor, reason, now }) {
  guardPatch("endpoint", patch, reason, actor);
  assertNotUnretired(cur, patch);
  return versionedUpdateStatements(db, ENTITIES.endpoint, { cur, patch, actor, reason, now });
}

// Versioned entities: table, the columns an operator may change, and the
// columns copied into each version snapshot.
const ENTITIES = Object.freeze({
  chain: Object.freeze({
    type: "chain", table: "chains",
    mutable: ["native_unit", "expected_genesis_hash", "finality_policy_ref", "status"],
    snapshot: ["family", "expected_network_id", "native_unit", "expected_genesis_hash", "finality_policy_ref", "status"],
  }),
  provider: Object.freeze({
    type: "provider", table: "providers",
    mutable: ["name", "licence_id", "credential_ref", "status"],
    snapshot: ["name", "kind", "owner_class", "licence_id", "credential_ref", "status"],
  }),
  endpoint: Object.freeze({
    type: "endpoint", table: "provider_endpoints",
    mutable: ENDPOINT_MUTABLE,
    snapshot: ["provider_id", "chain_id", ...ENDPOINT_MUTABLE],
  }),
});

function versionedUpdateStatements(db, entity, { cur, patch, actor, reason, now }) {
  const keys = Object.keys(patch);
  const next = { ...cur, ...patch };
  const newVersion = cur.version + 1;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const snapshot = JSON.stringify(Object.fromEntries(entity.snapshot.map((k) => [k, next[k] ?? null])));
  const exists = `EXISTS (SELECT 1 FROM ${entity.table} WHERE id = ? AND version = ? AND updated_at = ?)`;
  const id = cur.id;
  return [
    db.prepare(`UPDATE ${entity.table} SET ${sets}, version = ?, updated_at = ? WHERE id = ? AND version = ?`)
      .bind(...keys.map((k) => patch[k]), newVersion, now, id, cur.version),
    // Abort the whole batch if that compare-and-swap matched nothing. The
    // version/updated_at check alone is not enough: a concurrent writer in
    // the same millisecond leaves an identical (version, updated_at) pair.
    db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1"),
    db.prepare(`UPDATE provider_registry_versions SET valid_to = ?
                 WHERE entity_type = ? AND entity_id = ? AND valid_to IS NULL AND ${exists}`)
      .bind(now, entity.type, id, id, newVersion, now),
    db.prepare(`INSERT OR IGNORE INTO provider_registry_versions
                  (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
                SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${exists}`)
      .bind(entity.type, id, newVersion, snapshot, String(actor.id), actor.label || null, reason, now, id, newVersion, now),
  ];
}

/** Shared checks and the batch for updateChain / updateProvider. */
async function updateVersioned(db, entity, { id, baseVersion, patch = {}, actor, reason, now = Date.now() }, precheck) {
  if (!actor || !actor.id) throw new RegistryError("actor_required");
  if (typeof reason !== "string" || !reason.trim()) throw new RegistryError("reason_required");
  const keys = Object.keys(patch);
  const bad = keys.filter((k) => !entity.mutable.includes(k));
  if (bad.length) throw new RegistryError("immutable_or_unknown_field", bad);
  if (!keys.length) throw new RegistryError("empty_patch");
  guardPatch(entity.type, patch, reason.trim(), actor);

  const cur = await db.prepare(`SELECT * FROM ${entity.table} WHERE id = ?`).bind(id).first();
  if (!cur) throw new RegistryError(entity.type + "_not_found");
  if (baseVersion !== cur.version) throw new RegistryError("version_conflict", { live: cur.version });
  if (precheck) await precheck(cur, { ...cur, ...patch });

  let res;
  try {
    res = await db.batch(versionedUpdateStatements(db, entity, { cur, patch, actor, reason: reason.trim(), now }));
  } catch (e) {
    if (/cas_conflict/.test(String(e && e.message))) throw new RegistryError("version_conflict");
    throw e;
  }
  if (!(res[0]?.meta?.changes ?? 0)) throw new RegistryError("version_conflict");
  return db.prepare(`SELECT * FROM ${entity.table} WHERE id = ?`).bind(id).first();
}

/**
 * Change one chain and record the new version, attributed (#204 §4).
 * Mutable: native_unit, expected_genesis_hash, finality_policy_ref, status.
 * The chain's id, family and expected network id are its identity and cannot
 * change. Changing or clearing the expected genesis while any endpoint of the
 * chain carries traffic is refused (`endpoints_carry_traffic`): drain them
 * first, so a recorded identity never moves under live reads.
 */
export async function updateChain(db, args) {
  return updateVersioned(db, ENTITIES.chain, args, async (cur, next) => {
    if ((next.expected_genesis_hash ?? null) === (cur.expected_genesis_hash ?? null)) return;
    const live = await db.prepare(
      `SELECT id FROM provider_endpoints WHERE chain_id = ? AND (enrollment_state IN ('canary','serving') OR traffic_bps > 0) ORDER BY id`
    ).bind(cur.id).all();
    const ids = (live.results || []).map((r) => r.id);
    if (ids.length) throw new RegistryError("endpoints_carry_traffic", ids);
  });
}

/**
 * Change one provider and record the new version, attributed (#204 §4).
 * Mutable: name, licence_id, credential_ref (a `cred:` reference; the schema
 * refuses anything else), status. Kind and owner class are its identity.
 */
export async function updateProvider(db, args) {
  return updateVersioned(db, ENTITIES.provider, args);
}
export const CHAIN_MUTABLE_FIELDS = Object.freeze([...ENTITIES.chain.mutable]);
export const PROVIDER_MUTABLE_FIELDS = Object.freeze([...ENTITIES.provider.mutable]);
export const ENDPOINT_MUTABLE_FIELDS = Object.freeze([...ENDPOINT_MUTABLE]);

/** The configuration version of an entity that was in force at `ts`. */
export async function versionAt(db, entityType, entityId, ts) {
  return db.prepare(
    `SELECT * FROM provider_registry_versions
      WHERE entity_type = ? AND entity_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)
      ORDER BY version DESC LIMIT 1`
  ).bind(entityType, entityId, ts, ts).first();
}

/**
 * Columns whose name suggests they could hold a secret. Used by the schema
 * test: the registry must hold references (cred:/bind:) only.
 */
export const CREDENTIAL_COLUMN_PATTERN = /(secret|password|passwd|token|api_?key|private|bearer|auth|url|uri|header)/i;
export const REGISTRY_TABLES = Object.freeze([
  "chains", "providers", "provider_endpoints", "provider_endpoint_capabilities", "provider_registry_versions",
]);
