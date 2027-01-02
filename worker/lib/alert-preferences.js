/**
 * worker/lib/alert-preferences.js — alert delivery preferences (#228):
 * validation and the D1 store on `alert_preferences` (migration 0060).
 *
 * The stored shape is exactly what quietState() in alert-delivery.js reads:
 *   { timezone, quiet_start "HH:MM", quiet_end "HH:MM", days?: [0..6],
 *     bypass_severity?: "critical"|"warning"|null,
 *     channels?: { [channel_id]: { quiet: false } | { quiet_start, quiet_end, days? } } }
 *
 * Rules (test/alert-preferences.mjs):
 *   - An unknown IANA zone is refused here (422 fields.timezone). The
 *     delivery-time fallback to UTC (tz_fallback) is for rows written before
 *     validation existed; it is never reached through this store.
 *   - Start and end are both set or both empty. Equal start and end is
 *     refused, because it would read as "no quiet period" while looking like
 *     one.
 *   - A per-channel override names a channel the user owns; an unknown id is
 *     refused, never stored silently.
 *   - Writes take the version the client read (If-Match). A stale version is
 *     409 with the current version. The first write expects version 0.
 *   - No preference row means no quiet period: deliveries go out as they
 *     happen. GET says so with `configured: false`, so the UI never shows a
 *     quiet period that is not stored.
 */

import { SEVERITY } from "./alert-delivery.js";

export const ALERT_PREFERENCES_VERSION = "1.0.0";
export const MAX_CHANNEL_OVERRIDES = 20;

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const BYPASS = Object.freeze(Object.keys(SEVERITY).filter((k) => k !== "info"));   // warning, critical

export function validTimeZone(tz) {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

function quietWindow(src, fields, prefix) {
  const s = src.quiet_start ?? null, e = src.quiet_end ?? null;
  const blank = (v) => v == null || v === "";
  if (blank(s) && blank(e)) return {};
  if (blank(s) || !HM.test(s)) { fields[prefix + "quiet_start"] = "invalid_time"; return null; }
  if (blank(e) || !HM.test(e)) { fields[prefix + "quiet_end"] = "invalid_time"; return null; }
  if (s === e) { fields[prefix + "quiet_end"] = "equals_start"; return null; }
  const out = { quiet_start: s, quiet_end: e };
  if (src.days != null) {
    const d = src.days;
    if (!Array.isArray(d) || !d.length || d.length > 7 || d.some((x) => !Number.isInteger(x) || x < 0 || x > 6) || new Set(d).size !== d.length) {
      fields[prefix + "days"] = "invalid"; return null;
    }
    out.days = [...d].sort((a, b) => a - b);
  }
  return out;
}

/**
 * body: the preferences object. channels: the user's channels [{ id }].
 * stored: the preferences now stored. A channel named there that has since
 * been removed is dropped, so that it cannot block every later save.
 * Returns { ok: true, prefs } or { ok: false, status: 422, error: "invalid_preferences", fields }.
 */
export function validatePreferences(body, { channels = [], stored = null } = {}) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!b) return { ok: false, status: 422, error: "invalid_preferences", fields: { body: "object_required" } };
  const fields = {};
  const prefs = {};
  if (!validTimeZone(b.timezone)) fields.timezone = "unknown_time_zone";
  else prefs.timezone = b.timezone;
  const w = quietWindow(b, fields, "");
  if (w) Object.assign(prefs, w);
  if (b.bypass_severity != null && b.bypass_severity !== "") {
    if (!BYPASS.includes(b.bypass_severity)) fields.bypass_severity = "invalid";
    else prefs.bypass_severity = b.bypass_severity;
  }
  if (b.channels != null) {
    if (typeof b.channels !== "object" || Array.isArray(b.channels)) fields.channels = "invalid";
    else {
      const ids = Object.keys(b.channels);
      if (ids.length > MAX_CHANNEL_OVERRIDES) fields.channels = "too_many";
      else {
        const out = {};
        for (const id of ids) {
          if (!channels.some((c) => c.id === id)) { if (stored?.channels && Object.hasOwn(stored.channels, id)) continue; fields["channels." + id] = "unknown_channel"; continue; }
          const o = b.channels[id];
          if (!o || typeof o !== "object") { fields["channels." + id] = "invalid"; continue; }
          if (o.quiet === false) { out[id] = { quiet: false }; continue; }
          const cw = quietWindow(o, fields, `channels.${id}.`);
          if (cw && cw.quiet_start) out[id] = cw;
          else if (cw) fields[`channels.${id}`] = "empty_override";
        }
        if (Object.keys(out).length) prefs.channels = out;
      }
    }
  }
  if (Object.keys(fields).length) return { ok: false, status: 422, error: "invalid_preferences", fields };
  return { ok: true, prefs };
}

export class D1AlertPreferences {
  constructor(db, { clock = Date.now } = {}) {
    if (!db || typeof db.prepare !== "function") throw new TypeError("D1 database required");
    this.db = db; this.clock = clock;
  }

  /** { configured, version, prefs, updated_at }. version 0 when nothing is stored. */
  async get(userId) {
    const row = await this.db.prepare("SELECT prefs_json, version, updated_at FROM alert_preferences WHERE user_id = ?").bind(userId).first();
    if (!row) return { configured: false, version: 0, prefs: null, updated_at: null };
    let prefs = null;
    try { prefs = JSON.parse(row.prefs_json); } catch { prefs = null; }
    return { configured: prefs != null, version: row.version, prefs, updated_at: row.updated_at };
  }

  /**
   * Writes validated prefs if the stored version is `expected` (0 = none yet).
   * Returns { ok: true, version } or { ok: false, status: 409, error: "stale_version", current_version }.
   */
  async put(userId, prefs, expected) {
    const now = this.clock();
    const json = JSON.stringify(prefs);
    let res;
    if (expected === 0) {
      res = await this.db.prepare(
        "INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(user_id) DO NOTHING"
      ).bind(userId, json, now).run();
    } else {
      res = await this.db.prepare(
        "UPDATE alert_preferences SET prefs_json = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?"
      ).bind(json, now, userId, expected).run();
    }
    if ((res?.meta?.changes ?? 0) === 1) return { ok: true, version: expected + 1 };
    const cur = await this.get(userId);
    return { ok: false, status: 409, error: "stale_version", current_version: cur.version };
  }

  async remove(userId) {
    const res = await this.db.prepare("DELETE FROM alert_preferences WHERE user_id = ?").bind(userId).run();
    return (res?.meta?.changes ?? 0) === 1;
  }

  async exportForUser(userId) {
    const g = await this.get(userId);
    return g.configured ? { prefs: g.prefs, version: g.version, updated_at: g.updated_at } : null;
  }

  async deleteForUser(userId) { return (await this.remove(userId)) ? 1 : 0; }
}
