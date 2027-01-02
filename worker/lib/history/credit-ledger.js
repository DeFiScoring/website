// worker/lib/history/credit-ledger.js — prepaid credits of one payer (#1882)
// ----------------------------------------------------------------------------
// PROPOSED and not bound. Runs inside one SQLite-backed Durable Object per
// payer (worker/do/history-ledger-do.js). Every method is synchronous and runs
// in one transaction, so the check and the write are one step.
//
//   reserve    holds the most an answer can cost, before any source is called
//   capture    charges it once, when a checked answer exists
//   release    gives it back: refusal, gap, timeout, failure
//   reverse    gives a charge back in full
//
// The caller sends an answer out only after capture() said ok. So a lost
// response, a crash or a late worker can leave an unpaid answer unsent, never a
// sent answer unpaid or a customer charged twice.
//
// Each movement is one small row with a unique effect key. A month's history is
// never rewritten. Sums live in `account`; audit() recomputes them from the
// rows, and any difference stops new holds and charges until a person clears it.
//
// sql: { exec(query, ...values) → { toArray() } }, as ctx.storage.sql.
// transaction(fn): runs fn, and undoes its writes when it throws.
// ----------------------------------------------------------------------------

import { MAX_CREDITS, quote, tariffProblems, whole } from './tariff.js';

export const HOLD_TTL_MS = 120_000;
export const CHECKPOINT_EVERY = 500;
export const EXPIRE_PER_CALL = 50;
const ORG = 'organization';

/** Code of the public contract (#1873) for each refusal of a paid read. A refusal by the rights gate has its own reason, and is `rights_denied`. */
export const PUBLIC_CODE = Object.freeze({
  insufficient_credits: 'spend_limit_reached', over_organization_cap: 'spend_limit_reached', over_project_cap: 'spend_limit_reached',
  cap_not_set: 'access_denied', wrong_mode: 'access_denied', idempotency_conflict: 'idempotency_conflict', in_progress: 'request_in_progress', quote_changed: 'price_changed',
  repeat_not_set: 'repeat_ended', repeats_used: 'repeat_ended', repeat_too_late: 'repeat_ended', charge_reversed: 'repeat_ended', result_changed: 'answer_changed', charge_unconfirmed: 'charge_unconfirmed',
  ledger_stopped: 'billing_unavailable', ledger_unavailable: 'billing_unavailable', no_tariff: 'billing_unavailable', not_priced: 'billing_unavailable', no_account: 'billing_unavailable', hold_closed: 'billing_unavailable', hold_unknown: 'billing_unavailable',
  result_conflict: 'billing_unavailable', invalid_reservation: 'billing_unavailable', invalid_result: 'billing_unavailable', charge_failed: 'billing_unavailable',
  result_invalid: 'inconsistent_source', source_failed: 'source_unavailable',
});

