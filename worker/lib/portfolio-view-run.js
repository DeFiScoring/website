/**
 * worker/lib/portfolio-view-run.js — from one sealed portfolio snapshot (#847)
 * to one stored look-through run (#230), which the exposure, scenario and
 * saved-view reads use.
 *
 *   viewRows(view, recorded, opts)   the rows lookThrough() reads; pure
 *   recordViewRun(db, jobId, opts)   store the run of a sealed snapshot
 *   sealAndRecord(db, jobId, reads, opts)   seal, then store its run
 *
 * Internal: no route calls these. The run names the snapshot's hash as its
 * price snapshot, so a run leads back to the exact membership, wallet reads and
 * prices it came from. A version has one run, the first one stored: repeating
 * the call returns it, whatever has changed in the portfolio or the registry
 * since. A caller that stopped between the two steps repeats the call. A
 * version that was corrected before its run was stored gets none, so withdrawn
 * figures never become the newest ones.
 *
 * Rules. Nothing is left out without a mark, and unknown is never zero:
 *   - A wallet that was not read is one unavailable row. A wallet that was read
 *     and is empty has no row: that zero is known.
 *   - A price counts when the snapshot holds exactly one USD row for the asset,
 *     read by the cutoff. Older than the limit, it is marked stale. Without
 *     confirmed token facts the quantity's scale is not confirmed, so the
 *     holding is unpriced.
 *   - Two different rows for one asset in one wallet cannot be told apart from
 *     a repeat, so that holding is unavailable. The same row twice counts once.
 *   - A row with debt or lending fields is unavailable: loans are read by
 *     loan-health.js, and net value must not be guessed here.
 *   - Holdings recorded from a file or an address source: left out when the
 *     snapshot read that wallet itself; unavailable when recorded after the
 *     cutoff, or when no holder is stated and a wallet holds the same asset on
 *     that chain, since it may be the same holding.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import * as D from "./decimal.js";
import { CHAINS } from "./chains.js";
import { canonicalJson } from "./scenarios.js";
import { D1MembershipStore } from "./membership-store-d1.js";
import { D1PortfolioStore } from "./portfolio-store-d1.js";
import { D1PortfolioViewStore } from "./portfolio-view-store-d1.js";
import { DEFAULT_MAX_PRICE_AGE_MS } from "./portfolio-analysis.js";

const CHAIN_NAME = new Map(CHAINS.map((c) => [`eip155:${c.chainId}`, c.id]));
const EVM = /^0x[0-9a-fA-F]{40}$/;
const id26 = (...parts) => "vps_" + Array.from(sha256(new TextEncoder().encode(parts.join("\u0000"))), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 26);
const amount = (q) => typeof q === "string" && D.isDecimal(q) && D.cmp(q, "0") >= 0;
const chainName = (c) => CHAIN_NAME.get(c) ?? c;
const LOAN_FIELDS = ["lending", "debt", "side", "health_factor"];

/**
 * view: a sealed view as stored. recorded: portfolio_positions rows
 * ({ position_id, source_id, holder_ref, chain, asset_id, quantity, read,
 * created_at }). Returns { rows, covered }: covered lists recorded positions
 * left out because the snapshot read their wallet.
 */
export function viewRows(view, recorded = [], { max_price_age_ms = DEFAULT_MAX_PRICE_AGE_MS } = {}) {
  const at = view.cutoff, source_id = view.job_id;
  const part = new Map(view.partitions.map((p) => [`${p.kind}|${p.key}`, p]));

  const priceOf = (asset) => {
    const m = part.get(`market|${asset}`), t = part.get(`token|${asset}`);
    if (m?.state !== "ok" || m.rows.length !== 1 || t?.state !== "ok") return null;
    const { price, currency = "USD" } = m.rows[0];
    return currency === "USD" && amount(price) ? { price, observed_at: m.observed_at } : null;
  };
  const valued = (row) => {
    const p = row.read === "ok" && row.asset_id ? priceOf(row.asset_id) : null;
    if (!p) return { ...row, value: null };
    return { ...row, value: D.mul(row.quantity, p.price), price_as_of: new Date(p.observed_at).toISOString(),
      ...(at - p.observed_at > max_price_age_ms ? { stale: true } : {}) };
  };

  const rows = [], read = new Set(), held = new Set();
  for (const w of view.partitions.filter((p) => p.kind === "wallet")) {
    const chain = chainName(w.chain), holder_ref = w.key.split(":")[2], base = { source_id, holder_ref, chain };
    const failed = (key, asset_id = null) => rows.push({ ...base, position_id: id26(w.key, key), asset_id, quantity: null, value: null, read: "failed" });
    if (w.state === "unread") { failed("unread"); continue; }
    read.add(`${holder_ref}|${chain}`);
    const byAsset = new Map();
    // A row without an asset keeps its place: two unknown tokens are two holdings.
    w.rows.forEach((r, i) => { const k = r.asset_id || `row:${i}`; byAsset.set(k, [...(byAsset.get(k) || []), r]); });
    for (const [key, all] of byAsset) {
      const r = all[0], asset_id = r.asset_id || null;
      if (asset_id) held.add(`${asset_id}|${chain}`);
      if (new Set(all.map(canonicalJson)).size > 1 || !amount(r.quantity) || LOAN_FIELDS.some((f) => r[f] != null)) failed(key, asset_id);
      else rows.push(valued({ ...base, position_id: id26(w.key, key), asset_id, quantity: r.quantity, read: "ok" }));
    }
  }

  const covered = [];
  for (const p of recorded) {
    const holder = typeof p.holder_ref === "string" && EVM.test(p.holder_ref) ? p.holder_ref.toLowerCase() : null;
    const chain = p.chain ?? null;
    if (holder && read.has(`${holder}|${chain}`)) { covered.push(p.position_id); continue; }
    const same = !holder && p.asset_id && [...held].some((k) => k === `${p.asset_id}|${chain}` || (chain === null && k.startsWith(`${p.asset_id}|`)));
    const usable = p.read !== "failed" && amount(p.quantity) && p.created_at <= at && !same;
    const row = { position_id: p.position_id, source_id: p.source_id, holder_ref: holder ?? p.holder_ref ?? null, chain, asset_id: p.asset_id ?? null };
    rows.push(usable ? valued({ ...row, quantity: p.quantity, read: "ok" }) : { ...row, quantity: null, value: null, read: "failed" });
  }
  return { rows, covered };
}

