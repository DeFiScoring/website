// Registry rows and routing revisions for the chain-reader checks (#212), on
// the real migrations. Endpoints go through shadow and canary, and revisions
// through propose, approve and apply, as an operator's would. Synthetic only.
import { D1 } from "../d1.mjs";
import { loadRegistry } from "../../worker/lib/provider-registry.js";
import { fingerprint } from "../../worker/lib/chain/credentials.js";
import { apply, approve, propose } from "../../worker/lib/chain/routing-policy.js";
import PROPOSED from "../../docs/decisions/rating-source-modes.json" with { type: "json" };

export const NOW = 1_790_000_000_000;
export const bindingOf = (id) => "FX_" + id.replace(/[^a-z0-9]/gi, "_").toUpperCase();

/** The proposed record with one family approved for the given sources. A test value, not a decision. */
export function approvedRecord({ family = "lending", uses = { external_rpc: "publish" } } = {}) {
  const r = structuredClone(PROPOSED);
  r.status = "approved";
  r.approval = { by: "role:fixture", on: "2026-12-26", reference: "fixture" };
  for (const row of r.rows) if (row.family === family && row.uses.external_rpc !== "none") { row.approved = true; Object.assign(row.uses, uses); }
  return r;
}

/**
 * seedRegistry({ chains, owner, publish }) → D1
 *   chains   Map chain id → simulated chain (its genesis is the recorded identity)
 *   owner    owner_class of the second provider ("third_party" | "designated_owner")
 *   publish  false = endpoints serve but no revision is active
 *   capabilities  what both endpoints have verified, each with its own revision
 *   logRow   { earliest_block, max_log_range } of the "logs" rows, or a function of the provider that gives it
 * Each chain gets fx-a:<chain> as the only primary and fx-b:<chain> as standby.
 */
export async function seedRegistry({ chains, owner = "third_party", publish = true, family = "lending", capabilities = ["latest_block", "state_at_block"], logRow = {} }) {
  const db = new D1("./migrations");
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  for (const [p, o] of [["fx-a", "third_party"], ["fx-b", owner]]) await run("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES (?, ?, 'https_rpc', ?, 'active', 0, 0)", p, "Fixture " + p, o);
  for (const [chainId, chain] of chains) {
    await run("UPDATE chains SET expected_genesis_hash = ? WHERE id = ?", chain.genesisHash, chainId);
    for (const [i, p] of ["fx-a", "fx-b"].entries()) {
      const row = typeof logRow === "function" ? logRow(p) : logRow;
      const id = `${p}:${chainId}`;
      await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, locator_ref, priority, observed_network_id, observed_genesis_hash, last_verified_at, last_verification, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pass', 0, 0)`, id, p, chainId, "bind:" + bindingOf(id), 40 + i, chain.networkId, chain.genesisHash, NOW);
      for (const c of capabilities) await run("INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state, verified_at, earliest_block, max_log_range) VALUES (?, ?, 'verified', ?, ?, ?)", id, c, NOW,
        ...(c === "logs" ? [row.earliest_block ?? null, row.max_log_range ?? null] : [null, null]));
      for (const s of ["shadow", "canary"]) await run("UPDATE provider_endpoints SET enrollment_state = ? WHERE id = ?", s, id);
      await run("UPDATE provider_endpoints SET enrollment_state = 'serving', traffic_bps = 10000 WHERE id = ?", id);
    }
  }
  if (!publish) return db;
  const registry = await loadRegistry(db);
  for (const chainId of chains.keys()) for (const capability of capabilities) {
    const allocation = (p, bps, rank) => ({ endpoint_id: `${p}:${chainId}`, endpoint_version: 1, traffic_bps: bps, standby_rank: rank, failure_domain: p });
    const { revision } = await propose(db, registry, { scope: { env: "production", chainId, capability, workload: family }, content: { allocations: [allocation("fx-a", 10000, null), allocation("fx-b", 0, 1)] },
      actor: { id: "u_fixture_a" }, reason: "fixture", idempotencyKey: `fixture-${family}-${chainId}-${capability}`, now: NOW });
    await approve(db, { revisionId: revision.id, contentHash: revision.content_hash, actor: { id: "u_fixture_b" }, now: NOW });
    await apply(db, registry, { revisionId: revision.id, actor: { id: "u_fixture_b" }, reason: "fixture", now: NOW });
  }
  return db;
}

/**
 * Etherscan and Moralis on the chains of `seedRegistry`, taking traffic for the two index reads, with the
 * given keys enrolled. A revision needs a second source, and none is known for these reads (#1717): fx-b,
 * which cannot answer them, stands in. `without` leaves out one capability.
 */
export async function addManaged(db, { chains, keys, family = "wallet_score", without = null }) {
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  const reads = { etherscan: ["ETHERSCAN_API_KEY", "index_first_tx"], moralis: ["MORALIS_KEY", "index_token_discovery"] };
  for (const [chainId, chain] of chains) for (const [p, [secret, capability]] of Object.entries(reads)) {
    const id = `${p}:${chainId}`;
    await run("UPDATE provider_endpoints SET observed_network_id = ?, observed_genesis_hash = ?, last_verified_at = ?, last_verification = 'pass' WHERE id = ?", chain.networkId, chain.genesisHash, NOW, id);
    for (const e of [id, `fx-b:${chainId}`]) await run("INSERT OR REPLACE INTO provider_endpoint_capabilities (endpoint_id, capability, state, verified_at) VALUES (?, ?, 'verified', ?)", e, capability, NOW);
    for (const s of ["shadow", "canary"]) await run("UPDATE provider_endpoints SET enrollment_state = ? WHERE id = ?", s, id);
    await run("UPDATE provider_endpoints SET enrollment_state = 'serving', traffic_bps = 10000 WHERE id = ?", id);
    await run("INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, expires_at) VALUES (?, ?, ?, 'fixture', ?, 'pending_verification', 'fixture', ?, ?, ?)",
      `cred:FX_${p}_${chainId}`, id, secret, fingerprint(keys[secret]), NOW, NOW, NOW + 86_400_000);
    await run("UPDATE chain_credentials SET state = 'active' WHERE endpoint_id = ?", id);
  }
  const registry = await loadRegistry(db), version = (id) => registry.endpoints.find((e) => e.id === id).version;
  for (const chainId of chains.keys()) for (const [p, [, capability]] of Object.entries(reads)) {
    if (capability === without) continue;
    const main = `${p}:${chainId}`, standby = `fx-b:${chainId}`;
    const { revision } = await propose(db, registry, { scope: { env: "production", chainId, capability, workload: family }, actor: { id: "u_fixture_a" }, reason: "fixture", idempotencyKey: `managed-${chainId}-${capability}`, now: NOW,
      content: { allocations: [{ endpoint_id: main, endpoint_version: version(main), traffic_bps: 10000, standby_rank: null, failure_domain: p }, { endpoint_id: standby, endpoint_version: version(standby), traffic_bps: 0, standby_rank: 1, failure_domain: "fx-b" }] } });
    await approve(db, { revisionId: revision.id, contentHash: revision.content_hash, actor: { id: "u_fixture_b" }, now: NOW });
    await apply(db, registry, { revisionId: revision.id, actor: { id: "u_fixture_b" }, reason: "fixture", now: NOW });
  }
  return db;
}
