// Build the flow explorer sample (#852) from the real reconcile and trace
// contracts, so the screen shows what worker/lib/flow-reconcile.js and
// worker/lib/flow-trace.js produce, not a hand-written copy.
//
//   node scripts/flow-sample.mjs           write assets/js/pro/flow-sample.js
//   node scripts/flow-sample.mjs --check   exit 1 if the committed file is stale
//
// Synthetic addresses, amounts and dates only. No chain read, price or network.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reconcile } from "../worker/lib/flow-reconcile.js";
import { chartPoints, resolveSelection } from "../worker/lib/flow-trace.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "assets/js/pro/flow-sample.js");

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000a2";
const EXT = "0x00000000000000000000000000000000000000e0";
const EXCH = "0x00000000000000000000000000000000000000c3";
const BRIDGE = "0x00000000000000000000000000000000000000b9";
const ROUTER = "0x00000000000000000000000000000000000000d1";
const P1 = "0x00000000000000000000000000000000000000f1";
const P2 = "0x00000000000000000000000000000000000000f2";

/** Display names only. The screen never shows an address. */
const WALLETS = [
  { ref: "wal_a", address: A, label: "Wallet A" },
  { ref: "wal_b", address: B, label: "Wallet B" },
];
const ASSETS = {
  ast_usdc: { symbol: "USDC", unit: "USDC (token units)" },
  ast_dai: { symbol: "DAI", unit: "DAI (token units)" },
  ast_eth: { symbol: "ETH", unit: "ETH (token units)" },
};
const PROTOCOLS = { sample_dex: "Sample DEX", sample_bridge: "Sample bridge" };

const mv = (o) => ({ chain: "eip155:1", event_index: 0, kind: "transfer", asset_id: "ast_usdc", ...o });

/** Movements with the date and destination label the screen needs beside each receipt. */
function movements(branch) {
  const rows = [
    [mv({ tx_hash: "0xdep", from: EXT, to: A, amount: "500", purpose: "deposit" }), "2026-11-03"],
    [mv({ tx_hash: "0xint", from: A, to: B, amount: "300" }), "2026-11-05"],
    [mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 1, route_id: "r1", from: A, to: P1, amount: "200" }), "2026-11-08"],
    [mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 2, route_id: "r1", from: ROUTER, to: P2, asset_id: "ast_dai", amount: "199.50" }), "2026-11-08"],
    [mv({ kind: "swap_leg", tx_hash: "0xswap", event_index: 3, route_id: "r1", from: P2, to: A, asset_id: "ast_eth", amount: "0.0655" }), "2026-11-08"],
    [mv({ kind: "fee", tx_hash: "0xswap", event_index: 4, from: A, to: ROUTER, amount: "0.40" }), "2026-11-08"],
    [mv({ tx_hash: "0xcex", from: B, to: EXCH, amount: "120" }), "2026-11-12", "Exchange deposit address (labelled)"],
    branch === "b1"
      ? [mv({ tx_hash: "0xunk_old", from: EXT, to: B, amount: "70" }), "2026-11-15"]
      : [mv({ tx_hash: "0xunk", from: EXT, to: B, amount: "75" }), "2026-11-15"],
    [mv({ tx_hash: "0xwd", from: A, to: EXT, amount: "40", purpose: "withdrawal" }), "2026-11-20"],
    [mv({ tx_hash: "0xfot", from: B, to: A, amount: "50", received_amount: "49" }), "2026-11-22"],
    [mv({ tx_hash: "0xbr", from: A, to: BRIDGE, amount: "60" }), "2026-11-24", "Bridge contract (labelled)"],
    [mv({ tx_hash: "0xmiss", from: EXT, to: A, amount: "15", traced: false }), "2026-11-25"],
  ];
  return rows.map(([m, at, label]) => ({ m, at, label: label || null }));
}

const keyOf = (m) => `${m.chain}:${m.tx_hash}:${m.event_index}`;
const walletOf = (addr) => WALLETS.find((w) => w.address === addr)?.ref || null;
const FIELDS = { internal: "internal_transfer", contributions: "contribution", withdrawals: "withdrawal", unresolved: "unresolved", costs: "cost", quarantine: "quarantine", legs: "venue_leg" };

