// worker/lib/ingest-chain-state.js — chain facts as ingested observations (#144).
//
// Adapter `chain-state` of worker/lib/ingest-adapters.js. It reads contract
// state through the chain reader (family `ingest`, read class `published`), so
// it reads final blocks only, and only on a chain with an approved finality
// rule. Reader off, in shadow, or without a rule: nothing is read or stored.
//
// A source of INGEST_SOURCES names what to read, per registry deployment:
//   { "source_id": "...", "adapter": "chain-state", "sink": "contract",
//     "partitions": ["dep_..."],
//     "reads": ["erc20.total_supply", { "read": "timelock.delay", "at": "0x…" }] }
// `at` is another contract than the deployment's; `of` is the holder of a
// balance. Read names are the shared reads of docs/data-contracts/chain-state-inputs.json
// (#1721), so facts of several engines that need one read share one observation.
//
// All reads of a page are at one block, which the page names. One read that
// fails makes the whole page unavailable: it is never stored as 0, and nothing
// else of the page is stored.
import { keccak_256 } from "@noble/hashes/sha3.js";
import { CHAINS } from "./chains.js";
import { chainOf } from "./deployment-chains.js";
import { meteredFetch } from "./scoring-fetch.js";
import { APPROVED_RULES } from "./chain/finality-policies.js";
import { chainReader } from "./chain/reader.js";

const READS_PER_PAGE = 2;
/** The most requests one page may use. The page stops there, so the budget of a run holds. */
export const PAGE_REQUESTS = 30;

const DECIMALS = ["decimals()", ["decimals:uint8"]];
/**
 * The shared reads this adapter can make: contract calls with fixed answers.
 * `calls` holds [signature, outputs, argument]; an argument is `of` (an address)
 * or `one` (one whole token, by the decimals read before it). `main` is the
 * figure whose 0 is an observed zero. Reads that differ per contract
 * (`per_contract` in the list), logs and index reads are not here.
 */
export const CHAIN_STATE_READS = Object.freeze({
  "erc20.total_supply": { unit: "token base units", main: "totalSupply", calls: [["totalSupply()", ["totalSupply:uint256"]], DECIMALS] },
  "erc20.balance_of": { unit: "token base units", main: "balance", of: true, calls: [["balanceOf(address)", ["balance:uint256"], "of"], DECIMALS] },
  "nft.total_supply": { unit: "items", main: "totalSupply", calls: [["totalSupply()", ["totalSupply:uint256"]]] },
  "vault.share_rate": { unit: "asset base units per whole share", main: "assets", calls: [DECIMALS, ["convertToAssets(uint256)", ["assets:uint256"], "one"]] },
  "feed.latest_answer": { unit: "feed units", main: "answer", calls: [["latestRoundData()", ["roundId:uint80", "answer:int256", "startedAt:uint256", "updatedAt:uint256", "answeredInRound:uint80"]], DECIMALS] },
  "pool.v3_state": { unit: "sqrt price (Q64.96) and liquidity units", main: "liquidity", calls: [["slot0()", ["sqrtPriceX96:uint160", "tick:int24"]], ["liquidity()", ["liquidity:uint128"]]] },
  "morpho.oracle_price": { unit: "loan units per collateral unit, scaled by 1e36", main: "price", calls: [["price()", ["price:uint256"]]] },
  "multisig.threshold": { unit: "signatures", main: "threshold", calls: [["getThreshold()", ["threshold:uint256"]], ["getOwners()", ["owners:address[]"]]] },
  "timelock.delay": { unit: "seconds", main: "minDelay", calls: [["getMinDelay()", ["minDelay:uint256"]]] },
  "proxy.beacon_implementation": { unit: "contract address", main: null, calls: [["implementation()", ["implementation:address"]]] },
  "control.paused": { unit: "boolean", main: null, calls: [["paused()", ["paused:bool"]]] },
  "native.balance": { unit: "smallest native unit", main: "balance", of: true, calls: [] },
});

