// Miniflare entry. /racy is a deliberately wrong control: it waits between the check and the write.
import { HistoryLedgerDO as Real } from '../../../worker/do/history-ledger-do.js';
/** The real object, with a count of the rows it writes, as billed. */
export class HistoryLedgerDO extends Real {
  constructor(ctx) {
    const sql = ctx.storage.sql, count = { written: 0 };
    super({ storage: { transactionSync: (fn) => ctx.storage.transactionSync(fn), sql: { get databaseSize() { return sql.databaseSize; }, exec: (q, ...v) => { const c = sql.exec(q, ...v), rows = c.toArray(); count.written += c.rowsWritten; return { toArray: () => rows }; } } } });
    const handle = this.fetch;
    this.fetch = async (request) => { const r = await handle(request); return new Response(r.body, { headers: { 'x-rows-written': String(count.written) } }); };
  }
}
export class RacyCreditsDO {
  constructor(ctx) { this.storage = ctx.storage; }
  fetch = async () => {
    const used = (await this.storage.get('used', { allowConcurrency: true })) ?? 0;
    await new Promise((r) => setTimeout(r, 20));
    if (used >= 10) return Response.json({ ok: false });
    await this.storage.put('used', used + 1, { allowConcurrency: true });
    return Response.json({ ok: true });
  };
}
export default {
  fetch(request, env) {
    const u = new URL(request.url), ns = u.pathname === '/racy' ? env.RACY : env.LEDGER;
    return ns.get(ns.idFromName(u.searchParams.get('org') || 'org_1')).fetch(request);
  },
};
