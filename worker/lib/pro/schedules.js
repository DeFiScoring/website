// worker/lib/pro/schedules.js
// ----------------------------------------------------------------------------
// Recurring Pro review drafts (#782). Server scheduling is a separate grant
// (consent scope "sync"); on-device reminders need none of this. A tick
// creates at most one draft per (book, schedule, schedule version, period):
// the primary key makes duplicate ticks and DST transitions idempotent.
// Never approves and never sends.
//
//   periodOf(instant, cadence, tz)    → { key, start, cutoff }   the period that has just closed
//   tick(db, { now, permitted(schedule) → { ok, reason }, createDraft(schedule, period) → draft_id })
//   setState(db, { schedule_id, owner_user_id, action: pause|resume|cancel|skip, period_key?, now })
//   status(db, schedule_id)           last successful cutoff and missed periods, no "continuous" claim
// ----------------------------------------------------------------------------

export const CADENCES = Object.freeze(["weekly", "monthly", "quarterly"]);
export const PERIOD_KEY = /^\d{4}-(?:W\d{2}|Q[1-4]|\d{2})$/;

function localParts(ms, tz) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
  return p;
}
function offsetMs(ms, tz) {
  const p = localParts(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** UTC instant of local midnight on y-m-d in tz (exact across DST changes). */
export function localMidnight(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);
  return t;
}

function isoWeek(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const wy = t.getUTCFullYear();
  const first = new Date(Date.UTC(wy, 0, 4));
  const wk = 1 + Math.round(((t - first) / 864e5 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return { wy, wk };
}

/** The most recently closed period at `now`; its cutoff is the local start of the current period. */
export function periodOf(now, cadence, tz) {
  const ms = typeof now === "string" ? Date.parse(now) : now;
  const p = localParts(ms, tz);
  let cur, prevKey;
  if (cadence === "monthly") {
    cur = [p.year, p.month, 1];
    const py = p.month === 1 ? p.year - 1 : p.year, pm = p.month === 1 ? 12 : p.month - 1;
    prevKey = `${py}-${String(pm).padStart(2, "0")}`;
  } else if (cadence === "quarterly") {
    const q = Math.floor((p.month - 1) / 3);
    cur = [p.year, q * 3 + 1, 1];
    prevKey = q === 0 ? `${p.year - 1}-Q4` : `${p.year}-Q${q}`;
  } else if (cadence === "weekly") {
    const dow = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7; // Monday = 0
    const mon = new Date(Date.UTC(p.year, p.month - 1, p.day - dow));
    cur = [mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate()];
    const prev = new Date(Date.UTC(cur[0], cur[1] - 1, cur[2] - 7));
    const { wy, wk } = isoWeek(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate());
    prevKey = `${wy}-W${String(wk).padStart(2, "0")}`;
  } else throw new RangeError(`unknown cadence ${cadence}`);
  const cutoff = new Date(localMidnight(cur[0], cur[1], cur[2], tz)).toISOString();
  return { key: prevKey, cutoff };
}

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
    const ins = await db.prepare(`INSERT OR IGNORE INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, created_at) VALUES (?,?,?,?,?, 'draft_created', ?)`)
      .bind(s.schedule_id, s.version, s.book_id, per.key, per.cutoff, now).run();
    if (ins.meta.changes !== 1) {
      // A period claimed by a run that died before recording its draft is retried once the claim is stale.
      const p = await db.prepare(`SELECT state, draft_id, created_at FROM pro_schedule_periods WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ?`)
        .bind(s.schedule_id, s.version, s.book_id, per.key).first();
      const stale = p && p.state === "draft_created" && p.draft_id == null && Date.parse(now) - Date.parse(p.created_at) > CLAIM_TTL_MS;
      const reclaimed = stale && (await db.prepare(`UPDATE pro_schedule_periods SET created_at = ? WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ? AND draft_id IS NULL AND created_at = ?`)
        .bind(now, s.schedule_id, s.version, s.book_id, per.key, p.created_at).run()).meta.changes === 1;
      if (!reclaimed) { out.existing++; continue; }
    }
    let draft_id;
    try { draft_id = await createDraft(s, per); }
    catch {
      // Release the claim so the next tick retries this period; status() reports it as missed meanwhile.
      await db.prepare(`DELETE FROM pro_schedule_periods WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ? AND draft_id IS NULL`)
        .bind(s.schedule_id, s.version, s.book_id, per.key).run();
      out.failed++;
      continue;
    }
    await db.batch([
      db.prepare(`UPDATE pro_schedule_periods SET draft_id = ? WHERE schedule_id = ? AND schedule_version = ? AND book_id = ? AND period_key = ?`).bind(draft_id, s.schedule_id, s.version, s.book_id, per.key),
      db.prepare(`UPDATE pro_schedules SET last_success_cutoff = ?, updated_at = ? WHERE schedule_id = ?`).bind(per.cutoff, now, s.schedule_id),
    ]);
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
    await db.prepare(`INSERT OR IGNORE INTO pro_schedule_periods (schedule_id, schedule_version, book_id, period_key, cutoff, state, created_at) VALUES (?,?,?,?, '', 'skipped', ?)`)
      .bind(schedule_id, s.version, s.book_id, period_key, now).run();
    return { ok: true, state: s.state, skipped: period_key };
  }
  const to = { pause: "paused", resume: "active", cancel: "cancelled" }[action];
  if (!to) return { ok: false, status: 400, reason: "invalid_action" };
  // Resuming starts a new schedule version so a period skipped while paused is not back-filled silently.
  const bump = action === "resume" ? 1 : 0;
  await db.prepare(`UPDATE pro_schedules SET state = ?, paused_reason = NULL, version = version + ?, updated_at = ? WHERE schedule_id = ?`).bind(to, bump, now, schedule_id).run();
  return { ok: true, state: to };
}

export async function status(db, { schedule_id, owner_user_id, now }) {
  const s = await db.prepare(`SELECT * FROM pro_schedules WHERE schedule_id = ? AND owner_user_id = ?`).bind(schedule_id, owner_user_id).first();
  if (!s) return null;
  const periods = (await db.prepare(`SELECT period_key, state, cutoff, draft_id FROM pro_schedule_periods WHERE schedule_id = ? ORDER BY period_key`).bind(schedule_id).all()).results;
  const due = periodOf(now, s.cadence, s.tz);
  const done = (p) => p.period_key === due.key && (p.state !== "draft_created" || p.draft_id != null);
  const missed = s.state === "active" && !periods.some(done) ? [due.key] : [];
  return {
    schedule_id, state: s.state, paused_reason: s.paused_reason, cadence: s.cadence, tz: s.tz, version: s.version,
    last_success_cutoff: s.last_success_cutoff, missed, periods,
    note: "Drafts are prepared once per period. Nothing is monitored between runs, approved or sent automatically.",
  };
}
