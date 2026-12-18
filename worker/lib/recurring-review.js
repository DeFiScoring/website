// worker/lib/recurring-review.js — recurring AI review consent (#861).
// ----------------------------------------------------------------------------
// A schedule for PAID analysis, separate from included deterministic
// monitoring. One consent names book, payer, model set, per-run maximum,
// period ceiling, weekly recurrence (weekday + local time + IANA timezone),
// end date and permitted data categories.
//
//   - Wider scope, a higher price or a higher cap needs a new confirmation.
//   - Every execution revalidates grants, plan, book and budget.
//   - One paid review per local period (ISO week). Repeated clock events,
//     DST transitions and restored jobs claim the same period key, so they
//     cannot trigger a second paid run. Missed occurrences are skipped, not
//     caught up: at most one run per tick.
//   - A depleted budget skips AI only: alerts and the local draft continue and
//     one nonbillable notice is recorded per period.
//   - Drafts are created unissued and unsent.
// ----------------------------------------------------------------------------

const DAY = 86_400_000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  const o = Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { y: +o.year, m: +o.month, d: +o.day, hh: +o.hour, mm: +o.minute, wd: o.weekday.toLowerCase().slice(0, 3) };
}

/** UTC instant of a local wall time. A nonexistent time (spring forward) moves to the next valid minute. */
export function zonedToUtc(y, m, d, hh, mm, tz) {
  const want = Date.UTC(y, m - 1, d, hh, mm);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(t, tz);
    const off = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm) - t;
    t = want - off;
  }
  const p = parts(t, tz);
  const ok = p.y === y && p.m === m && p.d === d && p.hh === hh && p.mm === mm;
  if (ok) {
    // Fall back: the same wall time can occur twice; take the first.
    const earlier = t - 3_600_000;
    const pe = parts(earlier, tz);
    if (pe.y === y && pe.m === m && pe.d === d && pe.hh === hh && pe.mm === mm) return { utc: earlier, adjusted: 'repeated_time_first' };
    return { utc: t, adjusted: null };
  }
  // Nonexistent local time: scan forward from 3 h earlier for the first valid minute at or after it, same date.
  for (let c = t - 3 * 3_600_000; c <= t + 3 * 3_600_000; c += 60_000) {
    const pc = parts(c, tz);
    if (pc.y === y && pc.m === m && pc.d === d && (pc.hh > hh || (pc.hh === hh && pc.mm >= mm))) return { utc: c, adjusted: 'nonexistent_time_moved' };
  }
  return { utc: t, adjusted: 'unresolved' };
}

/** ISO week key of a local date: the paid period. */
export function periodKey(ms, tz) {
  const p = parts(ms, tz);
  const date = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const dow = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dow + 3);
  const firstThu = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((date - firstThu) / DAY - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function validateConsent(c) {
  const need = ['consent_id', 'version', 'book_id', 'payer_id', 'models', 'max_per_run_nano', 'period_ceiling_nano', 'weekday', 'local_time', 'timezone', 'end_date', 'data_categories', 'rate_revision'];
  for (const k of need) if (c[k] === undefined || c[k] === null) return { ok: false, code: 'missing_' + k };
  if (!WEEKDAYS.includes(c.weekday)) return { ok: false, code: 'invalid_weekday' };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.local_time)) return { ok: false, code: 'invalid_local_time' };
  try { new Intl.DateTimeFormat('en', { timeZone: c.timezone }); } catch { return { ok: false, code: 'invalid_timezone' }; }
  if (BigInt(c.max_per_run_nano) > BigInt(c.period_ceiling_nano)) return { ok: false, code: 'run_max_above_ceiling' };
  return { ok: true };
}

/** Does `next` need a fresh confirmation compared with `prev`? */
export function changeNeedsConfirmation(prev, next, rates) {
  const reasons = [];
  if (next.book_id !== prev.book_id) reasons.push('different_book');
  if (next.payer_id !== prev.payer_id) reasons.push('different_payer');
  if (next.models.some((m) => !prev.models.includes(m))) reasons.push('wider_model_set');
  if (next.data_categories.some((d) => !prev.data_categories.includes(d))) reasons.push('wider_data_scope');
  if (BigInt(next.max_per_run_nano) > BigInt(prev.max_per_run_nano)) reasons.push('higher_run_cap');
  if (BigInt(next.period_ceiling_nano) > BigInt(prev.period_ceiling_nano)) reasons.push('higher_period_ceiling');
  if (rates && rates(next.rate_revision) > rates(prev.rate_revision)) reasons.push('price_increase');
  return { required: reasons.length > 0, reasons };
}

