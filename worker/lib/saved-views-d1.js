/**
 * worker/lib/saved-views-d1.js — D1 persistence for saved views (#233).
 *
 * Table: migration 0064. Routes: worker/handlers/saved-views.js.
 * Contract: docs/data-contracts/saved-views.md.
 *
 * Rules (each pinned by test/saved-views-api.mjs):
 *   - Owner-scoped. Another user's view is `not_found`, like a missing one.
 *   - Parameters are validated by assets/js/view-state.js, the module the
 *     screens use, so the server and the page cannot disagree on a filter.
 *   - A pinned view names a published risk snapshot. A date with none is
 *     refused with the nearest kept date; nothing is substituted.
 *   - A pinned portfolio view names one stored look-through run of the
 *     caller's own portfolio (migration 0066). No other run stands in for it.
 *   - Quota key `saved_views.count`. With no configured limit a save is
 *     refused. The count, the name check and the insert are one statement.
 *   - "What changed" is computed from two published snapshots. When either is
 *     missing the answer is a refusal, never zero.
 */

import "../../assets/js/view-state.js";
import { D1PortfolioStore } from "./portfolio-store-d1.js";

const VS = globalThis.DefiViewState;

export const QUOTA_KEY = "saved_views.count";
export const MAX_NAME = 100;
export const MAX_PARAMS_BYTES = 4096;

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// The compare screen has no cohort filter; its assets are in this cohort.
const DEFAULT_COHORT = "fungible";
const COLS = "id, kind, name, params_json, params_schema_version, pin_mode, pinned_as_of, pinned_snapshot_id, is_default, last_opened_at, created_at";

const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const notFound = () => fail("not_found", 404);
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function newId() {
  const b = new Uint8Array(26);
  crypto.getRandomValues(b);
  return "vw_" + Array.from(b, (x) => ALPHABET[x & 31]).join("");
}

function cleanName(name) {
  if (typeof name !== "string") return null;
  const n = name.trim();
  return n && n.length <= MAX_NAME ? n : null;
}

/** The screen's schema, or null. Own keys only, so "constructor" is not a kind. */
export function schemaOf(kind) {
  for (const set of [VS.SCHEMAS, VS.PROPOSED_SCHEMAS]) if (typeof kind === "string" && Object.hasOwn(set, kind)) return set[kind];
  return null;
}

/** True when a view of this kind can be pinned to a dated snapshot. */
function datePinned(schema) {
  return schema.pin === undefined && schema.pinnable !== false;
}

/**
 * Check a save request. Returns { ok, view } or a refusal.
 * Parameters written under an older schema are migrated; what no longer
 * applies is dropped and listed. Under the current schema an unknown or
 * invalid parameter is refused, because the caller can still fix it.
 */
export function validateView(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const schema = schemaOf(b.kind);
  if (!schema) return fail("invalid_request", 400, { field: "kind" });
  const name = cleanName(b.name);
  if (!name) return fail("invalid_request", 400, { field: "name" });
  const pin_mode = b.pin_mode ?? "live";
  if (pin_mode !== "live" && pin_mode !== "pinned") return fail("invalid_request", 400, { field: "pin_mode" });
  const given = b.params ?? {};
  if (typeof given !== "object" || Array.isArray(given)) return fail("invalid_params", 400, { fields: ["params"] });
  // Scalars, or lists of them: String() of anything else would invent a value.
  const scalar = (v) => v == null || ["string", "number", "boolean"].includes(typeof v);
  const odd = Object.keys(given).filter((k) => !(Array.isArray(given[k]) ? given[k].every(scalar) : scalar(given[k])));
  if (odd.length) return fail("invalid_params", 400, { fields: odd });
  const version = b.params_schema_version ?? schema.version;
  if (!Number.isInteger(version) || version < 1 || version > schema.version) return fail("invalid_request", 400, { field: "params_schema_version" });

  const migrated = VS.migrate(b.kind, given, version);
  const params = { ...migrated.params };
  let as_of = null, run = null;
  if (datePinned(schema)) {
    // The pin is stored in its own column, never inside the filters.
    as_of = b.as_of ?? params.as_of ?? null;
    delete params.as_of;
  } else if (schema.pin) {
    run = params[schema.pin.key] ?? null;
    delete params[schema.pin.key];
  }
  // canonical() looks filters up on a plain object, so a name such as
  // "constructor" would reach Object.prototype. Those are unknown filters.
  const inherited = Object.keys(params).filter((k) => k in schema.keys && !Object.hasOwn(schema.keys, k));
  for (const k of inherited) delete params[k];
  const c = VS.canonical(b.kind, params);
  const dropped = [...inherited.map((key) => ({ key, reason: "unknown" })), ...c.dropped];
  const refused = [...(version === schema.version ? dropped.map((d) => d.key) : []), ...c.missing];
  if (refused.length) return fail("invalid_params", 400, { fields: [...new Set(refused)] });
  if (JSON.stringify(c.params).length > MAX_PARAMS_BYTES) return fail("invalid_params", 400, { fields: ["params"] });

  if (pin_mode === "pinned") {
    if (schema.pin) {
      // A stored run has its own date and depth.
      const fields = [...(typeof run === "string" && schema.keys[schema.pin.key].pattern.test(run) ? [] : [schema.pin.key]),
        ...(c.params.id ? [] : ["id"]), ...["as_of", "depth"].filter((k) => k in c.params || (k === "as_of" && b.as_of != null))];
      if (fields.length) return fail("invalid_params", 400, { fields });
    } else if (!datePinned(schema)) return fail("not_pinnable", 400, { field: "pin_mode", reason: "This screen has no stored snapshot to pin." });
    else if (typeof as_of !== "string" || !DATE.test(as_of) || iso(Date.parse(as_of) || 0).slice(0, 10) !== as_of) return fail("invalid_params", 400, { fields: ["as_of"] });
  }
  return { ok: true, view: { kind: b.kind, name, params: c.params, params_schema_version: schema.version, pin_mode, as_of: pin_mode === "pinned" ? as_of : null, run: pin_mode === "pinned" ? run : null },
    notes: migrated.notes, dropped };
}