const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });

/**
 * graph: async (cutoff_ms) → { registry_version, graph } | null. Without the
 * relationships a wrapped token would read as its own underlying, so no graph
 * means no run (saveLookthroughRun refuses it). view_hash names an earlier version; the newest is used without
 * it. Returns { ok, run_id, lookthrough_id, already_stored, view_hash,
 * view_status, covered }; covered is null when the run was already stored.
 */
export async function recordViewRun(db, jobId, { graph, view_hash = null, clock = Date.now, max_price_age_ms } = {}) {
  const row = await db.prepare(`SELECT j.user_id, j.portfolio_id, v.view_json FROM portfolio_view_jobs j JOIN portfolio_views v ON v.job_id = j.job_id
    WHERE j.job_id = ? AND (? IS NULL OR v.view_hash = ?) ORDER BY v.seq DESC LIMIT 1`).bind(jobId, view_hash, view_hash).first();
  if (!row) return fail("not_found", 404);
  const view = JSON.parse(row.view_json);
  if (view.status === "rejected") return fail("view_rejected", 409, { branch_problems: view.branch_problems });
  const stored = async () => {
    const r = await db.prepare("SELECT id, lookthrough_id FROM portfolio_lookthrough_runs WHERE portfolio_id = ? AND price_snapshot_id = ? ORDER BY created_at, rowid LIMIT 1").bind(row.portfolio_id, view.view_hash).first();
    return r && { ok: true, run_id: r.id, lookthrough_id: r.lookthrough_id, already_stored: true, view_hash: view.view_hash, view_status: view.status, covered: null };
  };
  const had = await stored();
  if (had) return had;
  const g = typeof graph === "function" ? await graph(view.cutoff) : null;
  const { results: recorded } = await db.prepare(
    `SELECT position_id, source_id, holder_ref, chain, asset_id, quantity, read, created_at FROM portfolio_positions WHERE portfolio_id = ? ORDER BY position_id`)
    .bind(row.portfolio_id).all();
  const { rows, covered } = viewRows(view, recorded, { max_price_age_ms });
  const saved = await new D1PortfolioStore(db, { clock }).saveLookthroughRun(row.user_id, row.portfolio_id,
    { rows, graph: g, price_snapshot_id: view.view_hash, currency: "USD", as_of: new Date(view.cutoff).toISOString(), only_newest_view: true });
  if (saved.error === "not_newest_view") return (await stored()) ?? fail("view_superseded", 409);
  if (!saved.ok) return saved;
  return { ok: true, run_id: saved.run_id, lookthrough_id: saved.lookthrough_id, already_stored: saved.already_stored, view_hash: view.view_hash, view_status: view.status, covered };
}

/** Seal what a collector read, then store the run of that version. */
export async function sealAndRecord(db, jobId, reads, { correction = false, clock = Date.now, ...opts } = {}) {
  const sealed = await new D1PortfolioViewStore(db, new D1MembershipStore(db, { clock }), { clock }).sealJob(jobId, reads, { correction });
  if (!sealed.ok) return sealed;
  return { ...(await recordViewRun(db, jobId, { ...opts, clock, view_hash: sealed.view_hash })), sealed };
}

/**
 * The snapshot a run was made from, or null when it was made another way.
 * changed: the portfolio has moved on, by a wallet change, a corrected
 * snapshot, or a recorded holding added, replaced or removed.
 */
export async function runObservations(db, portfolioId, { run, input_positions, price_snapshot_id }) {
  if (!/^sha256:/.test(price_snapshot_id ?? "")) return null;
  const j = await db.prepare(`SELECT j.job_id, j.cutoff, j.membership_version, v.seq, v.status,
      (SELECT COUNT(*) FROM portfolio_views x WHERE x.job_id = j.job_id) AS versions,
      (SELECT COUNT(*) FROM portfolio_membership_events e WHERE e.portfolio_id = j.portfolio_id) AS members_now
    FROM portfolio_views v JOIN portfolio_view_jobs j ON j.job_id = v.job_id WHERE v.view_hash = ? AND j.portfolio_id = ?`)
    .bind(price_snapshot_id, portfolioId).first();
  if (!j) return null;
  const { results } = await db.prepare("SELECT position_id, created_at FROM portfolio_positions WHERE portfolio_id = ?").bind(portfolioId).all();
  const now = new Set(results.map((r) => r.position_id));
  const changed = j.members_now !== j.membership_version || j.seq !== j.versions || results.some((r) => r.created_at > j.cutoff)
    || input_positions.some((p) => p.source_id !== j.job_id && !now.has(p.position_id));
  return { snapshot: { job_id: j.job_id, view_hash: price_snapshot_id, status: j.status, membership_version: j.membership_version, superseded: j.seq !== j.versions, as_of: run.as_of }, changed };
}