/** Occurrences of a consent between two UTC instants (inclusive start, exclusive end). */
export function occurrences(c, fromMs, toMs) {
  const out = [];
  const [hh, mm] = c.local_time.split(':').map(Number);
  const endMs = Date.parse(c.end_date + 'T23:59:59Z');
  for (let t = fromMs - 2 * DAY; t < toMs + 2 * DAY; t += DAY) {
    const p = parts(t, c.timezone);
    if (p.wd !== c.weekday) continue;
    const z = zonedToUtc(p.y, p.m, p.d, hh, mm, c.timezone);
    if (z.utc >= fromMs && z.utc < toMs && z.utc <= endMs && !out.some((o) => o.utc === z.utc)) out.push({ utc: z.utc, local: `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${c.local_time} ${c.timezone}`, adjusted: z.adjusted, period: periodKey(z.utc, c.timezone) });
  }
  return out.sort((a, b) => a.utc - b.utc);
}

export function emptyScheduleState() { return { status: 'active', claimed: new Map(), notices: [], runs: [], drafts: [], last_tick: null, paused_reason: null }; }

/**
 * One scheduler tick (cron, alarm or a restored job). env:
 *   { grants_ok, plan_ok, book_version, billing_evidence_ok, data_ok, budget_ok, reserve(key, max), now }
 */
export function tick(st, c, env) {
  const now = env.now;
  if (st.status !== 'active') return { action: 'none', reason: st.status };
  if (now > Date.parse(c.end_date + 'T23:59:59Z')) { st.status = 'ended'; return { action: 'none', reason: 'end_date' }; }
  const since = st.last_tick ?? now - 8 * DAY;
  const due = occurrences(c, since, now + 1);
  st.last_tick = now;
  if (!due.length) return { action: 'none', reason: 'not_due' };
  // Only the latest due occurrence runs; older ones are recorded as skipped (no catch-up burst).
  const latest = due[due.length - 1];
  const skipped = due.slice(0, -1).map((o) => o.local);
  const key = `${c.consent_id}:v${c.version}:${latest.period}`;
  if (st.claimed.has(key)) return { action: 'none', reason: 'period_already_claimed', key, skipped };
  // Revalidate everything on every execution.
  const pause = !env.plan_ok ? 'plan_downgraded' : !env.grants_ok ? 'permission_withdrawn' : !env.data_ok ? 'data_denied'
    : env.book_version !== c.book_version ? 'book_changed' : !env.billing_evidence_ok ? 'billing_evidence_missing' : null;
  if (pause) { st.status = 'paused'; st.paused_reason = pause; return { action: 'paused', reason: pause }; }
  st.claimed.set(key, { at: now, occurrence: latest.local });
  // Included monitoring and the local draft always continue.
  const draft = { id: `draft:${key}`, issued: false, sent: false, ai_section: null };
  st.drafts.push(draft);
  if (!env.budget_ok) {
    draft.ai_section = { state: 'skipped', reason: 'budget_depleted' };
    st.notices.push({ key, kind: 'ai_skipped_budget', billable: false });
    return { action: 'ai_skipped', key, draft: draft.id, alerts: 'continued', skipped };
  }
  const r = env.reserve(key, BigInt(c.max_per_run_nano));
  if (!r.ok) {
    draft.ai_section = { state: 'skipped', reason: r.code };
    st.notices.push({ key, kind: 'ai_skipped_' + r.code, billable: false });
    return { action: 'ai_skipped', key, reason: r.code, draft: draft.id, skipped };
  }
  draft.ai_section = { state: 'reserved', job_id: r.job.job_id };
  st.runs.push({ key, job_id: r.job.job_id });
  return { action: 'reserved', key, job_id: r.job.job_id, draft: draft.id, skipped };
}

export function pause(st) { if (st.status === 'active') { st.status = 'paused'; st.paused_reason = 'user'; } return st.status; }
export function resume(st, { reconfirmed = false } = {}) {
  if (st.status !== 'paused') return { ok: false, code: 'not_paused' };
  if (st.paused_reason !== 'user' && !reconfirmed) return { ok: false, code: 'reconfirmation_required', reason: st.paused_reason };
  st.status = 'active'; st.paused_reason = null;
  return { ok: true };
}
export function cancel(st) { st.status = 'canceled'; return st.status; }

/** Next eligible occurrence (preview). */
export function nextEligible(st, c, now) {
  if (st.status !== 'active') return { next: null, reason: st.status };
  const o = occurrences(c, now, now + 15 * DAY).find((x) => !st.claimed.has(`${c.consent_id}:v${c.version}:${x.period}`));
  return { next: o ?? null };
}