const TABLES = [
  `CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY CHECK (id = 1), payer TEXT NOT NULL, mode TEXT NOT NULL, available INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0,
     captured INTEGER NOT NULL DEFAULT 0, funded INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0, exported INTEGER NOT NULL DEFAULT 0, tariff TEXT, stopped TEXT)`,
  // One row per movement, never changed. available + held + captured moves by exactly `funded`.
  `CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY, effect TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, ref TEXT NOT NULL, available INTEGER NOT NULL, held INTEGER NOT NULL,
     captured INTEGER NOT NULL, funded INTEGER NOT NULL, at INTEGER NOT NULL, note TEXT)`,
  `CREATE TABLE IF NOT EXISTS holds (key TEXT PRIMARY KEY, attempt INTEGER NOT NULL, fingerprint TEXT NOT NULL, project TEXT NOT NULL, period TEXT NOT NULL, method TEXT NOT NULL, tariff_version INTEGER NOT NULL,
     units INTEGER NOT NULL, cache_hits TEXT NOT NULL, repeats_left INTEGER, repeat_ms INTEGER, max INTEGER NOT NULL, charged INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, expires_at INTEGER NOT NULL, settled_at INTEGER, result TEXT, reason TEXT) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS holds_open ON holds (expires_at) WHERE state = 'held'`,
  `CREATE TABLE IF NOT EXISTS caps (scope TEXT PRIMARY KEY, credits INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS spend (period TEXT NOT NULL, scope TEXT NOT NULL, credits INTEGER NOT NULL, PRIMARY KEY (period, scope)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS purchases (payment_ref TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, credits INTEGER NOT NULL, minor INTEGER NOT NULL, currency TEXT NOT NULL,
     refunded INTEGER NOT NULL DEFAULT 0, refunded_minor INTEGER NOT NULL DEFAULT 0, disputed INTEGER NOT NULL DEFAULT 0, dispute TEXT) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS checkpoints (seq INTEGER PRIMARY KEY, available INTEGER NOT NULL, held INTEGER NOT NULL, captured INTEGER NOT NULL, funded INTEGER NOT NULL, at INTEGER NOT NULL)`,
];
const SUMS = ['available', 'held', 'captured', 'funded'];
const no = (code, extra = {}) => ({ ok: false, code, charged: false, ...extra });
const id = (v) => typeof v === 'string' && /^[\w.:#-]{1,160}$/.test(v);
const digest = (v) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v);
export const periodOf = (ms) => new Date(ms).toISOString().slice(0, 7);
/** { from, to } of a month such as 2027-03 in UTC, else null. `to` belongs to the next month. */
export function monthOf(period) {
  const m = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(period ?? '');
  return m && { from: Date.UTC(+m[1], m[2] - 1), to: Date.UTC(+m[1], +m[2]) };
}

export class CreditLedger {
  /** `now` belongs to the object that runs the ledger. No caller can choose the time. */
  constructor({ sql, transaction, now = () => Date.now() }) {
    this.sql = sql; this.now = now;
    this.step = (fn) => transaction(() => fn(this.now()));
    for (const t of TABLES) sql.exec(t);
  }
  rows(q, ...v) { return this.sql.exec(q, ...v).toArray(); }
  one(q, ...v) { return this.rows(q, ...v)[0] ?? null; }
  account() { return this.one('SELECT * FROM account WHERE id = 1'); }

  // ---- control: our own back office and payment events, never a customer's request ----

  open({ payer, mode }) {
    if (!id(payer) || (mode !== 'test' && mode !== 'live')) return no('invalid_account');
    return this.step(() => {
      const a = this.account();
      if (a) return a.payer === payer && a.mode === mode ? { ok: true, replay: true } : no('account_conflict');
      this.sql.exec('INSERT INTO account (id, payer, mode) VALUES (1, ?, ?)', payer, mode);
      return { ok: true };
    });
  }

  /** A new version only counts for new holds. An open hold keeps the price it was made with. */
  setTariff(t) {
    return this.step(() => {
      const a = this.account();
      if (!a) return no('no_account');
      const problems = tariffProblems(t, a.mode), old = a.tariff ? JSON.parse(a.tariff) : null;
      if (problems.length) return no('invalid_tariff', { problems });
      if (old && t.version <= old.version) return JSON.stringify(old) === JSON.stringify(t) ? { ok: true, replay: true } : no('tariff_version_used');
      this.sql.exec('UPDATE account SET tariff = ? WHERE id = 1', JSON.stringify(t));
      return { ok: true };
    });
  }

  /** Monthly limit in credits for the organization (project null) or for one project. Lowering it never cuts an open hold. */
  setCap({ project = null, credits }) {
    if ((project !== null && !id(project)) || !whole(credits)) return no('invalid_cap');
    return this.step(() => { this.sql.exec('INSERT INTO caps (scope, credits) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET credits = excluded.credits', project === null ? ORG : `project:${project}`, credits); return { ok: true }; });
  }

