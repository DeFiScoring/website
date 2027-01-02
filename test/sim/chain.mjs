// Fixture chain (#206): a deterministic, seedable, in-memory chain for tests.
//
// It is a behavioural model, not a consensus or EVM implementation: blocks
// have a number, hash, parent hash and timestamp; a finalized pointer only
// moves forward; the last unfinalized blocks can be reorganized with
// different contents; history can be pruned; time is a virtual clock the test
// drives. There is no gas, transaction, signature, mempool or execution.
//
// Two profiles share one API:
//   * `evm`  — account model (native balances, nonces) plus one minimal token
//              contract (balances, total supply, Transfer logs). Finality is an
//              explicit pointer the script moves (a native `finalized` tag).
//   * `utxo` — non-EVM: unspent outputs per address, no contracts and no logs.
//              Finality is a confirmation depth: finalized = head - depth.
//
// Values cross the interface as decimal strings and hashes as opaque strings,
// so nothing downstream has to assume EVM hex encodings. EVM-profile hashes are
// `0x`-prefixed; UTXO-profile hashes are bare hex, as on those networks.
//
// Same seed + same script ⇒ byte-identical blocks, hashes and state.
import { createHash } from "node:crypto";

export class SimRefused extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

const ZERO = "0x0000000000000000000000000000000000000000";
const sha = (s) => createHash("sha256").update(s).digest("hex");
// JSON with sorted keys and bigints as strings: the hash input must not depend
// on insertion order.
export function canonical(v) {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

export const PROFILES = Object.freeze({
  evm: Object.freeze({ family: "evm", hashPrefix: "0x", finality: "tag", contracts: true, logs: true }),
  utxo: Object.freeze({ family: "utxo", hashPrefix: "", finality: "depth", contracts: false, logs: false }),
});

/** Deterministic PRNG (mulberry32) seeded from a string. */
export function prng(seed) {
  let a = parseInt(sha("prng:" + seed).slice(0, 8), 16) >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A virtual clock in seconds. Nothing in the simulator reads the wall clock. */
export function createClock(start = 1_700_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(seconds) { if (!(seconds >= 0)) throw new SimRefused("clock_backwards"); now += seconds; return now; },
  };
}

function cloneState(s) {
  return {
    native: new Map(s.native), nonce: new Map(s.nonce), code: new Map(s.code), storage: new Map(s.storage),
    token: s.token ? { balances: new Map(s.token.balances), supply: s.token.supply } : null,
    utxos: s.utxos ? new Map(s.utxos) : null,
  };
}

/**
 * createChain({ profile, seed, networkId, blockTime, confirmations, clock, token })
 *   profile        "evm" | "utxo"
 *   seed           any string; determines every hash
 *   networkId      CAIP-2 string, e.g. "eip155:31337" or "bip122:<prefix>"
 *   blockTime      virtual seconds per block
 *   confirmations  utxo profile only: finality depth
 */
export function createChain({
  profile = "evm", seed = "fixture", networkId, blockTime, confirmations = 6,
  clock = createClock(), token = { address: "0x00000000000000000000000000000000000070c3", symbol: "FIX", decimals: 18 },
} = {}) {
  const P = PROFILES[profile];
  if (!P) throw new SimRefused("unknown_profile", profile);
  networkId = networkId || (profile === "evm" ? "eip155:31337" : "bip122:" + sha("net:" + seed).slice(0, 32));
  blockTime = blockTime ?? (profile === "evm" ? 12 : 600);
  const hashOf = (obj) => P.hashPrefix + sha(canonical({ seed, networkId, ...obj }));

  const genesisState = {
    native: new Map(), nonce: new Map(), code: new Map(), storage: new Map(),
    token: P.contracts ? { balances: new Map(), supply: 0n } : null,
    utxos: P.contracts ? null : new Map(),
  };
  const genesis = {
    number: 0, hash: hashOf({ genesis: true }), parentHash: P.hashPrefix + "0".repeat(64),
    timestamp: clock.now(), events: [], logs: [],
  };

  const blocks = [genesis];            // canonical chain, index = number
  const states = [genesisState];       // state *after* block n
  const orphans = new Map();           // hash -> block, for reads by hash of replaced blocks
  let finalized = 0;                   // explicit pointer (evm); derived for utxo
  let prunedBefore = 0;                // state below this number is gone
  let pending = [];                    // events for the next sealed block
  let stalled = false;
  let reorgCount = 0;

  function applyEvent(state, ev, number, logs) {
    switch (ev.type) {
      case "fund": { // native credit out of thin air (test setup)
        if (P.contracts) state.native.set(ev.to, (state.native.get(ev.to) || 0n) + BigInt(ev.amount));
        else state.utxos.set(`${number}:${state.utxos.size}:${ev.to}`, { address: ev.to, value: BigInt(ev.amount) });
        return;
      }
      case "pay": { // native transfer
        const amt = BigInt(ev.amount);
        if (P.contracts) {
          const bal = state.native.get(ev.from) || 0n;
          if (bal < amt) throw new SimRefused("insufficient_native", ev);
          state.native.set(ev.from, bal - amt);
          state.native.set(ev.to, (state.native.get(ev.to) || 0n) + amt);
          state.nonce.set(ev.from, (state.nonce.get(ev.from) || 0) + 1);
        } else {
          // spend the sender's outputs in key order, create payment + change
          let have = 0n; const spent = [];
          for (const [k, o] of [...state.utxos].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
            if (o.address !== ev.from) continue;
            spent.push(k); have += o.value; if (have >= amt) break;
          }
          if (have < amt) throw new SimRefused("insufficient_native", ev);
          for (const k of spent) state.utxos.delete(k);
          const base = `${number}:${hashOf({ out: ev, spent })}`;
          state.utxos.set(base + ":0", { address: ev.to, value: amt });
          if (have > amt) state.utxos.set(base + ":1", { address: ev.from, value: have - amt });
        }
        return;
      }
      case "mint": case "burn": case "transfer": {
        if (!P.contracts) throw new SimRefused("unsupported_on_profile", ev.type);
        const t = state.token; const amt = BigInt(ev.amount);
        const from = ev.type === "mint" ? ZERO : ev.from;
        const to = ev.type === "burn" ? ZERO : ev.to;
        if (from !== ZERO) {
          const b = t.balances.get(from) || 0n;
          if (b < amt) throw new SimRefused("insufficient_token", ev);
          t.balances.set(from, b - amt);
        }
        if (to !== ZERO) t.balances.set(to, (t.balances.get(to) || 0n) + amt);
        if (ev.type === "mint") t.supply += amt;
        if (ev.type === "burn") t.supply -= amt;
        logs.push({ address: token.address, event: "Transfer", from, to, amount: amt.toString(), logIndex: logs.length });
        return;
      }
      case "deploy": case "store": { // code at an address, or one storage word
        if (!P.contracts) throw new SimRefused("unsupported_on_profile", ev.type);
        if (ev.type === "deploy") state.code.set(ev.at, ev.code); else state.storage.set(ev.at + ":" + ev.slot, ev.word);
        return;
      }
      default: throw new SimRefused("unknown_event", ev.type);
    }
  }

  // Seal one block on the canonical tip. `timestamp` defaults to one block
  // time after the clock; a reorg passes the fork-relative time instead.
  function seal(events, salt, timestamp) {
    const parent = blocks[blocks.length - 1];
    const number = parent.number + 1;
    const state = cloneState(states[states.length - 1]);
    const logs = [];
    for (const ev of events) applyEvent(state, ev, number, logs);
    if (timestamp == null) timestamp = clock.advance(blockTime);
    else if (timestamp > clock.now()) clock.advance(timestamp - clock.now());
    const block = {
      number, parentHash: parent.hash, timestamp,
      events: events.map((e) => ({ ...e, amount: e.amount != null ? String(e.amount) : undefined })),
      logs, salt: salt ?? null,
    };
    block.hash = hashOf({ number, parentHash: parent.hash, timestamp: block.timestamp, events: block.events, salt: block.salt });
    for (const l of logs) { l.blockNumber = number; l.blockHash = block.hash; }
    blocks.push(block); states.push(state);
    return block;
  }

  const head = () => blocks[blocks.length - 1];
  const finalizedNumber = () => (P.finality === "depth" ? Math.max(0, head().number - confirmations) : finalized);

  const chain = {
    profile, family: P.family, seed, networkId, clock, token: P.contracts ? token : null,
    confirmations: P.finality === "depth" ? confirmations : null,
    get genesisHash() { return genesis.hash; },
    get head() { return head(); },
    get finalizedNumber() { return finalizedNumber(); },
    get prunedBefore() { return prunedBefore; },
    get reorgCount() { return reorgCount; },
    get stalled() { return stalled; },

    // ---- scenario script --------------------------------------------------
    /** Queue events for the next sealed block. */
    queue(...events) { pending.push(...events); return chain; },
    fund(to, amount) { return chain.queue({ type: "fund", to, amount }); },
    pay(from, to, amount) { return chain.queue({ type: "pay", from, to, amount }); },
    mint(to, amount) { return chain.queue({ type: "mint", to, amount }); },
    burn(from, amount) { return chain.queue({ type: "burn", from, amount }); },
    transfer(from, to, amount) { return chain.queue({ type: "transfer", from, to, amount }); },
    deploy(at, code) { return chain.queue({ type: "deploy", at, code }); },
    store(at, slot, word) { return chain.queue({ type: "store", at, slot, word }); },
    /** Seal n blocks; queued events go in the first. A stalled head seals none but time still passes. */
    advance(n = 1) {
      const out = [];
      for (let i = 0; i < n; i++) {
        if (stalled) { clock.advance(blockTime); continue; }
        out.push(seal(pending)); pending = [];
      }
      return out;
    },
    /** Stall or resume the head. */
    stall(on = true) { stalled = !!on; return chain; },
    /** Move the finalized pointer forward (evm profile). Never backwards, never past head. */
    finalize(number) {
      if (P.finality !== "tag") throw new SimRefused("finality_is_depth_based");
      if (number > head().number) throw new SimRefused("finalize_beyond_head", { number, head: head().number });
      if (number < finalized) throw new SimRefused("finality_regression", { number, finalized });
      finalized = number; return chain;
    },
    /**
     * Replace the last k blocks with k (or `length`) new blocks whose contents
     * are `replacement[i]` event lists. Refused if any replaced block is
     * finalized. Old blocks stay readable by hash as orphans.
     */
    reorg(k, replacement = [], { salt = "reorg-" + (reorgCount + 1), length = k } = {}) {
      const fromNumber = head().number - k + 1;
      if (k < 1 || fromNumber < 1) throw new SimRefused("reorg_out_of_range", { k });
      if (fromNumber <= finalizedNumber()) {
        throw new SimRefused("reorg_below_finalized", { fromNumber, finalized: finalizedNumber() });
      }
      const removed = blocks.splice(fromNumber); states.splice(fromNumber);
      for (const b of removed) orphans.set(b.hash, { ...b, orphaned: true });
      const forkTs = blocks[blocks.length - 1].timestamp;
      for (let i = 0; i < length; i++) seal(replacement[i] || [], `${salt}:${i}`, forkTs + (i + 1) * blockTime);
      reorgCount++;
      return { fromNumber, removed: removed.map((b) => ({ number: b.number, hash: b.hash })), added: blocks.slice(fromNumber).map((b) => ({ number: b.number, hash: b.hash })) };
    },
    /** Drop state history below `number` (archive reads there become unavailable). */
    prune(number) {
      if (number > head().number) throw new SimRefused("prune_beyond_head");
      prunedBefore = Math.max(prunedBefore, number); return chain;
    },

    // ---- reads (used by endpoint views; not the adapter interface) ---------
    blockByNumber(n) { return blocks[n] || null; },
    blockByHash(h) {
      const b = blocks.find((x) => x.hash === h);
      return b || orphans.get(h) || null;
    },
    isCanonical(hash) { return blocks.some((b) => b.hash === hash); },
    stateAt(n) {
      if (n < prunedBefore || !states[n]) return null;
      return states[n];
    },
    nativeBalance(address, n) {
      const s = chain.stateAt(n); if (!s) return null;
      if (P.contracts) return (s.native.get(address) || 0n).toString();
      let sum = 0n; for (const o of s.utxos.values()) if (o.address === address) sum += o.value;
      return sum.toString();
    },
    nonce(address, n) {
      if (!P.contracts) return null;
      const s = chain.stateAt(n); if (!s) return null;
      return String(s.nonce.get(address) || 0);
    },
    /** Code or one storage word at block n, as a node gives them: "0x" for no code, zeros for an unset slot. */
    code(address, n) { const s = P.contracts ? chain.stateAt(n) : null; return s ? s.code.get(address) ?? "0x" : null; },
    storage(address, slot, n) { const s = P.contracts ? chain.stateAt(n) : null; return s ? s.storage.get(address + ":" + slot) ?? "0x" + "0".repeat(64) : null; },
    tokenCall(fn, args, n) {
      if (!P.contracts) return null;
      const s = chain.stateAt(n); if (!s) return null;
      if (fn === "totalSupply") return s.token.supply.toString();
      if (fn === "balanceOf") return (s.token.balances.get(args?.[0]) || 0n).toString();
      if (fn === "decimals") return String(token.decimals);
      return undefined; // unknown function
    },
    logs(from, to) {
      if (!P.logs) return null;
      const out = [];
      for (let n = from; n <= to && n < blocks.length; n++) out.push(...blocks[n].logs.map((l) => ({ ...l })));
      return out;
    },
    /**
     * The transactions of canonical block n, in order (#1874): one per event,
     * except `fund`, which is test setup and not a transaction. They are made
     * from the sealed block, so they change no block hash.
     */
    transactions(n) {
      const b = P.contracts ? blocks[n] : null;
      if (!b) return null;
      const paid = (who, upTo) => blocks.slice(0, n).flatMap((x) => x.events).concat(b.events.slice(0, upTo)).filter((e) => e.type === "pay" && e.from === who).length;
      const logs = [...b.logs], out = [];
      b.events.forEach((ev, i) => {
        if (ev.type === "fund") return;
        const isToken = ["mint", "burn", "transfer"].includes(ev.type), from = ev.from ?? ZERO, index = out.length;
        out.push({
          hash: hashOf({ transaction: index, block: b.hash }), blockNumber: n, blockHash: b.hash, transactionIndex: index,
          from, to: isToken ? token.address : ev.type === "pay" ? ev.to : ev.type === "store" ? ev.at : null, contractAddress: ev.type === "deploy" ? ev.at : null,
          value: ev.type === "pay" ? ev.amount : "0", nonce: paid(from, i), gasLimit: "90000", gasUsed: "21000", cumulativeGasUsed: String(21000 * (index + 1)),
          input: isToken ? "0xa9059cbb" : "0x", logs: isToken ? [{ ...logs.shift() }] : [],
        });
      });
      return out;
    },
    /** Every canonical block hash, for determinism checks. */
    hashes() { return blocks.map((b) => b.hash); },
  };
  return chain;
}
