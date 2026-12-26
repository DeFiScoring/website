// One SQLite-backed Durable Object per payer (#858). Only the isolated worker
// binds it. The request supplies an identity and quote; the trusted binding
// supplies current membership, policy and budget. A versioned record inside the
// object holds each member's plan, switch and hosted-AI opt-in (#1020), so a
// withdrawal counts at once. D1 is a reporting projection.
import { PayerLedger } from '../lib/usage-ledger.js';
import { decide } from '../lib/plan-rights.js';
import { acceptRecurring } from '../lib/price-acceptance.js';
import * as reviews from '../lib/recurring-review.js';
import { buildStatement } from '../lib/usage-statement.js';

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
      this.sql.exec('CREATE TABLE IF NOT EXISTS recurring_reviews (id TEXT PRIMARY KEY, snap TEXT NOT NULL)');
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

  hostedRecord({ member_id, book_id }) {
    const row = this.sql.exec('SELECT record FROM hosted_authority WHERE member_id = ? AND book_id = ?', member_id, book_id).toArray()[0];
    return row ? JSON.parse(row.record) : null;
  }

  // A paid period can run out without any event reaching this object, so the end
  // date is checked here, on this object's own clock. A record that does not say
  // when the plan ends (written before the field existed) counts as ended.
  readHostedAuthority = (scope) => {
    const record = this.hostedRecord(scope);
    return !record || record.plan_ends_at === null || Date.now() < record.plan_ends_at ? record : { ...record, account_kind: 'expired' };
  };

  // Private server-side control operation. Reservations never carry plan,
  // opt-in or switch values. Versions only move forward. plan_ends_at: the ms
  // instant the paid period ends, or null while the plan renews by itself.
  setHostedAuthority({ member_id, book_id, account_kind, policy_version, flag, hosted_opt_in, plan_ends_at, version }) {
    if (![member_id, book_id, account_kind, policy_version].every((s) => typeof s === 'string' && s.length > 0)
        || typeof flag !== 'boolean' || typeof hosted_opt_in !== 'boolean' || !Number.isSafeInteger(version) || version < 0
        || (plan_ends_at !== null && (!Number.isSafeInteger(plan_ends_at) || plan_ends_at < 0))) {
      return refused('invalid_hosted_authority');
    }
    const next = JSON.stringify({ account_kind, policy_version, flag, hosted_opt_in, plan_ends_at, version });
    const current = this.hostedRecord({ member_id, book_id });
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

  apply(payer, authority, op, args, scheduled = false) {
    if (op === 'set_hosted_authority') return this.setHostedAuthority(args);
    const { key, scope, now } = args;
    if (!['state', 'statement', 'set_ceiling', 'review_holds', 'hosted_entitlement'].includes(op) && (typeof key !== 'string' || !key.trim())) return refused('invalid_key');
    if (op === 'recurring') return this.applyReview(payer, authority, args);
    if (['reserve', 'hosted_entitlement'].includes(op) && (!scope || typeof scope !== 'object')) return refused('invalid_scope');
    if (op === 'reserve' && !scheduled && (scope.acceptance?.kind === 'recurring_consent' || key.startsWith('recurring:'))) return refused('recurring_requires_scheduler');
    const prior = key && this.sql.exec('SELECT period FROM reservation_keys WHERE key = ?', key).toArray()[0];
    if (op === 'reserve' && prior && prior.period !== scope.period) return refused('idempotency_conflict');
    const period = prior?.period ?? (op === 'reserve' ? scope.period : args.period ?? authority?.period);
    if (['reserve', 'dispatch', 'claim_attempt', 'hosted_entitlement'].includes(op) && !authority) return refused('authority_unavailable');
    if (['reserve', 'dispatch', 'claim_attempt'].includes(op)) {
      const freeze = this.sql.exec('SELECT reason FROM payer_freeze WHERE id = 1').toArray()[0];
      if (freeze) return { ...refused('frozen'), reason: freeze.reason };
    }
    if (!periodId(period)) return refused('wrong_period');
    if (op === 'reserve' && !prior && authority.period !== period) return refused('wrong_period');
    const row = this.sql.exec('SELECT snap FROM ledger_periods WHERE period = ?', period).toArray()[0];
    if (!row && !['reserve', 'state', 'statement', 'set_ceiling', 'hosted_entitlement'].includes(op)) return refused('no_reservation');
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
        if (job?.state !== 'reserved') return L.dispatch(key, now, args.workflow_id);
        if (job.recurring_consent_id) {
          const review = this.loadReview(job.recurring_consent_id);
          if (!review || review.state.status !== 'active') return refused('recurring_inactive');
          if (!Number.isFinite(now)) return refused('invalid_time');
          const reason = reviews.pauseReason(review.consent, this.reviewAuthority(authority, review));
          if (reason || reviews.periodKey(now, review.consent.timezone) !== job.recurring_period) {
            const stopped = reason ?? 'occurrence_expired';
            if (reason) {
              review.state.status = 'paused';
              review.state.paused_reason = reason;
              this.releaseReviewHolds(payer, authority, review, now);
              this.saveReview(review);
            } else this.apply(payer, authority, 'cancel', { key, now });
            return refused(stopped);
          }
        }
        if (authority.period !== period) return refused('wrong_period');
        if (authority.policy_version !== job.policy_version) return refused('stale_policy');
        const membership = this.membership(authority, job);
        if (!membership || membership.version !== job.membership_version) return refused('stale_membership');
        if (!membership.members?.includes(job.member_id)) return refused('permission_denied');
        if (!(Number.isFinite(now) && now < job.quote_expires_at)) return refused('quote_expired');
        out = L.dispatch(key, now, args.workflow_id);
        break;
      }
      case 'claim_attempt': {
        const job = L.jobs.get(key);
        const member = job && this.membership(authority, job);
        if (!job || authority.period !== period || authority.policy_version !== job.policy_version || member?.version !== job.membership_version
          || !member?.members?.includes(job.member_id)) return refused('permission_denied');
        // A weekly review stopped after dispatch may finish what it started, but must not begin another model call.
        if (job.recurring_consent_id) {
          const review = this.loadReview(job.recurring_consent_id);
          if (!review || review.state.status !== 'active') return refused('recurring_inactive');
          const reason = reviews.pauseReason(review.consent, this.reviewAuthority(authority, review));
          if (reason) return refused(reason);
        }
        out = L.claimAttempt(key, args.workflow_id, args.task);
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
      // Read only. The calling Worker names the viewer; anyone but the payer or its finance role gets no figures.
      case 'statement': {
        const { viewer, subscription, api_quota, disputes } = args;
        if (!viewer || !subscription || !api_quota) return refused('invalid_statement_request');
        return buildStatement(L, { viewer, subscription, api_quota, disputes });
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

  loadReview(key) {
    const row = this.sql.exec('SELECT snap FROM recurring_reviews WHERE id = ?', key).toArray()[0];
    if (!row) return null;
    const review = fromJson(row.snap);
    review.state.claimed = new Map(review.state.claimed);
    return review;
  }

  saveReview(review) {
    const snap = { ...review, state: { ...review.state, claimed: [...review.state.claimed] } };
    this.sql.exec('INSERT INTO recurring_reviews VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET snap = excluded.snap', review.consent.consent_id, toJson(snap));
  }

  reviewAuthority(authority, review) {
    const { consent, member_id, membership_version, acceptance } = review;
    const member = authority && this.membership(authority, consent);
    const rules = member?.recurring_review;
    // The same plan decision as a single review: an opt-out, a lapse or the switch pauses the schedule.
    const hosted = this.readHostedAuthority({ member_id, book_id: consent.book_id });
    const entitled = hosted !== null && hosted.policy_version === authority?.policy_version
      && decide(hosted.account_kind, 'hosted_specialist_run', { flag: hosted.flag, hosted_opt_in: hosted.hosted_opt_in, reservation_ok: true }).allowed;
    return { grants_ok: member?.version === membership_version && member?.members?.includes(member_id) === true,
      plan_ok: rules?.enabled === true && entitled, book_version: rules?.book_version, data_ok: consent.data_categories.every((item) => rules?.data_categories?.includes(item)),
      billing_evidence_ok: rules?.billing_evidence_ok === true && typeof rules.rate_revision === 'string',
      rate_revision: rules?.rate_revision, tariff_ok: authority?.tariff_revision === acceptance.tariff_revision };
  }

  reviewPreview(authority, review, now) {
    const { state, consent, acceptance } = review;
    if (state.status !== 'active') return { next: null, reason: state.status };
    const reason = reviews.pauseReason(consent, this.reviewAuthority(authority, review));
    if (reason) return { next: null, reason };
    const row = this.sql.exec('SELECT snap FROM ledger_periods WHERE period = ?', authority.period).toArray()[0];
    const ledger = row ? PayerLedger.restore(JSON.parse(row.snap)) : null;
    const used = ledger?.ceilingUsed(acceptance.ceiling_id) ?? 0n;
    const room = used + BigInt(acceptance.max_nano) <= BigInt(acceptance.ceiling_nano);
    return reviews.nextEligible(state, consent, now, { eligible: (o) => room || new Date(o.utc).toISOString().slice(0, 7) !== authority.period });
  }

  releaseReviewHolds(payer, authority, review, now) {
    for (const run of review.state.runs) this.apply(payer, authority, 'cancel', { key: run.key, now });
  }

  applyReview(payer, authority, { key, action, now, consent, member_id, shown_digest, confirmed }) {
    if (!Number.isSafeInteger(now)) return refused('invalid_time');
    const prior = this.loadReview(key);
    if (action === 'confirm') {
      if (!authority) return refused('authority_unavailable');
      if (consent?.payer_id !== payer || consent.consent_id !== key || (prior && prior.member_id !== member_id)) return refused('wrong_consent_scope');
      if (prior && (prior.state.status === 'canceled' || !(consent.version > prior.consent.version))) return refused('stale_consent');
      if (typeof shown_digest !== 'string') return refused('consent_digest_required');
      const accepted = acceptRecurring(consent, { member_id, tariff_revision: authority.tariff_revision, now, confirmed, shown_digest });
      if (!accepted.ok) return accepted;
      const membership_version = this.membership(authority, consent)?.version;
      const review = { consent, member_id, membership_version, acceptance: accepted.acceptance, state: prior?.state ?? reviews.emptyScheduleState() };
      const reason = reviews.pauseReason(consent, this.reviewAuthority(authority, review));
      if (reason) return refused(reason);
      if (prior) this.releaseReviewHolds(payer, authority, prior, now);
      review.state.status = 'active';
      review.state.paused_reason = null;
      review.state.last_tick = Math.max(review.state.last_tick ?? now, now);
      this.saveReview(review);
      return { ok: true, status: 'active', preview: this.reviewPreview(authority, review, now) };
    }
    if (!prior) return refused('no_consent');
    if (action !== 'tick' && member_id !== prior.member_id) return refused('wrong_consent_scope');
    const c = prior.consent, state = prior.state;
    let result;
    if (action === 'tick') {
      result = reviews.tick(state, c, { ...this.reviewAuthority(authority, prior), budget_ok: true, now, accepted_at: prior.acceptance.accepted_at,
        reserve: (runKey, max_nano, recurring_period) => {
          if (!authority || new Date(now).toISOString().slice(0, 7) !== authority.period) return refused('billing_period_stale');
          const acceptance = prior.acceptance;
          const capped = this.apply(payer, authority, 'set_ceiling', { ceiling_id: acceptance.ceiling_id, nano: acceptance.ceiling_nano });
          if (!capped.ok) return capped;
          const scope = { member_id: prior.member_id, book_id: c.book_id, max_nano, acceptance, ceiling_id: acceptance.ceiling_id,
            quote_expires_at: acceptance.expires_at, rate_revision: c.rate_revision, tariff_revision: acceptance.tariff_revision, period: authority.period,
            policy_version: authority.policy_version, membership_version: prior.membership_version, plan_hash: acceptance.consent_digest,
            recurring_consent_id: c.consent_id, recurring_period };
          const entitlement = this.apply(payer, authority, 'hosted_entitlement', { scope });
          if (!entitlement.ok) return entitlement;
          return this.apply(payer, authority, 'reserve', { key: runKey, scope: { ...scope, entitlement_ref: entitlement.entitlement_ref }, now }, true);
        } });
      if (state.status === 'paused' || state.status === 'ended') this.releaseReviewHolds(payer, authority, prior, now);
    } else if (action === 'pause' || action === 'cancel') {
      reviews[action](state);
      this.releaseReviewHolds(payer, authority, prior, now);
    } else if (action === 'resume') {
      if (now >= reviews.consentEndsAt(c)) {
        state.status = 'ended';
        this.releaseReviewHolds(payer, authority, prior, now);
        this.saveReview(prior);
        return refused('consent_ended');
      }
      const reason = reviews.pauseReason(c, this.reviewAuthority(authority, prior));
      if (reason) return refused(reason);
      const resumed = reviews.resume(state, { now });
      if (!resumed.ok) return resumed;
    } else if (action !== 'state') return refused('unknown_review_action');
    this.saveReview(prior);
    return { ok: true, status: state.status, paused_reason: state.paused_reason, result, runs: state.runs, drafts: state.drafts, notices: state.notices,
      preview: this.reviewPreview(authority, prior, now) };
  }
}