export class D1SavedViews {
  constructor(db, { clock = Date.now } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    this.db = db; this.clock = clock;
  }

  async used(userId) {
    return Number((await this.db.prepare("SELECT COUNT(*) AS n FROM saved_views WHERE user_id = ?").bind(userId).first()).n);
  }

  async quota(userId, limit) {
    const used = await this.used(userId);
    if (!Number.isInteger(limit) || limit < 0) return { key: QUOTA_KEY, used, limit: null, remaining: null, status: "unknown", reason: "quota_not_configured" };
    return { key: QUOTA_KEY, used, limit, remaining: Math.max(0, limit - used), status: "known" };
  }

  /* ---------- snapshots ---------- */

  /** Kept snapshot dates of the cohorts, newest first. A failed run is not a snapshot. */
  async #dates(cohorts) {
    const { results } = await this.db.prepare(`SELECT DISTINCT cohort_id, substr(as_of, 1, 10) AS day FROM risk_snapshots
      WHERE state = 'published' AND cohort_id IN (SELECT value FROM json_each(?)) ORDER BY day DESC`).bind(JSON.stringify([...new Set(cohorts)])).all();
    return results || [];
  }

  static #nearest(dates, cohort, day) {
    let best = null, gap = Infinity;
    for (const d of dates) {
      const g = d.cohort_id === cohort ? Math.abs(Date.parse(d.day) - Date.parse(day)) : NaN;
      if (g < gap) { best = d.day; gap = g; }
    }
    return best;
  }

  #cohort(view) { return view.kind === "index" ? view.params.cohort || DEFAULT_COHORT : DEFAULT_COHORT; }

  /** The kept snapshot for a cohort and date: the latest revision published for that day. */
  async #snapshotOn(cohort, day) {
    return this.db.prepare(`SELECT snapshot_id FROM risk_snapshots WHERE cohort_id = ? AND state = 'published' AND substr(as_of, 1, 10) = ?
      ORDER BY as_of DESC, published_at DESC, rowid DESC LIMIT 1`).bind(cohort, day).first();
  }

  /** The caller's stored run a portfolio view names, or null. No table (0066 not applied) means no run. */
  async #run(userId, portfolioId, lookthroughId) {
    try {
      const r = await new D1PortfolioStore(this.db).pinnedLookthroughRun(userId, portfolioId, lookthroughId);
      return r.ok ? r.run : null;
    } catch (e) {
      if (/no such table/i.test(String(e?.message))) return null;
      throw e;
    }
  }

  /* ---------- views ---------- */

  async #out(userId, rows) {
    const views = rows.map((r) => ({
      id: r.id, kind: r.kind, name: r.name, params: JSON.parse(r.params_json), params_schema_version: r.params_schema_version,
      pin_mode: r.pin_mode, pinned_as_of: r.pinned_as_of, pinned_snapshot_id: r.pinned_snapshot_id,
      retained: true, nearest_retained_as_of: null, is_default: r.is_default === 1,
      last_opened_at: iso(r.last_opened_at), created_at: iso(r.created_at),
    }));
    for (const v of views) if (v.pin_mode === "pinned" && schemaOf(v.kind)?.pin) v.retained = !!(await this.#run(userId, v.params.id, v.pinned_snapshot_id));
    const pinned = views.filter((v) => v.pin_mode === "pinned" && !schemaOf(v.kind)?.pin);
    if (pinned.length) {
      const dates = await this.#dates(pinned.map((v) => this.#cohort(v)));
      for (const v of pinned) {
        v.retained = dates.some((d) => d.cohort_id === this.#cohort(v) && d.day === v.pinned_as_of);
        if (!v.retained) v.nearest_retained_as_of = D1SavedViews.#nearest(dates, this.#cohort(v), v.pinned_as_of);
      }
    }
    return views;
  }

  async #row(userId, id) {
    return this.db.prepare(`SELECT ${COLS} FROM saved_views WHERE id = ? AND user_id = ?`).bind(id, userId).first();
  }

  async list(userId, kind = null) {
    const { results } = await this.db.prepare(`SELECT ${COLS} FROM saved_views WHERE user_id = ?1 AND (?2 IS NULL OR kind = ?2)
      ORDER BY created_at, id`).bind(userId, kind).all();
    return this.#out(userId, results || []);
  }

  async create(userId, body, limit) {
    const v = validateView(body);
    if (!v.ok) return v;
    if (!Number.isInteger(limit) || limit < 0) return fail("quota_not_configured", 503, { key: QUOTA_KEY });
    const w = v.view;
    let snapshot_id = null;
    if (w.run) {
      const run = await this.#run(userId, w.params.id, w.run);
      if (!run) return fail("snapshot_not_retained", 410, { run: w.run, nearest_retained_as_of: null });
      snapshot_id = w.run; w.as_of = run.as_of.slice(0, 10);
    } else if (w.pin_mode === "pinned") {
      const cohort = this.#cohort(w), hit = await this.#snapshotOn(cohort, w.as_of);
      if (!hit) return fail("snapshot_not_retained", 410, { as_of: w.as_of, nearest_retained_as_of: D1SavedViews.#nearest(await this.#dates([cohort]), cohort, w.as_of) });
      snapshot_id = hit.snapshot_id;
    }
    const id = newId(), now = this.clock();
    const r = await this.db.prepare(`INSERT INTO saved_views (id, user_id, kind, name, params_json, params_schema_version, pin_mode, pinned_as_of, pinned_snapshot_id, created_at, updated_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10
      WHERE (SELECT COUNT(*) FROM saved_views WHERE user_id = ?2) < ?11
        AND NOT EXISTS (SELECT 1 FROM saved_views WHERE user_id = ?2 AND kind = ?3 AND name = ?4)`)
      .bind(id, userId, w.kind, w.name, JSON.stringify(w.params), w.params_schema_version, w.pin_mode, w.as_of, snapshot_id, now, limit).run();
    if (!r.meta.changes) {
      const used = await this.used(userId);
      return used >= limit ? fail("limit_reached", 402, { key: QUOTA_KEY, used, limit }) : fail("name_taken", 409, { field: "name" });
    }
    const [view] = await this.#out(userId, [await this.#row(userId, id)]);
    return { ok: true, ...view, notes: v.notes, dropped: v.dropped };
  }

  /** body: any of { name, is_default, opened: true }. All of it applies, or none. */
  async update(userId, id, body) {
    const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const keys = Object.keys(b);
    const unknown = keys.find((k) => !["name", "is_default", "opened"].includes(k));
    if (!keys.length || unknown) return fail("invalid_request", 400, { field: unknown ?? null });
    const name = "name" in b ? cleanName(b.name) : null;
    if ("name" in b && !name) return fail("invalid_request", 400, { field: "name" });
    if ("is_default" in b && typeof b.is_default !== "boolean") return fail("invalid_request", 400, { field: "is_default" });
    if ("opened" in b && b.opened !== true) return fail("invalid_request", 400, { field: "opened" });
    const row = await this.#row(userId, id);
    if (!row) return notFound();
    const now = this.clock(), stmts = [];
    // Only while the view still exists: a deleted one must not clear the old default.
    if (b.is_default) stmts.push(this.db.prepare(`UPDATE saved_views SET is_default = 0 WHERE user_id = ?1 AND kind = ?2 AND is_default = 1 AND id <> ?3
      AND EXISTS (SELECT 1 FROM saved_views WHERE id = ?3 AND user_id = ?1)`).bind(userId, row.kind, id));
    // Opening a view is not an edit, so it leaves updated_at alone.
    const edited = "name" in b || "is_default" in b;
    stmts.push(this.db.prepare(`UPDATE saved_views SET name = COALESCE(?, name), is_default = COALESCE(?, is_default),
      last_opened_at = COALESCE(?, last_opened_at), updated_at = COALESCE(?, updated_at) WHERE id = ? AND user_id = ?`)
      .bind(name, "is_default" in b ? Number(b.is_default) : null, b.opened ? now : null, edited ? now : null, id, userId));
    try {
      const done = await this.db.batch(stmts);
      if (!done[done.length - 1].meta.changes) return notFound();
    } catch (e) {
      const taken = name && await this.db.prepare("SELECT 1 FROM saved_views WHERE user_id = ? AND kind = ? AND name = ? AND id <> ?").bind(userId, row.kind, name, id).first();
      if (taken) return fail("name_taken", 409, { field: "name" });
      throw e;
    }
    const after = await this.#row(userId, id);
    if (!after) return notFound();
    const [view] = await this.#out(userId, [after]);
    return { ok: true, ...view };
  }

  async remove(userId, id) {
    const r = await this.db.prepare("DELETE FROM saved_views WHERE id = ? AND user_id = ?").bind(id, userId).run();
    return r.meta.changes ? { ok: true } : notFound();
  }

  /* ---------- what changed ---------- */

  /**
   * Assets whose band or status differs between the snapshot that was current
   * when the view was last opened (or saved) and the current one. An asset
   * counts when it matches the view's filters in either snapshot.
   */
  async changes(userId, id) {
    const row = await this.#row(userId, id);
    if (!row) return notFound();
    if (row.pin_mode !== "live") return fail("not_live", 409, { reason: "A pinned view does not change." });
    if (row.kind !== "index" && row.kind !== "compare") return fail("changes_not_available", 409, { reason: "This screen has no snapshots to compare." });
    const opened = VS.open(row.kind, { params: JSON.parse(row.params_json), params_schema_version: row.params_schema_version, pin_mode: "live" });
    const p = opened.params, cohort = this.#cohort({ kind: row.kind, params: p });
    const since = iso(row.last_opened_at ?? row.created_at);
    const at = (bound) => this.db.prepare(`SELECT e.snapshot_id, substr(s.as_of, 1, 10) AS day FROM risk_snapshot_pointer_events e
      JOIN risk_snapshots s ON s.snapshot_id = e.snapshot_id
      WHERE e.cohort_id = ?1 AND (?2 IS NULL OR julianday(e.at) <= julianday(?2)) ORDER BY e.event_id DESC LIMIT 1`).bind(cohort, bound).first();
    const [from, to] = await Promise.all([at(since), at(null)]);
    if (!from || !to) return fail("no_snapshot", 409, { reason: to ? "No snapshot was published before this view was last opened." : "No snapshot has been published for this list." });

    const load = async (snapshot_id) => {
      const { results } = await this.db.prepare(`SELECT subject_id, state, json_extract(item_json, '$.overall.band') AS band,
        COALESCE(json_extract(item_json, '$.class_label'), json_extract(item_json, '$.decision_inputs.subject.class')) AS class
        FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = 'asset'`).bind(snapshot_id).all();
      return new Map((results || []).map((r) => [r.subject_id, r]));
    };
    const matches = (r) => (row.kind === "compare" ? (p.ids || []).includes(r.subject_id)
      : (!p.band || (r.band ?? "none") === p.band) && (!p.status || r.state === p.status) && (!p.class || r.class === p.class));
    const [a, b] = await Promise.all([load(from.snapshot_id), load(to.snapshot_id)]);
    let changed_rows = 0;
    for (const [k, y] of b) {
      const x = a.get(k);
      if (x && (x.band !== y.band || x.state !== y.state) && (matches(x) || matches(y))) changed_rows++;
    }
    // Snapshots hold no asset names, so a text search cannot be applied here.
    return { ok: true, since, changed_rows, snapshot_from: from.day, snapshot_to: to.day, filters_not_applied: p.q ? ["q"] : [] };
  }
}
