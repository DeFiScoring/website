// worker/lib/risk/review-telemetry-d1.js
// ----------------------------------------------------------------------------
// D1 store for qualified-review telemetry (#802), over migration 0055
// (review_events, review_decisions). The event contract and the fold are in
// worker/lib/risk/review-telemetry.js; this module only persists validated
// events and rebuilds the projection from them.
//
// Every statement is scoped by tenant. An event is stored only if it passes
// validateEvent() (allow-listed fields, opaque ids, no address-like value, no
// free text); the table's CHECK constraints refuse the same at the database.
// review_decisions is written only by rebuild(), from review_events.
//
// The writer is review-telemetry-writer.js, off by default. The daily retention job calls expireAll().
// ----------------------------------------------------------------------------

import { pruneInBlocks } from "../prune-blocks.js";
import { validateEvent, project, startedReviews, weekOf, workspaceWeeks } from "./review-telemetry.js";

/** Review telemetry is kept this many days (owner decision, 2026-12-26, #802). */
export const REVIEW_TELEMETRY_RETENTION_DAYS = 180;

// The columns of INSERT_EVENT, in its order. The statement is written out so that test/query-plans.mjs can read it.
const COLS = ["tenant", "event_id", "type", "workspace", "review", "decision", "revises", "manifest", "manifest_permitted", "manifest_items", "scope_hash", "disposition", "at", "recorded_at"];
const INSERT_EVENT = `INSERT OR IGNORE INTO review_events (tenant, event_id, type, workspace, review, decision, revises, manifest, manifest_permitted, manifest_items, scope_hash, disposition, at, recorded_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const TENANT = /^[a-z]{2,6}_[A-Za-z0-9]{4,40}$/;
const MAX_BATCH = 50;

const toRow = (e) => ({ ...e, manifest_permitted: e.manifest_permitted == null ? null : e.manifest_permitted ? 1 : 0 });
const fromRow = (r) => {
  const e = { event_id: r.event_id, type: r.type, at: r.at, tenant: r.tenant };
  for (const k of ["workspace", "review", "decision", "revises", "manifest", "manifest_items", "scope_hash", "disposition"]) if (r[k] != null) e[k] = r[k];
  if (r.manifest_permitted != null) e.manifest_permitted = r.manifest_permitted === 1;
  return e;
};

export class D1ReviewTelemetryStore {
  constructor(db, { clock = () => Date.now() } = {}) { this.db = db; this.clock = clock; }

  #tenant(t) { if (!TENANT.test(t || "")) throw new Error("tenant must be an opaque id"); return t; }

  /** Record events for one tenant. Invalid events are refused (and counted), duplicates are no-ops. */
  async record(tenant, events) {
    this.#tenant(tenant);
    if (!Array.isArray(events) || events.length > MAX_BATCH) return { ok: false, error: "batch_size", max: MAX_BATCH };
    const refused = [], stmts = [];
    const now = new Date(this.clock()).toISOString();
    for (const e of events) {
      if (e.tenant != null && e.tenant !== tenant) { refused.push({ event_id: e.event_id ?? null, error: "tenant_mismatch" }); continue; }
      const v = validateEvent({ ...e, tenant });
      if (!v.ok) { refused.push({ event_id: e.event_id ?? null, error: v.error }); continue; }
      const r = toRow({ ...e, tenant, recorded_at: now });
      stmts.push(this.db.prepare(INSERT_EVENT).bind(...COLS.map((c) => r[c] ?? null)));
    }
    let stored = 0;
    if (stmts.length) for (const res of await this.db.batch(stmts)) stored += res.meta.changes;
    return { ok: true, stored, duplicates: stmts.length - stored, refused };
  }

  async events(tenant) {
    this.#tenant(tenant);
    const { results } = await this.db.prepare("SELECT * FROM review_events WHERE tenant = ? ORDER BY at, event_id").bind(tenant).all();
    return results.map(fromRow);
  }

  /** Rebuild review_decisions for one tenant from its events. Same events → same rows. */
  async rebuild(tenant) {
    this.#tenant(tenant);
    const p = project(await this.events(tenant), { tenant });
    const retrievable = new Set(p.retrievable.map((d) => d.decision));
    const now = new Date(this.clock()).toISOString();
    const stmts = [this.db.prepare("DELETE FROM review_decisions WHERE tenant = ?").bind(tenant)];
    for (const d of p.decisions) stmts.push(this.db.prepare(
      "INSERT INTO review_decisions (tenant, decision, workspace, review, manifest, at, week, valid, withdrawn, retrievable, revision_count, rebuilt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(tenant, d.decision, d.workspace ?? null, d.review ?? null, d.manifest ?? null, d.at, weekOf(d.at), d.valid ? 1 : 0, d.withdrawn ? 1 : 0, retrievable.has(d.decision) ? 1 : 0, d.revisions.length, now));
    await this.db.batch(stmts);
    return { decisions: p.decisions.length, completed: p.completed.length, retrievable: p.retrievable.length, withdrawn: p.withdrawn.length };
  }

  /** Projection rows for one tenant (what the counts are computed from). */
  async decisions(tenant) {
    this.#tenant(tenant);
    const { results } = await this.db.prepare("SELECT decision, workspace, review, manifest, at, week, valid, withdrawn, retrievable, revision_count FROM review_decisions WHERE tenant = ? ORDER BY decision").bind(tenant).all();
    return results;
  }

  /** Completed and retrievable reviews per eligible workspace-week (division by zero suppressed; unobserved weeks disclosed). */
  async workspaceWeeks(tenant, eligible) {
    const rows = await this.decisions(tenant);
    const completed = rows.filter((d) => d.valid === 1 && d.withdrawn === 0).map((d) => ({ ...d }));
    const retrievable = completed.filter((d) => d.retrievable === 1);
    return workspaceWeeks({ completed, retrievable }, eligible, startedReviews(await this.events(tenant), { tenant }));
  }

  /**
   * Retention over every tenant, in blocks. A decision has the date of the event it was
   * built from, so it goes with it. `more`: the limit of one run left rows for the next.
   */
  async expireAll({ days = REVIEW_TELEMETRY_RETENTION_DAYS, limits } = {}) {
    if (!(Number.isInteger(days) && days > 0)) throw new Error("retention days must be a positive integer");
    const cut = new Date(this.clock() - days * 864e5).toISOString();
    const events = await pruneInBlocks(this.db, "DELETE FROM review_events WHERE rowid IN (SELECT rowid FROM review_events WHERE at < ? LIMIT ?)", [cut], limits);
    const decisions = await pruneInBlocks(this.db, "DELETE FROM review_decisions WHERE rowid IN (SELECT rowid FROM review_decisions WHERE at < ? LIMIT ?)", [cut], limits);
    if (events.error || decisions.error) throw events.error || decisions.error;
    return { deleted: events.deleted, more: events.more || decisions.more };
  }

  /** Retention: delete one tenant's events older than `days`, then rebuild. */
  async applyRetention(tenant, { days = REVIEW_TELEMETRY_RETENTION_DAYS } = {}) {
    this.#tenant(tenant);
    if (!(Number.isInteger(days) && days > 0)) throw new Error("retention days must be a positive integer");
    const cut = new Date(this.clock() - days * 864e5).toISOString();
    const r = await this.db.prepare("DELETE FROM review_events WHERE tenant = ? AND at < ?").bind(tenant, cut).run();
    await this.rebuild(tenant);
    return { deleted: r.meta.changes };
  }

  /** Delete everything held for one pseudonymous workspace id, then rebuild. */
  async deleteWorkspace(tenant, workspace) {
    this.#tenant(tenant);
    const r = await this.db.prepare("DELETE FROM review_events WHERE tenant = ? AND workspace = ?").bind(tenant, workspace).run();
    await this.rebuild(tenant);
    return { deleted: r.meta.changes };
  }
}