  /** Credits bought. The payment is the identity: a repeated or second event for it adds nothing. */
  fund({ event_id, payment_ref, credits, minor, currency, livemode }) {
    if (!id(event_id) || !id(payment_ref) || !whole(credits, 1) || !whole(minor, 1) || !/^[A-Z]{3}$/.test(currency || '') || typeof livemode !== 'boolean') return no('invalid_purchase');
    return this.step((now) => {
      const a = this.account();
      if (!a) return no('no_account');
      if (livemode !== (a.mode === 'live')) return no('wrong_mode');
      const p = this.one('SELECT * FROM purchases WHERE payment_ref = ? OR event_id = ?', payment_ref, event_id);
      if (p) return p.payment_ref === payment_ref && p.credits === credits && p.minor === minor && p.currency === currency ? { ok: true, replay: true, available: a.available } : no('purchase_conflict');
      if (a.funded + credits > MAX_CREDITS) return no('balance_limit');
      this.sql.exec('INSERT INTO purchases (payment_ref, event_id, credits, minor, currency) VALUES (?, ?, ?, ?, ?)', payment_ref, event_id, credits, minor, currency);
      this.post(`fund:${payment_ref}`, 'fund', payment_ref, { available: credits, funded: credits }, now, { minor, currency });
      return { ok: true, available: a.available + credits };
    });
  }

  /** Money given back for unused credits. */
  refund({ refund_id, payment_ref, credits, minor }) {
    if (!id(refund_id) || !id(payment_ref) || !whole(credits, 1) || !whole(minor, 1)) return no('invalid_refund');
    return this.step((now) => {
      const effect = `refund:${refund_id}`, done = this.one('SELECT ref, funded, note FROM entries WHERE effect = ?', effect);
      if (done) return done.ref === payment_ref && done.funded === -credits && JSON.parse(done.note).minor === minor ? { ok: true, replay: true } : no('refund_conflict');
      const p = this.one('SELECT * FROM purchases WHERE payment_ref = ?', payment_ref), a = this.account();
      if (!p) return no('purchase_unknown');
      if (p.dispute) return no('purchase_disputed');
      if (p.refunded + credits > p.credits || p.refunded_minor + minor > p.minor) return no('over_purchase');
      if (credits > a.available) return no('credits_used', { available: a.available });
      this.sql.exec('UPDATE purchases SET refunded = refunded + ?, refunded_minor = refunded_minor + ? WHERE payment_ref = ?', credits, minor, payment_ref);
      this.post(effect, 'refund', payment_ref, { available: -credits, funded: -credits }, now, { minor, currency: p.currency });
      return { ok: true };
    });
  }

  /** The bank took the payment back. Used credits leave the balance below zero, which stops new holds. */
  chargeback({ dispute_id, payment_ref }) {
    if (!id(dispute_id) || !id(payment_ref)) return no('invalid_dispute');
    return this.step((now) => {
      const p = this.one('SELECT * FROM purchases WHERE payment_ref = ?', payment_ref);
      if (!p) return no('purchase_unknown');
      const done = this.one('SELECT ref FROM entries WHERE effect = ?', `chargeback:${dispute_id}`);
      if (done) return done.ref === payment_ref ? { ok: true, replay: true } : no('dispute_conflict');
      if (p.dispute) return no('purchase_disputed');
      const rest = p.credits - p.refunded;
      this.sql.exec('UPDATE purchases SET disputed = ?, dispute = ? WHERE payment_ref = ?', rest, dispute_id, payment_ref);
      this.post(`chargeback:${dispute_id}`, 'chargeback', payment_ref, { available: -rest, funded: -rest }, now, { minor: p.minor - p.refunded_minor, currency: p.currency });
      return { ok: true, credits: rest };
    });
  }
  /** The dispute ended in our favour: the same credits come back, once. */
  chargebackWon({ dispute_id, payment_ref }) {
    if (!id(dispute_id) || !id(payment_ref)) return no('invalid_dispute');
    return this.step((now) => {
      if (this.one('SELECT seq FROM entries WHERE effect = ? AND ref = ?', `chargeback-won:${dispute_id}`, payment_ref)) return { ok: true, replay: true };
      const p = this.one('SELECT * FROM purchases WHERE payment_ref = ? AND dispute = ?', payment_ref, dispute_id);
      if (!p) return no('dispute_unknown');
      this.sql.exec('UPDATE purchases SET disputed = 0, dispute = NULL WHERE payment_ref = ?', payment_ref);
      this.post(`chargeback-won:${dispute_id}`, 'chargeback_won', payment_ref, { available: p.disputed, funded: p.disputed }, now);
      return { ok: true, credits: p.disputed };
    });
  }

