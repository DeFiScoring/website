/**
 * worker/lib/alert-store-d1.js — D1 implementation of the AlertRepository
 * contract in worker/lib/alert-store.js (#221, #228).
 *
 * The subject alert scan (worker/handlers/subject-alerts.js, off by default)
 * uses it on the tables of migration 0071. No cron or route uses it on the
 * wallet tables of migration 0040 yet. It passes checkRepositoryContract()
 * unchanged, the same checks the in-memory store passes.
 *
 * Atomic commit without branching. A D1 batch is one transaction but cannot
 * branch on an earlier statement's result. Each commit therefore writes a
 * fresh random `write_token` with its compare-and-set on the rule's version,
 * and every other statement of the batch inserts only
 * `WHERE EXISTS (… write_token = <this commit's token>)`. A commit that loses
 * the version check writes nothing at all, and the batch reports which event
 * ids were new.
 *
 * `get(id)` must be synchronous for dispatch(). It reads a per-instance cache
 * that every read and write of a delivery row refreshes, so it reflects this
 * instance's latest view of the row.
 */

import { ConflictError } from "./alert-store.js";

const DELIVERY_COLUMNS = {
  // object key → column
  id: "id", rule_id: "rule_id", channel_id: "channel_id", user_id: "user_id", fired_at: "fired_at",
  status: "status", error: "error_message", delivered_at: "delivered_at", event_id: "event_id",
  reason: "reason", attempt: "attempt", next_at: "next_at", claimed_at: "claimed_at",
  until: "until_at", message_id: "message_id",
};
const CLAIMABLE_SQL = "(status = 'queued' OR (status = 'retry_scheduled' AND COALESCE(next_at, 0) <= ?))";

function hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); }
function defaultToken() { const b = new Uint8Array(16); crypto.getRandomValues(b); return hex(b); }
// A variable-length id list is bound as ONE JSON-array parameter and expanded
// with json_each, so a statement binds a fixed number of parameters whatever
// the list length: D1 refuses more than 100 bound parameters per statement
// (#228; reproduced on workerd D1 and enforced by test/d1.mjs). It also keeps
// claim and finish single atomic statements, which chunking would not.
const IN_LIST = "(SELECT value FROM json_each(?))";
const list = (ids) => JSON.stringify(ids);

// Two table sets with the same columns: wallet rules (0040) and subject rules (0071).
export const WALLET_ALERT_TABLES = Object.freeze({
  state: "alert_rule_state", events: "alert_events", observations: "alert_observations", deliveries: "alert_deliveries",
});
export const SUBJECT_ALERT_TABLES = Object.freeze({
  state: "subject_alert_state", events: "subject_alert_events", observations: "subject_alert_observations",
  deliveries: "subject_alert_deliveries", config_key: true,
});

export class D1AlertStore {
  /**
   * db: a D1 binding (env.HEALTH_DB) or the test shim.
   * opts: { clock?: () => ms, token?: () => string, hooks?: { beforeCommit, failFinish } }
   */
  constructor(db, { clock = Date.now, token = defaultToken, hooks = {}, tables = WALLET_ALERT_TABLES } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    if (tables !== WALLET_ALERT_TABLES && tables !== SUBJECT_ALERT_TABLES) throw new TypeError("unknown alert table set");
    this.db = db;
    this.t = tables;
    this.names = Object.fromEntries(Object.entries(WALLET_ALERT_TABLES).map(([k, name]) => [name, tables[k]]));
    this.clock = clock;
    this.token = token;
    this.hooks = hooks;
    this.cache = new Map();
  }

