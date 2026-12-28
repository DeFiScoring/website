/**
 * worker/lib/portfolio-store-d1.js — D1 persistence for portfolios built from
 * read-only sources (#229), and a D1 reader for analyzePortfolio() (#426).
 *
 * Address and wallet-reference sources are read through
 * worker/lib/portfolio-sources.js (refreshSource below).
 *
 * Not wired: no route uses it. Its tables are migration
 * 0041_portfolios.sql (slot allocated by session 03 on #200). Stored
 * look-through runs (#230) and scenario runs (#231) use
 * 0066_portfolio_risk_runs.sql.
 *
 * Rules (each pinned by test/portfolio-store-d1.mjs):
 *   - Owner-scoped. Every call takes the signed-in user id. Another user's
 *     portfolio, source or run is `not_found`, the same as a missing one.
 *   - Two steps. previewImport() stores the validateImport() result as a
 *     `preview` run and writes no position. Only confirmImport() writes positions.
 *   - Every ticker-only row needs an explicit choice: one of its candidates,
 *     or null to skip it. A missing or foreign choice is refused (owner
 *     decision, 2026-12-10).
 *   - Lots of one asset are merged on confirm (exact decimal sum), so the
 *     look-through's holder/chain/asset dedupe never drops a confirmed lot.
 *   - Idempotent. Confirming a run twice writes nothing more and returns
 *     the stored result. Concurrent confirms: one wins, and the other writes nothing
 *     (the same token-guarded batch as alert-store-d1.js).
 *   - A confirmed run replaces that source's earlier positions atomically.
 *   - Quantities are stored as TEXT, byte for byte. Delete cascades to
 *     sources, runs and positions.
 *   - Look-through runs (#230): saveLookthroughRun() computes lookThrough()
 *     from the given rows and stores the legs with the inputs used. The run
 *     id is derived from portfolio, lookthrough_id and as_of, so a repeat
 *     save writes nothing. recomputeLookthroughRun() recomputes from the
 *     stored inputs and reports whether the rows are identical. Holder
 *     references are stored hashed; raw references and labels not at all.
 */

import { parseImportFile, validateImport, mergeConfirmedLots, exportCsv } from "./portfolio-import.js";
import { readAddressSource, resolveWalletRef } from "./portfolio-sources.js";
import { lookThrough, graphKnownBy, LOOKTHROUGH_CONTRACT_VERSION, DEFAULT_MAX_DEPTH } from "./lookthrough.js";
import { canonicalJson } from "./scenarios.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const PORTFOLIO_STORE_VERSION = "1.0.0";
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

function defaultRandom() { const b = new Uint8Array(16); crypto.getRandomValues(b); return b; }
function newId(prefix, random) {
  const b = random();
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 0; i < 26; i++) { s = ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return `${prefix}_${s}`;
}
const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const NOT_FOUND = Object.freeze({ ok: false, error: "not_found", http: 404 });

// For a run made from a sealed snapshot (its hash is the price snapshot id):
// stored only while that version is the newest of its job and has no run yet.
// Binds: hash, portfolio id, hash.
const NEWEST_VIEW = ` WHERE EXISTS (SELECT 1 FROM portfolio_views v WHERE v.view_hash = ? AND v.seq = (SELECT MAX(x.seq) FROM portfolio_views x WHERE x.job_id = v.job_id))
          AND NOT EXISTS (SELECT 1 FROM portfolio_lookthrough_runs r WHERE r.portfolio_id = ? AND r.price_snapshot_id = ?)`;

export class D1PortfolioStore {
  constructor(db, { clock = Date.now, random = defaultRandom, hooks = {} } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    this.db = db; this.clock = clock; this.random = random; this.hooks = hooks;
  }

  /* ---------- portfolios and sources ---------- */

  /** `max`: the most portfolios the account may hold; no ceiling when absent. */
  async createPortfolio(userId, { name, base_currency = "USD" } = {}, { max = null } = {}) {
    if (typeof name !== "string" || !name.trim() || name.length > 100) return fail("invalid_request", 400, { field: "name" });
    if (!/^[A-Z]{3}$/.test(base_currency)) return fail("invalid_request", 400, { field: "base_currency" });
    const id = newId("prt", this.random), now = this.clock();
    const r = await this.db.prepare(`INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR (SELECT COUNT(*) FROM portfolios WHERE user_id = ?) < ?`)
      .bind(id, userId, name.trim(), base_currency, now, now, max, userId, max).run();
    if (r.meta.changes !== 1) return fail("too_many_portfolios", 409, { max });
    return { ok: true, portfolio: await this.getPortfolio(userId, id) };
  }

