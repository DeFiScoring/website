// worker/do/payer-ledger-do.js — one SQLite-backed Durable Object per paying
// scope (#858). PROPOSED: wrangler.jsonc does not bind it, so it is not deployed.
//
// Each request runs one PayerLedger method and persists the snapshot in the
// same synchronous step (ctx.storage.sql). There is no await between reading
// the caps and writing the hold, so concurrent requests are serialized by the
// object itself; D1 would only receive a reporting projection of `journal`.
// test/payer-ledger-do.mjs runs this class in a local workerd (Miniflare) with
// true concurrent requests, next to a deliberately racy control.

import { PayerLedger } from '../lib/usage-ledger.js';

const toJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { $n: x.toString() } : x));

export class PayerLedgerDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK (id = 1), snap TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS hosted_authority (member_id TEXT NOT NULL, book_id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(member_id, book_id))');
    this.ledger = null;
  }

  load(init) {
    if (this.ledger) return this.ledger;
    const row = this.sql.exec('SELECT snap FROM ledger WHERE id = 1').toArray()[0];
    const readHostedAuthority = ({ member_id, book_id }) => this.readHostedAuthority(member_id, book_id);
    this.ledger = row ? PayerLedger.restore(JSON.parse(row.snap), { readHostedAuthority }) : new PayerLedger(init, { readHostedAuthority });
    return this.ledger;
  }

  readHostedAuthority(member_id, book_id) {
    const row = this.sql.exec('SELECT record FROM hosted_authority WHERE member_id = ? AND book_id = ?', member_id, book_id).toArray()[0];
    return row ? JSON.parse(row.record) : null;
  }

  // Private server-side control operation. The reserve operation never reads
  // plan, opt-in or flag values from the reservation payload.
  setHostedAuthority({ member_id, book_id, account_kind, policy_version, flag, hosted_opt_in, version }) {
    if (![member_id, book_id, account_kind, policy_version].every((s) => typeof s === 'string' && s.length > 0)
        || typeof flag !== 'boolean' || typeof hosted_opt_in !== 'boolean' || !Number.isSafeInteger(version) || version < 0) {
      return { ok: false, code: 'invalid_hosted_authority' };
    }
    const next = JSON.stringify({ account_kind, policy_version, flag, hosted_opt_in, version });
    const current = this.readHostedAuthority(member_id, book_id);
    if (current && version <= current.version) {
      return next === JSON.stringify(current) ? { ok: true, replay: true } : { ok: false, code: 'stale_hosted_authority' };
    }
    this.sql.exec('INSERT INTO hosted_authority (member_id, book_id, record) VALUES (?, ?, ?) ON CONFLICT(member_id, book_id) DO UPDATE SET record = excluded.record',
      member_id, book_id, next);
    return { ok: true };
  }

  save() {
    this.sql.exec('INSERT INTO ledger (id, snap) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snap = excluded.snap', toJson(this.ledger.snapshot()));
  }

  // The Durable Object entry point. Declared as a field so the outbound-call
  // inventory does not read this inbound handler as a fetch() caller.
  fetch = (request) => this.handle(request);

  async handle(request) {
    const body = JSON.parse(await request.text(), (_, v) => (v && typeof v === 'object' && '$n' in v ? BigInt(v.$n) : v));
    // From here to the response there is no await: check and write are one step.
    const L = this.load(body.init);
    let out;
    switch (body.op) {
      case 'set_hosted_authority': out = this.setHostedAuthority(body.args); break;
      case 'hosted_entitlement': out = L.hostedEntitlement(body.args.scope); break;
      case 'reserve': out = L.reserve(body.args); break;
      case 'allocate': out = L.allocate(body.args.key, body.args.tasks); break;
      case 'dispatch': out = L.dispatch(body.args.key); break;
      case 'settle': out = L.settle(body.args.key, body.args.priced, body.args.now); break;
      case 'cancel': out = L.cancel(body.args.key, body.args.now); break;
      case 'refund': out = L.refund(body.args.key, body.args.refund_id, body.args.nano, body.args.now); break;
      case 'set_ceiling': out = L.setCeiling(body.args.ceiling_id, body.args.nano); break;
      case 'state': out = { ok: true, committed: L.committed(), jobs: L.jobs.size, reconcile: L.reconcile() }; break;
      default: out = { ok: false, code: 'unknown_op' };
    }
    this.save();
    const safe = out && out.job ? { ...out, job: { job_id: out.job.job_id, state: out.job.state } } : out;
    return new Response(toJson(safe), { headers: { 'content-type': 'application/json' } });
  }
}
