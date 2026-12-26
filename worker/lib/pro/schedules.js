// worker/lib/pro/schedules.js
// ----------------------------------------------------------------------------
// Recurring Pro review drafts (#782). Server scheduling is a separate grant
// (consent scope "sync"); on-device reminders need none of this. A period of a
// schedule has one outcome, whatever the schedule version: a draft, a skip, or
// "paused" when the whole period closed during a pause. Duplicate ticks, DST
// transitions, pause and resume never add a second one.
// Never approves and never sends.
//
//   periodOf(instant, cadence, tz)    → { key, start, cutoff }   the period that has just closed
//   tick(db, { now, permitted(schedule) → { ok, reason }, createDraft(schedule, period) → draft_id })
//   setState(db, { schedule_id, owner_user_id, action: pause|resume|cancel|skip, period_key?, now })
//   status(db, { schedule_id, owner_user_id, now })   last successful cutoff and missed periods, no "continuous" claim
//   findDraft(db, { draft_id, owner_user_id })        the owner's prepared draft with its schedule, or null
// ----------------------------------------------------------------------------

import { CADENCES, PERIOD_KEY, closedPeriods, localMidnight, periodOf } from "../../../assets/js/pro/periods.js";

export { CADENCES, PERIOD_KEY, localMidnight, periodOf };

export async function createSchedule(db, { schedule_id, book_id, owner_user_id, cadence, tz, template_id, now }) {
  if (!CADENCES.includes(cadence)) return { ok: false, reason: "invalid_cadence" };
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { return { ok: false, reason: "invalid_tz" }; }
  await db.prepare(`INSERT INTO pro_schedules (schedule_id, book_id, owner_user_id, version, cadence, tz, template_id, state, created_at, updated_at) VALUES (?,?,?,1,?,?,?, 'active', ?, ?)`)
    .bind(schedule_id, book_id, owner_user_id, cadence, tz, template_id, now, now).run();
  return { ok: true };
}

/**
 * One bounded pass over active schedules after `after`. `next` is where the
 * following pass starts, or null at the end of the list.
 */
const CLAIM_TTL_MS = 10 * 60e3;
/** A period a run has claimed and not finished. */
const OPEN_CLAIM = "state = 'draft_created' AND draft_id IS NULL";
/** Records an outcome only when the period has none under any version of the schedule. */
const claim = (db, s, { key, cutoff }, state, now) => db.prepare(`INSERT OR IGNORE INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, created_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (SELECT 1 FROM pro_schedule_periods WHERE book_id = ?3 AND schedule_id = ?1 AND period_key = ?4)`)
  .bind(s.schedule_id, s.version, s.book_id, key, cutoff, state, now);

export async function tick(db, { now, permitted, createDraft, limit = 50, after = "" }) {
  const out = { created: 0, existing: 0, paused: 0, failed: 0, next: null };
  const rows = (await db.prepare(`SELECT * FROM pro_schedules WHERE state = 'active' AND schedule_id > ? ORDER BY schedule_id LIMIT ?`).bind(after, limit).all()).results;
  if (rows.length === limit) out.next = rows.at(-1).schedule_id;
  for (const s of rows) {
    const per = periodOf(now, s.cadence, s.tz);
    let perm;
    try { perm = await permitted(s); }
    // A permission that cannot be read pauses nothing: the schedule stays active and the next run asks again.
    catch { out.failed++; continue; }
    if (!perm.ok) {
      // A revoked permission or a downgrade pauses the next job; history is untouched.
      await db.prepare(`UPDATE pro_schedules SET state = 'paused', paused_reason = ?, updated_at = ? WHERE schedule_id = ? AND state = 'active'`).bind(perm.reason, now, s.schedule_id).run();
      out.paused++;
      continue;
    }
    let version = s.version;
    if ((await claim(db, s, per, "draft_created", now).run()).meta.changes !== 1) {
      // A period claimed by a run that died before recording its draft is retried once the claim is stale.
      const p = await db.prepare(`SELECT schedule_version, created_at FROM pro_schedule_periods WHERE schedule_id = ?1 AND book_id = ?2 AND period_key = ?3 AND ${OPEN_CLAIM}
          AND NOT EXISTS (SELECT 1 FROM pro_schedule_periods WHERE schedule_id = ?1 AND book_id = ?2 AND period_key = ?3 AND NOT (${OPEN_CLAIM}))`)
        .bind(s.schedule_id, s.book_id, per.key).first();
      const stale = p && Date.parse(now) - Date.parse(p.created_at) > CLAIM_TTL_MS;
      const reclaimed = stale && (await db.prepare(`UPDATE pro_schedule_periods SET created_at = ? WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ? AND ${OPEN_CLAIM} AND created_at = ?`)
        .bind(now, s.schedule_id, p.schedule_version, s.book_id, per.key, p.created_at).run()).meta.changes === 1;
      if (!reclaimed) { out.existing++; continue; }
      version = p.schedule_version;
    }
    let draft_id;
    try { draft_id = await createDraft(s, per); }
    catch {
      // Release the claim so the next tick retries this period; status() reports it as missed meanwhile.
      await db.prepare(`DELETE FROM pro_schedule_periods WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ? AND ${OPEN_CLAIM}`)
        .bind(s.schedule_id, version, s.book_id, per.key).run();
      out.failed++;
      continue;
    }
    // The owner may have skipped the period while it was being prepared: the skip stands.
    const [kept] = await db.batch([
      db.prepare(`UPDATE pro_schedule_periods SET draft_id = ? WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ? AND ${OPEN_CLAIM}`).bind(draft_id, s.schedule_id, version, s.book_id, per.key),
      db.prepare(`UPDATE pro_schedules SET last_success_cutoff = ?, updated_at = CASE state WHEN 'active' THEN ? ELSE updated_at END WHERE schedule_id = ? AND EXISTS (SELECT 1 FROM pro_schedule_periods WHERE schedule_id = ? AND draft_id = ?)`).bind(per.cutoff, now, s.schedule_id, s.schedule_id, draft_id),
    ]);
    if (kept.meta.changes !== 1) { out.existing++; continue; }
    out.created++;
  }
  return out;
}

