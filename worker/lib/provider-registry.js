// worker/lib/provider-registry.js
// ----------------------------------------------------------------------------
// Chain and provider registry (#204). Contract: docs/data-contracts/provider-registry.md
//
// Pure rules (no I/O) plus a thin D1 layer for reading the registry and for
// versioned, attributed writes. Nothing in the request path routes from this
// module yet: the typed adapter (#205) is its first consumer.
//
// Rules this module owns:
//   * routability — an endpoint carries scoring traffic only when its chain
//     and provider are active, its observed network and genesis equal the
//     chain's expectation, its last verification passed, every capability
//     the read needs is `verified`, and (in production) it is not a simulator;
//   * deterministic ordering — priority, then unit cost, then endpoint id;
//   * coverage — a chain with no routable endpoint for a capability makes a
//     dataset needing that capability `unavailable`, never silently partial;
//   * history — every change writes a version row with actor and reason, and
//     a past read can be attributed to the configuration in force at its time.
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
export const PROVIDER_KINDS = Object.freeze(["managed", "https_rpc", "connector", "simulator"]);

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

  const cur = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(id).first();
  if (!cur) throw new RegistryError("endpoint_not_found");
  if (baseVersion !== cur.version) throw new RegistryError("version_conflict", { live: cur.version });
  const next = { ...cur, ...patch };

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
  const keys = Object.keys(patch);
  const next = { ...cur, ...patch };
  const newVersion = cur.version + 1;
  const sets = keys.map((k) => `${k} = ?`).join(", ");
  const snapshot = JSON.stringify(Object.fromEntries(
    ["provider_id", "chain_id", ...ENDPOINT_MUTABLE].map((k) => [k, next[k] ?? null])));
  const exists = "EXISTS (SELECT 1 FROM provider_endpoints WHERE id = ? AND version = ? AND updated_at = ?)";
  const id = cur.id;
  return [
    db.prepare(`UPDATE provider_endpoints SET ${sets}, version = ?, updated_at = ? WHERE id = ? AND version = ?`)
      .bind(...keys.map((k) => patch[k]), newVersion, now, id, cur.version),
    // Abort the whole batch if that compare-and-swap matched nothing. The
    // version/updated_at check alone is not enough: a concurrent writer in
    // the same millisecond leaves an identical (version, updated_at) pair.
    db.prepare("INSERT INTO batch_guards (ok) SELECT changes() = 1"),
    db.prepare(`UPDATE provider_registry_versions SET valid_to = ?
                 WHERE entity_type = 'endpoint' AND entity_id = ? AND valid_to IS NULL AND ${exists}`)
      .bind(now, id, id, newVersion, now),
    db.prepare(`INSERT OR IGNORE INTO provider_registry_versions
                  (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
                SELECT 'endpoint', ?, ?, ?, ?, ?, ?, ? WHERE ${exists}`)
      .bind(id, newVersion, snapshot, String(actor.id), actor.label || null, reason, now, id, newVersion, now),
  ];
}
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
