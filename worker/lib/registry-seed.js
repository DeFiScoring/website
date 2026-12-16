// worker/lib/registry-seed.js
// ----------------------------------------------------------------------------
// Seed the asset registry (#150) from the lists already in the repository,
// and resolve legacy keys through a crosswalk (#159).
//
//   planSeed(lists)            pure: lists → one outcome per source row
//   applySeed(db, plan, opts)  writes registry rows; idempotent (re-running
//                              finds every row and writes nothing new)
//   crosswalkLegacy(db, item)  legacy key → registry id, never rewriting the
//                              stored user row; unknown keys are returned
//                              flagged, never dropped
//
// Outcomes: mapped | mapped-with-warning | unmapped | skipped-duplicate.
// Nothing is guessed: an underlying named only by ticker, an issuer string
// naming several parties, or a category outside the #151 vocabulary is
// reported, not linked (#155: never resolve identity by ticker).
// ----------------------------------------------------------------------------

import { addDeployment, addMapping, addName, addRelationship, createAsset, createEntity, resolveDeployment } from './registry.js';
import { mintRegistryId } from './registry-lifecycle.js';
import { normalizeDeployment, PARSE_STATUS } from './ids.js';
import { mapProviderCategory } from './classification.js';

export const SEED_VERSION = '1.0.0';
export const OUTCOMES = Object.freeze(['mapped', 'mapped-with-warning', 'unmapped', 'skipped-duplicate']);
export const LISTS = Object.freeze(['chains', 'protocols', 'yield_tokens', 'rwa_tokens']);
const PROVIDER = Object.freeze({ protocols: 'repo-protocols', yield_tokens: 'repo-yield-tokens', rwa_tokens: 'repo-rwa-tokens' });

const evmParts = (chainId, address) => ({ chainNamespace: 'eip155', chainReference: String(chainId), assetNamespace: 'erc20', assetReference: String(address) });

/**
 * lists = {
 *   chains:      worker/lib/chains.js CHAINS,
 *   protocols:   _data/protocols.yml protocols (parsed),
 *   yieldTokens: worker/lib/defi-protocols.js YIELD_TOKENS,
 *   rwaTokens:   assets/js/rwa-asset-score.js RWA_TOKENS ({address: meta}),
 * }
 * Returns { version, rows, report } where each row is
 *   { list, key, outcome, reasons[], warnings[], natural_key?, writes }.
 */
