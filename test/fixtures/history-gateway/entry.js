// workerd entry: the gateway with the real ledger object of #1882. Invented chains, keys and rights.
import { CHAINS } from '../../../scripts/chain-history-spec.mjs';
import { createGateway } from '../../../tools/history/gateway/gateway.js';
import { createLimiter } from '../../../tools/history/gateway/limits.js';
import { METHODS } from '../../../tools/history/gateway/request.js';
import { storeChain, storeSource } from '../../../tools/history/gateway/store-source.js';
import { createService } from '../chain-history/service.mjs';
import { IDS, KEYS, LIMITS, all, record, rights, sha, storeParts } from './parts.mjs';
export { HistoryLedgerDO } from '../../../worker/do/history-ledger-do.js';

const now = Date.parse('2027-01-02T12:00:00.000Z'), rec = rights(), records = new Map([[sha(KEYS.a), record('a')], [sha(KEYS.b), record('b')]]);
const limits = { ...LIMITS, organization_open: 200, global_open: 400, peer_refused_per_minute: 200, deadline_ms: 20_000 };
let gateway = null;
const make = (env) => {
  const service = createService();
  return createGateway({
    config: { environment: 'sandbox', switches: { on: env.GATEWAY === 'on', paid: true, chains: all(IDS), methods: all(METHODS) }, limits }, now: () => now, policy: () => rec,
    authority: { resolve: async (d) => records.get(d) ?? null }, limiter: createLimiter({ limits, now: () => now }), pools: { take: () => () => {} }, cursorSecret: new Uint8Array(32).fill(7),
    ledgerFor: (org) => Object.fromEntries(['reserve', 'capture', 'release', 'reverse', 'status'].map((op) => [op, async (args) => (await env.LEDGER.get(env.LEDGER.idFromName(org)).fetch('http://ledger.invalid/use', { method: 'POST', body: JSON.stringify({ op, args }) })).json()])),
    chains: Object.fromEntries(CHAINS.map((c) => { const s = storeParts(service, c.id); return [c.id, { ...storeChain(s), finality: { method: 'finalized_tag', rollup_notion: c.rollup, policy_version: '1' }, sources: [storeSource({ id: 'live', source: 'live', live: true, ...s })] }]; })),
  });
};
export default {
  fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === '/control') return env.LEDGER.get(env.LEDGER.idFromName(u.searchParams.get('org'))).fetch(request);
    return (gateway ??= make(env))(request);
  },
};