  // ---- use: one answer, one hold ----

  quote(method) {
    const a = this.account(), q = a?.tariff ? quote(JSON.parse(a.tariff), method) : null;
    return q ? { ok: true, ...q } : no(a?.tariff ? 'not_priced' : 'no_tariff');
  }

  /**
   * Hold the full price of one answer. The same key returns what happened to
   * it. Each repeat of a paid key is counted here, before it can cost a source
   * read, and ends after the number and the time set in the tariff. Other input under that key conflicts. After a release, which charged
   * nothing, the same key may try again as the next attempt.
   */
  reserve({ key, environment, fingerprint, project, method, tariff_version }) {
    if (!id(key) || !digest(fingerprint) || !id(project) || typeof method !== 'string') return no('invalid_reservation');
    return this.step((now) => {
      const before = this.account();
      if (!before) return no('no_account');
      if (environment !== (before.mode === 'live' ? 'production' : 'sandbox')) return no('wrong_mode'); // test credits never pay for production data
      this.expire(now);
      const old = this.one('SELECT * FROM holds WHERE key = ?', key);
      if (old) {
        if (old.fingerprint !== fingerprint || old.project !== project || old.method !== method) return no('idempotency_conflict');
        if (old.state === 'held') return no('in_progress', { retry_at: old.expires_at });
        if (old.state === 'reversed') return { ok: true, replay: true, receipt: this.receipt(old) };
        if (old.state === 'captured') {
          const receipt = this.receipt(old);
          if (old.repeats_left === null) return no('repeat_not_set', { receipt });
          if (now >= old.settled_at + old.repeat_ms) return no('repeat_too_late', { receipt });
          if (old.repeats_left < 1) return no('repeats_used', { receipt });
          this.sql.exec('UPDATE holds SET repeats_left = repeats_left - 1 WHERE key = ?', key);
          return { ok: true, replay: true, receipt, repeats_left: old.repeats_left - 1 };
        }
      }
      const a = this.account();
      if (a.stopped) return no('ledger_stopped');
      if (!a.tariff) return no('no_tariff');
      const q = quote(JSON.parse(a.tariff), method);
      if (!q) return no('not_priced');
      if (q.tariff_version !== tariff_version) return no('quote_changed', { quote: q });
      const period = periodOf(now), max = q.max_credits, scopes = [[ORG, 'over_organization_cap'], [`project:${project}`, 'over_project_cap']];
      for (const [scope, code] of scopes) {
        const cap = this.one('SELECT credits FROM caps WHERE scope = ?', scope);
        if (!cap) return no('cap_not_set', { scope });
        if ((this.one('SELECT credits FROM spend WHERE period = ? AND scope = ?', period, scope)?.credits ?? 0) + max > cap.credits) return no(code);
      }
      if (max > a.available) return no('insufficient_credits');
      const attempt = (old?.attempt ?? 0) + 1, expires_at = now + HOLD_TTL_MS;
      this.sql.exec(`INSERT INTO holds (key, attempt, fingerprint, project, period, method, tariff_version, units, cache_hits, repeats_left, repeat_ms, max, state, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?)
        ON CONFLICT (key) DO UPDATE SET attempt = excluded.attempt, period = excluded.period, tariff_version = excluded.tariff_version, units = excluded.units, cache_hits = excluded.cache_hits, repeats_left = excluded.repeats_left, repeat_ms = excluded.repeat_ms, max = excluded.max,
          state = 'held', expires_at = excluded.expires_at, settled_at = NULL, reason = NULL`, key, attempt, fingerprint, project, period, method, q.tariff_version, q.units, q.cache_hits, q.repeats?.free ?? null, q.repeats ? q.repeats.within_s * 1000 : null, max, expires_at);
      this.spend({ period, project }, max);
      this.post(`hold:${key}/${attempt}`, 'hold', key, { available: -max, held: max }, now);
      return { ok: true, attempt, max_credits: max, expires_at };
    });
  }

