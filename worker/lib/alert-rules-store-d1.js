/**
 * worker/lib/alert-rules-store-d1.js — the D1 repository behind
 * alertRulesService (worker/lib/alert-rules-v1.js, #227), on the
 * `subject_alert_rules` table of migration 0060.
 *
 * Same contract as MemoryRuleRepo (test/alert-rules-store-d1.mjs runs one
 * scenario against both and compares):
 *   list(user_id)                       the user's rules, oldest first
 *   get(user_id, id)                    null for a missing or another user's rule
 *   insert(rule)                        throws on a duplicate id
 *   update(user_id, id, expected, patch) → bool; one conditional UPDATE on
 *                                       (id, user_id, version), so two
 *                                       writers holding the same version
 *                                       cannot both win
 *   remove(user_id, id)                 → bool; another user's rule is false
 *   countForUser(user_id)
 *
 * Owner scoping is in every statement's WHERE clause, never in the caller.
 * Channels are stored as ids only; addresses and secrets live in
 * alert_channels and are never copied here.
 */

export const ALERT_RULES_STORE_VERSION = "1.0.0";

// Rule field ↔ column. `trigger` and `clear` are SQL keywords in some
// dialects, so the columns are trigger_level / clear_level. subject_type /
// subject_id are stored as target_type / target_id: an asset watchlist is not
// a canonical subject type (worker/lib/subject.js, #156).
const SCALAR = Object.freeze({
  id: "id", user_id: "user_id", subject_type: "target_type", subject_id: "target_id",
  metric: "metric", metric_label: "metric_label", unit: "unit", comparator: "comparator",
  trigger: "trigger_level", clear: "clear_level", status: "status", version: "version",
  state: "state", coverage: "coverage", state_since: "state_since", last_value: "last_value",
  last_observed_at: "last_observed_at", last_tick_at: "last_tick_at", gap_since: "gap_since",
  last_reason: "last_reason", created_at: "created_at", updated_at: "updated_at",
});
const JSONCOL = Object.freeze({ dwell: "dwell_json", channels: "channels_json" });
const COLUMNS = [...Object.values(SCALAR), ...Object.values(JSONCOL), "notify_coverage_loss"];

function safeJson(s, fallback) { try { return s == null ? fallback : JSON.parse(s); } catch { return fallback; } }

function toRow(rule) {
  const row = {};
  for (const [k, c] of Object.entries(SCALAR)) if (k in rule) row[c] = rule[k] ?? null;
  if ("dwell" in rule) row.dwell_json = rule.dwell == null ? null : JSON.stringify(rule.dwell);
  if ("channels" in rule) row.channels_json = JSON.stringify(Array.isArray(rule.channels) ? rule.channels : []);
  if ("notify_coverage_loss" in rule) row.notify_coverage_loss = rule.notify_coverage_loss === false ? 0 : 1;
  return row;
}

function fromRow(row) {
  const rule = {};
  for (const [k, c] of Object.entries(SCALAR)) rule[k] = row[c] ?? null;
  rule.dwell = safeJson(row.dwell_json, null);
  rule.channels = safeJson(row.channels_json, []);
  rule.notify_coverage_loss = row.notify_coverage_loss !== 0;
  return rule;
}

export class D1RuleRepo {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") throw new TypeError("D1 database required");
    this.db = db;
  }

  async list(userId) {
    const { results } = await this.db.prepare(
      `SELECT ${COLUMNS.join(", ")} FROM subject_alert_rules WHERE user_id = ? ORDER BY created_at ASC, id ASC`
    ).bind(userId).all();
    return (results || []).map(fromRow);
  }

  async get(userId, id) {
    const row = await this.db.prepare(
      `SELECT ${COLUMNS.join(", ")} FROM subject_alert_rules WHERE id = ? AND user_id = ?`
    ).bind(id, userId).first();
    return row ? fromRow(row) : null;
  }

  async insert(rule) {
    const row = toRow(rule);
    const cols = Object.keys(row);
    // A primary-key collision throws, like MemoryRuleRepo's "duplicate id".
    await this.db.prepare(
      `INSERT INTO subject_alert_rules (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
    ).bind(...cols.map((c) => row[c])).run();
  }

  async update(userId, id, expected, patch) {
    const row = toRow(patch);
    // Identity and ownership never change through an update.
    delete row.id; delete row.user_id; delete row.created_at;
    const cols = Object.keys(row);
    if (!cols.length) return false;
    const res = await this.db.prepare(
      `UPDATE subject_alert_rules SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND user_id = ? AND version = ?`
    ).bind(...cols.map((c) => row[c]), id, userId, expected).run();
    return (res?.meta?.changes ?? 0) === 1;
  }

  async remove(userId, id) {
    const res = await this.db.prepare("DELETE FROM subject_alert_rules WHERE id = ? AND user_id = ?").bind(id, userId).run();
    return (res?.meta?.changes ?? 0) === 1;
  }

  async countForUser(userId) {
    const r = await this.db.prepare("SELECT COUNT(*) AS n FROM subject_alert_rules WHERE user_id = ?").bind(userId).first();
    return Number(r?.n ?? 0);
  }

  /** Account export (#255): the user's rules, channel ids only. */
  async exportForUser(userId) {
    return this.list(userId);
  }

  /** Account deletion: removes every rule of the user, independent of FK enforcement. */
  async deleteForUser(userId) {
    const res = await this.db.prepare("DELETE FROM subject_alert_rules WHERE user_id = ?").bind(userId).run();
    return res?.meta?.changes ?? 0;
  }
}
