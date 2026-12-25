// One SQLite-backed Durable Object per payer (#858). Only the isolated worker
// binds it. The request supplies an identity and quote; the trusted binding
// supplies current membership, policy and budget. A versioned record inside the
// object holds each member's plan, switch and hosted-AI opt-in (#1020), so a
// withdrawal counts at once. D1 is a reporting projection.
import { PayerLedger } from '../lib/usage-ledger.js';

const toJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { $n: x.toString() } : x));
const fromJson = (text) => JSON.parse(text, (_, x) => (x && typeof x === 'object' && Object.keys(x).length === 1 && '$n' in x ? BigInt(x.$n) : x));
const refused = (code) => ({ ok: false, code });
const periodId = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export class PayerLedgerDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => {
      this.sql.exec('CREATE TABLE IF NOT EXISTS ledger_periods (period TEXT PRIMARY KEY, snap TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS reservation_keys (key TEXT PRIMARY KEY, period TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS effect_keys (kind TEXT, id TEXT, key TEXT NOT NULL, PRIMARY KEY (kind, id))');
      this.sql.exec('CREATE TABLE IF NOT EXISTS payer_freeze (id INTEGER PRIMARY KEY CHECK (id = 1), reason TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS hosted_authority (member_id TEXT NOT NULL, book_id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (member_id, book_id))');
      const legacy = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ledger'").toArray()[0];
      if (legacy) {
        const row = this.sql.exec('SELECT snap FROM ledger WHERE id = 1').toArray()[0];
        if (row) {
          const ledger = PayerLedger.restore(JSON.parse(row.snap));
          this.save(ledger);
          for (const key of ledger.jobs.keys()) this.sql.exec('INSERT INTO reservation_keys VALUES (?, ?)', key, ledger.period);
          for (const [id, key] of ledger.callbacks) if (key != null) this.recordEffect('settle', id, key);
          for (const [id, refund] of ledger.refunds) if (refund?.key != null) this.recordEffect('refund', id, refund.key);
          this.sql.exec('DELETE FROM ledger WHERE id = 1');
        }
      }
    });
  }

  save(ledger) {
    this.sql.exec('INSERT INTO ledger_periods VALUES (?, ?) ON CONFLICT(period) DO UPDATE SET snap = excluded.snap', ledger.period, toJson(ledger.snapshot()));
  }

  recordEffect(kind, id, key) {
    this.sql.exec('INSERT OR IGNORE INTO effect_keys VALUES (?, ?, ?)', kind, id, key);
  }

  readHostedAuthority = ({ member_id, book_id }) => {
    const row = this.sql.exec('SELECT record FROM hosted_authority WHERE member_id = ? AND book_id = ?', member_id, book_id).toArray()[0];
    return row ? JSON.parse(row.record) : null;
  };

  // Private server-side control operation. Reservations never carry plan,
  // opt-in or switch values. Versions only move forward.
  setHostedAuthority({ member_id, book_id, account_kind, policy_version, flag, hosted_opt_in, version }) {
    if (![member_id, book_id, account_kind, policy_version].every((s) => typeof s === 'string' && s.length > 0)
        || typeof flag !== 'boolean' || typeof hosted_opt_in !== 'boolean' || !Number.isSafeInteger(version) || version < 0) {
      return refused('invalid_hosted_authority');
    }
    const next = JSON.stringify({ account_kind, policy_version, flag, hosted_opt_in, version });
    const current = this.readHostedAuthority({ member_id, book_id });
    if (current && version <= current.version) {
      return next === JSON.stringify(current) ? { ok: true, replay: true } : refused('stale_hosted_authority');
    }
    this.sql.exec('INSERT INTO hosted_authority VALUES (?, ?, ?) ON CONFLICT(member_id, book_id) DO UPDATE SET record = excluded.record', member_id, book_id, next);
    return { ok: true };
  }

  // Keep the binding private to the calling Worker. There is no public route.
  fetch = (request) => this.handle(request);

  async handle(request) {
    let body;
    try { body = fromJson(await request.text()); } catch { return Response.json(refused('invalid_request'), { status: 400 }); }
    if (!body || typeof body !== 'object') return Response.json(refused('invalid_request'), { status: 400 });
    const payer = new URL(request.url).searchParams.get('payer');
    if (!payer || this.env.PAYER_LEDGER?.idFromName(payer).toString() !== this.ctx.id.toString()) {
      return Response.json(refused('wrong_payer'), { status: 400 });
    }
    const authorities = this.env.PAYER_LEDGER_AUTHORITIES ?? {};
    const config = Object.hasOwn(authorities, payer) ? authorities[payer] : null;
    const authority = periodId(config?.period) && config.caps?.payer != null ? config : null;
    // A fresh snapshot and its idempotency index commit together. No asynchronous
    // action or inference is allowed inside this operation.
    const out = this.ctx.storage.transactionSync(() => this.apply(payer, authority, body.op, body.args ?? {}));
    const safe = out.job ? { ...out, job: { job_id: out.job.job_id, state: out.job.state, max_nano: out.job.max_nano } } : out;
    return new Response(toJson(safe), { headers: { 'content-type': 'application/json' } });
  }

  apply(payer, authority, op, args) {
    if (op === 'set_hosted_authority') return this.setHostedAuthority(args);
    const { key, scope, now } = args;
    if (!['state', 'set_ceiling', 'review_holds', 'hosted_entitlement'].includes(op) && (typeof key !== 'string' || !key.trim())) return refused('invalid_key');
    if (['reserve', 'hosted_entitlement'].includes(op) && (!scope || typeof scope !== 'object')) return refused('invalid_scope');
    const prior = key && this.sql.exec('SELECT period FROM reservation_keys WHERE key = ?', key).toArray()[0];
    if (op === 'reserve' && prior && prior.period !== scope.period) return refused('idempotency_conflict');
    const period = prior?.period ?? (op === 'reserve' ? scope.period : args.period ?? authority?.period);
    if (['reserve', 'dispatch', 'hosted_entitlement'].includes(op) && !authority) return refused('authority_unavailable');
    if (['reserve', 'dispatch'].includes(op)) {
      const freeze = this.sql.exec('SELECT reason FROM payer_freeze WHERE id = 1').toArray()[0];
      if (freeze) return { ...refused('frozen'), reason: freeze.reason };
    }
    if (!periodId(period)) return refused('wrong_period');
    if (op === 'reserve' && !prior && authority.period !== period) return refused('wrong_period');
    const row = this.sql.exec('SELECT snap FROM ledger_periods WHERE period = ?', period).toArray()[0];
    if (!row && !['reserve', 'state', 'set_ceiling', 'hosted_entitlement'].includes(op)) return refused('no_reservation');
    if (!row && authority?.period !== period) return refused('wrong_period');
    const ports = { readHostedAuthority: this.readHostedAuthority };
    const L = row ? PayerLedger.restore(JSON.parse(row.snap), ports) : new PayerLedger({ ...authority, payer_id: payer }, ports);
    if (L.payer_id !== payer) return refused('wrong_payer');
    const effectId = op === 'settle' ? args.priced?.callback_id : op === 'refund' ? args.refund_id : op === 'adjust' ? args.adjustment_id : null;
    const effectKind = op === 'adjust' ? 'refund' : op;
    if (effectId) {
      const effect = this.sql.exec('SELECT key FROM effect_keys WHERE kind = ? AND id = ?', effectKind, effectId).toArray()[0];
      if (effect && effect.key !== key) return refused(op === 'settle' ? 'callback_conflict' : op === 'adjust' ? 'adjustment_id_conflict' : 'refund_id_conflict');
    }
    let out;
    switch (op) {
      case 'hosted_entitlement': {
        // A decision only: no hold, no idempotency key and nothing saved.
        this.applyPolicy(L, authority);
        const membership = this.membership(authority, scope);
        if (membership?.members?.includes(scope.member_id) !== true) return refused('permission_denied');
        if (membership.version !== scope.membership_version) return refused('stale_membership');
        return L.hostedEntitlement(scope);
      }
      case 'reserve': {
        if (!Number.isFinite(now)) return refused('invalid_time');
        if (!prior && authority.tariff_revision !== scope.tariff_revision) return refused('stale_tariff');
        if (!prior) this.applyPolicy(L, authority);
        if (!prior) L.invoice_capacity = authority.invoice_capacity_nano ?? authority.caps.payer;
        const membership = this.membership(authority, scope);
        if (!prior && membership && membership.version === scope.membership_version && membership.members?.includes(scope.member_id) !== true) return refused('permission_denied');
        out = L.reserve({ key, now, scope: { ...scope, current_membership_version: membership?.version } });
        if (out.ok && !out.replay) this.sql.exec('INSERT INTO reservation_keys VALUES (?, ?)', key, period);
        break;
      }
      case 'dispatch': {
        const job = L.jobs.get(key);
        if (job?.state !== 'reserved') return L.dispatch(key);
        if (authority.period !== period) return refused('wrong_period');
        if (authority.policy_version !== job.policy_version) return refused('stale_policy');
        const membership = this.membership(authority, job);
        if (!membership || membership.version !== job.membership_version) return refused('stale_membership');
        if (!membership.members?.includes(job.member_id)) return refused('permission_denied');
        if (!(Number.isFinite(now) && now < job.quote_expires_at)) return refused('quote_expired');
        out = L.dispatch(key);
        break;
      }
      case 'allocate': out = L.allocate(key, args.tasks); break;
      case 'mark_uncertain': out = { ok: true, state: L.markUncertain(key) }; break;
      case 'settle': {
        const { priced } = args;
        const job = L.jobs.get(key);
        if (!priced || typeof priced !== 'object') return refused('invalid_settlement');
        // Recorded callbacks can be acknowledged without requesting a fresh spending decision.
        if (!job || (effectId && L.callbacks.has(effectId))) { out = L.settle(key, priced, now); break; }
        if (!authority && priced.nano != null && priced.nano !== 0n && priced.delivered !== false && priced.permission_ok !== false) return refused('authority_unavailable');
        const member = authority && this.membership(authority, job);
        const permission_ok = authority
          ? priced.permission_ok !== false && member?.version === job.membership_version && member?.members?.includes(job.member_id) === true
          : priced.permission_ok;
        out = L.settle(key, { ...priced, permission_ok }, now);
        break;
      }
      case 'review_holds': {
        const { hold_ttl_ms, reconcile_deadline_ms } = args;
        if (![now, hold_ttl_ms, reconcile_deadline_ms].every(Number.isSafeInteger) || hold_ttl_ms < 1 || reconcile_deadline_ms < 1) return refused('invalid_deadline');
        out = { ok: true, ...L.expireHolds(now, { hold_ttl_ms, reconcile_deadline_ms }) };
        break;
      }
      case 'cancel': out = L.cancel(key, now); break;
      case 'refund': out = L.refund(key, args.refund_id, args.nano, now); break;
      case 'adjust': out = L.adjust(key, args.adjustment_id, args.nano, now, args.reason); break;
      case 'set_ceiling': out = L.setCeiling(args.ceiling_id, args.nano); break;
      case 'state': out = { ok: true, period, committed: L.committed(), captured: L.statement().exact_nano, jobs: L.jobs.size, reconcile: L.reconcile() }; break;
      default: return refused('unknown_op');
    }
    if (out.ok && effectId) this.recordEffect(effectKind, effectId, key);
    if (L.frozen) this.sql.exec('INSERT OR IGNORE INTO payer_freeze VALUES (1, ?)', L.frozen);
    if (out.ok || L.frozen) this.save(L);
    return out;
  }

  applyPolicy(L, authority) {
    if (L.policy_version === authority.policy_version) return;
    const { payer, members, books, ceilings } = authority.caps;
    // Replace policy caps while retaining individually configured ceilings.
    L.caps = { payer, members: { ...members }, books: { ...books }, ceilings: { ...ceilings, ...L.caps.ceilings } };
    L.changePlan({ policy_version: authority.policy_version, tariff_multiplier: authority.tariff_multiplier ?? 1n });
  }

  membership(authority, scope) {
    return Object.hasOwn(authority.memberships ?? {}, scope.book_id) ? authority.memberships[scope.book_id] : null;
  }
}