  /** Charge a checked answer once. `result` is its digest. Send the answer only when this says ok. */
  capture({ key, attempt, result, from_cache = false }) {
    if (!digest(result) || typeof from_cache !== 'boolean') return no('invalid_result');
    return this.step((now) => {
      const h = this.one('SELECT * FROM holds WHERE key = ?', key);
      if (!h || h.attempt !== attempt) return no('hold_unknown');
      if (h.state === 'captured') return h.result === result ? { ok: true, replay: true, receipt: this.receipt(h) } : no('result_conflict');
      if (h.state !== 'held' || h.expires_at <= now) return no('hold_closed');
      if (this.account().stopped) return no('ledger_stopped');
      const charged = from_cache && h.cache_hits === 'free' ? 0 : h.max;
      this.sql.exec("UPDATE holds SET state = 'captured', charged = ?, settled_at = ?, result = ? WHERE key = ?", charged, now, result, key);
      if (charged !== h.max) this.spend(h, charged - h.max);
      this.post(`capture:${key}/${attempt}`, 'capture', key, { available: h.max - charged, held: -h.max, captured: charged }, now);
      return { ok: true, receipt: this.receipt({ ...h, state: 'captured', charged, settled_at: now, result }) };
    });
  }

  release({ key, attempt, reason }) {
    return this.step((now) => {
      const h = this.one('SELECT * FROM holds WHERE key = ?', key);
      if (!h || h.attempt !== attempt) return no('hold_unknown');
      if (h.state === 'released') return { ok: true, replay: true };
      if (h.state !== 'held') return no('hold_closed');
      this.free(h, String(reason || 'not_answered').slice(0, 64), now);
      return { ok: true };
    });
  }

  /** Give a charge back in full, once. */
  reverse({ key, reason }) {
    return this.step((now) => {
      const h = this.one('SELECT * FROM holds WHERE key = ?', key);
      if (!h) return no('hold_unknown');
      if (h.state === 'reversed') return { ok: true, replay: true, receipt: this.receipt(h) };
      if (h.state !== 'captured') return no('not_charged');
      const why = String(reason || 'reversed').slice(0, 64);
      this.sql.exec("UPDATE holds SET state = 'reversed', reason = ? WHERE key = ?", why, key);
      this.spend(h, -h.charged);
      this.post(`reverse:${key}`, 'reverse', key, { available: h.charged, captured: -h.charged }, now, { reason: why });
      return { ok: true, receipt: this.receipt({ ...h, state: 'reversed', reason: why }) };
    });
  }

  status(key) {
    const h = this.one('SELECT * FROM holds WHERE key = ?', key);
    return h ? { ok: true, attempt: h.attempt, receipt: this.receipt(h) } : no('hold_unknown');
  }

  /** Free holds whose worker never came back. A late capture of one is refused, so its answer is not sent. */
  expireHolds() { return this.step((now) => ({ ok: true, released: this.expire(now) })); }

  // ---- export, sums and audit ----

  /** Movements after the last acknowledged one. `effect` identifies each, so a repeated export can be recognised. */
  outbox(limit = 100) { return this.rows('SELECT * FROM entries WHERE seq > ? ORDER BY seq LIMIT ?', this.account()?.exported ?? 0, Math.min(Math.max(limit, 1), 500)); }
  acknowledge(seq) {
    return this.step(() => {
      const a = this.account();
      if (!a || !whole(seq) || seq > a.seq) return no('invalid_position');
      if (seq > a.exported) this.sql.exec('UPDATE account SET exported = ? WHERE id = 1', seq);
      return { ok: true, exported: Math.max(seq, a.exported) };
    });
  }

  // ---- what the customer may see of this account (#1883). Read only ----

