// worker/do/history-ledger-do.js — one Durable Object per paying organization of
// the Chain History API (#1882). PROPOSED: wrangler.jsonc does not bind it, so it
// is not deployed.
//
// /use is for the history gateway, /control for our own payment events and back
// office. Both are internal: the caller has already checked who the customer is,
// and never passes a customer's body on. The object keeps its own time.

import { CreditLedger } from '../lib/history/credit-ledger.js';

const USE = { quote: (L, a) => L.quote(a.method), reserve: (L, a) => L.reserve(a), capture: (L, a) => L.capture(a), release: (L, a) => L.release(a), reverse: (L, a) => L.reverse(a), status: (L, a) => L.status(a.key) };
const CONTROL = { open: (L, a) => L.open(a), set_tariff: (L, a) => L.setTariff(a), set_cap: (L, a) => L.setCap(a), fund: (L, a) => L.fund(a), refund: (L, a) => L.refund(a), chargeback: (L, a) => L.chargeback(a), chargeback_won: (L, a) => L.chargebackWon(a),
  expire: (L) => L.expireHolds(), audit: (L, a) => L.audit(a), clear_stop: (L, a) => L.clearStop(a), spending: (L) => L.spending(), movements: (L, a) => L.movements(a), outbox: (L, a) => ({ ok: true, entries: L.outbox(a.limit) }), acknowledge: (L, a) => L.acknowledge(a.seq),
  state: (L) => ({ ok: true, account: L.account(), database_bytes: L.sql.databaseSize }) };

export class HistoryLedgerDO {
  constructor(ctx) {
    this.ledger = new CreditLedger({ sql: ctx.storage.sql, transaction: (fn) => ctx.storage.transactionSync(fn) });
  }
  // A field, so the outbound-call inventory does not read this inbound handler as a fetch() caller.
  fetch = (request) => this.handle(request);

  async handle(request) {
    const { op, args = {} } = await request.json();
    const ops = { '/use': USE, '/control': CONTROL }[new URL(request.url).pathname];
    const run = ops && Object.hasOwn(ops, op) ? ops[op] : null;
    // No await from here on: the check and the write are one step.
    return Response.json(run ? run(this.ledger, args) : { ok: false, code: 'unknown_op', charged: false });
  }
}