/** Which class each receipt landed in, for one membership. A ref can be in two (an internal move with its fee). */
function classesByRef(result) {
  const out = {};
  for (const [field, kind] of Object.entries(FIELDS)) for (const x of result[field]) (out[x.ref] ||= []).push(kind);
  return out;
}

function revision(id, branch, superseded) {
  const list = movements(branch);
  const members = new Set(WALLETS.map((w) => w.address));
  const result = reconcile({ members, movements: list.map((x) => x.m), branch: { id: branch } });
  const { points } = chartPoints(result);
  const receipts = Object.fromEntries(list.map(({ m, at, label }) => [keyOf(m), {
    at, chain: m.chain, tx_hash: m.tx_hash, event_index: m.event_index, kind: m.kind, asset_id: m.asset_id, amount: m.amount,
    from_wallet: walletOf(m.from), to_wallet: walletOf(m.to), destination_label: label,
    protocol_id: m.tx_hash === "0xswap" ? "sample_dex" : m.tx_hash === "0xbr" ? "sample_bridge" : null,
    note: m.traced === false ? "Trace coverage missing for this receipt" : null,
  }]));
  const rows = points.map((p) => {
    const r = resolveSelection(result, { manifest_hash: result.manifest_hash, point_id: p.point_id });
    return { point_id: p.point_id, kind: p.kind, asset_id: p.asset_id, amount: p.amount, cites: p.cites, resolution: r };
  });
  // One-wallet views: the same receipts reconciled with only that wallet as the boundary.
  // Membership is not changed: the book's membership version is the same in every view.
  const wallet_views = Object.fromEntries(WALLETS.map((w) => [w.ref, classesByRef(reconcile({ members: new Set([w.address]), movements: list.map((x) => x.m) }))]));
  return { revision_id: id, branch, superseded, manifest_hash: result.manifest_hash, rows, receipts, combined: classesByRef(result), wallet_views };
}

export function buildFlowSample() {
  return {
    schema: "flow-explorer-sample/1",
    simulated: true,
    label: "Sample flows — simulated data, not a real wallet",
    book: { book_id: "bk_sample", label: "Book North", membership_version: 4, currency: "USD", wallets: WALLETS.map(({ ref, label }) => ({ ref, label })) },
    assets: ASSETS,
    protocols: PROTOCOLS,
    source_range: { from: "2026-11-01", to: "2026-11-30", complete: false, missing: [{ chain: "Base", from: "2026-11-12", to: "2026-11-13", reason: "source read failed; those days are not covered" }] },
    pending_bridge_claims: [{ ref: "eip155:1:0xbr:0", asset_id: "ast_usdc", amount: "60", note: "Sent to a bridge on 2026-11-24. The matching receipt on the destination chain has not been seen, so this is pending, not received." }],
    revisions: [revision("rev_2", "b2", false), revision("rev_1", "b1", true)],
  };
}

const banner = `// assets/js/pro/flow-sample.js — GENERATED by scripts/flow-sample.mjs. Do not edit.
// The flow explorer sample (#852): worker/lib/flow-reconcile.js and
// worker/lib/flow-trace.js output for simulated movements, frozen so the
// browser can show it. test/pro-flows.mjs fails if this file is stale.
`;
// The screen names wallets, never addresses: every address in the contract
// output is replaced by the wallet's ref, or by "outside_book". The manifest
// hashes are left as computed, over the real records.
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const scrub = (_k, v) => (typeof v === "string" && ADDR.test(v) ? walletOf(v) || "outside_book" : v);
export const render = () => banner + "export const FLOW_SAMPLE = " + JSON.stringify(buildFlowSample(), scrub, 1) + ";\n";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = render();
  if (process.argv.includes("--check")) {
    const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, "utf8") === text;
    console.log(ok ? "flow-sample: up to date" : "flow-sample: stale; run node scripts/flow-sample.mjs");
    process.exit(ok ? 0 : 1);
  }
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(ROOT, OUT)} (${text.length} bytes)`);
}