export async function setState(db, { schedule_id, owner_user_id, action, period_key, now }) {
  const s = await db.prepare(`SELECT * FROM pro_schedules WHERE schedule_id = ? AND owner_user_id = ?`).bind(schedule_id, owner_user_id).first();
  if (!s) return { ok: false, status: 404, reason: "not_found" };
  if (s.state === "cancelled") return { ok: false, status: 409, reason: "cancelled" };
  if (action === "skip") {
    if (!period_key) return { ok: false, status: 400, reason: "period_required" };
    const at = [schedule_id, s.book_id, period_key];
    await db.batch([
      claim(db, s, { key: period_key, cutoff: "" }, "skipped", now),
      db.prepare(`UPDATE pro_schedule_periods SET state = 'skipped' WHERE schedule_id = ? AND book_id = ? AND period_key = ? AND ${OPEN_CLAIM}`).bind(...at),
    ]);
    // A draft that is already there cannot be skipped, and is not reported as skipped.
    if (await db.prepare(`SELECT 1 AS x FROM pro_schedule_periods WHERE schedule_id = ? AND book_id = ? AND period_key = ? AND draft_id IS NOT NULL`).bind(...at).first()) return { ok: false, status: 409, reason: "already_prepared" };
    return { ok: true, state: s.state, skipped: period_key };
  }
  const to = { pause: "paused", resume: "active", cancel: "cancelled" }[action];
  if (!to) return { ok: false, status: 400, reason: "invalid_action" };
  if (to === s.state) return { ok: true, state: to };   // a repeated request changes nothing
  // Periods that closed during the pause are recorded as paused, not missed. After a resume the latest one is still due.
  const during = s.state === "paused" ? closedPeriods(s.updated_at, now, s.cadence, s.tz) : [];
  if (to === "active" && during[0]?.key === periodOf(now, s.cadence, s.tz).key) during.shift();
  await db.batch([
    ...during.map((p) => claim(db, s, p, "paused", now)),
    db.prepare(`UPDATE pro_schedules SET state = ?, paused_reason = NULL, version = version + ?, updated_at = ? WHERE schedule_id = ?`).bind(to, action === "resume" ? 1 : 0, now, schedule_id),
  ]);
  return { ok: true, state: to };
}

/** Missed periods named in one answer; older ones are only counted. */
export const MISSED_SHOWN = 6;
const RUN_EVERY_MS = 864e5;

export async function status(db, { schedule_id, owner_user_id, now }) {
  const s = await db.prepare(`SELECT * FROM pro_schedules WHERE schedule_id = ? AND owner_user_id = ?`).bind(schedule_id, owner_user_id).first();
  if (!s) return null;
  const periods = (await db.prepare(`SELECT period_key, state, cutoff, draft_id FROM pro_schedule_periods WHERE schedule_id = ? ORDER BY period_key`).bind(schedule_id).all()).results;
  const settled = new Set(periods.filter((p) => p.state !== "draft_created" || p.draft_id != null).map((p) => p.period_key));
  // A stopped schedule is judged up to the moment it stopped. The first run also prepares the period that closed before the
  // schedule was made; that one is missed only once the daily run has had its turn.
  const active = s.state === "active";
  const closed = closedPeriods(s.created_at, active ? now : s.updated_at, s.cadence, s.tz).map((p) => p.key);
  if (active && !closed.length && Date.parse(now) - Date.parse(s.created_at) >= RUN_EVERY_MS) closed.push(periodOf(now, s.cadence, s.tz).key);
  const missed = closed.filter((key) => !settled.has(key));
  return {
    schedule_id, state: s.state, paused_reason: s.paused_reason, cadence: s.cadence, tz: s.tz, version: s.version, template_id: s.template_id,
    last_success_cutoff: s.last_success_cutoff, missed: missed.slice(0, MISSED_SHOWN).reverse(), missed_earlier: Math.max(0, missed.length - MISSED_SHOWN), periods,
    note: "Drafts are prepared once per period. Nothing is monitored between runs, approved or sent automatically.",
  };
}

export const findDraft = (db, { draft_id, owner_user_id }) => db.prepare(`SELECT p.draft_id, p.period_key, p.cutoff, s.book_id, s.owner_user_id, s.cadence, s.tz, s.template_id
    FROM pro_schedule_periods p JOIN pro_schedules s ON s.schedule_id = p.schedule_id AND s.book_id = p.book_id WHERE p.draft_id = ? AND p.state = 'draft_created' AND s.owner_user_id = ?`).bind(draft_id, owner_user_id).first();