export function planSeed({ chains = [], protocols = [], yieldTokens = {}, rwaTokens = {} } = {}) {
  const rows = [];
  const chainById = new Map(chains.map((c) => [c.id, c]));

  // ---- chains: reference data (legacy chain string → CAIP-2). The chain
  // registry itself is #204's `chains` table; nothing is written here.
  for (const c of chains) {
    const ok = Number.isInteger(c.chainId) && c.chainId > 0;
    rows.push({ list: 'chains', key: c.id, outcome: ok ? 'mapped' : 'unmapped', reasons: ok ? [] : ['no-evm-chain-id'],
      warnings: [], chain_ref: ok ? `eip155:${c.chainId}` : null, writes: null });
  }

  // ---- protocols: a protocol id per slug; each listed contract maps to it.
  const seenContract = new Map();
  const seenSlug = new Set();
  for (const p of protocols) {
    if (seenSlug.has(p.slug)) { rows.push({ list: 'protocols', key: p.slug, outcome: 'skipped-duplicate', reasons: ['duplicate-slug'], warnings: [], writes: null }); continue; }
    seenSlug.add(p.slug);
    const warnings = [];
    const contracts = [];
    for (const c of p.contracts || []) {
      const n = normalizeDeployment(evmParts(c.chain_id, c.address));
      if (n.status !== PARSE_STATUS.valid) { warnings.push(`contract-unparseable:${c.chain_id}:${c.address}`); continue; }
      const ref = `eip155:${c.chain_id}:${n.parts.assetReference}`;
      if (seenContract.has(ref) && seenContract.get(ref) !== p.slug) { warnings.push(`contract-listed-under-${seenContract.get(ref)}:${ref}`); continue; }
      seenContract.set(ref, p.slug);
      contracts.push({ ref, label: c.label || null });
    }
    rows.push({ list: 'protocols', key: p.slug, outcome: warnings.length ? 'mapped-with-warning' : 'mapped', reasons: [], warnings,
      writes: { kind: 'protocol', name: p.name, category: p.category, contracts } });
  }

  // ---- fungible tokens from the yield-token and RWA lists
  const assetByKey = new Map(); // natural key -> {list, key}
  const tickerCount = new Map();
  const tokens = [];
  for (const [chain, list] of Object.entries(yieldTokens)) {
    for (const t of list) tokens.push({ list: 'yield_tokens', chain, address: t.contract, symbol: t.symbol, name: t.name, underlying: t.underlying, slug: t.slug, category: t.category });
  }
  for (const [address, t] of Object.entries(rwaTokens)) {
    tokens.push({ list: 'rwa_tokens', chain: t.chain, address, symbol: t.symbol, name: t.name, issuer: t.issuer, category: t.category });
  }
  // Count tickers per distinct deployment, so one token listed twice is not
  // reported as two assets sharing a ticker.
  const symbolByDeployment = new Map();
  for (const t of tokens) {
    const chain = chainById.get(t.chain);
    const n = chain ? normalizeDeployment(evmParts(chain.chainId, t.address)) : null;
    symbolByDeployment.set(n?.key ?? `${t.chain}:${t.address}`, t.symbol);
  }
  for (const sym of symbolByDeployment.values()) tickerCount.set(sym, (tickerCount.get(sym) || 0) + 1);

  for (const t of tokens) {
    const key = `${t.chain}:${String(t.address).toLowerCase()}`;
    const chain = chainById.get(t.chain);
    if (!chain) { rows.push({ list: t.list, key, outcome: 'unmapped', reasons: [`unknown-chain:${t.chain}`], warnings: [], writes: null }); continue; }
    const n = normalizeDeployment(evmParts(chain.chainId, t.address));
    if (n.status !== PARSE_STATUS.valid) { rows.push({ list: t.list, key, outcome: 'unmapped', reasons: [`contract-${n.status}`], warnings: [], writes: null }); continue; }
    if (assetByKey.has(n.key)) {
      const first = assetByKey.get(n.key);
      rows.push({ list: t.list, key, outcome: 'skipped-duplicate', reasons: [`same-deployment-as:${first.list}:${first.key}`], warnings: [], natural_key: n.key, writes: null });
      continue;
    }
    assetByKey.set(n.key, { list: t.list, key });
    const warnings = [];
    const writes = { kind: 'token', natural_key: n.key, parts: n.parts, ticker: t.symbol, name: t.name, issuer: null, protocol_slug: t.slug || null };
    if (t.underlying) {
      // Underlying named by ticker only: reported, never linked (#155).
      warnings.push((tickerCount.get(t.underlying) || 0) > 1 ? `underlying-ticker-ambiguous:${t.underlying}` : `underlying-named-by-ticker:${t.underlying}`);
    }
    if (t.issuer) {
      if (/\s\/\s|,|\s&\s|\band\b/.test(t.issuer)) warnings.push(`issuer-names-multiple-parties:${t.issuer}`);
      else writes.issuer = t.issuer;
    }
    if (t.category) {
      const c = mapProviderCategory(PROVIDER[t.list], t.category);
      if (c.status !== 'classified') warnings.push(`category-unclassified:${t.category}`);
    }
    if ((tickerCount.get(t.symbol) || 0) > 1) warnings.push(`ticker-shared-in-lists:${t.symbol}`);
    rows.push({ list: t.list, key, outcome: warnings.length ? 'mapped-with-warning' : 'mapped', reasons: [], warnings, natural_key: n.key, writes });
  }

  rows.sort((a, b) => LISTS.indexOf(a.list) - LISTS.indexOf(b.list) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { version: SEED_VERSION, rows, report: seedReport(rows) };
}

export function seedReport(rows) {
  const counts = {};
  for (const l of LISTS) counts[l] = Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
  for (const r of rows) counts[r.list][r.outcome] += 1;
  for (const l of LISTS) counts[l].total = rows.filter((r) => r.list === l).length;
  return counts;
}

/** Markdown report (committed as docs/data-contracts/registry-seed-report.md). */
export function renderReport(plan, { sourceCommit = 'working tree' } = {}) {
  const lines = [
    '# Registry seed report (#159)', '',
    `Generated by \`node scripts/seed-registry.mjs --report\` (seed ${plan.version}) from the repository lists at ${sourceCommit}.`,
    '`test/registry-parity.mjs` regenerates it and fails if this file is out of date. No row is dropped silently.', '',
    '| List | Mapped | Mapped with warning | Unmapped | Skipped duplicate | Total |', '|---|---|---|---|---|---|',
  ];
  for (const l of LISTS) {
    const c = plan.report[l];
    lines.push(`| ${l} | ${c.mapped} | ${c['mapped-with-warning']} | ${c.unmapped} | ${c['skipped-duplicate']} | ${c.total} |`);
  }
  lines.push('', '## Rows', '', '| List | Legacy key | Outcome | Reasons / warnings |', '|---|---|---|---|');
  for (const r of plan.rows) {
    lines.push(`| ${r.list} | \`${r.key}\` | ${r.outcome} | ${[...r.reasons, ...r.warnings].map((x) => '`' + x + '`').join(', ') || '—'} |`);
  }
  return lines.join('\n') + '\n';
}

// ---- apply ------------------------------------------------------------------------

async function mappingSubject(db, provider, kind, providerId) {
  const r = await db.prepare(
    `SELECT subject_id FROM registry_identifier_mappings
      WHERE provider = ? AND provider_id_kind = ? AND provider_id = ? AND state = 'current' LIMIT 1`,
  ).bind(provider, kind, providerId).first();
  return r?.subject_id ?? null;
}

async function seededEntity(db, name) {
  const r = await db.prepare(
    `SELECT n.subject_id FROM registry_names n JOIN registry_events e ON e.subject_id = n.subject_id
      WHERE n.name_kind = 'legal_name' AND n.value = ? AND n.subject_id GLOB 'ent_*' AND e.event_key GLOB 'seed159:*' LIMIT 1`,
  ).bind(name).first();
  return r?.subject_id ?? null;
}

/**
 * Write a plan. opts = { at (unix ms), sourceCommit, recordedBy }.
 * Every write has a deterministic event key, so a re-run is a no-op.
 * Returns { applied, noop, ids: { [list:key]: id } }.
 */
export async function applySeed(db, plan, { at, sourceCommit, recordedBy = 'seed:registry-159' } = {}) {
  if (!Number.isSafeInteger(at)) throw new TypeError('at (unix ms) is required');
  if (!sourceCommit) throw new TypeError('sourceCommit is required (provenance)');
  let applied = 0, noop = 0;
  const ids = {};
  const count = (r) => { if (r.status === 'applied') applied++; else if (r.status === 'no-op') noop++; else throw new Error(`seed write failed: ${JSON.stringify(r)}`); };
  const prov = (file) => ({ sourceRef: `repo:${file}@${sourceCommit}`, observedAt: at, recordedAt: at, recordedBy, evidenceLocator: `repo://${file}@${sourceCommit}` });
  const ev = (k) => ({ eventKey: `seed159:${k}`, effectiveAt: at, reason: 'seed from a repository list (#159)' });
  const FILES = { protocols: '_data/protocols.yml', yield_tokens: 'worker/lib/defi-protocols.js', rwa_tokens: 'assets/js/rwa-asset-score.js' };

  for (const r of plan.rows) {
    if (!r.writes || r.outcome === 'unmapped' || r.outcome === 'skipped-duplicate') continue;
    const p = prov(FILES[r.list]);
    const k = `${r.list}:${r.key}`;
    if (r.writes.kind === 'protocol') {
      let id = await mappingSubject(db, PROVIDER.protocols, 'protocol', r.key);
      if (!id) id = await mintRegistryId(db, 'protocol');
      count(await addMapping(db, { provider: PROVIDER.protocols, providerIdKind: 'protocol', providerId: r.key, subjectId: id, method: 'provider-declared', validFrom: at }, p, ev(`${k}:slug`)));
      count(await addName(db, { subjectId: id, nameKind: 'display_name', value: r.writes.name, validFrom: at }, p, ev(`${k}:name`)));
      for (const c of r.writes.contracts) {
        count(await addMapping(db, { provider: PROVIDER.protocols, providerIdKind: 'protocol', providerId: c.ref, subjectId: id, method: 'provider-declared', validFrom: at }, p, ev(`${k}:contract:${c.ref}`)));
      }
      ids[k] = id;
    } else {
      const found = await resolveDeployment(db, r.writes.parts);
      if (found.status === 'unavailable') throw new Error('registry unavailable');
      let assetId = found.deployment?.asset_id ?? null;
      let depId = found.deployment?.id ?? null;
      if (!assetId) assetId = await mintRegistryId(db, 'asset');
      if (!depId) depId = await mintRegistryId(db, 'deployment');
      count(await createAsset(db, { id: assetId, status: 'active', validFrom: at }, p, ev(`${k}:asset`)));
      count(await addDeployment(db, { id: depId, assetId, ...r.writes.parts, validFrom: at }, p, ev(`${k}:deployment`)));
      count(await addName(db, { subjectId: assetId, nameKind: 'ticker', value: r.writes.ticker, validFrom: at }, p, ev(`${k}:ticker`)));
      count(await addName(db, { subjectId: assetId, nameKind: 'display_name', value: r.writes.name, validFrom: at }, p, ev(`${k}:name`)));
      count(await addMapping(db, { provider: PROVIDER[r.list], providerIdKind: 'deployment', providerId: r.key, subjectId: depId, method: 'contract-exact', validFrom: at }, p, ev(`${k}:mapping`)));
      if (r.writes.issuer) {
        let ent = await seededEntity(db, r.writes.issuer);
        if (!ent) ent = await mintRegistryId(db, 'entity');
        count(await createEntity(db, { id: ent, kind: 'issuer', validFrom: at }, p, ev(`issuer:${r.writes.issuer}:entity`)));
        count(await addName(db, { subjectId: ent, nameKind: 'legal_name', value: r.writes.issuer, validFrom: at }, p, ev(`issuer:${r.writes.issuer}:name`)));
        count(await addRelationship(db, { kind: 'issued_by', fromId: assetId, toId: ent, validFrom: at }, p, ev(`${k}:issued_by`)));
      }
      ids[k] = assetId;
    }
  }
  return { applied, noop, ids };
}

// ---- crosswalk ------------------------------------------------------------------------

/**
 * Resolve a legacy key (a stored `watchlists.item`, a protocol slug, a
 * `chain:contract` string or a chain string) without touching the stored row.
 *   → { status: 'resolved', kind, id | chain_ref, item }
 *   → { status: 'legacy-unknown', item }   (returned as-is, flagged)
 */
export async function crosswalkLegacy(db, item, { chains = [] } = {}) {
  const s = String(item ?? '');
  const chainById = new Map(chains.map((c) => [c.id, c]));
  if (chainById.has(s)) return { status: 'resolved', kind: 'chain', chain_ref: `eip155:${chainById.get(s).chainId}`, item: s };
  const m = /^([a-z0-9-]+):(0x[0-9a-fA-F]{40})$/.exec(s);
  if (m) {
    const chain = chainById.get(m[1]);
    if (chain) {
      const r = await resolveDeployment(db, evmParts(chain.chainId, m[2]));
      if (r.status === 'unavailable') return { status: 'unavailable', item: s };
      if (r.deployment) return { status: 'resolved', kind: 'deployment', id: r.deployment.id, asset_id: r.deployment.asset_id, item: s };
    }
    return { status: 'legacy-unknown', item: s };
  }
  const prt = await mappingSubject(db, PROVIDER.protocols, 'protocol', s);
  if (prt) return { status: 'resolved', kind: 'protocol', id: prt, item: s };
  return { status: 'legacy-unknown', item: s };
}

// ---- field-level parity (#159) ------------------------------------------------------

/**
 * Compare what the registry holds after a seed with the source lists, field
 * by field. Expected values are read from the lists themselves, not from the
 * plan, so a planner bug and a write bug both surface here.
 *
 *   tokens:    chain_reference, asset_reference, decimals (the lists carry
 *              none, so it must be null, never invented), ticker,
 *              display_name, issuer (one issued_by link to an entity whose
 *              legal_name is the issuer, or none when the string names
 *              several parties), underlying (never linked from a ticker)
 *   protocols: display_name and the exact set of contract mappings
 *   chains:    each token's chain_reference comes from its chain's chainId,
 *              so a changed chain id shows up on every token of that chain
 *
 * Rows the plan reports unmapped or skipped-duplicate are not expected in
 * the registry. Returns { status: 'in-sync' | 'drift', checked, differences }.
 */
export async function registryFieldParity(db, lists, plan) {
  const { chains = [], protocols = [], yieldTokens = {}, rwaTokens = {} } = lists;
  const chainById = new Map(chains.map((c) => [c.id, c]));
  const seeded = new Set(plan.rows.filter((r) => r.writes && r.outcome.startsWith('mapped')).map((r) => `${r.list}:${r.key}`));
  const differences = [];
  let checked = 0;
  const cmp = (list, key, field, expected, actual) => {
    checked++;
    const e = JSON.stringify(expected), a = JSON.stringify(actual);
    if (e !== a) differences.push({ list, key, field, expected, actual });
  };
  const names = async (id, kind) => (await db.prepare(
    `SELECT value FROM registry_names WHERE subject_id = ? AND name_kind = ? AND state = 'current' AND valid_to IS NULL ORDER BY value`,
  ).bind(id, kind).all()).results.map((r) => r.value);
  const mapped = async (provider, kind, providerId) => (await db.prepare(
    `SELECT subject_id FROM registry_identifier_mappings WHERE provider = ? AND provider_id_kind = ? AND provider_id = ? AND state = 'current' AND valid_to IS NULL`,
  ).bind(provider, kind, providerId).all()).results.map((r) => r.subject_id);

  const tokens = [];
  for (const [chain, list] of Object.entries(yieldTokens)) for (const t of list) tokens.push({ list: 'yield_tokens', chain, address: t.contract, symbol: t.symbol, name: t.name, underlying: t.underlying ?? null, issuer: null });
  for (const [address, t] of Object.entries(rwaTokens)) tokens.push({ list: 'rwa_tokens', chain: t.chain, address, symbol: t.symbol, name: t.name, underlying: null, issuer: t.issuer ?? null });

  for (const t of tokens) {
    const key = `${t.chain}:${String(t.address).toLowerCase()}`;
    if (!seeded.has(`${t.list}:${key}`)) continue;
    const deps = await mapped(PROVIDER[t.list], 'deployment', key);
    cmp(t.list, key, 'mapping', 1, deps.length);
    if (deps.length !== 1) continue;
    const d = await db.prepare(`SELECT * FROM registry_deployments WHERE id = ?`).bind(deps[0]).first();
    const chain = chainById.get(t.chain);
    cmp(t.list, key, 'chain_reference', chain ? `eip155:${chain.chainId}` : null, d ? `${d.chain_namespace}:${d.chain_reference}` : null);
    cmp(t.list, key, 'asset_reference', String(t.address).toLowerCase(), d?.asset_reference ?? null);
    cmp(t.list, key, 'decimals', null, d ? d.decimals : 'missing');
    const assetId = d?.asset_id;
    cmp(t.list, key, 'ticker', [t.symbol], assetId ? await names(assetId, 'ticker') : []);
    cmp(t.list, key, 'display_name', [t.name], assetId ? await names(assetId, 'display_name') : []);
    const issuers = assetId ? (await db.prepare(
      `SELECT n.value FROM registry_relationships r JOIN registry_names n ON n.subject_id = r.to_id AND n.name_kind = 'legal_name' AND n.state = 'current'
        WHERE r.kind = 'issued_by' AND r.from_id = ? AND r.state = 'current' AND r.valid_to IS NULL ORDER BY n.value`,
    ).bind(assetId).all()).results.map((r) => r.value) : [];
    const single = t.issuer && !/\s\/\s|,|\s&\s|\band\b/.test(t.issuer);
    cmp(t.list, key, 'issuer', single ? [t.issuer] : [], issuers);
    const under = assetId ? (await db.prepare(
      `SELECT COUNT(*) AS n FROM registry_relationships WHERE kind = 'underlying_of' AND (from_id = ? OR to_id = ?) AND state = 'current'`,
    ).bind(assetId, assetId).first()).n : 0;
    cmp(t.list, key, 'underlying', 0, under);
  }

  for (const p of protocols) {
    if (!seeded.has(`protocols:${p.slug}`)) continue;
    const ids = await mapped(PROVIDER.protocols, 'protocol', p.slug);
    cmp('protocols', p.slug, 'mapping', 1, ids.length);
    if (ids.length !== 1) continue;
    cmp('protocols', p.slug, 'display_name', [p.name], await names(ids[0], 'display_name'));
    const expected = [...new Set((p.contracts || []).map((c) => normalizeDeployment(evmParts(c.chain_id, c.address)))
      .filter((n) => n.status === PARSE_STATUS.valid).map((n) => `eip155:${n.parts.chainReference}:${n.parts.assetReference}`))].sort();
    const actual = (await db.prepare(
      `SELECT provider_id FROM registry_identifier_mappings WHERE provider = ? AND provider_id_kind = 'protocol' AND subject_id = ? AND provider_id GLOB 'eip155:*' AND state = 'current' ORDER BY provider_id`,
    ).bind(PROVIDER.protocols, ids[0]).all()).results.map((r) => r.provider_id);
    // A contract listed under two slugs is mapped to the first only (reported
    // as a warning on the second), so compare against the contracts this
    // slug owns.
    const owned = expected.filter((ref) => !plan.rows.some((r) => r.list === 'protocols' && r.key === p.slug && r.warnings.some((w) => w.endsWith(`:${ref}`) && w.startsWith('contract-listed-under-'))));
    cmp('protocols', p.slug, 'contracts', owned, actual);
  }
  return { status: differences.length ? 'drift' : 'in-sync', checked, differences };
}
