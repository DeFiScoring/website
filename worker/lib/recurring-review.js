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

import { PRICE_BOOK } from './usage-pricebook.js';

const DAY = 86_400_000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HOUR = 3_600_000;
const dateKey = ({ y, m, d }) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function formatter(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
}

function parts(ms, f) {
  const o = Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { y: +o.year, m: +o.month, d: +o.day, hh: +o.hour, mm: +o.minute, wd: o.weekday.toLowerCase().slice(0, 3) };
}

/** UTC instant of a local wall time. A nonexistent time (spring forward) moves to the next valid minute. */
export function zonedToUtc(y, m, d, hh, mm, tz) {
  return wallTime(y, m, d, hh, mm, formatter(tz));
}

function wallTime(y, m, d, hh, mm, f) {
  const want = Date.UTC(y, m - 1, d, hh, mm);
  const offsets = new Set([-DAY, 0, DAY].map((step) => {
    const sample = want + step;
    const p = parts(sample, f);
    return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm) - sample;
  }));
  const candidates = [...offsets].map((offset) => want - offset).sort((a, b) => a - b);
  const matches = candidates.filter((instant) => {
    const p = parts(instant, f);
    return p.y === y && p.m === m && p.d === d && p.hh === hh && p.mm === mm;
  });
  if (matches.length) return { utc: matches[0], adjusted: matches.length > 1 ? 'repeated_time_first' : null };
  // Skip a date that never occurs. A gap on a date that exists moves to its first valid minute.
  for (let c = candidates[0] - HOUR; c <= candidates.at(-1) + HOUR; c += 60_000) {
    const pc = parts(c, f);
    if (pc.y === y && pc.m === m && pc.d === d && (pc.hh > hh || (pc.hh === hh && pc.mm >= mm))) return { utc: c, adjusted: 'nonexistent_time_moved' };
  }
  return { utc: null, adjusted: 'unresolved' };
}

/** ISO week key of a local date: the paid period. */
export function periodKey(ms, tz) {
  const p = parts(ms, formatter(tz));
  const date = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const dow = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dow + 3);
  const firstThu = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((date - firstThu) / DAY - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function validateConsent(c) {
  if (!c || typeof c !== 'object') return { ok: false, code: 'incomplete_consent' };
  const need = ['consent_id', 'version', 'book_id', 'payer_id', 'models', 'max_per_run_nano', 'period_ceiling_nano', 'weekday', 'local_time', 'timezone', 'end_date', 'data_categories', 'rate_revision'];
  for (const k of need) if (c[k] === undefined || c[k] === null) return { ok: false, code: 'missing_' + k };
  for (const id of ['consent_id', 'book_id', 'payer_id', 'rate_revision', 'timezone']) if (typeof c[id] !== 'string' || !c[id].trim()) return { ok: false, code: 'invalid_' + id };
  if (!Number.isSafeInteger(c.version) || c.version < 1) return { ok: false, code: 'invalid_version' };
  if (!(typeof c.book_version === 'string' && c.book_version.trim()) && !(Number.isSafeInteger(c.book_version) && c.book_version >= 0)) return { ok: false, code: 'invalid_book_version' };
  for (const field of ['models', 'data_categories']) {
    const values = c[field];
    if (!Array.isArray(values) || !values.length || values.some((s) => typeof s !== 'string' || !s.trim()) || new Set(values).size !== values.length) return { ok: false, code: 'invalid_' + field };
  }
  if (c.models.some((model) => !Object.hasOwn(PRICE_BOOK.models, model))) return { ok: false, code: 'model_not_in_price_book' };
  if (!WEEKDAYS.includes(c.weekday)) return { ok: false, code: 'invalid_weekday' };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.local_time)) return { ok: false, code: 'invalid_local_time' };
  try { new Intl.DateTimeFormat('en', { timeZone: c.timezone }); } catch { return { ok: false, code: 'invalid_timezone' }; }
  const date = new Date(`${c.end_date}T00:00:00Z`);
  if (typeof c.end_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.end_date) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== c.end_date) return { ok: false, code: 'invalid_end_date' };
  for (const field of ['max_per_run_nano', 'period_ceiling_nano']) {
    const amount = c[field];
    const type = typeof amount;
    if (!['bigint', 'string', 'number'].includes(type) || (type === 'number' && !Number.isSafeInteger(amount)) || !/^[1-9]\d*$/.test(String(amount))) return { ok: false, code: 'invalid_' + field };
  }
  if (BigInt(c.max_per_run_nano) > BigInt(c.period_ceiling_nano)) return { ok: false, code: 'run_max_above_ceiling' };
  return { ok: true };
}