  /** Use of this month against each limit. A scope that is not listed has no limit, so its reads are refused. */
  spending() {
    const a = this.account(), period = periodOf(this.now());
    if (!a) return no('no_account');
    const scopes = this.rows('SELECT c.scope, COALESCE(s.credits, 0) AS credits, c.credits AS cap FROM caps c LEFT JOIN spend s ON s.scope = c.scope AND s.period = ? ORDER BY c.scope', period);
    return { ok: true, period, available: a.available, held: a.held, stopped: a.stopped !== null, scopes };
  }

  /**
   * Movements booked in one calendar month (UTC), page by page, with the balance
   * at its start and end. The first page also runs the full audit without
   * writing anything: a list and a balance from the same rows always agree, so
   * only this shows that the rows themselves are wrong.
   */
  movements({ period, after = 0, limit = 200 }) {
    const a = this.account(), range = monthOf(period);
    if (!a) return no('no_account');
    if (!range || !whole(after) || !whole(limit, 1) || limit > 500) return no('invalid_period');
    const balance = (t) => this.one('SELECT COALESCE(SUM(available), 0) AS available, COALESCE(SUM(held), 0) AS held FROM entries WHERE at < ?', t);
    const entries = this.rows(`SELECT e.seq, e.kind, e.ref, e.captured, e.funded, e.at, e.note, h.project, h.method, h.units, h.tariff_version FROM entries e
      LEFT JOIN holds h ON h.key = e.ref AND e.kind IN ('hold', 'capture', 'release', 'reverse') WHERE e.at >= ? AND e.at < ? AND e.seq > ? ORDER BY e.seq LIMIT ?`, range.from, range.to, after, limit);
    return { ok: true, payer: a.payer, mode: a.mode, period, closed: this.now() >= range.to, opening: balance(range.from), closing: balance(range.to), entries, next: entries.length === limit ? entries.at(-1).seq : null,
      stopped: a.stopped !== null, differences: after === 0 ? this.differences(true, a) : null };
  }

  /** Recompute the balance from the rows since the last checkpoint. full: from the first row, with every hold, cap and purchase. */
  audit({ full = false } = {}) { return this.step(() => { const a = this.account(); return a ? this.judge(full, a) : no('no_account'); }); }

  /** A person clears a stop, with a reference. It stays while a full audit still finds a difference. */
  clearStop({ reference }) {
    if (!id(reference)) return no('reference_required');
    return this.step(() => {
      const a = this.account();
      if (!a) return no('no_account');
      const found = this.differences(true, a);
      if (found.length) return no('still_different', { differences: found });
      this.sql.exec('UPDATE account SET stopped = NULL WHERE id = 1');
      return { ok: true };
    });
  }

  // ---- inside a step ----

  receipt(h) {
    const charged = h.state === 'captured' && h.charged > 0;
    return { key: h.key, state: h.state, project: h.project, method: h.method, period: h.period, tariff_version: h.tariff_version, credits: h.state === 'captured' ? h.charged : 0,
      usage: { charged, units: charged ? String(h.units) : '0' }, settled_at: h.settled_at, result: h.result, reason: h.reason };
  }

  spend({ period, project }, by) {
    for (const scope of [ORG, `project:${project}`]) this.sql.exec('INSERT INTO spend (period, scope, credits) VALUES (?, ?, ?) ON CONFLICT (period, scope) DO UPDATE SET credits = credits + excluded.credits', period, scope, by);
  }

  free(h, reason, now) {
    this.sql.exec("UPDATE holds SET state = 'released', settled_at = ?, reason = ? WHERE key = ?", now, reason, h.key);
    this.spend(h, -h.max);
    this.post(`release:${h.key}/${h.attempt}`, 'release', h.key, { available: h.max, held: -h.max }, now, { reason });
  }

  expire(now) {
    const late = this.rows("SELECT * FROM holds WHERE state = 'held' AND expires_at <= ? ORDER BY expires_at LIMIT ?", now, EXPIRE_PER_CALL);
    for (const h of late) this.free(h, 'expired', now);
    return late.length;
  }

