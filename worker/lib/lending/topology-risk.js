// Hub/spoke and hooked-pool topology on fixtures (C12 #796, pilot #712).
//
// A protocol name can stay the same while the deployment shape changes who
// bears a loss and how collateral is valued. Two documentation-backed
// fixtures, both off by default:
//
//   hub/spoke  an Aave V4-style hub holds one asset's liquidity; spokes draw
//              from it under their own caps. Liquidity is shared: a draw by
//              one spoke reduces what every other spoke can withdraw. A
//              deficit reported by a spoke is booked once at the hub and
//              attributed pro rata to the hub's suppliers, never to the other
//              spoke's borrowers.
//   hook       a Uniswap v4-style pool whose hook has reviewed semantics per
//              version. A hook or configuration revision invalidates the
//              cached assumptions; missing semantics, inconsistent timestamps
//              or missing evidence withhold the derived metric.
//
// Admission is per deployment (a hub, a spoke or a pool) with its own
// rollback record. A protocol-level approval never enables a deployment.
import { digest } from "./fixed.js";

export const DEPLOYMENT_KINDS = Object.freeze(["hub", "spoke", "pool"]);

/** Evidence a deployment needs before its derived risk can be published. */
export const EVIDENCE_REQUIRED = Object.freeze({
  hub: ["hub_liquidity_accounting", "deficit_reporting_path", "spoke_draw_caps", "interest_model", "asset_oracle", "reviewed_semantics_version"],
  spoke: ["collateral_parameters", "liquidation_configuration", "hub_draw_cap", "risk_premium_rule", "spoke_oracle_set", "reviewed_semantics_version"],
  pool: ["pool_key", "hook_code_hash", "hook_callbacks", "hook_fee_semantics", "hook_delta_semantics", "hook_admin_and_upgrade_path", "reviewed_semantics_version", "price_observation_policy"],
});

export function missingEvidence(kind, evidence = {}) {
  if (!DEPLOYMENT_KINDS.includes(kind)) throw new TypeError("kind");
  return EVIDENCE_REQUIRED[kind].filter((k) => evidence[k] == null || evidence[k] === "");
}

// ---- hub and spokes ----
export function hubState(f) {
  const supplied = Object.values(f.hub.suppliers).reduce((a, v) => a + BigInt(v), 0n);
  const drawn = Object.values(f.spokes).reduce((a, s) => a + BigInt(s.drawn), 0n);
  return { asset: f.hub.asset, supplied, drawn, available: supplied - drawn - BigInt(f.hub.deficit ?? 0) };
}

/** What one spoke can still draw: the lesser of its own cap headroom and the hub's shared liquidity. */
export function spokeHeadroom(f, spokeId) {
  const s = f.spokes[spokeId];
  const hub = hubState(f);
  const capRoom = BigInt(s.draw_cap) - BigInt(s.drawn);
  const shared = hub.available < 0n ? 0n : hub.available;
  return { spoke: spokeId, cap_room: capRoom.toString(), hub_available: shared.toString(), headroom: (capRoom < shared ? capRoom : shared).toString(), binding: capRoom < shared ? "spoke_cap" : "shared_hub_liquidity" };
}

/** Apply a draw by a spoke; refuses past its cap or the hub's shared liquidity. */
export function draw(f, spokeId, amount) {
  if (BigInt(amount) <= 0n) return { ok: false, reason: "invalid_amount" };
  const h = spokeHeadroom(f, spokeId);
  if (BigInt(amount) > BigInt(h.headroom)) return { ok: false, reason: h.binding === "spoke_cap" ? "spoke_cap_exceeded" : "shared_liquidity_exhausted", headroom: h.headroom };
  f.spokes[spokeId].drawn = (BigInt(f.spokes[spokeId].drawn) + BigInt(amount)).toString();
  return { ok: true };
}

/**
 * Book an adverse outcome. The same deficit may be reported by the spoke and
 * observed at the hub; it is reconciled once by its event id. The loss is
 * attributed to hub suppliers pro rata (remainder to the largest supplier,
 * so the parts sum exactly); spoke borrowers elsewhere are untouched.
 */
export function bookDeficit(f, reports) {
  const byEvent = new Map();
  for (const r of reports) {
    const prev = byEvent.get(r.event_id);
    if (prev && (prev.amount !== r.amount || prev.spoke !== r.spoke)) return { ok: false, reason: "conflicting_deficit_reports", event_id: r.event_id };
    byEvent.set(r.event_id, r);
  }
  // Everything is checked before anything is written. An event already booked
  // must come back unchanged, and a spoke cannot lose more than it has drawn.
  const loss = {};
  for (const r of byEvent.values()) {
    const was = f.booked_reports?.[r.event_id];
    if (was && (was.amount !== r.amount || was.spoke !== r.spoke)) return { ok: false, reason: "conflicting_deficit_reports", event_id: r.event_id };
    if (f.booked?.includes(r.event_id)) continue;
    if (!f.spokes[r.spoke]) return { ok: false, reason: "unknown_spoke", event_id: r.event_id };
    if (BigInt(r.amount) <= 0n) return { ok: false, reason: "invalid_amount", event_id: r.event_id };
    loss[r.spoke] = (loss[r.spoke] ?? 0n) + BigInt(r.amount);
    if (loss[r.spoke] > BigInt(f.spokes[r.spoke].drawn)) return { ok: false, reason: "deficit_exceeds_draw", event_id: r.event_id };
  }
  const booked = [];
  for (const r of byEvent.values()) {
    if (f.booked?.includes(r.event_id)) continue;
    const amt = BigInt(r.amount);
    const sup = Object.entries(f.hub.suppliers).map(([k, v]) => [k, BigInt(v)]).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : 1));
    const total = sup.reduce((a, [, v]) => a + v, 0n);
    const parts = Object.fromEntries(sup.map(([k, v]) => [k, (amt * v) / total]));
    const rem = amt - Object.values(parts).reduce((a, v) => a + v, 0n);
    parts[sup[0][0]] += rem;
    f.hub.deficit = (BigInt(f.hub.deficit ?? 0) + amt).toString();
    f.spokes[r.spoke].drawn = (BigInt(f.spokes[r.spoke].drawn) - amt).toString();   // written off against the spoke's draw
    (f.booked ??= []).push(r.event_id);
    (f.booked_reports ??= {})[r.event_id] = { spoke: r.spoke, amount: r.amount };
    booked.push({ event_id: r.event_id, spoke: r.spoke, amount: amt.toString(), reporters: reports.filter((x) => x.event_id === r.event_id).map((x) => x.reporter).sort(),
      attributed_to: Object.fromEntries(Object.entries(parts).map(([k, v]) => [`supplier:${k}`, v.toString()])),
      not_attributed_to: Object.keys(f.spokes).filter((s) => s !== r.spoke).map((s) => `borrowers:${s}`) });
  }
  return { ok: true, booked };
}