  // Statements name the wallet tables, so that test/query-plans.mjs can plan
  // them. The subject tables have the same columns.
  #prepare(sql) {
    return this.db.prepare(this.t === WALLET_ALERT_TABLES ? sql : sql.replace(/\balert_(?:rule_state|events|observations|deliveries)\b/g, (name) => this.names[name]));
  }

  /* ---------- rule state ---------- */

  async loadRule(ruleId) {
    const r = await this.#prepare(`SELECT * FROM alert_rule_state WHERE rule_id = ?`).bind(ruleId).first();
    return r ? { rule_id: ruleId, version: r.version, memory: JSON.parse(r.memory_json), ...(this.t.config_key ? { config_key: r.config_key ?? null } : {}) } : null;
  }

  async commitTick({ rule_id, expected_version, memory, events = [], observation, config_key }) {
    if (typeof rule_id !== "string" || !rule_id) throw new TypeError("rule_id required");
    if (!Number.isInteger(expected_version) || expected_version < 0) throw new TypeError("expected_version must be an integer >= 0");
    if (this.hooks.beforeCommit) await this.hooks.beforeCommit({ rule_id, expected_version });
    const tok = this.token();
    const now = this.clock();
    const memJson = JSON.stringify(memory);
    const head = expected_version === 0
      ? this.#prepare(`INSERT INTO alert_rule_state (rule_id, version, memory_json, write_token, updated_at)
           VALUES (?, 1, ?, ?, ?) ON CONFLICT(rule_id) DO NOTHING`).bind(rule_id, memJson, tok, now)
      : this.#prepare(`UPDATE alert_rule_state SET version = version + 1, memory_json = ?, write_token = ?, updated_at = ?
           WHERE rule_id = ? AND version = ?`).bind(memJson, tok, now, rule_id, expected_version);
    const guard = `EXISTS (SELECT 1 FROM alert_rule_state WHERE rule_id = ? AND write_token = ?)`;
    const evStmts = events.map((e) => this.#prepare(
      `INSERT INTO alert_events (id, rule_id, type, at, event_json, created_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT(id) DO NOTHING`,
    ).bind(e.id, e.rule_id ?? rule_id, e.type, e.at, JSON.stringify(e), now, rule_id, tok));
    const obsStmts = observation ? [this.#prepare(
      `INSERT INTO alert_observations (rule_id, at, obs_json)
       SELECT ?, ?, ? WHERE ${guard} ON CONFLICT(rule_id, at) DO NOTHING`,
    ).bind(rule_id, observation.at, JSON.stringify(observation), rule_id, tok)] : [];

    const cfgStmts = this.t.config_key && config_key !== undefined ? [this.#prepare(
      `UPDATE subject_alert_state SET config_key = ? WHERE rule_id = ? AND write_token = ?`,
    ).bind(config_key, rule_id, tok)] : [];

    const res = await this.db.batch([head, ...evStmts, ...obsStmts, ...cfgStmts]);
    if (res[0].meta.changes !== 1) {
      const cur = await this.#prepare(`SELECT version FROM alert_rule_state WHERE rule_id = ?`).bind(rule_id).first();
      return { ok: false, conflict: true, version: cur?.version ?? 0 };
    }
    const inserted = [], duplicate = [];
    events.forEach((e, i) => (res[1 + i].meta.changes === 1 ? inserted : duplicate).push(e.id));
    return { ok: true, version: expected_version + 1, inserted_event_ids: inserted, duplicate_event_ids: duplicate };
  }

  async observations(ruleId) {
    const { results } = await this.#prepare(`SELECT obs_json FROM alert_observations WHERE rule_id = ? ORDER BY at`).bind(ruleId).all();
    return results.map((r) => JSON.parse(r.obs_json));
  }

  async getReplaySeed(ruleId) {
    const r = await this.#prepare(`SELECT replay_seed_at, replay_seed_json FROM alert_rule_state WHERE rule_id = ?`).bind(ruleId).first();
    return r && r.replay_seed_at != null ? { at: r.replay_seed_at, memory: JSON.parse(r.replay_seed_json) } : null;
  }

  async compactObservations(ruleId, cutoffAt, seedMemory) {
    if (!Number.isFinite(cutoffAt)) throw new TypeError("cutoffAt must be epoch ms");
    const [set, del] = await this.db.batch([
      this.#prepare(`UPDATE alert_rule_state SET replay_seed_at = ?, replay_seed_json = ?
         WHERE rule_id = ? AND (replay_seed_at IS NULL OR replay_seed_at < ?)`)
        .bind(cutoffAt, JSON.stringify(seedMemory), ruleId, cutoffAt),
      this.#prepare(`DELETE FROM alert_observations WHERE rule_id = ? AND at < ?
         AND EXISTS (SELECT 1 FROM alert_rule_state WHERE rule_id = ? AND replay_seed_at = ?)`)
        .bind(ruleId, cutoffAt, ruleId, cutoffAt),
    ]);
    return set.meta.changes === 1 ? { ok: true, removed: del.meta.changes } : { ok: false, removed: 0 };
  }

  async getEvents(ids) {
    if (!ids.length) return [];
    const { results } = await this.#prepare(`SELECT event_json FROM alert_events WHERE id IN ${IN_LIST}`).bind(list(ids)).all();
    const byId = new Map(results.map((r) => { const e = JSON.parse(r.event_json); return [e.id, e]; }));
    return ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
  }

  /* ---------- deliveries ---------- */

  async listDeliveries({ event_ids, user_id, statuses, since } = {}) {
    const where = [], binds = [];
    if (event_ids) { if (!event_ids.length) return []; where.push(`event_id IN ${IN_LIST}`); binds.push(list(event_ids)); }
    if (user_id) { where.push("user_id = ?"); binds.push(user_id); }
    if (statuses) { if (!statuses.length) return []; where.push(`status IN ${IN_LIST}`); binds.push(list(statuses)); }
    if (since != null) { where.push("(fired_at >= ? OR COALESCE(delivered_at, 0) >= ?)"); binds.push(since, since); }
    const sql = `SELECT * FROM alert_deliveries${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY id`;
    const { results } = await this.#prepare(sql).bind(...binds).all();
    return results.map((r) => this.#remember(fromDb(r)));
  }

  async insertDeliveries(rows) {
    if (!rows.length) return { inserted: [], existing: [] };
    const res = await this.db.batch(rows.map((r) => {
      const c = toColumns(r);
      return this.#prepare(
        `INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message,
           delivered_at, event_id, reason, attempt, next_at, claimed_at, until_at, message_id, row_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      ).bind(c.id, c.rule_id, c.channel_id, c.user_id, c.fired_at, c.status, c.payload_json, c.error_message,
        c.delivered_at, c.event_id, c.reason, c.attempt ?? 0, c.next_at, c.claimed_at, c.until_at, c.message_id, c.row_json);
    }));
    const inserted = [], existing = [];
    rows.forEach((r, i) => (res[i].meta.changes === 1 ? inserted : existing).push(r.id));
    await this.#refresh(rows.map((r) => r.id));
    return { inserted, existing };
  }

  async updateDelivery(id, expectedStatus, patch) {
    const { sql, binds } = updateSql(patch);
    const r = await this.#prepare(`UPDATE alert_deliveries SET ${sql} WHERE id = ? AND status = ?`)
      .bind(...binds, id, expectedStatus).run();
    await this.#refresh([id]);
    return r.meta.changes === 1;
  }

  async updateDeliveries(changes) {
    if (!changes.length) return [];
    const res = await this.db.batch(changes.map(({ id, expected, patch }) => {
      const { sql, binds } = updateSql(patch);
      return this.#prepare(`UPDATE alert_deliveries SET ${sql} WHERE id = ? AND status = ?`).bind(...binds, id, expected);
    }));
    await this.#refresh(changes.map((c) => c.id));
    return changes.filter((_, i) => res[i].meta.changes === 1).map((c) => c.id);
  }

  async claim(ids, now) {
    if (!ids.length) return false;
    const r = await this.#prepare(
      `UPDATE alert_deliveries
         SET status = 'sending', claimed_at = ?,
             row_json = json_set(COALESCE(row_json, '{}'), '$.status', 'sending', '$.claimed_at', ?)
       WHERE id IN ${IN_LIST} AND ${CLAIMABLE_SQL}
         AND (SELECT COUNT(*) FROM alert_deliveries WHERE id IN ${IN_LIST} AND ${CLAIMABLE_SQL}) = ?`,
    ).bind(now, now, list(ids), now, list(ids), now, new Set(ids).size).run();
    await this.#refresh(ids);
    return r.meta.changes === new Set(ids).size;
  }

  async finish(ids, patch) {
    if (this.hooks.failFinish && this.hooks.failFinish(ids)) throw new Error("finish failed (injected)");
    const { sql, binds } = updateSql(patch);
    const r = await this.#prepare(`UPDATE alert_deliveries SET ${sql} WHERE id IN ${IN_LIST} AND status = 'sending'`)
      .bind(...binds, list(ids)).run();
    await this.#refresh(ids);
    if (!r.meta.changes) throw new ConflictError("no row was sending");
  }

  get(id) { const r = this.cache.get(id); return r ? structuredClone(r) : undefined; }

  #remember(row) { this.cache.set(row.id, row); return structuredClone(row); }
  async #refresh(ids) {
    if (!ids.length) return;
    const { results } = await this.#prepare(`SELECT * FROM alert_deliveries WHERE id IN ${IN_LIST}`).bind(list(ids)).all();
    for (const r of results) this.#remember(fromDb(r));
  }
}