  post(effect, kind, ref, { available = 0, held = 0, captured = 0, funded = 0 }, at, note = null) {
    const a = this.account(), seq = a.seq + 1;
    this.sql.exec('INSERT INTO entries (seq, effect, kind, ref, available, held, captured, funded, at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', seq, effect, kind, ref, available, held, captured, funded, at, note && JSON.stringify(note));
    this.sql.exec('UPDATE account SET seq = ?, available = available + ?, held = held + ?, captured = captured + ?, funded = funded + ? WHERE id = 1', seq, available, held, captured, funded);
    if (seq % CHECKPOINT_EVERY === 0) {
      const now = this.account();
      if (this.judge(false, now).ok) this.sql.exec('INSERT INTO checkpoints (seq, available, held, captured, funded, at) VALUES (?, ?, ?, ?, ?, ?)', seq, now.available, now.held, now.captured, now.funded, at);
    }
  }

  judge(full, a) {
    const differences = this.differences(full, a);
    if (differences.length && !a.stopped) this.sql.exec('UPDATE account SET stopped = ? WHERE id = 1', differences.join(', ').slice(0, 500));
    return { ok: differences.length === 0, differences, stopped: differences.length > 0 || a.stopped !== null };
  }

  differences(full, a) {
    const out = [], from = (full ? null : this.one('SELECT * FROM checkpoints ORDER BY seq DESC LIMIT 1')) ?? { seq: 0, available: 0, held: 0, captured: 0, funded: 0 };
    const s = this.one(`SELECT COUNT(*) AS n, COALESCE(MAX(seq), ?1) AS last, ${SUMS.map((c) => `COALESCE(SUM(${c}), 0) AS ${c}`).join(', ')}, COALESCE(SUM(available + held + captured <> funded), 0) AS uneven FROM entries WHERE seq > ?1`, from.seq);
    if (s.n !== a.seq - from.seq || s.last !== a.seq) out.push('entries_missing');
    if (s.uneven) out.push('entry_uneven');
    for (const c of SUMS) if (from[c] + s[c] !== a[c]) out.push(`sum_${c}`);
    if (!full) return out;
    const n = (q) => this.one(q).n;
    if (n("SELECT COALESCE(SUM(max), 0) AS n FROM holds WHERE state = 'held'") !== a.held) out.push('holds_held');
    if (n("SELECT COALESCE(SUM(charged), 0) AS n FROM holds WHERE state = 'captured'") !== a.captured) out.push('holds_captured');
    // Hold by hold, so that two errors cannot cancel each other out.
    const use = "kind IN ('hold', 'capture', 'release', 'reverse')";
    if (n(`SELECT COUNT(*) AS n FROM holds h LEFT JOIN (SELECT ref, SUM(held) AS held, SUM(captured) AS captured FROM entries WHERE ${use} GROUP BY ref) e ON e.ref = h.key
      WHERE COALESCE(e.held, 0) <> CASE h.state WHEN 'held' THEN h.max ELSE 0 END OR COALESCE(e.captured, 0) <> CASE h.state WHEN 'captured' THEN h.charged ELSE 0 END`)) out.push('hold_entries');
    if (n(`SELECT COUNT(*) AS n FROM entries WHERE ${use} AND ref NOT IN (SELECT key FROM holds)`)) out.push('entry_without_hold');
    if (n('SELECT COALESCE(SUM(credits - refunded - disputed), 0) AS n FROM purchases') !== a.funded) out.push('purchases');
    const cost = "CASE state WHEN 'held' THEN max WHEN 'captured' THEN charged ELSE 0 END";
    if (n(`SELECT COUNT(*) AS n FROM spend s LEFT JOIN (SELECT period, '${ORG}' AS scope, SUM(${cost}) AS c FROM holds GROUP BY period UNION ALL SELECT period, 'project:' || project, SUM(${cost}) FROM holds GROUP BY period, project) h
      ON h.period = s.period AND h.scope = s.scope WHERE s.credits <> COALESCE(h.c, 0)`)) out.push('cap_use');
    return out;
  }
}
