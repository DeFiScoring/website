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
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const cols = head.split(',').map((c) => c.trim());
  const required = ['rank', 'coingecko_id', 'market_cap_usd', 'asset_type',
    'home_chain', 'chain_family', 'retrieved_at_utc', 'source_url'];
  if (new Set(cols).size !== cols.length || cols.includes('') || required.some((c) => !cols.includes(c))) {
    throw new Error('invalid snapshot header');
  }
  const ids = new Set();
  const ranks = new Set();
  return lines.map((line, i) => {
    // This snapshot format has no quoted fields or embedded commas.
    // Report the location only: the source rows are not for redistribution.
    const cells = line.split(',');
    const row = i + 2;
    if (cells.length !== cols.length || line.includes('"')) throw new Error('invalid snapshot row ' + row);
    const r = Object.fromEntries(cols.map((c, j) => [c, cells[j].trim()]));
    for (const field of required) {
      if (!r[field]) throw new Error('missing ' + field + ' at row ' + row);
    }
    const id = r.coingecko_id.toLowerCase();
    if (ids.has(id)) throw new Error('duplicate coingecko_id at row ' + row);
    ids.add(id);
    // The scenarios match these labels exactly: 'Unknown' would count as a known
    // home chain, and 'Native_L1' would drop the asset from the native universe.
    for (const field of ['asset_type', 'chain_family']) {
      if (r[field] !== r[field].toLowerCase()) throw new Error('invalid ' + field + ' at row ' + row);
    }
    if (r.home_chain !== 'unknown' && r.home_chain.toLowerCase() === 'unknown') throw new Error('invalid home_chain at row ' + row);
    const at = new Date(r.retrieved_at_utc);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(r.retrieved_at_utc) || Number.isNaN(at.getTime()) ||
        at.toISOString().slice(0, 19) !== r.retrieved_at_utc.slice(0, 19)) {
      throw new Error('invalid retrieved_at_utc at row ' + row);
    }
    const rank = Number(r.rank);
    if (!/^\d+$/.test(r.rank) || !Number.isSafeInteger(rank) || rank < 1 || ranks.has(rank)) {
      throw new Error('invalid or duplicate rank at row ' + row);
    }
    ranks.add(rank);
    const raw = r.market_cap_usd;
    const cap = Number(raw);
    // Reject non-decimal input, overflow and underflow of nonzero values.
    if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(cap) ||
        (cap === 0 && /[1-9]/.test(raw.split(/[eE]/)[0]))) {
      throw new Error('invalid market_cap_usd at row ' + row);
    }
    return { ...r, rank, market_cap_usd: cap };
  });
}

export function classify(rows, decision) {
  return rows.map((r) => {
    const o = Object.hasOwn(decision.overrides, r.coingecko_id) ? decision.overrides[r.coingecko_id] : {};
    const home = o.home_chain ?? r.home_chain;
    const families = decision.family_by_home_chain;
    const fam = o.chain_family ?? (Object.hasOwn(families, home) ? families[home] : r.chain_family);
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
  if (!Number.isFinite(total) || total <= 0) throw new Error('invalid coverage denominator');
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
  const native = rows.filter(isNative);
  const byFamily = new Map();
  for (const r of native) {
    byFamily.set(r.chain_family, (byFamily.get(r.chain_family) ?? 0) + r.market_cap_usd);
  }
  const nativeCap = native.reduce((a, r) => a + r.market_cap_usd, 0);
  return {
    snapshot_sha256: createHash('sha256').update(csvText).digest('hex'),
    retrieved_at_utc: [...new Set(rows.map((r) => r.retrieved_at_utc))],
    native_assets: coverage(rows, decision.scenarios, decision, isNative),
    all_top_n: coverage(rows, decision.scenarios, decision, () => true),
    native_families_by_cap: [...byFamily]
      .map(([family, cap]) => ({ family, cap_share_of_native: cap / nativeCap }))
      .sort((a, b) => b.cap_share_of_native - a.cap_share_of_native),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) { console.error('usage: non-evm-coverage.mjs <snapshot.csv>'); process.exit(2); }
  const decision = JSON.parse(fs.readFileSync(path.join(root, 'docs/decisions/first-non-evm-adapter.json'), 'utf8'));
  console.log(JSON.stringify(run(fs.readFileSync(file, 'utf8'), decision), null, 2));
}