/* ---------- row mapping ---------- */

/** Delivery row object → column values. The whole object is also kept in row_json. */
function toColumns(r) {
  const c = {};
  for (const [k, col] of Object.entries(DELIVERY_COLUMNS)) c[col] = r[k] ?? null;
  c.payload_json = JSON.stringify(r.payload ?? null);
  c.row_json = JSON.stringify(r);
  return c;
}

/** Column values → delivery row object. Rows written by the pre-#228 cron have no row_json. */
export function fromDb(d) {
  const base = d.row_json ? JSON.parse(d.row_json) : {};
  for (const [k, col] of Object.entries(DELIVERY_COLUMNS)) {
    if (d[col] !== null && d[col] !== undefined) base[k] = d[col];
    else if (!(k in base)) base[k] = null;
  }
  // Removing a channel clears the column (ON DELETE SET NULL) but not row_json.
  // The column decides: writing the old id back would fail the foreign key.
  base.channel_id = d.channel_id ?? null;
  if (!("payload" in base)) base.payload = d.payload_json ? JSON.parse(d.payload_json) : null;
  if (!d.row_json) base.legacy = true;
  return base;
}

/** SET clause for a patch: mapped columns plus a JSON merge of the whole patch into row_json. */
function updateSql(patch) {
  const sets = [], binds = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === "id") continue;
    const col = DELIVERY_COLUMNS[k];
    if (col) { sets.push(`${col} = ?`); binds.push(k === "attempt" ? (v ?? 0) : (v ?? null)); }
    if (k === "payload") { sets.push("payload_json = ?"); binds.push(JSON.stringify(v ?? null)); }
  }
  // json_patch drops keys whose patch value is null (RFC 7396); mapped
  // columns are re-read from their columns, so nothing is lost for them.
  sets.push("row_json = json_patch(COALESCE(row_json, '{}'), ?)");
  const { id, ...rest } = patch;
  binds.push(JSON.stringify(rest));
  return { sql: sets.join(", "), binds };
}