// ---- hooked pool ----
/**
 * A derived pool metric (here: the pool-implied price used to value a
 * collateral leg) is published only when the hook version in force at the
 * observation has reviewed semantics, the observation and the configuration
 * timestamps are consistent, and the cached assumption matches that version.
 */
export function hookedMetric(pool, { observation, cache = null }) {
  const revs = [...pool.hook_revisions].sort((a, b) => a.effective_at - b.effective_at);
  if (!/^\d+$/.test(String(observation.price ?? "")) || BigInt(observation.price) === 0n) return { withheld: true, reason: "missing_price" };
  if (revs.some((r) => !Number.isSafeInteger(r.effective_at))) return { withheld: true, reason: "undated_hook_revision" };
  const inForce = revs.filter((r) => r.effective_at <= observation.observed_at).at(-1);
  // Two revisions from one moment: nothing says which one the pool ran.
  if (inForce && revs.filter((r) => r.effective_at === inForce.effective_at).length > 1) return { withheld: true, reason: "ambiguous_hook_revision" };
  if (!inForce) return { withheld: true, reason: "no_hook_revision_in_force" };
  if (observation.block_time != null && observation.block_time !== observation.observed_at) return { withheld: true, reason: "inconsistent_timestamps" };
  if (observation.hook_version && observation.hook_version !== inForce.version) return { withheld: true, reason: "inconsistent_timestamps", detail: "observation names a hook version not in force" };
  const sem = pool.reviewed_semantics?.[inForce.version];
  if (!sem) return { withheld: true, reason: "missing_semantics", version: inForce.version };
  if (sem.dynamic_fee == null || sem.returns_delta == null) return { withheld: true, reason: "insufficient_evidence", version: inForce.version };
  if (sem.returns_delta) return { withheld: true, reason: "hook_returns_delta_price_not_pool_implied", version: inForce.version };
  const assumption = { pool: pool.id, version: inForce.version, code_hash: inForce.code_hash, config: digest(pool.config) };
  const key = digest(assumption);
  if (cache && cache.key !== key) return { withheld: true, reason: "stale_assumption_invalidated", previous: cache.version, current: inForce.version, cache: { key, version: inForce.version } };
  return { withheld: false, price: observation.price, version: inForce.version, cache: { key, version: inForce.version } };
}

// ---- admission ----
/**
 * A deployment is enabled only by its own admitted record, newest first; a
 * rollback record returns it to the record it names (or to disabled). At the
 * same time as an admission, the rollback is in force. Records that leave the
 * answer to their order in the list enable nothing: one without a time, or two
 * of one kind from the same moment. With `now`, a later record is not in force.
 */
export function deploymentEnabled(deploymentId, records = [], { now = Infinity } = {}) {
  const all = records.filter((r) => r.deployment === deploymentId);
  const undated = all.find((r) => !Number.isSafeInteger(r.effective_at));
  if (undated) return { enabled: false, reason: "undated_record", record: undated.id };
  if (Number.isNaN(now) || typeof now !== "number") return { enabled: false, reason: "time_unknown" };
  const own = all.filter((r) => r.effective_at <= now).sort((a, b) => b.effective_at - a.effective_at || (b.kind === "rollback") - (a.kind === "rollback"));
  const twins = own.filter((r) => r.effective_at === own[0].effective_at && (r.kind === "rollback") === (own[0].kind === "rollback"));
  if (twins.length > 1) return { enabled: false, reason: "ambiguous_records", records: twins.map((r) => r.id) };
  if (!own.length) {
    const generic = records.some((r) => r.scope === "protocol");
    return { enabled: false, reason: generic ? "protocol_approval_does_not_enable_deployments" : "no_deployment_record" };
  }
  const top = own[0];
  if (top.kind === "rollback") {
    const back = top.to ? records.find((r) => r.id === top.to) : null;
    return back && back.verdict === "admitted" && back.deployment === deploymentId
      ? { enabled: true, record: back.id, via_rollback: top.id }
      : { enabled: false, reason: "rolled_back", record: top.id };
  }
  return top.verdict === "admitted" ? { enabled: true, record: top.id } : { enabled: false, reason: top.verdict, record: top.id };
}