  async getPortfolio(userId, id) {
    return this.db.prepare(`SELECT id AS portfolio_id, name, base_currency, created_at, updated_at FROM portfolios WHERE id = ? AND user_id = ?`)
      .bind(id, userId).first();
  }

  async listPortfolios(userId) {
    const { results } = await this.db.prepare(`SELECT id AS portfolio_id, name, base_currency, created_at FROM portfolios WHERE user_id = ? ORDER BY created_at, id`)
      .bind(userId).all();
    return results;
  }

  async addSource(userId, portfolioId, { type, ref, label = null } = {}) {
    if (!(await this.getPortfolio(userId, portfolioId))) return NOT_FOUND;
    if (!["address", "wallet_ref", "file"].includes(type)) return fail("invalid_request", 400, { field: "type" });
    if (typeof ref !== "string" || !ref) return fail("invalid_request", 400, { field: "ref" });
    if (type === "address" && !ADDRESS_RE.test(ref.toLowerCase())) return fail("invalid_request", 400, { field: "ref" });
    const id = newId("src", this.random);
    await this.db.prepare(`INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, portfolioId, type, type === "address" ? ref.toLowerCase() : ref, label, this.clock()).run();
    return { ok: true, source: { id, portfolio_id: portfolioId, type, ref: type === "address" ? ref.toLowerCase() : ref, label } };
  }

  async #ownedSource(userId, sourceId) {
    return this.db.prepare(`SELECT s.id, s.portfolio_id, s.type, s.ref FROM portfolio_sources s JOIN portfolios p ON p.id = s.portfolio_id
      WHERE s.id = ? AND p.user_id = ?`).bind(sourceId, userId).first();
  }

  /* ---------- file import: preview, then confirm ---------- */

  /** Parse and validate; store a preview run. No position is written. */
  async previewImport(userId, sourceId, { text, format, resolver, chains, limits } = {}) {
    const src = await this.#ownedSource(userId, sourceId);
    if (!src) return NOT_FOUND;
    if (src.type !== "file") return fail("invalid_request", 400, { field: "source_type" });
    const parsed = parseImportFile(text, { format, limits });
    if (!parsed.ok) return parsed;
    const v = validateImport(parsed.rows, { source_id: sourceId, file_sha256: parsed.file_sha256, chains, resolver });
    if (!v.ok) return v;
    const id = newId("run", this.random);
    await this.db.prepare(`INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, file_sha256, preview_json, created_at)
      VALUES (?, ?, ?, 'preview', ?, ?, ?)`).bind(id, src.portfolio_id, sourceId, parsed.file_sha256, JSON.stringify(v), this.clock()).run();
    return { ok: true, run_id: id, preview: v };
  }

  /**
   * choices: { [row]: asset_id | null } for every needs_choice row; null skips it.
   * Returns { ok, run_id, written, skipped_rows, merged, already_confirmed }.
   */
  async confirmImport(userId, runId, { choices = {} } = {}) {
    const run = await this.db.prepare(`SELECT r.* FROM portfolio_import_runs r JOIN portfolios p ON p.id = r.portfolio_id
      WHERE r.id = ? AND p.user_id = ?`).bind(runId, userId).first();
    if (!run) return NOT_FOUND;
    if (run.status === "confirmed") return { ok: true, already_confirmed: true, run_id: runId, ...publicResult(JSON.parse(run.result_json)) };
    if (run.status !== "preview") return fail("invalid_transition", 409, { status: run.status });

    const preview = JSON.parse(run.preview_json);
    const chosen = [], skipped = [], problems = [];
    for (const nc of preview.needs_choice) {
      if (!Object.prototype.hasOwnProperty.call(choices, nc.row)) { problems.push({ row: nc.row, code: "choice_required" }); continue; }
      const pick = choices[nc.row];
      if (pick === null) { skipped.push(nc.row); continue; }
      const cand = nc.candidates.find((c) => c.asset_id === pick);
      if (!cand) { problems.push({ row: nc.row, code: "invalid_choice" }); continue; }
      chosen.push({
        position_id: nc.position_id, source_id: run.source_id, holder_ref: run.source_id,
        quantity: nc.quantity, value: null, read: "ok", raw_ref: nc.provenance.raw_ref,
        label: null, as_of: null, provenance: { ...nc.provenance, chosen_from_symbol: true },
        asset_id: cand.asset_id, chain: cand.chain,
      });
    }
    if (problems.length) return fail("choices_incomplete", 422, { rows: problems });

    const before = preview.positions.length + chosen.length;
    const positions = mergeConfirmedLots([...preview.positions, ...chosen]);
    const token = newId("cfm", this.random);
    const now = this.clock();
    const result = { confirm_id: token, written: positions.map((p) => p.position_id), skipped_rows: skipped, merged: before - positions.length };
    const resultJson = JSON.stringify(result);
    if (this.hooks.beforeConfirm) await this.hooks.beforeConfirm(runId);

    const guard = "EXISTS (SELECT 1 FROM portfolio_import_runs WHERE id = ? AND status = 'confirmed' AND result_json = ?)";
    const stmts = [
      this.db.prepare(`UPDATE portfolio_import_runs SET status = 'confirmed', result_json = ?, confirmed_at = ? WHERE id = ? AND status = 'preview'`)
        .bind(resultJson, now, runId),
      this.db.prepare(`DELETE FROM portfolio_positions WHERE source_id = ? AND run_id != ? AND ${guard}`)
        .bind(run.source_id, runId, runId, resultJson),
      ...positions.map((p) => this.db.prepare(
        `INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref,
           quantity, read, label, as_of, provenance_json, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT(position_id) DO NOTHING`,
      ).bind(p.position_id, run.portfolio_id, run.source_id, runId, p.holder_ref ?? run.source_id, p.chain ?? null, p.asset_id ?? null,
        p.raw_ref, p.quantity, p.read ?? "ok", p.label ?? null, p.as_of ?? null, JSON.stringify(p.provenance), now, runId, resultJson)),
    ];
    const res = await this.db.batch(stmts);
    if (res[0].meta.changes !== 1) {
      // Another confirm won between our read and our batch; it wrote, we did not.
      const cur = await this.db.prepare("SELECT status, result_json FROM portfolio_import_runs WHERE id = ?").bind(runId).first();
      return cur?.status === "confirmed"
        ? { ok: true, already_confirmed: true, run_id: runId, ...publicResult(JSON.parse(cur.result_json)) }
        : fail("invalid_transition", 409, { status: cur?.status ?? null });
    }
    return { ok: true, already_confirmed: false, run_id: runId, ...publicResult(result), replaced: res[1].meta.changes };
  }

  /* ---------- address and wallet-reference refresh (#229) ---------- */

  /**
   * Read an `address` or `wallet_ref` source and replace its positions.
   * run_key names the refresh (e.g. the scheduler's tick id): the run id is
   * derived from source and run_key, so re-running the same key writes
   * nothing more and returns the stored result. Concurrent refreshes with
   * one key: one writes, the other writes nothing.
   *
   * A chain that fails to read is stored as one `read: "failed"` marker row,
   * so the source reads as unavailable there; it never becomes a zero
   * position, and the chain's earlier positions are not carried forward as
   * if they were still observed.
   */
  async refreshSource(userId, sourceId, { run_key, adapter, resolver, chains, walletLookup, as_of = null } = {}) {
    const src = await this.#ownedSource(userId, sourceId);
    if (!src) return NOT_FOUND;
    if (src.type !== "address" && src.type !== "wallet_ref") return fail("invalid_request", 400, { field: "source_type" });
    if (typeof run_key !== "string" || !run_key) return fail("invalid_request", 400, { field: "run_key" });
    const runId = "run_" + Array.from(sha256(new TextEncoder().encode(`${sourceId}\u0000${run_key}`)), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 26);
    const prior = await this.db.prepare("SELECT status, result_json FROM portfolio_import_runs WHERE id = ?").bind(runId).first();
    if (prior?.status === "confirmed") return { ok: true, already_confirmed: true, run_id: runId, ...JSON.parse(prior.result_json) };

    let address = src.ref;
    if (src.type === "wallet_ref") {
      if (typeof walletLookup !== "function") return fail("invalid_request", 400, { field: "walletLookup" });
      const w = await resolveWalletRef(src.ref, walletLookup);
      if (!w.ok) return w;
      address = w.address;
    }
    const read = await readAddressSource({ source_id: sourceId, address, chains, adapter, resolver, as_of });
    if (!read.ok) return read;

    const token = newId("rfs", this.random);
    const now = this.clock();
    const result = {
      refresh_id: token, source_status: read.source_status, chains: read.chains,
      written: read.positions.map((p) => p.position_id),
    };
    const resultJson = JSON.stringify(result);
    if (this.hooks.beforeRefresh) await this.hooks.beforeRefresh(runId);
    const guard = "EXISTS (SELECT 1 FROM portfolio_import_runs WHERE id = ? AND status = 'confirmed' AND result_json = ?)";
    const stmts = [
      this.db.prepare(`INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, file_sha256, preview_json, result_json, created_at, confirmed_at)
        VALUES (?, ?, ?, 'confirmed', NULL, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
        .bind(runId, src.portfolio_id, sourceId, JSON.stringify({ source_status: read.source_status, chains: read.chains }), resultJson, now, now),
      this.db.prepare(`DELETE FROM portfolio_positions WHERE source_id = ? AND run_id != ? AND ${guard}`)
        .bind(sourceId, runId, runId, resultJson),
      ...read.positions.map((p) => this.db.prepare(
        `INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref,
           quantity, read, label, as_of, provenance_json, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ? WHERE ${guard} ON CONFLICT(position_id) DO NOTHING`,
      ).bind(p.position_id, src.portfolio_id, sourceId, runId, p.holder_ref, p.chain, p.asset_id, p.raw_ref,
        // A failed read has no quantity; the column stores "" and listPositions returns null.
        p.read === "failed" ? "" : p.quantity, p.read, p.as_of, JSON.stringify(p.provenance), now, runId, resultJson)),
    ];
    const res = await this.db.batch(stmts);
    if (res[0].meta.changes !== 1) {
      const cur = await this.db.prepare("SELECT status, result_json FROM portfolio_import_runs WHERE id = ?").bind(runId).first();
      return cur?.status === "confirmed" ? { ok: true, already_confirmed: true, run_id: runId, ...JSON.parse(cur.result_json) }
        : fail("invalid_transition", 409, { status: cur?.status ?? null });
    }
    return { ok: true, already_confirmed: false, run_id: runId, ...result, replaced: res[1].meta.changes };
  }

  /** One import run of a portfolio, for review before or after it is confirmed. */
  async getImportRun(userId, portfolioId, runId) {
    const r = await this.db.prepare(`SELECT r.id, r.source_id, r.status, r.preview_json, r.result_json, r.created_at, r.confirmed_at
      FROM portfolio_import_runs r JOIN portfolios p ON p.id = r.portfolio_id JOIN portfolio_sources s ON s.id = r.source_id
      WHERE r.id = ? AND r.portfolio_id = ? AND p.user_id = ? AND s.type = 'file'`).bind(runId, portfolioId, userId).first();
    if (!r) return NOT_FOUND;
    return { ok: true, run: { run_id: r.id, source_id: r.source_id, status: r.status, preview: JSON.parse(r.preview_json),
      result: r.result_json ? publicResult(JSON.parse(r.result_json)) : null, created_at: r.created_at, confirmed_at: r.confirmed_at } };
  }

  /** The portfolio's file sources, and how many previews await a decision. A run has its source's portfolio; the index is on that. */
  async fileSources(userId, portfolioId) {
    const { results } = await this.db.prepare(`SELECT s.id AS source_id, s.label,
        (SELECT COUNT(*) FROM portfolio_import_runs r WHERE r.portfolio_id = s.portfolio_id AND r.source_id = s.id AND r.status = 'preview') AS open_previews
      FROM portfolio_sources s JOIN portfolios p ON p.id = s.portfolio_id
      WHERE s.portfolio_id = ? AND p.user_id = ? AND s.type = 'file' ORDER BY s.created_at, s.id`).bind(portfolioId, userId).all();
    return results;
  }

  /** Remove a file source that never held a run, after a refused first preview. */
  async dropUnusedSource(userId, sourceId) {
    await this.db.prepare(`DELETE FROM portfolio_sources WHERE id = ? AND type = 'file'
      AND portfolio_id IN (SELECT id FROM portfolios WHERE user_id = ?)
      AND NOT EXISTS (SELECT 1 FROM portfolio_import_runs r WHERE r.source_id = portfolio_sources.id)`).bind(sourceId, userId).run();
  }

  /** Makes room: removes the oldest file that was checked and never imported, with its runs. */
  async dropUnimported(userId, portfolioId, keepId = "") {
    const old = await this.db.prepare(`SELECT s.id FROM portfolio_sources s JOIN portfolios p ON p.id = s.portfolio_id
      WHERE s.portfolio_id = ? AND p.user_id = ? AND s.type = 'file' AND s.id <> ?
        AND NOT EXISTS (SELECT 1 FROM portfolio_import_runs r WHERE r.portfolio_id = s.portfolio_id AND r.source_id = s.id AND r.status = 'confirmed')
      ORDER BY s.created_at, s.id LIMIT 1`).bind(portfolioId, userId, keepId).first();
    if (!old) return false;
    await this.db.batch([
      this.db.prepare("DELETE FROM portfolio_import_runs WHERE portfolio_id = ? AND source_id = ?").bind(portfolioId, old.id),
      this.db.prepare("DELETE FROM portfolio_sources WHERE id = ?").bind(old.id),
    ]);
    return true;
  }

  async discardPreview(userId, runId) {
    const r = await this.db.prepare(`UPDATE portfolio_import_runs SET status = 'discarded'
      WHERE id = ? AND status = 'preview' AND portfolio_id IN (SELECT id FROM portfolios WHERE user_id = ?)`).bind(runId, userId).run();
    return r.meta.changes === 1 ? { ok: true } : NOT_FOUND;
  }

  /* ---------- reads, export, delete ---------- */

  async listPositions(userId, portfolioId) {
    if (!(await this.getPortfolio(userId, portfolioId))) return null;
    const { results } = await this.db.prepare(`SELECT * FROM portfolio_positions WHERE portfolio_id = ? ORDER BY position_id`).bind(portfolioId).all();
    return results.map((r) => ({
      position_id: r.position_id, source_id: r.source_id, holder_ref: r.holder_ref, chain: r.chain, asset_id: r.asset_id,
      raw_ref: r.raw_ref, quantity: r.read === "failed" ? null : r.quantity, read: r.read, label: r.label, as_of: r.as_of,
      provenance: { ...JSON.parse(r.provenance_json), run_id: r.run_id },
    }));
  }

  async exportPositions(userId, portfolioId) {
    const rows = await this.listPositions(userId, portfolioId);
    if (rows == null) return NOT_FOUND;
    // A failed-read marker is not a holding: it is counted, not exported as a row.
    const held = rows.filter((r) => r.read !== "failed");
    return { ok: true, csv: exportCsv(held), unavailable_markers: rows.length - held.length };
  }

  /** Removes the portfolio and, by cascade, its sources, runs and positions. */
  async deletePortfolio(userId, portfolioId) {
    const r = await this.db.prepare("DELETE FROM portfolios WHERE id = ? AND user_id = ?").bind(portfolioId, userId).run();
    return r.meta.changes === 1 ? { ok: true } : NOT_FOUND;
  }

  /* ---------- stored look-through runs (#230; proposed tables) ---------- */

  /**
   * rows: the priced position rows lookThrough() reads (analyzePortfolio's
   * shape). graph: { registry_version, graph }. Computes the look-through,
   * stores the run and its legs. Idempotent per (portfolio, lookthrough_id, as_of).
   * Returns { ok, run_id, lookthrough_id, already_stored, result }.
   */
  async saveLookthroughRun(userId, portfolioId, { rows, graph, price_snapshot_id = null, currency = "USD", as_of, max_depth = DEFAULT_MAX_DEPTH, only_newest_view = false } = {}) {
    if (!(await this.getPortfolio(userId, portfolioId))) return NOT_FOUND;
    if (!Array.isArray(rows)) return fail("invalid_request", 400, { field: "rows" });
    if (!graph || typeof graph.graph !== "object") return fail("insufficient_inputs", 422, { missing: [{ input: "registry" }] });
    if (typeof as_of !== "string" || !Number.isFinite(Date.parse(as_of))) return fail("invalid_request", 400, { field: "as_of" });
    if (!Number.isInteger(max_depth) || max_depth < 1) return fail("invalid_request", 400, { field: "max_depth" });
    if (!/^[A-Z]{3}$/.test(currency)) return fail("invalid_request", 400, { field: "currency" });
    as_of = new Date(as_of).toISOString();   // one text form, so stored times sort as times
    const stored = rows.map(lookthroughInputRow).sort((a, b) => (a.position_id < b.position_id ? -1 : a.position_id > b.position_id ? 1 : 0));
    const inputs = { registry_version: graph.registry_version ?? null, price_snapshot_id };
    let result, known;
    try {
      known = reachedGraph(graphKnownBy(graph.graph, Date.parse(as_of)).graph, stored);
      result = lookThrough(stored, known, { maxDepth: max_depth, inputs });
    } catch (e) {
      console.error("[portfolio-store] look-through refused:", e?.message || e);
      return fail("invalid_row", 400);
    }
    const runId = "lkr_" + hexOf(`${portfolioId}\u0000${result.lookthrough_id}\u0000${as_of}\u0000${currency}\u0000${canonicalJson(known)}`).slice(0, 26);
    const now = this.clock();
    const storedJson = canonicalJson(stored);
    const stmts = [
      this.db.prepare(`INSERT INTO portfolio_lookthrough_runs (id, portfolio_id, lookthrough_id, contract_version, as_of, registry_version,
          price_snapshot_id, currency, max_depth, positions_sha256, input_positions_json, graph_json, edges_json, guards_json, duplicates_json, totals_json, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${only_newest_view ? NEWEST_VIEW : " WHERE 1"} ON CONFLICT(id) DO NOTHING`)
        .bind(runId, portfolioId, result.lookthrough_id, LOOKTHROUGH_CONTRACT_VERSION, as_of, inputs.registry_version, price_snapshot_id, currency,
          max_depth, hexOf(storedJson), storedJson, canonicalJson(known), JSON.stringify(result.edges), JSON.stringify(result.guards),
          JSON.stringify(result.duplicates), JSON.stringify(result.totals), now, ...(only_newest_view ? [price_snapshot_id, portfolioId, price_snapshot_id] : [])),
      ...result.legs.map((l, i) => this.db.prepare(`INSERT INTO portfolio_exposures (run_id, leg_index, position_id, source_id, chain, path,
          underlying_id, direct, value, status, reason, bridges_json, lineage_json, extra_json)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM portfolio_lookthrough_runs WHERE id = ?) ON CONFLICT(run_id, leg_index) DO NOTHING`)
        .bind(runId, i, l.position_id, l.source_id, l.chain ?? null, l.path.join(">"), l.underlying_id ?? null, l.direct ? 1 : 0,
          l.value ?? null, l.status, l.reason ?? null, JSON.stringify(l.bridges), JSON.stringify(l.lineage),
          l.lending || l.oracle_feeds ? JSON.stringify({ lending: l.lending, oracle_feeds: l.oracle_feeds }) : null, runId)),
    ];
    const res = await this.db.batch(stmts);
    if (only_newest_view && res[0].meta.changes === 0 && !(await this.db.prepare("SELECT 1 AS x FROM portfolio_lookthrough_runs WHERE id = ?").bind(runId).first())) return fail("not_newest_view", 409);
    return { ok: true, run_id: runId, lookthrough_id: result.lookthrough_id, already_stored: res[0].meta.changes === 0, result };
  }

  /** The stored run and its legs, in lookThrough()'s result shape. Owner-scoped. */
  async loadLookthroughRun(userId, runId) {
    const run = await this.db.prepare(`SELECT r.* FROM portfolio_lookthrough_runs r JOIN portfolios p ON p.id = r.portfolio_id
      WHERE r.id = ? AND p.user_id = ?`).bind(runId, userId).first();
    if (!run) return NOT_FOUND;
    const { results } = await this.db.prepare("SELECT * FROM portfolio_exposures WHERE run_id = ? ORDER BY leg_index").bind(runId).all();
    const legs = results.map((x) => {
      const extra = x.extra_json ? JSON.parse(x.extra_json) : {};
      const leg = { position_id: x.position_id, source_id: x.source_id, chain: x.chain };
      if (extra.oracle_feeds) leg.oracle_feeds = extra.oracle_feeds;
      if (extra.lending) leg.lending = extra.lending;
      Object.assign(leg, { path: x.path.split(">"), underlying_id: x.underlying_id, direct: x.direct === 1, value: x.value,
        status: x.status, bridges: JSON.parse(x.bridges_json), lineage: JSON.parse(x.lineage_json) });
      if (x.reason != null) leg.reason = x.reason;
      return leg;
    });
    return {
      ok: true,
      run: { run_id: run.id, portfolio_id: run.portfolio_id, as_of: run.as_of, currency: run.currency, max_depth: run.max_depth,
        contract_version: run.contract_version, positions_sha256: run.positions_sha256, created_at: run.created_at },
      result: {
        contract_version: run.contract_version, legs,
        edges: JSON.parse(run.edges_json), guards: JSON.parse(run.guards_json), duplicates: JSON.parse(run.duplicates_json),
        totals: JSON.parse(run.totals_json),
        inputs: { registry_version: run.registry_version, price_snapshot_id: run.price_snapshot_id },
        lookthrough_id: run.lookthrough_id,
      },
      graph: JSON.parse(run.graph_json),
      input_positions: JSON.parse(run.input_positions_json),
    };
  }

  /** The latest run at or before as_of (ISO), or null. Owner-scoped. */
  async latestLookthroughRun(userId, portfolioId, { as_of } = {}) {
    if (!(await this.getPortfolio(userId, portfolioId))) return NOT_FOUND;
    if (as_of != null && !Number.isFinite(Date.parse(as_of))) return fail("invalid_request", 400, { field: "as_of" });
    as_of = as_of == null ? null : new Date(as_of).toISOString();
    const row = await this.db.prepare(`SELECT id FROM portfolio_lookthrough_runs WHERE portfolio_id = ? AND (? IS NULL OR as_of <= ?)
      ORDER BY as_of DESC, created_at DESC, id DESC LIMIT 1`).bind(portfolioId, as_of, as_of).first();
    return row ? this.loadLookthroughRun(userId, row.id) : { ok: true, run: null, result: null };
  }

  /**
   * The stored runs of a portfolio, newest as_of first (latestLookthroughRun's
   * order), without their figures. `after` is the run_id the previous page
   * ended on. opened_by_id: this is the run pinnedLookthroughRun() reads for
   * its lookthrough_id; a later run with the same figures is listed as false.
   * Owner-scoped. Returns { ok, runs, more }.
   */
  async listLookthroughRuns(userId, portfolioId, { limit = 50, after = null } = {}) {
    if (!(await this.getPortfolio(userId, portfolioId))) return NOT_FOUND;
    let from = null;
    if (after != null) {
      from = await this.db.prepare("SELECT id, as_of, created_at FROM portfolio_lookthrough_runs WHERE id = ? AND portfolio_id = ?").bind(after, portfolioId).first();
      if (!from) return fail("invalid_request", 400, { field: "after" });
    }
    const { results } = await this.db.prepare(`SELECT r.id, r.lookthrough_id, r.as_of, r.currency, r.max_depth, r.created_at,
        NOT EXISTS (SELECT 1 FROM portfolio_lookthrough_runs e WHERE e.portfolio_id = r.portfolio_id AND e.lookthrough_id = r.lookthrough_id
          AND (e.created_at, e.rowid) < (r.created_at, r.rowid)) AS opened_by_id
      FROM portfolio_lookthrough_runs r WHERE r.portfolio_id = ?${from ? " AND (r.as_of, r.created_at, r.id) < (?, ?, ?)" : ""}
      ORDER BY r.as_of DESC, r.created_at DESC, r.id DESC LIMIT ?`)
      .bind(portfolioId, ...(from ? [from.as_of, from.created_at, from.id] : []), limit + 1).all();
    return { ok: true, more: results.length > limit, runs: results.slice(0, limit).map((r) => ({
      run_id: r.id, lookthrough_id: r.lookthrough_id, as_of: r.as_of, currency: r.currency, depth: r.max_depth,
      stored_at: new Date(r.created_at).toISOString(), opened_by_id: r.opened_by_id === 1,
    })) };
  }

  /**
   * The stored run with this look-through id (lkt_…), or null. Owner-scoped.
   * The id covers the figures, not the date, so two runs can share it. The
   * first one stored is used: a run stored later never changes what a pin opens.
   */
  async pinnedLookthroughRun(userId, portfolioId, lookthroughId) {
    if (!(await this.getPortfolio(userId, portfolioId))) return NOT_FOUND;
    const row = await this.db.prepare(`SELECT id FROM portfolio_lookthrough_runs WHERE portfolio_id = ? AND lookthrough_id = ?
      ORDER BY created_at, rowid LIMIT 1`).bind(portfolioId, lookthroughId).first();
    return row ? this.loadLookthroughRun(userId, row.id) : { ok: true, run: null, result: null };
  }

  /**
   * Recompute a stored run from its stored inputs. Without `graph` the
   * stored relationships are used; graph(registry_version) →
   * { registry_version, graph } | null compares with a registry instead. Returns { ok, identical,
   * lookthrough_id, stored_lookthrough_id, differing_legs }.
   */
  async recomputeLookthroughRun(userId, runId, { graph } = {}) {
    const run = await this.db.prepare(`SELECT r.* FROM portfolio_lookthrough_runs r JOIN portfolios p ON p.id = r.portfolio_id
      WHERE r.id = ? AND p.user_id = ?`).bind(runId, userId).first();
    if (!run) return NOT_FOUND;
    const g = typeof graph === "function" ? await graph(run.registry_version) : { graph: JSON.parse(run.graph_json) };
    if (!g) return fail("insufficient_inputs", 422, { missing: [{ input: "registry", id: run.registry_version }] });
    const again = lookThrough(JSON.parse(run.input_positions_json), graphKnownBy(g.graph, Date.parse(run.as_of)).graph, {
      maxDepth: run.max_depth, inputs: { registry_version: run.registry_version, price_snapshot_id: run.price_snapshot_id },
    });
    const stored = await this.loadLookthroughRun(userId, runId);
    const a = stored.result.legs.map(canonicalJson), b = again.legs.map(canonicalJson);
    let differing = Math.abs(a.length - b.length);
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) differing++;
    return {
      ok: true, run_id: runId, identical: differing === 0 && again.lookthrough_id === run.lookthrough_id,
      lookthrough_id: again.lookthrough_id, stored_lookthrough_id: run.lookthrough_id, differing_legs: differing,
    };
  }

  /* ---------- scenario runs (#231) ---------- */

  /** Store a finished run document. The run id is derived from its inputs, so a repeat writes nothing. */
  async saveScenarioRun(userId, portfolioId, lookthroughRunId, run) {
    const res = await this.db.prepare(`INSERT INTO scenario_runs (id, user_id, portfolio_id, lookthrough_run_id, contract_version, run_json, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM portfolio_lookthrough_runs r JOIN portfolios p ON p.id = r.portfolio_id
        WHERE r.id = ? AND p.id = ? AND p.user_id = ?) ON CONFLICT(user_id, id) DO NOTHING`)
      .bind(run.run_id, userId, portfolioId, lookthroughRunId, run.contract_version, JSON.stringify(run), this.clock(),
        lookthroughRunId, portfolioId, userId).run();
    return { ok: true, already_stored: res.meta.changes === 0 };
  }

  /** One stored scenario run. Owner-scoped. */
  async loadScenarioRun(userId, id) {
    const row = await this.db.prepare("SELECT lookthrough_run_id, run_json, created_at FROM scenario_runs WHERE user_id = ? AND id = ?").bind(userId, id).first();
    return row ? { ok: true, run: JSON.parse(row.run_json), lookthrough_run_id: row.lookthrough_run_id, created_at: row.created_at } : NOT_FOUND;
  }

  /** True when the portfolio no longer holds what the run's stored inputs hold. */
  async positionsChangedSince(userId, portfolioId, input) {
    const key = (p) => canonicalJson([p.position_id, p.asset_id ?? null, p.chain ?? null, p.quantity ?? null, p.read ?? "ok"]);
    const now = ((await this.listPositions(userId, portfolioId)) ?? []).map(key).sort();
    return canonicalJson(now) !== canonicalJson(input.map(key).sort());
  }

  /**
   * A reader for analyzePortfolio(), scoped to one user. Prices and the
   * relationship graph come from their owners' stores, injected here:
   * prices(snapshot_id) and graph(registry_version).
   */
  reader(userId, { prices, graph }) {
    return {
      getPortfolio: async (id) => this.getPortfolio(userId, id),
      listPositions: async (id) => (await this.listPositions(userId, id)) ?? [],
      getPrices: async (id) => prices(id),
      getGraph: async (v) => graph(v),
    };
  }
}