const ADDRESS = /^0x[0-9a-f]{40}$/;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const selectorOf = (signature) => "0x" + hex(keccak_256(new TextEncoder().encode(signature)).slice(0, 4));
const word = (v) => BigInt(v).toString(16).padStart(64, "0");

function decodeWord(type, w) {
  const n = BigInt("0x" + w);
  if (type === "bool") return n > 1n ? undefined : n === 1n;
  if (type === "address") return n >> 160n ? undefined : "0x" + w.slice(24);
  const bits = Number(type.replace(/^u?int/, ""));
  if (type.startsWith("uint")) return n >> BigInt(bits) ? undefined : n.toString();
  const signed = BigInt.asIntN(256, n);
  return BigInt.asIntN(bits, signed) === signed ? signed.toString() : undefined;
}

/** The named outputs of an answer, or undefined when it does not have that form. */
export function decodeOutputs(outputs, data) {
  if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(data)) return undefined;
  const words = data.slice(2).toLowerCase().match(/.{64}/g), out = {};
  if (outputs[0].endsWith(":address[]")) {
    const n = Number(BigInt("0x" + (words[1] ?? "0")));
    if (BigInt("0x" + words[0]) !== 32n || words.length < 2 || words.length !== n + 2) return undefined;
    const list = words.slice(2).map((w) => decodeWord("address", w));
    return list.includes(undefined) ? undefined : { [outputs[0].split(":")[0]]: list };
  }
  for (const [i, o] of outputs.entries()) {
    const [name, type] = o.split(":"), v = words[i] === undefined ? undefined : decodeWord(type, words[i]);
    if (v === undefined) return undefined;
    out[name] = v;
  }
  return out;
}

/** The reads of a source as [{ read, at, of, dataset }], or { problem }. */
export function plannedReads(settings) {
  const list = settings && settings.reads;
  if (!Array.isArray(list) || !list.length) return { problem: "no_reads" };
  const reads = [], seen = new Set();
  for (const item of list) {
    const r = typeof item === "string" ? { read: item } : item || {};
    if (!Object.hasOwn(CHAIN_STATE_READS, r.read)) return { problem: "unknown_read:" + String(r.read) };
    const at = r.at == null ? null : String(r.at).toLowerCase(), of = r.of == null ? null : String(r.of).toLowerCase();
    if ((at !== null && !ADDRESS.test(at)) || (of !== null && !ADDRESS.test(of)) || !!CHAIN_STATE_READS[r.read].of !== (of !== null)) return { problem: "invalid_read:" + r.read };
    // The dataset is part of an observation's identity, so it names the contract and the holder.
    const dataset = r.read + (at ? "@" + at : "") + (of ? ":" + of : "");
    if (seen.has(dataset)) return { problem: "duplicate_read:" + r.read };
    seen.add(dataset);
    reads.push({ read: r.read, at, of, dataset });
  }
  return { reads };
}

