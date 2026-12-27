// worker/lib/pro/portfolio-report.js
// ----------------------------------------------------------------------------
// From one sealed portfolio view to one report revision input (#871, joining
// #844 membership, #847 cutoff, #849 flows, #850 loans and #815 look-through
// to the #775 revision).
//
// The rule this module exists for: a report is computed on ONE membership
// revision and ONE observation cutoff. Every input set (holdings, loans,
// flows) names the sealed view it was read from; anything computed on
// another basis is refused before a revision is built, never blended.
//
//   reportInputFromPortfolio(args) → { ok: true, input, accounts, duplicates }
//                                  | { ok: false, error, detail }
//
// Pure: no storage, no network, no AI, no charge. Ids in the output are
// opaque: no wallet address, transaction hash or tenant id is copied into a
// row id, label or source field.
// ----------------------------------------------------------------------------

import { hashOf, opaqueRef } from "../pi-hash.js";
import { uniqueClaims } from "../loan-health.js";
import { lookThroughClaims } from "../../../assets/js/pro/exposure.js";
import { snapshotAt } from "../portfolio-membership.js";
import { scopedLabel } from "../../../assets/js/pro/revision.js";

export const BRIDGE_VERSION = "portfolio-report/1";

const iso = (ms) => new Date(ms).toISOString();
const ref = (prefix, v) => opaqueRef(prefix, v);
const refuse = (error, detail = null) => ({ ok: false, error, detail });
// Amounts held, posted or owed: never negative. A negative one is an input error, so it has no value here.
const norm = (x) => (typeof x === "string" && /^\d+(\.\d+)?$/.test(x) ? x : null);

/**
 * args = {
 *   book: { book_id, tenant_id, version, events? },  current membership book (#844); with events, the snapshot is recomputed
 *   snapshot,                                       snapshotAt(book, cutoff) (#844)
 *   view,                                           sealView(...) (#847)
 *   aliases?: { [account_id]: "Main wallet" },      owner's labels
 *   holdings?: [{ claim_id, account_id, asset, quantity?, value: "dec"|null, reason?, observed_at, basis: { view_hash } }],
 *   wrapped?: { basis, holdings: [{ id, account_id, wrapper|asset, units, observed_at }], wrappers, assets },
 *   loans?: { basis, positions: [loan-health positions + { observed_at }] },
 *   flows?: { basis, result: reconcile(...) },
 *   loans_not_read?: true,                          no loan source was read: each wallet that was read gets one missing loan row
 *   left_out_accounts?: [account ids the owner keeps out of the totals; named as excluded, never valued],
 *   excluded_assets?: [asset ids the owner excluded from this report],
 *   currency?, audience?, scenarios?, notes?, model?, methods?, policy_versions?
 * }
 */
