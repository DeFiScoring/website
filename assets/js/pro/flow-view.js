// assets/js/pro/flow-view.js
// ----------------------------------------------------------------------------
// Flow explorer view model (#852). Pure: no DOM, no network. It reads the
// frozen reconcile/trace output (flow-sample.js, `flow-explorer-sample/1`)
// and never recomputes a classification itself.
//
//   flowRows(sample, { book, revision, wallet, from, to, asset, protocol }) → rows
//   flowSummary(rows)                                        → totals by class, token units
//   compareRevisions(sample, current, superseded)            → added, removed and changed rows
//   flowAttachment(sample, view, { book_id })                → a report attachment (#852)
//
// Rules the screen depends on:
//   - A swap is one row (the member's own input and output). Pool legs are
//     detail, and their 399.50 total is venue activity, never member volume.
//   - Choosing one wallet filters and re-reads the boundary. It never changes
//     the book's membership: the membership version is the same in every view.
//   - Unknown purpose stays visible. A labelled destination never makes a sale.
// ----------------------------------------------------------------------------

import { sha256Hex } from "./canon.js";

export const KIND_LABEL = Object.freeze({
  swap: "Swap (one transaction)",
  internal_transfer: "Internal transfer",
  contribution: "External capital in",
  withdrawal: "Withdrawal out of the book",
  unresolved: "Purpose not established",
  cost: "Fee",
  quarantine: "Quarantined — not counted",
  venue_leg: "Pool leg",
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const sym = (sample, id) => sample.assets[id]?.symbol || id || "";

export function revisionOf(sample, id) {
  return sample.revisions.find((r) => r.revision_id === id) || sample.revisions.find((r) => !r.superseded);
}

function boundaryNote(sample, combined, own, walletLabel) {
  if (combined === own) return null;
  const v = sample.book.membership_version;
  if (combined === "internal_transfer") {
    return `Both wallets are in this book, so combined this is an internal transfer, with no contribution and no gain or loss. Viewing ${walletLabel} alone, it crosses that wallet's boundary, so it shows as ${KIND_LABEL[own].toLowerCase()}. It is still not a deposit, withdrawal or sale. Book membership is unchanged (version ${v}).`;
  }
  if (combined === "cost") {
    return `Combined, the amount lost between two book wallets is a fee taken by the token. Viewing ${walletLabel} alone, only one side of the transfer is visible, so the fee cannot be identified and the transfer shows as ${KIND_LABEL[own].toLowerCase()}. Book membership is unchanged (version ${v}).`;
  }
  return `Combined: ${KIND_LABEL[combined]}. For ${walletLabel} alone: ${KIND_LABEL[own]}. The class depends on which wallets are inside the boundary. Book membership is unchanged (version ${v}).`;
}

/** Table rows for one view. Filters never change what a row is, only whether it is shown. */
export function flowRows(sample, { book = sample.book.book_id, revision, wallet = "all", from = "", to = "", asset = "all", protocol = "all" } = {}) {
  const rev = revisionOf(sample, revision);
  const w = sample.book.wallets.find((x) => x.ref === wallet) || null;
  const pending = new Map(sample.pending_bridge_claims.map((c) => [c.ref, c]));
  const rows = [];
  const view = { revision: rev, wallet: w, filters: { book, wallet, from, to, asset, protocol }, rows };
  if (book !== sample.book.book_id) return view;
  for (const r of rev.rows) {
    const receipts = r.cites.map((ref) => ({ ref, ...rev.receipts[ref] }));
    const at = receipts.map((x) => x.at).filter(Boolean).sort()[0] || null;
    const wallets = [...new Set(receipts.flatMap((x) => [x.from_wallet, x.to_wallet]).filter(Boolean))].sort();
    if (w && !wallets.includes(w.ref)) continue;
    if (from && DATE.test(from) && (!at || at < from)) continue;
    if (to && DATE.test(to) && (!at || at > to)) continue;
    const tx = r.resolution.transaction || {};
    const assetId = r.kind === "swap" ? tx.gave.asset_id : r.asset_id || receipts[0]?.asset_id || null;
    if (asset !== "all" && assetId !== asset && !(r.kind === "swap" && tx.received.asset_id === asset)) continue;
    const firstProtocol = receipts[0]?.protocol_id;
    const protocolId = firstProtocol && receipts.every((x) => x.protocol_id === firstProtocol) ? firstProtocol : null;
    if (protocol !== "all" && (protocolId || "unattributed") !== protocol) continue;
    const own = r.kind === "swap" ? "swap" : w ? (rev.wallet_views[w.ref][r.cites[0]] || []).find((k) => k !== "venue_leg") || r.kind : r.kind;
    const notes = [];
    const label = receipts.find((x) => x.destination_label)?.destination_label;
    if (r.kind === "unresolved" && label) notes.push(`Sent to ${label}. A labelled destination does not make this a sale; its purpose is not established.`);
    if (r.kind === "unresolved" && !label) notes.push(tx.reason ? `${tx.reason[0].toUpperCase()}${tx.reason.slice(1)}.` : "Purpose not established.");
    if (pending.has(r.cites[0])) notes.push(pending.get(r.cites[0]).note);
    if (r.kind === "quarantine") notes.push(`${tx.reason[0].toUpperCase()}${tx.reason.slice(1)}. Left out of every total.`);
    if (r.kind === "cost" && tx.kind === "fee_on_transfer") notes.push("Fee taken by the token on an internal transfer (sent minus received).");
    const boundary = w ? boundaryNote(sample, r.kind, own, w.label) : null;
    rows.push({
      point_id: r.point_id, kind: r.kind, class_label: KIND_LABEL[r.kind], own_kind: own, own_label: KIND_LABEL[own] || own,
      at, wallets, asset_id: assetId, symbol: sym(sample, assetId),
      protocol_label: sample.protocols?.[protocolId] || "Unattributed",
      amount: r.kind === "swap" ? tx.gave.amount : r.amount,
      swap: r.kind === "swap" ? {
        gave: { amount: tx.gave.amount, symbol: sym(sample, tx.gave.asset_id) },
        received: { amount: tx.received.amount, symbol: sym(sample, tx.received.asset_id) },
        hops: tx.hops, pool_leg_inputs_total: r.resolution.venue_detail.pool_leg_inputs_total, venue_note: r.resolution.venue_detail.note,
        legs: tx.legs.map((l) => ({ ref: l.ref, amount: l.amount, symbol: sym(sample, l.asset_id) })),
      } : null,
      cites: r.cites, receipts, notes, boundary,
    });
  }
  rows.sort((a, b) => (a.at || "9999") < (b.at || "9999") ? -1 : (a.at || "9999") > (b.at || "9999") ? 1 : a.point_id < b.point_id ? -1 : 1);
  return view;
}

const add = (a, b) => {
  const [ai, af = ""] = a.split("."), [bi, bf = ""] = b.split(".");
  const n = Math.max(af.length, bf.length);
  const v = BigInt(ai + af.padEnd(n, "0")) + BigInt(bi + bf.padEnd(n, "0"));
  const s = v.toString().padStart(n + 1, "0");
  return n ? `${s.slice(0, -n)}.${s.slice(-n)}` : s;
};

/** Totals in token units, per class and asset. Quarantined rows are counted, never summed. */
export function flowSummary(rows) {
  const sums = {};
  const count = {};
  for (const r of rows) {
    count[r.kind] = (count[r.kind] || 0) + 1;
    if (r.kind === "quarantine" || r.kind === "swap" || r.amount == null) continue;
    const k = `${r.kind}|${r.symbol}`;
    sums[k] = sums[k] ? add(sums[k], r.amount) : r.amount;
  }
  return { sums, count };
}

/** Compare the same filtered scope across both revisions, matched by class and receipts. */
export function compareRevisions(sample, currentId, supersededId, filters = {}) {
  const cur = revisionOf(sample, currentId), old = sample.revisions.find((r) => r.revision_id === supersededId);
  const keyed = (rev) => new Map(flowRows(sample, { ...filters, revision: rev.revision_id }).rows.map((r) => [`${r.kind}|${r.cites.join(",")}`, r]));
  const a = keyed(cur), b = keyed(old);
  const describe = (r) => ({ kind: r.kind, class_label: KIND_LABEL[r.kind], amount: r.amount, symbol: r.symbol, cites: r.cites, at: r.at });
  const comparable = [...a].filter(([key]) => b.has(key));
  const changed = comparable.filter(([key, r]) => JSON.stringify(r) !== JSON.stringify(b.get(key)))
    .map(([key, r]) => ({ current: describe(r), superseded: describe(b.get(key)) }));
  return {
    current: { revision_id: cur.revision_id, manifest_hash: cur.manifest_hash },
    superseded: { revision_id: old.revision_id, manifest_hash: old.manifest_hash },
    added: [...a].filter(([k]) => !b.has(k)).map(([, r]) => describe(r)),
    removed: [...b].filter(([k]) => !a.has(k)).map(([, r]) => describe(r)),
    changed,
    unchanged: comparable.length - changed.length,
    note: "Both manifests are kept. The superseded revision is read-only and is never merged into the current one.",
  };
}

/** A report attachment for the rows in view, with units, fees and what was left out. */
export function flowAttachment(sample, view, { book_id }) {
  const rows = [];
  for (const r of view.rows) {
    if (r.swap) {
      rows.push({ label: `${r.at} Swap: gave (${r.swap.gave.symbol})`, value: r.swap.gave.amount, state: "swap", at: `${r.at}T00:00:00Z`, evidence_id: r.cites[0] });
      rows.push({ label: `${r.at} Swap: received (${r.swap.received.symbol})`, value: r.swap.received.amount, state: "swap", at: `${r.at}T00:00:00Z`, evidence_id: r.cites[r.cites.length - 1] });
      rows.push({ label: `${r.at} Pool-leg inputs (${r.swap.hops} hops, mixed tokens)`, value: r.swap.pool_leg_inputs_total, state: "venue activity, not member volume", at: `${r.at}T00:00:00Z`, reason: r.swap.venue_note });
      continue;
    }
    rows.push({
      label: `${r.at} ${r.own_label}${r.symbol ? ` (${r.symbol})` : ""}`, value: r.kind === "quarantine" ? null : r.amount,
      state: r.kind === "quarantine" ? "left out" : r.own_kind, at: r.at ? `${r.at}T00:00:00Z` : null, evidence_id: r.cites[0],
      reason: [...r.notes, r.boundary].filter(Boolean).join(" ") || null,
    });
  }
  const as_of = `${sample.source_range.to}T00:00:00Z`;
  const missing = sample.source_range.missing.map((m) => `${m.chain} ${m.from} to ${m.to}: ${m.reason}`);
  const { from, to, asset, protocol } = view.filters;
  const filteredOut = view.revision.rows.length - view.rows.length;
  const wallet = view.wallet ? view.wallet.label : "all wallets combined";
  const assetLabel = asset === "all" ? "all assets" : sym(sample, asset);
  const protocolLabel = protocol === "all" ? "all protocols" : sample.protocols?.[protocol] || "unattributed";
  return {
    id: `att_flow_trace_${sha256Hex(JSON.stringify([book_id, view.revision.manifest_hash, view.filters, rows])).slice(0, 16)}`,
    kind: "flow_trace", book_id, as_of, title: "Wallet flows traced to receipts",
    source_route: "/dashboard/flows/", rows: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]))),
    notes: [
      `Amounts are token units. Book currency ${sample.book.currency}; no prices were applied in this view.`,
      `Revision ${view.revision.revision_id}, manifest ${view.revision.manifest_hash}. Book membership version ${sample.book.membership_version}.`,
      `View: ${sample.book.label}, ${wallet}, ${assetLabel}, ${protocolLabel}. Filter window ${from || sample.source_range.from} to ${to || sample.source_range.to}. ${filteredOut} row(s) outside these filters.`,
      `Source range ${sample.source_range.from} to ${sample.source_range.to}${sample.source_range.complete ? "" : `, incomplete: ${missing.join("; ")}`}.`,
      "Quarantined receipts are listed and left out of every total.",
    ],
  };
}
