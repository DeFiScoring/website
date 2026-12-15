#!/usr/bin/env node
/* Coverage comparison for the first non-EVM adapter decision (#187).
 *
 *   node scripts/coverage/non-evm-coverage.mjs <snapshot.csv>
 *
 * The snapshot CSV (rank, coingecko_id, …, market_cap_usd, asset_type,
 * home_chain, chain_family, retrieved_at_utc, source_url) is NOT committed:
 * it is third-party market data retrieved without a commercial licence, and
 * this repository is public. The decision record keeps its sha256 so a
 * holder of the file can reproduce every figure. Classification overrides
 * reviewed in this repository are in docs/decisions/first-non-evm-adapter.json.
 *
 * Coverage of an asset = its home chain is readable by the adapters in a
 * scenario. "Supported EVM" means the chains in worker/lib/chains.js today.
 * Rows with an unknown home chain are counted as not covered and reported
 * separately; they are never assigned a chain.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseCsv(text) {
  const [head, ...lines] = text.trim().split('\n');
  const cols = head.split(',');
  return lines.map((l) => {
    const cells = l.split(',');
    // source_url is the last column and holds no commas; name has none in this snapshot.
    if (cells.length !== cols.length) throw new Error(`bad row: ${l.slice(0, 60)}`);
    const r = Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
    r.rank = Number(r.rank); r.market_cap_usd = Number(r.market_cap_usd);
    return r;
  });
}

export function classify(rows, decision) {
  return rows.map((r) => {
    const o = decision.overrides[r.coingecko_id] || {};
    const home = o.home_chain ?? r.home_chain;
    const fam = o.chain_family ?? decision.family_by_home_chain[home] ?? r.chain_family;
    return { ...r, home_chain: home, chain_family: fam, asset_type: o.asset_type ?? r.asset_type, overridden: Object.keys(o).length > 0 };
  });
}

/** Which rows a scenario covers. */
export function covered(r, scenario, decision) {
  if (r.home_chain === 'unknown') return false;
  if (scenario.any_evm && r.chain_family === 'evm') return true;
  if (decision.supported_evm_home_chains.includes(r.home_chain)) return true;
  return (scenario.adds || []).includes(r.chain_family);
}

export function coverage(rows, scenarios, decision, universeFilter) {
  const u = rows.filter(universeFilter);
  const total = u.reduce((a, r) => a + r.market_cap_usd, 0);
  const unknown = u.filter((r) => r.home_chain === 'unknown' || r.chain_family === 'unknown');
  return {
    n: u.length,
    unknown_home_or_family: { n: unknown.length, cap_share: unknown.reduce((a, r) => a + r.market_cap_usd, 0) / total, ids: unknown.map((r) => r.coingecko_id) },
    scenarios: scenarios.map((s) => {
      const c = u.filter((r) => covered(r, s, decision));
      return { id: s.id, label: s.label, entities: c.length, entity_share: c.length / u.length, cap_share: c.reduce((a, r) => a + r.market_cap_usd, 0) / total };
    }),
  };
}

export function run(csvText, decision) {
  const rows = classify(parseCsv(csvText), decision);
  const isNative = (r) => ['native_l1', 'native_l2_gas'].includes(r.asset_type);
  return {
    snapshot_sha256: createHash('sha256').update(csvText).digest('hex'),
    retrieved_at_utc: [...new Set(rows.map((r) => r.retrieved_at_utc))],
    native_assets: coverage(rows, decision.scenarios, decision, isNative),
    all_top_n: coverage(rows, decision.scenarios, decision, () => true),
    native_families_by_cap: Object.entries(rows.filter(isNative).reduce((m, r) => ((m[r.chain_family] = (m[r.chain_family] || 0) + r.market_cap_usd), m), {}))
      .map(([family, cap]) => ({ family, cap_share_of_native: cap / rows.filter(isNative).reduce((a, r) => a + r.market_cap_usd, 0) }))
      .sort((a, b) => b.cap_share_of_native - a.cap_share_of_native),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) { console.error('usage: non-evm-coverage.mjs <snapshot.csv>'); process.exit(2); }
  const decision = JSON.parse(fs.readFileSync(path.join(root, 'docs/decisions/first-non-evm-adapter.json'), 'utf8'));
  console.log(JSON.stringify(run(fs.readFileSync(file, 'utf8'), decision), null, 2));
}