export function reportInputFromPortfolio(args) {
  const { book, snapshot, view } = args || {};
  if (!book || !snapshot || !view) return refuse("missing_basis");
  if (view.ok === false) return refuse(view.code || "view_refused");
  if (view.status === "rejected") return refuse("mixed_branch_inputs", view.branch_problems);
  if (view.book_id !== snapshot.book_id || book.book_id !== view.book_id) return refuse("book_mismatch");
  if (view.snapshot_hash !== snapshot.snapshot_hash) return refuse("snapshot_mismatch");
  // A membership change after sealing needs a new view: the old one no longer describes the book.
  if (view.membership_version !== book.version) return refuse("membership_changed", { view: view.membership_version, book: book.version });
  // The snapshot must be the book's own membership at that version (#1018): a
  // snapshot taken before a member joined cannot stand in for the current book.
  if (snapshot.membership_version !== book.version) return refuse("snapshot_stale", { snapshot: snapshot.membership_version ?? null, book: book.version });
  if (Array.isArray(book.events)) {
    const expected = snapshotAt(book, snapshot.effective_at, snapshot.known_at ?? Infinity);
    if (expected.snapshot_hash !== snapshot.snapshot_hash) return refuse("snapshot_not_of_book");
  }

  const vh = view.view_hash;
  const sets = [
    ["holdings", (args.holdings || []).map((h) => h.basis?.view_hash)],
    ["wrapped", args.wrapped ? [args.wrapped.basis?.view_hash] : []],
    ["loans", args.loans ? [args.loans.basis?.view_hash] : []],
    ["flows", args.flows ? [args.flows.basis?.view_hash] : []],
  ];
  const off = sets.filter(([, hs]) => hs.some((h) => h !== vh)).map(([k]) => k);
  if (off.length) return refuse("basis_mismatch", off);

  const members = new Set(snapshot.members.map((m) => m.account_id));
  const accountsUsed = [
    ...(args.holdings || []).map((h) => h.account_id),
    ...(args.wrapped?.holdings || []).map((h) => h.account_id),
    ...(args.loans?.positions || []).map((p) => p.account_id),
  ];
  const strangers = [...new Set(accountsUsed.filter((a) => !members.has(a)))];
  if (strangers.length) return refuse("not_in_membership", strangers.map((a) => ref("acct", a)));
  const late = [
    ...(args.holdings || []), ...(args.wrapped?.holdings || []), ...(args.loans?.positions || []),
  ].filter((r) => !Number.isFinite(r.observed_at) || r.observed_at > view.cutoff);
  if (late.length) return refuse("after_cutoff", late.length);

  // Accounts: opaque ref plus the owner's alias, in a stable order.
  // The numbering of the snapshot's own accounts does not depend on who is left out.
  const outside = [...new Set(args.left_out_accounts || [])].filter((a) => !members.has(a)).sort();
  const sorted = [...[...members].sort(), ...outside];
  const aliases = args.aliases || {};
  const acct = new Map(sorted.map((a, i) => [a, { ref: ref("acct", a), label: scopedLabel(aliases[a], `Account ${i + 1}`) }]));

  // Evidence: one record per sealed partition that was read.
  const evidence = [];
  const evidenceFor = new Map();
  for (const p of view.partitions) {
    if (p.state === "unread") continue;
    const id = "ev_" + p.kind + "_" + hashOf({ k: p.kind, key: p.key }).slice(7, 19);
    evidence.push({ id, digest: p.input_hash || hashOf({ kind: p.kind, key: p.key, rows: p.rows, observed_at: p.observed_at }), status: "current", observed_at: iso(p.observed_at) });
    evidenceFor.set(p.kind + "|" + p.key, id);
  }
  const walletEv = (a) => evidenceFor.get("wallet|" + a);
  const marketEv = (m) => evidenceFor.get("market|" + m);
  const excluded = new Set(args.excluded_assets || []);
  const positions = [];
  const seenClaims = new Set();
  const duplicates = [];
  const claim = (id) => { if (seenClaims.has(id)) { duplicates.push(ref("claim", id)); return false; } seenClaims.add(id); return true; };

  // Loans first: a claim posted as collateral is counted there, not again as a holding.
  // The same rows the loan calculation counts (loan-health.js): rows that share a claim but disagree are all
  // shown without a value, so their loan is withheld. The first one is never taken as the right one.
  const loans = uniqueClaims(args.loans?.positions || []);
  for (const id of loans.duplicate_claims) duplicates.push(ref("claim", id));
  const conflicts = new Set(loans.conflicting_claims);
  for (const [i, p] of loans.positions.entries()) {
    const again = p.claim_id == null || seenClaims.has(p.claim_id);
    if (p.claim_id != null) seenClaims.add(p.claim_id);
    const a = acct.get(p.account_id);
    // A protocol on two chains is two markets: collateral on one cannot cover debt on the other.
    const market = `${p.protocol}:${p.scope === "market" ? p.market : "account"}${p.chain ? `@${p.chain}` : ""}`;
    const value = norm(p.value_usd);
    const ev = [walletEv(p.account_id), marketEv(p.protocol)].filter(Boolean);
    positions.push({
      id: ref("p", "loan|" + p.claim_id + (again ? "|" + i : "")), kind: p.side === "debt" ? "debt" : "collateral", section: "lending",
      chain: p.chain || null, asset: p.asset_id, market_id: market, account_id: a.ref, account_label: a.label,
      value: value, liquidation_threshold: p.side === "debt" ? undefined : p.threshold,
      status: value == null ? "missing" : "assessed", reason: value != null ? undefined : conflicts.has(p.claim_id) ? "conflicting_claim" : "no_price",
      evidence_ids: ev, observed_at: iso(p.observed_at),
      extension: { market, collateral: p.side === "debt" ? "" : p.asset_id, debt: p.side === "debt" ? p.asset_id : "", liquidation_threshold: p.threshold ?? "" },
    });
  }
  // Direct holdings. Two different answers about one claim leave it without a value.
  const said = new Map();
  const answer = (h) => JSON.stringify([h.account_id, h.asset, h.chain || null, norm(h.quantity), norm(h.value)]);
  for (const h of args.holdings || []) said.set(h.claim_id, (said.get(h.claim_id) || new Set()).add(answer(h)));
  for (const h of args.holdings || []) {
    if (!claim(h.claim_id)) continue;
    const a = acct.get(h.account_id);
    const value = norm(h.value);
    const base = { id: ref("p", "hold|" + h.claim_id), kind: "holding", section: null, chain: h.chain || null, asset: h.asset,
      quantity: norm(h.quantity), account_id: a.ref, account_label: a.label, evidence_ids: [walletEv(h.account_id)].filter(Boolean), observed_at: iso(h.observed_at) };
    if (excluded.has(h.asset)) positions.push({ ...base, status: "excluded", reason: "excluded_by_owner" });
    else if (said.get(h.claim_id).size > 1) positions.push({ ...base, quantity: null, status: "missing", reason: "conflicting_claim" });
    else if (value == null) positions.push({ ...base, status: "missing", reason: h.reason || "no_price" });
    else positions.push({ ...base, status: "assessed", value });
  }
  // Without a loan source the report must not read as "no debt".
  if (args.loans_not_read && !args.loans) {
    for (const p of view.partitions.filter((x) => x.kind === "wallet" && x.state !== "unread" && members.has(x.key))) {
      const a = acct.get(p.key);
      positions.push({ id: ref("p", "loans|" + p.key), kind: "debt", section: "lending", chain: null, asset: null, market_id: "all lending markets",
        account_id: a.ref, account_label: a.label, status: "missing", reason: "loans_not_read", evidence_ids: [], observed_at: iso(view.cutoff) });
    }
  }
  // Wrapped holdings (#815): traced to leaf claims, each leaf once. A claim already counted as a loan or a
  // direct holding is not traced again.
  let lookthrough = null;
  if (args.wrapped) {
    const w = { ...args.wrapped, holdings: args.wrapped.holdings.filter((h) => claim(h.claim_id ?? h.id)) };
    const times = new Map(); // a wrapper can lead to one asset by two legs
    const nth = (key) => { const n = (times.get(key) || 0) + 1; times.set(key, n); return n === 1 ? key : `${key}|${n}`; };
    const owner = new Map(w.holdings.map((h) => [h.id, h]));
    lookthrough = lookThroughClaims(w.holdings.map((h) => ({ id: h.id, wrapper: h.wrapper, asset: h.asset, units: h.units })), w.wrappers || {}, w.assets || {});
    for (const r of lookthrough.rows) {
      const h = owner.get(r.holding);
      const a = acct.get(h.account_id);
      const id = ref("p", nth("leaf|" + r.path.join(">") + "|" + r.holding + "|" + r.kind));
      const base = { id, kind: r.kind === "principal" ? "holding" : r.kind, section: null, chain: null, asset: r.asset, quantity: r.units,
        account_id: a.ref, account_label: a.label, evidence_ids: [walletEv(h.account_id)].filter(Boolean), observed_at: iso(h.observed_at),
        extension: { via: r.path.slice(0, -1).join(" → ") || null } };
      positions.push(excluded.has(r.asset) ? { ...base, status: "excluded", reason: "excluded_by_owner" } : { ...base, status: "assessed", value: r.value });
    }
    for (const u of lookthrough.unresolved) {
      const h = owner.get(u.holding);
      const a = acct.get(h.account_id);
      positions.push({ id: ref("p", nth("unres|" + u.path.join(">") + "|" + u.holding)), kind: "holding", section: null, chain: null, asset: u.path[u.path.length - 1],
        account_id: a.ref, account_label: a.label, status: "missing", reason: `unresolved_${u.reason}`, evidence_ids: [walletEv(h.account_id)].filter(Boolean), observed_at: iso(h.observed_at),
        extension: { via: u.path.slice(0, -1).join(" → ") } });
    }
  }
  // A wallet partition that was not read is a visible gap, never an empty wallet.
  for (const p of view.partitions.filter((x) => x.kind === "wallet" && x.state === "unread")) {
    const a = acct.get(p.key);
    positions.push({ id: ref("p", "unread|" + p.key), kind: "holding", section: null, chain: p.chain, asset: null,
      account_id: a ? a.ref : ref("acct", p.key), account_label: a ? a.label : null, status: "missing", reason: `unread_${p.reason}`,
      evidence_ids: [], observed_at: iso(view.cutoff) });
  }

  const sources = {
    membership_version: view.membership_version,
    snapshot_hash: view.snapshot_hash,
    view_hash: view.view_hash,
    job_id: view.job_id,
    cutoff: iso(view.cutoff),
    policy_revision: view.policy_revision,
    view_status: view.status,
    missing_partitions: view.missing.map((m) => ({ kind: m.kind, ref: m.kind === "wallet" ? (acct.get(m.key)?.ref || ref("acct", m.key)) : ref(m.kind, m.key), reason: m.reason })),
  };

  const walletReads = new Map(view.partitions.filter((p) => p.kind === "wallet").map((p) => [p.key, p]));
  const anyPositions = new Set(positions.map((p) => p.account_id));
  const nonExcluded = new Set(positions.filter((p) => p.status !== "excluded").map((p) => p.account_id));
  const assessed = new Set(positions.filter((p) => p.status === "assessed").map((p) => p.account_id));
  const scope = sorted.map((id) => {
    const read = walletReads.get(id);
    const account = acct.get(id);
    if (!members.has(id)) return { ...account, state: "excluded" };
    const explicitlyExcluded = anyPositions.has(account.ref) && !nonExcluded.has(account.ref);
    const unsupported = read?.reason === "unsupported_chain" && !assessed.has(account.ref);
    return { ...account, state: (explicitlyExcluded || unsupported) ? "excluded" : !read || read.state === "unread" ? "unread" : "included" };
  });

  let flows;
  if (args.flows) {
    const r = args.flows.result;
    const members = new Set(scope.filter((a) => a.state !== "excluded").map((a) => a.ref));
    if (r.economic.some((tx) => tx.accounts && [tx.accounts.gave, tx.accounts.received].some((a) => a !== null && !members.has(a)))) return refuse("flow_account_outside_scope");
    flows = {
      manifest_hash: r.manifest_hash, branch: r.branch ? ref("branch", r.branch) : null,
      economic: r.economic.map((e) => ({ id: ref("tx", e.route_id), kind: e.kind, gave: { asset: e.gave.asset_id, amount: e.gave.amount },
        received: { asset: e.received.asset_id, amount: e.received.amount }, hops: e.hops, pool_leg_inputs_total: e.pool_leg_inputs_total,
        ...(e.accounts ? { accounts: { gave: e.accounts.gave, received: e.accounts.received } } : {}),
        // Same opaque form as the movement refs below, so each link resolves against the manifest (#852).
        evidence: (e.evidence || []).map((x) => ref("mv", x)) })),
      costs: (r.costs || []).map((c) => ({ ref: ref("mv", c.ref), kind: c.kind, asset: c.asset_id, amount: c.amount })),
      internal: r.internal, contributions: r.contributions, withdrawals: r.withdrawals, duplicates: r.duplicates,
      unresolved: r.unresolved.map((u) => ({ ref: ref("mv", u.ref), reason: u.reason })),
      quarantine: r.quarantine.map((q) => ({ ref: ref("mv", q.ref), reason: q.reason })),
    };
  }

  const input = {
    book_id: ref("bk", view.book_id),
    audience: args.audience || "owner",
    currency: args.currency || "USD",
    cutoff: iso(view.cutoff),
    observed_at: iso(view.cutoff),
    mode: "current",
    fx: args.fx || {},
    evidence,
    positions,
    model: args.model || { id: "portfolio-risk", version: "1.0.0" },
    methods: args.methods || [{ id: "loan-health-scope", version: "1.0.0" }, { id: "lookthrough-once", version: "1.0.0" }],
    policy_versions: { ...(args.policy_versions || {}), view_policy: view.policy_revision, bridge: BRIDGE_VERSION },
    scenarios: args.scenarios || [],
    notes: args.notes || [],
    sources,
    wallet_scope: scope,
    ...(flows ? { flows } : {}),
  };
  return { ok: true, input, accounts: [...acct.values()], duplicates, lookthrough };
}
