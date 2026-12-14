/**
 * worker/lib/portfolio-store-d1.js — D1 persistence for portfolios built from
 * read-only sources (#229), and a D1 reader for analyzePortfolio() (#426).
 *
 * Address and wallet-reference sources are read through
 * worker/lib/portfolio-sources.js (refreshSource below).
 *
 * Not wired: no route uses it. The tables are a proposal
 * (test/fixtures/portfolio-d1/proposed-portfolios.sql) until session 03
 * allocates a migration slot on #200.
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
 */

import { parseImportFile, validateImport, mergeConfirmedLots, exportCsv } from "./portfolio-import.js";
import { readAddressSource, resolveWalletRef } from "./portfolio-sources.js";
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

export class D1PortfolioStore {
  constructor(db, { clock = Date.now, random = defaultRandom, hooks = {} } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    this.db = db; this.clock = clock; this.random = random; this.hooks = hooks;
  }

  /* ---------- portfolios and sources ---------- */

  async createPortfolio(userId, { name, base_currency = "USD" } = {}) {
    if (typeof name !== "string" || !name.trim() || name.length > 100) return fail("invalid_request", 400, { field: "name" });
    if (!/^[A-Z]{3}$/.test(base_currency)) return fail("invalid_request", 400, { field: "base_currency" });
    const id = newId("prt", this.random), now = this.clock();
    await this.db.prepare(`INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, userId, name.trim(), base_currency, now, now).run();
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

function publicResult(r) {
  return { written: r.written, skipped_rows: r.skipped_rows, merged: r.merged };
}
