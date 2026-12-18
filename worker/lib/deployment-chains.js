// worker/lib/deployment-chains.js
// ----------------------------------------------------------------------------
// Deployment → chain join for per-chain coverage (#167) over #164 netting
// output. Pure: the caller reads `registry_deployments` rows (#150; columns
// id, chain_namespace, chain_reference) and passes them in. Nothing here
// reads tables or guesses a chain.
//
// #164's nettedSupply().legs identify a leg by `deploymentId`; #167's
// splitByChain needs `chain` (CAIP-2). A leg whose deployment has no
// registry row keeps `chain: null` and is listed in `unmapped`, so the
// caller can refuse the per-chain split for that asset instead of
// attributing its cap to a wrong or invented chain.
// ----------------------------------------------------------------------------

export const DEPLOYMENT_CHAINS_VERSION = '1.0.0';

// CAIP-2: namespace [-a-z0-9]{3,8}, reference [-_a-zA-Z0-9]{1,32}.
const NAMESPACE = /^[-a-z0-9]{3,8}$/;
const REFERENCE = /^[-_a-zA-Z0-9]{1,32}$/;

/** CAIP-2 chain id of one registry deployment row. Throws on a malformed row. */
export function chainOf(row) {
  const ns = row?.chain_namespace, ref = row?.chain_reference;
  if (typeof ns !== 'string' || !NAMESPACE.test(ns)) throw new TypeError(`deployment ${row?.id}: chain_namespace is not CAIP-2`);
  if (typeof ref !== 'string' || !REFERENCE.test(ref)) throw new TypeError(`deployment ${row?.id}: chain_reference is not CAIP-2`);
  return `${ns}:${ref}`;
}

/**
 * Map deployment id → CAIP-2 chain. A deployment's chain is part of its
 * natural key and never changes, so status and validity do not matter
 * here (a withdrawn deployment still lives on its chain). Two rows for one
 * id that disagree on the chain are a registry error and throw.
 */
export function chainIndex(rows) {
  const index = new Map();
  for (const r of rows || []) {
    if (typeof r?.id !== 'string' || !r.id) throw new TypeError('deployment row without id');
    const c = chainOf(r);
    const prev = index.get(r.id);
    if (prev && prev !== c) throw new Error(`deployment ${r.id} recorded on two chains: ${prev} and ${c}`);
    index.set(r.id, c);
  }
  return index;
}

/**
 * Add `chain` to each #164 leg. Returns { legs, unmapped, status }:
 *   status 'complete' when every counted leg has a chain;
 *   'incomplete' when a counted leg does not (the per-chain split of that
 *   asset must not be computed); uncounted legs without a chain are listed
 *   but do not block, since they carry no cap share.
 */
export function legsWithChain(legs, index) {
  if (!(index instanceof Map)) throw new TypeError('index must be a Map from chainIndex()');
  const out = [], unmapped = [];
  let blocking = false;
  for (const l of legs || []) {
    const chain = index.get(l.deploymentId) ?? null;
    if (!chain) { unmapped.push(l.deploymentId); if (l.counted) blocking = true; }
    out.push({ ...l, chain });
  }
  return { legs: out, unmapped: unmapped.sort(), status: blocking ? 'incomplete' : 'complete' };
}

/**
 * For a whole netted universe (#164 nettedUniverse().rows): Map assetId →
 * chain-shaped legs, for #167 computeCoverage({ legs }). An asset with a
 * counted leg that has no chain is left out of the map and listed in
 * `incomplete`, so coverage reports it as not attributable rather than
 * splitting it on partial information.
 */
export function coverageLegs(nettedRows, index) {
  const legs = new Map(), incomplete = [];
  for (const row of nettedRows || []) {
    const r = legsWithChain(row.legs, index);
    if (r.status === 'complete') legs.set(row.assetId, r.legs);
    else incomplete.push({ assetId: row.assetId, unmapped: r.unmapped });
  }
  return { legs, incomplete: incomplete.sort((a, b) => (a.assetId < b.assetId ? -1 : 1)) };
}
