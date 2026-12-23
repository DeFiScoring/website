// Test entry for Miniflare: routes /racy to the control and everything else to the ledger.
export { PayerLedgerDO } from '../../../worker/do/payer-ledger-do.js';
export { RacyLedgerDO } from './racy-control.js';
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const ns = u.pathname === '/racy' ? env.RACY : env.PAYER_LEDGER;
    return ns.get(ns.idFromName(u.searchParams.get('payer') || 'payer-fixture')).fetch(request);
  },
};
