// Offline parts for the Chain History gateway (#1881). Chains, keys, rights,
// prices and limits are invented. Nothing here is a decision or a proposal.
import { createHash } from "node:crypto";
import { CHAINS } from "../../../scripts/chain-history-spec.mjs";
import { METHODS } from "../../../tools/history/gateway/request.js";
import * as P from "../../../worker/lib/history/commercial-policy.js";
import { T0 } from "../chain-history/service.mjs";

export const KEYS = Object.fromEntries(["a", "b", "a_old", "nobody"].map((k, i) => [k, "dfs_hst_" + String(i + 1).repeat(40)]));
export const sha = (s) => createHash("sha256").update(s).digest("hex"), DAY = 864e5;
export const NAMES = { 1: "ethereum", 10: "optimism", 8453: "base", 42161: "arbitrum", 137: "polygon" };
export const IDS = CHAINS.map((c) => c.id); export const all = (list, v = true) => Object.fromEntries(list.map((k) => [k, v]));

const sign = { reviewer_role: "role:test-reviewer", reviewed_on: "2026-12-01", decision_ref: "#1881" };
/** Rights for one live source and one store, on all five chains. */
export function rights(change = (g) => g) {
  const grant = (source, component, chain) => change({ grant_id: `${source}.${chain}.${component}`, version: 1, covers_versions: [], source, component, chain, environments: ["sandbox", "production"], methods: [...METHODS], data_types: [...P.CHAIN_TYPES], territories: ["CH"],
    state: "active", rights: all(P.RIGHTS, "permitted"), retention_s: { cache: 3600, raw_history: "term", derived_index: "term" }, after_end: "delete", effective: "2026-12-02", expires: "2027-12-31", ...sign });
  return { schema: P.SCHEMA, issue: 1872, revision: "test", status: "approved", approval: { by: "role:test-owner", on: "2026-12-01", reference: "#1881" }, note: "synthetic", chains: Object.values(NAMES),
    sources: { live: { class: "licensed_upstream", chains: Object.values(NAMES) }, second: { class: "licensed_upstream", chains: Object.values(NAMES) }, store: { class: "owned_node", chains: Object.values(NAMES) } },
    grants: Object.values(NAMES).flatMap((c) => [grant("live", "service", c), grant("second", "service", c), grant("store", "client", c), grant("store", "snapshot", c)]),
    release_requirements: P.RELEASE_REQUIREMENTS.map((id) => ({ id, state: "passed", expires: "2027-12-31", ...sign })), questions: [] };
}
export function record(org, over = {}) {
  return { key: { id: `key_${org}`, state: "active", expires_at: T0 + 30 * DAY }, organization: { id: `org_${org}`, state: "active" }, project: { id: `prj_${org}`, state: "active" }, member: { id: `mem_${org}`, state: "active" },
    grant: { product: "chain-history", paid: true, environment: "sandbox", chains: [...IDS], methods: [...METHODS], tenant_use: "personal", territory: "CH", tariff_version: 1, expires_at: T0 + 30 * DAY }, ...over };
}
export const LIMITS = Object.freeze({ deadline_ms: 2000, settle_ms: 500, response_bytes: 200_000, organization_open: 4, global_open: 6, project_per_minute: 1000, organization_per_minute: 1000, global_per_minute: 2000, organization_failed_per_minute: 1000, peer_refused_per_minute: 50 });

/** The interfaces of #1879 and #1880, answered by the fixture service of the contract. */
export function storeParts(service, id) {
  const c = service.world.get(id), oops = (code, detail) => { throw Object.assign(new Error(code), { code, detail }); };
  const get = (path) => { const r = service.handle({ path: `/v1/chains/${id}${path}` }).body; return r.error ? oops(r.error.code, { missing: r.error.missing }) : r; };
  const under = () => { const { generation, checkpoint } = get("/coverage").meta; return { generation, checkpoint }; }, whole = () => ({ absence: { proven: true, searched: { from: "0", to: String(service.head()) } } }), coverage = () => get("/coverage");
  const covered = (m, from, to) => { const missing = coverage().data.methods.find((x) => x.method === m).gaps.filter((g) => +g.from <= to && +g.to >= from); if (missing.length) oops("history_unavailable", { missing }); };
  const page = (rows, { limit, after }) => { const at = Number(after ?? 0), more = at + limit < rows.length; return { data: rows.slice(at, at + limit), next: more ? String(at + limit) : null, ...under() }; };
  return {
    reader: {
      async head() { return under(); },
      async coverage() { const r = coverage(); return { ...under(), methods: Object.fromEntries(r.data.methods.map((m) => [m.method, m])) }; },
      async blocks({ from, to }) {
        const data = [];
        for (let n = from; n <= to; n++) { const block = get("/blocks/" + n).data; data.push({ block, get transactions() { return block.transactions.map((h) => get("/transactions/" + h).data); } }); }
        return { data, ...under() };
      },
      async transaction(h) { const t = get("/transactions/" + h).data; return { data: t && { transaction: t, get receipt() { return get("/receipts/" + h).data; } }, ...(t ? {} : whole()), ...under() }; },
    },
    index: {
      async blockByHash(h) {
        if (h === c.orphan) oops("not_canonical");
        for (let n = 0; n <= service.head(); n++) if (c.bh(n) === h) return { number: n, ...under() };
        covered("bodies", 0, service.head()); return { number: null, ...whole(), ...under() };
      },
      async logs({ from, to, block_hash, addresses, topics, ...p }) {
        if (block_hash) { const b = await this.blockByHash(block_hash); if (b.number === null) oops("history_unavailable", { missing: [] }); from = to = b.number; }
        covered("logs", from, to);
        return page(c.logs.filter((l) => +l.block_number >= from && +l.block_number <= to && (!addresses || addresses.includes(l.address)) && topics.every((t, i) => !t || t.includes(l.topics[i]))), p);
      },
      async transfers({ address, kinds, from, to, pin, ...p }) {
        for (const k of kinds) covered("transfers." + k, from, Math.min(to, Number(pin.checkpoint.number)));
        return page(c.transfers.filter((t) => kinds.includes(t.kind) && +t.block_number >= from && +t.block_number <= to && (t.from === address || t.to === address)).map((t) => ({ ...t, direction: t.from === t.to ? "self" : t.from === address ? "out" : "in" })), p);
      },
    },
    state: { async read({ what, address, slot, height }) {
      const method = { balance: "eth_getBalance", nonce: "eth_getTransactionCount", code: "eth_getCode", storage: "eth_getStorageAt" }[what], h = "0x" + height.toString(16);
      const r = service.handle({ method: "POST", path: "/rpc/v1/" + id, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: slot === null ? [address, h] : [address, slot, h] }) }).body;
      if (r.error) oops(r.error.data.code, { missing: r.error.data.missing });
      return { data: what === "code" || what === "storage" ? r.result : BigInt(r.result).toString(), ...under() };
    } },
  };
}
