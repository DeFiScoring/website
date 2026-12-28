// worker/lib/pro/snapshot-report.js
// ----------------------------------------------------------------------------
// A stored portfolio snapshot (#847) as the starting figures of a personal Pro
// report over several wallets (#871).
//
//   snapshotReport(ctx, { exclude }) → { ok: true, handoff, assets, left_out }
//                                    | { ok: false, error, http, … }
//
// `handoff` is the report-handoff/1 record the Reports page already reads
// (assets/js/pro/handoff.js). The report itself is built, saved and exported on
// the person's device. This module stores nothing and charges nothing.
//
// Only what the snapshot holds is used. Nothing is priced, read or guessed here:
//   - a wallet that was not read, or a holding without a usable price, is a
//     missing row with its reason;
//   - a snapshot does not hold loans, so every wallet that was read has one
//     missing loan row, and no report can say there is no debt;
//   - holdings recorded from a file are counted in `left_out`, not reported;
//   - a wallet the owner left out of the totals is named as excluded.
// No wallet address, account id or portfolio id is in the answer.
// ----------------------------------------------------------------------------

import { heldMembers } from "../membership-store-d1.js";
import { prefetchAssetResolver } from "../asset-registry-resolver.js";
import { CHAINS } from "../chains.js";
import { viewRows } from "../portfolio-view-run.js";
import { reportInputFromPortfolio } from "./portfolio-report.js";

export const MAX_EXCLUDED = 50;
const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const CHAIN = new Map(CHAINS.map((c) => [`eip155:${c.chainId}`, c.id]));
const REFUSED = { membership_changed: 409, snapshot_stale: 409, mixed_branch_inputs: 409 };

/** The owner's own labels, by address. */
async function aliasesOf(db, user, accounts) {
  const [linked, watched] = await Promise.all([
    db.prepare("SELECT wallet_address AS wallet, label FROM wallet_connections WHERE user_id = ? AND label IS NOT NULL").bind(user).all(),
    db.prepare("SELECT wallet, label FROM watched_wallets WHERE user_id = ? AND label IS NOT NULL").bind(user).all(),
  ]);
  const by = new Map([...watched.results, ...linked.results].map((r) => [String(r.wallet).toLowerCase(), r.label]));
  return Object.fromEntries(accounts.map((a) => [a, by.get(a.split(":")[2])]).filter(([, l]) => l));
}

/** Names for asset ids, as the registry records them. Two assets with one name keep their ids. */
async function assetNames(db, ids) {
  const r = await prefetchAssetResolver(db, { ids });
  if (!r.available) return new Map();
  const names = ids.map((id) => [id, r.byId(id)?.symbol || r.byId(id)?.name]).filter(([, n]) => n);
  const uses = new Map();
  for (const [, n] of names) uses.set(n, (uses.get(n) || 0) + 1);
  return new Map(names.map(([id, n]) => [id, uses.get(n) > 1 ? `${n} (${id})` : n]));
}

/** ctx: { db, user, id, job_id, views, membership }. exclude: asset ids the owner leaves out of this report. */
export async function snapshotReport({ db, user, id, job_id, views, membership }, { exclude = [] } = {}) {
  // Checks the owner, the portfolio and the job together.
  const loaded = await views.loadView(user, id, job_id);
  if (!loaded.ok) return loaded;
  if (loaded.job.state === "pending") return fail("snapshot_pending", 409);
  if (loaded.view.status === "rejected") return fail("mixed_branch_inputs", 409);
  const book = await membership.loadBook(user, id);
  if (!book.ok) return book;
  const row = await db.prepare(`SELECT j.snapshot_json, v.view_json FROM portfolio_view_jobs j JOIN portfolio_views v ON v.job_id = j.job_id
    WHERE j.job_id = ? AND j.user_id = ? AND v.view_hash = ?`).bind(job_id, user, loaded.view.view_hash).first();
  const snapshot = JSON.parse(row.snapshot_json), view = JSON.parse(row.view_json);

  // The same rows as the stored look-through run (#230). It marks an old price as stale; here that holding has no value.
  const readAt = new Map(view.partitions.filter((p) => p.kind === "wallet" && p.state !== "unread").map((p) => [p.key, p.observed_at]));
  const accountOf = new Map(view.partitions.filter((p) => p.kind === "wallet").flatMap((p) => viewRows({ ...view, partitions: [p] }).rows.map((r) => [r.position_id, p.key])));
  const rows = viewRows(view).rows.filter((r) => readAt.has(accountOf.get(r.position_id)));
  const ids = [...new Set(rows.map((r) => r.asset_id).filter(Boolean))].sort();
  const unknown = exclude.filter((a) => !ids.includes(a));
  if (unknown.length) return fail("invalid_request", 400, { field: "exclude", reason: "not held in this snapshot" });
  const names = await assetNames(db, ids);
  const nameOf = (a) => (a ? names.get(a) ?? a : null);

  const leftOut = heldMembers(book.book).filter((m) => m.flags.include === false).map((m) => m.account_id);
  const basis = { view_hash: view.view_hash };
  const made = reportInputFromPortfolio({
    book: book.book, snapshot, view, aliases: await aliasesOf(db, user, [...snapshot.members.map((m) => m.account_id), ...leftOut]),
    holdings: rows.map((r) => {
      const account_id = accountOf.get(r.position_id);
      // An old price is not a current value. The gap says which of the two it is.
      const reason = r.read !== "ok" ? "holding_not_readable" : r.stale ? "price_too_old" : "no_price";
      return { claim_id: r.position_id, account_id, asset: nameOf(r.asset_id), quantity: r.quantity, value: r.stale ? null : r.value, reason, chain: r.chain, observed_at: readAt.get(account_id), basis };
    }),
    excluded_assets: exclude.map(nameOf), loans_not_read: true, left_out_accounts: leftOut,
  });
  if (!made.ok) return fail(made.error, REFUSED[made.error] ?? 409);

  const input = made.input, label = new Map(input.wallet_scope.map((a) => [a.ref, a.label]));
  // One name per network, on a holding and on a wallet that was not read.
  for (const p of input.positions) p.chain = CHAIN.get(p.chain) ?? p.chain;
  const recorded = await db.prepare("SELECT COUNT(*) AS n FROM portfolio_positions WHERE portfolio_id = ?").bind(id).first();
  return {
    ok: true, view_status: view.status,
    handoff: { schema: "report-handoff/1", input, view: {
      source: "portfolios", route: "/dashboard/portfolios/", book_id: input.book_id, cutoff: input.cutoff,
      selected: input.positions.filter((p) => p.status !== "excluded").map((p) => ({ id: p.id, kind: "position", label: `${p.kind === "debt" ? "Loans" : p.asset ?? "Not read"} · ${label.get(p.account_id)}` })),
      excluded: input.positions.filter((p) => p.status === "excluded").map((p) => ({ id: p.id, kind: "position", label: `${p.asset} · ${label.get(p.account_id)}`, reason: p.reason })),
    } },
    assets: ids.map((a) => ({ asset_id: a, name: nameOf(a), excluded: exclude.includes(a) })),
    left_out: { recorded_holdings: recorded.n, wallets: leftOut.length },
  };
}