/** Does `next` need a fresh confirmation compared with `prev`? */
export function changeNeedsConfirmation(prev, next, rates) {
  const reasons = [];
  if (next.book_id !== prev.book_id) reasons.push('different_book');
  if (next.book_version !== prev.book_version) reasons.push('book_changed');
  if (next.payer_id !== prev.payer_id) reasons.push('different_payer');
  if (next.models.some((m) => !prev.models.includes(m))) reasons.push('wider_model_set');
  if (next.data_categories.some((d) => !prev.data_categories.includes(d))) reasons.push('wider_data_scope');
  if (BigInt(next.max_per_run_nano) > BigInt(prev.max_per_run_nano)) reasons.push('higher_run_cap');
  if (BigInt(next.period_ceiling_nano) > BigInt(prev.period_ceiling_nano)) reasons.push('higher_period_ceiling');
  if (next.end_date > prev.end_date || next.weekday !== prev.weekday || next.local_time !== prev.local_time || next.timezone !== prev.timezone) reasons.push('schedule_changed');
  if (next.rate_revision !== prev.rate_revision) {
    const before = rates?.(prev.rate_revision), after = rates?.(next.rate_revision);
    if (before == null || after == null) reasons.push('price_changed');
    else if (after > before) reasons.push('price_increase');
  }
  return { required: reasons.length > 0, reasons };
}

/** Occurrences of a consent between two UTC instants (inclusive start, exclusive end). */
export function occurrences(c, fromMs, toMs) {
  const out = [];
  const f = formatter(c.timezone);
  const [hh, mm] = c.local_time.split(':').map(Number);
  const start = parts(fromMs, f), end = parts(toMs, f);
  for (let t = Date.UTC(start.y, start.m - 1, start.d); t <= Date.UTC(end.y, end.m - 1, end.d); t += DAY) {
    const d = new Date(t);
    if (WEEKDAYS[d.getUTCDay()] !== c.weekday || d.toISOString().slice(0, 10) > c.end_date) continue;
    const z = wallTime(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hh, mm, f);
    if (z.utc == null || z.utc < fromMs || z.utc >= toMs) continue;
    const p = parts(z.utc, f);
    out.push({ utc: z.utc, local: `${dateKey(p)} ${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')} ${c.timezone}`, adjusted: z.adjusted, period: periodKey(z.utc, c.timezone) });
  }
  return out.sort((a, b) => a.utc - b.utc);
}

/** The consent covers the entire end date in the selected timezone. */
export function consentEndsAt(c) {
  const last = Date.parse(`${c.end_date}T00:00:00Z`);
  for (const after of [1, 2]) {
    const d = new Date(last + after * DAY);
    const end = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, c.timezone);
    if (end.utc !== null) return end.utc;
  }
  return null;
}

export function emptyScheduleState() { return { status: 'active', claimed: new Map(), notices: [], runs: [], drafts: [], last_tick: null, paused_reason: null }; }

const claimKey = (consent, period) => `recurring:${consent.consent_id}:${period}`;
function hasClaim(st, c, period) {
  const prefix = `${c.consent_id}:v`, suffix = `:${period}`;
  return st.claimed.has(claimKey(c, period)) || [...st.claimed.keys()].some((key) => key.startsWith(prefix) && key.endsWith(suffix) && /^\d+$/.test(key.slice(prefix.length, -suffix.length)));
}

export function pauseReason(c, env) {
  return !env.grants_ok ? 'permission_withdrawn' : !env.plan_ok ? 'plan_downgraded' : !env.data_ok ? 'data_denied'
    : env.book_version !== c.book_version ? 'book_changed' : !env.billing_evidence_ok ? 'billing_evidence_missing'
      : env.tariff_ok === false || (env.rate_revision != null && env.rate_revision !== c.rate_revision) ? 'price_changed' : null;
}