// The fields lookThrough() reads, and nothing more: no raw_ref, no label.
// holder_ref is only compared for equality (dedupe), so a hash keeps the result.
function lookthroughInputRow(p) {
  const r = {
    position_id: p.position_id, source_id: p.source_id,
    holder_ref: p.holder_ref == null ? null : "hld_" + hexOf(String(p.holder_ref)).slice(0, 24),
    chain: p.chain ?? null, asset_id: p.asset_id ?? null, quantity: p.quantity ?? null,
    value: p.value ?? null, read: p.read ?? "ok",
  };
  if (p.stale) r.stale = true;
  if (p.price_as_of) r.price_as_of = p.price_as_of;
  if (p.oracle_feeds) r.oracle_feeds = [...p.oracle_feeds];
  if (p.lending) r.lending = { ...p.lending };
  return r;
}
// The relationship nodes reachable from these positions, with the issuer,
// custodian and bridge names they use. Only the fields the reads need.
function reachedGraph(graph, rows) {
  const out = {}, todo = rows.map((r) => r.asset_id).filter(Boolean);
  const label = (id) => { if (id && !out[id] && graph[id]) out[id] = pickNode(graph[id]); };
  while (todo.length) {
    const id = todo.pop();
    if (Object.hasOwn(out, id) || !Object.hasOwn(graph, id)) continue;
    out[id] = pickNode(graph[id]);
    for (const e of out[id].to || []) if (e?.asset_id) todo.push(e.asset_id);
  }
  for (const n of Object.values(out)) { label(n.issuer_id); label(n.custodian_id); for (const e of n.to || []) label(e.bridge_id); }
  return out;
}
const NODE_FIELDS = ["relation", "to", "issuer_id", "custodian_id", "class", "pegged", "label"];
const pickNode = (n) => Object.fromEntries(NODE_FIELDS.filter((k) => n[k] !== undefined).map((k) => [k, n[k]]));
function hexOf(s) { return Array.from(sha256(new TextEncoder().encode(s)), (b) => b.toString(16).padStart(2, "0")).join(""); }

function publicResult(r) {
  return { written: r.written, skipped_rows: r.skipped_rows, merged: r.merged };
}