/** `record`, `policies` and `clock` are for tests; production uses the committed record and rules. */
export function createChainStateAdapter({ record, policies = APPROVED_RULES, clock } = {}) {
  return Object.freeze({
    id: "chain-state",
    costPerPage: PAGE_REQUESTS,
    async fetchObservations(source, partition, cursor, { env, fetch, settings = null, backfill = false } = {}) {
      let requests = 0;
      const none = (status, reason) => ({ observations: [], nextCursor: cursor ?? null, asOf: null, status, reason, subrequests: requests });
      if (backfill) return none("unavailable", "no_backfill"); // it reads the final block of today, not a past one
      const plan = plannedReads(settings);
      if (plan.problem) return none("disabled", plan.problem);

      let row;
      try {
        row = await env.HEALTH_DB.prepare("SELECT id, chain_namespace, chain_reference, asset_namespace, asset_reference, status, valid_to FROM registry_deployments WHERE id = ?").bind(partition).first();
      } catch { return none("unavailable", "registry_unavailable"); }
      if (!row) return none("disabled", "unknown_deployment");
      if (row.status !== "active" || row.valid_to != null) return none("disabled", "deployment_not_active");
      const caip = chainOf(row), chain = CHAINS.find((c) => "eip155:" + c.chainId === caip);
      if (!chain) return none("disabled", "chain_not_supported");
      const own = String(row.asset_reference).toLowerCase();

      // A cursor names the next read. One that is no longer in the list starts the cycle again.
      const from = Math.max(0, plan.reads.findIndex((r) => r.dataset === cursor));
      const reads = plan.reads.slice(from, from + READS_PER_PAGE), next = plan.reads[from + READS_PER_PAGE]?.dataset ?? null;
      if (reads.some((r) => r.read !== "native.balance" && !ADDRESS.test(r.at ?? own))) return none("disabled", "no_contract_address");

      const take = () => { if (requests >= PAGE_REQUESTS) throw new Error("page_request_limit"); requests++; };
      const reader = await chainReader(env, { family: "ingest", readClass: "published", finalityPolicies: policies, fetch: meteredFetch(take, fetch), ...(record ? { record } : {}), ...(clock ? { now: clock } : {}) });
      if (reader.mode === "off") return none("unavailable", "reader_off");
      if (reader.modeOf(chain.id) !== "on") return none("unavailable", reader.modeOf(chain.id) === "off" ? "reader_off" : "reader_shadow_only");

      const taken = [];
      for (const r of reads) {
        const input = reader.input(r.dataset), spec = CHAIN_STATE_READS[r.read], value = {};
        const ask = (op, params, adapt) => input.readAs(chain.id, op, params, adapt, () => null); // no second path: null is a failed read
        let failed = false;
        if (r.read === "native.balance") {
          const v = await ask("getBalanceAt", { address: r.of }, (b) => String(b));
          if (v === null) failed = true; else value.balance = v;
        }
        for (const [signature, outputs, arg] of failed ? [] : spec.calls) {
          // More than 10^77 does not fit a word, so such decimals are not usable.
          if (arg === "one" && Number(value.decimals) > 77) { failed = true; break; }
          const data = selectorOf(signature) + (arg === "of" ? word(r.of) : arg === "one" ? word(10n ** BigInt(value.decimals)) : "");
          const v = await ask("callAt", { to: r.at ?? own, data }, (answer) => decodeOutputs(outputs, answer));
          if (v === null) { failed = true; break; }
          Object.assign(value, v);
        }
        const by = input.inputOf(chain.id);
        if (failed) return none("unavailable", by.source.reason || "read_failed");
        taken.push({ ...r, spec, value, block: by.block, endpoint: by.source.effective });
      }

      // The reader holds every read to one block. Its time and parent come from the block itself.
      const at = taken[0].block;
      const header = await reader.read(chain.id, "getBlock", { block: at.number });
      if (!header.ok) return none("unavailable", header.reason);
      if (at.finality !== "finalized_tag") return none("unavailable", "finality_unavailable");
      if (header.value.hash !== at.hash) return none("unavailable", "block_replaced");

      const seen = header.value.timestamp * 1000, observedAt = new Date(seen).toISOString();
      const observations = taken.map(({ dataset, read, spec, value, endpoint, ...t }) => {
        const main = spec.main === null ? Object.values(value)[0] : value[spec.main], status = spec.main !== null && main === "0" ? "observed_zero" : "observed";
        const locator = `${read} ${caip} ${read === "native.balance" ? t.of : t.at ?? own} block:${at.number} via ${endpoint}`;
        return {
          subject_id: row.id, quantity: dataset, value: String(main), unit: spec.unit, status, observed_at: seen, locator,
          envelope: {
            evidence_type: "chain_state", sub_kind: read === "native.balance" ? "account_balance" : "contract_call", source_id: source, licence_id: "unregistered",
            subject_id: row.id, dataset, value, unit: spec.unit, status, observed_at: observedAt, raw_ref: null, locator,
            chain_id: chain.chainId, block_number: at.number, block_hash: at.hash, finality: "finalized",
          },
        };
      });
      return {
        observations, status: "ok", nextCursor: next, asOf: seen, subrequests: requests,
        block: { number: at.number, hash: at.hash, parent_hash: header.value.parentHash, chain_id: chain.chainId },
      };
    },
  });
}

export const chainStateAdapter = createChainStateAdapter();