/**
 * One scheduler tick (cron, alarm or a restored job). env:
 *   { grants_ok, plan_ok, book_version, billing_evidence_ok, data_ok, budget_ok, reserve(key, max), now }
 */
export function tick(st, c, env) {
  const now = env.now;
  if (['canceled', 'ended'].includes(st.status)) return { action: 'none', reason: st.status };
  if (now >= consentEndsAt(c)) { st.status = 'ended'; return { action: 'none', reason: 'end_date' }; }
  if (st.status !== 'active') return { action: 'none', reason: st.status };
  if (st.last_tick !== null && now < st.last_tick) return { action: 'none', reason: 'older_tick' };
  const pause = pauseReason(c, env);
  if (pause) { st.status = 'paused'; st.paused_reason = pause; return { action: 'paused', reason: pause }; }
  const since = Math.max(st.last_tick ?? now - 8 * DAY, env.accepted_at ?? -Infinity, now - 56 * DAY);
  const due = occurrences(c, since, now + 1);
  st.last_tick = now;
  if (!due.length) return { action: 'none', reason: 'not_due' };
  // Only the latest due occurrence runs; older ones are recorded as skipped (no catch-up burst).
  const latest = due[due.length - 1];
  const skipped = due.slice(0, -1).map((o) => o.local);
  const key = claimKey(c, latest.period);
  if (latest.period !== periodKey(now, c.timezone)) return { action: 'none', reason: 'missed_period', skipped: [...skipped, latest.local] };
  if (hasClaim(st, c, latest.period)) return { action: 'none', reason: 'period_already_claimed', key, skipped };
  st.claimed.set(key, { at: now, occurrence: latest.local });
  // Included monitoring and the local draft always continue.
  const draft = { id: `draft:${key}`, issued: false, sent: false, ai_section: null };
  st.drafts.push(draft);
  if (!env.budget_ok) {
    draft.ai_section = { state: 'skipped', reason: 'budget_depleted' };
    st.notices.push({ key, kind: 'ai_skipped_budget', billable: false });
    return { action: 'ai_skipped', key, reason: 'budget_depleted', draft: draft.id, alerts: 'continued', skipped };
  }
  const r = env.reserve(key, BigInt(c.max_per_run_nano), latest.period);
  if (!r.ok) {
    draft.ai_section = { state: 'skipped', reason: r.code };
    st.notices.push({ key, kind: 'ai_skipped_' + r.code, billable: false });
    return { action: 'ai_skipped', key, reason: r.code, draft: draft.id, alerts: 'continued', skipped };
  }
  if (r.replay) {
    draft.ai_section = { state: 'reconciled', job_id: r.job.job_id };
    if (!st.runs.some((run) => run.key === key)) st.runs.push({ key, job_id: r.job.job_id });
    return { action: 'none', reason: 'period_already_reserved', key, draft: draft.id, skipped };
  }
  draft.ai_section = { state: 'reserved', job_id: r.job.job_id };
  st.runs.push({ key, job_id: r.job.job_id });
  return { action: 'reserved', key, job_id: r.job.job_id, draft: draft.id, skipped };
}

export function pause(st) { if (st.status === 'active') { st.status = 'paused'; st.paused_reason = 'user'; } return st.status; }
export function resume(st, { reconfirmed = false, now } = {}) {
  if (st.status !== 'paused') return { ok: false, code: 'not_paused' };
  if (st.paused_reason !== 'user' && !reconfirmed) return { ok: false, code: 'reconfirmation_required', reason: st.paused_reason };
  st.status = 'active'; st.paused_reason = null;
  if (Number.isFinite(now)) st.last_tick = Math.max(st.last_tick ?? now, now);
  return { ok: true };
}
export function cancel(st) { st.status = 'canceled'; return st.status; }

/** Next eligible occurrence (preview). */
export function nextEligible(st, c, now, { eligible = () => true } = {}) {
  if (st.status !== 'active') return { next: null, reason: st.status };
  const o = occurrences(c, now, now + 45 * DAY).find((x) => !hasClaim(st, c, x.period) && eligible(x));
  return { next: o ?? null };
}
