/* Per-network qualification record (#785, #712, #832).
 *
 * Joins, for each of the 25 candidates, what the repository already records:
 * the admission decision (#785), the expected identity, the finality policy,
 * the registry row (#204, migration 0017), which adapter could read it, the
 * Gateway gates (#786) and method results (#787). It adds no fact of its own
 * and admits nothing: every `missing` entry is derived from an input that is
 * absent or unverified, and a network that is not admitted stays blocked.
 *
 *   node scripts/validation/network-qualification.mjs            check the committed record
 *   node scripts/validation/network-qualification.mjs --write    regenerate it
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EVM_FAMILIES, esc } from '../../worker/lib/network-admission.js';

export const SCHEMA = 'network-qualification/1';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const INPUTS = Object.freeze({
  admission: 'docs/decisions/cloudflare-network-admission.json',
  gates: 'docs/decisions/gateway-eligibility.json',
  methods: 'docs/decisions/gateway-method-matrix.json',
  fixture: 'docs/decisions/gateway-qualification-fixture.json',
  registry: 'migrations/0017_provider_registry.sql',
  packet: 'docs/decisions/source-activation-packet.json',
});
export const JSON_PATH = 'docs/decisions/network-qualification.json';
export const VIEW_PATH = 'docs/decisions/network-qualification.md';

/** Chain rows seeded by the registry migration: [{ id, network_id }]. */
export function registryChains(sql) {
  const seed = /INSERT OR IGNORE INTO chains[^;]*;/.exec(sql)?.[0] ?? '';
  return [...seed.matchAll(/\('([a-z0-9-]+)',\s*'[a-z0-9-]+',\s*'(eip155:\d+)'/g)].map((m) => ({ id: m[1], network_id: m[2] }));
}

const recorded = (f) => !!f && f.status === 'recorded' && f.value != null && f.value !== '';
const state = (f) => ({ value: recorded(f) ? f.value : null, status: recorded(f) ? 'recorded' : 'unverified', ...(f?.note ? { note: f.note } : {}) });

/** Whether the owner's finality answer (D07) says yes for this network. A dated refusal is an answer, not an approval. */
function finalityPermitted(entry, packet) {
  const d = (packet?.decisions ?? []).filter((x) => x.id === 'D07-finality-policy');
  return d.length === 1 && d[0].effect === 'permits' && !!d[0].decided_on && d[0].decided_on === entry.finality?.approved_on && (d[0].networks ?? []).includes(entry.slug);
}

function row(entry, { gates, methods, chains, fixture, packet }) {
  const evm = EVM_FAMILIES.includes(entry.family);
  const networkId = evm && recorded(entry.chain_id) ? `eip155:${entry.chain_id.value}` : null;
  const reg = networkId ? chains.find((c) => c.network_id === networkId) ?? null : null;
  const hasSource = entry.source_mode !== 'none';
  const measured = (col) => methods.methods.filter((m) => m[col] === 'supported').length;
  const live = hasSource ? { test: measured('test'), mainnet: measured('mainnet'), of: methods.methods.length } : null;
  const openGates = hasSource ? gates.gates.filter((g) => g.status !== 'pass').map((g) => g.id) : [];
  const missing = [];
  if (!hasSource) missing.push('cloudflare_native_source');
  if (!recorded(entry.chain_id) && !recorded(entry.genesis)) missing.push('network_identity');
  else if (!recorded(entry.genesis)) missing.push('genesis_or_equivalent');
  // The owner approves the rule per chain (D07); the registry holds no policy row for any chain yet.
  if (!recorded(entry.finality)) missing.push('finality_rule');
  const approved = !!(entry.finality?.approved_by && entry.finality?.approved_on) && finalityPermitted(entry, packet);
  missing.push(approved ? 'finality_policy_row' : 'approved_finality_policy');
  if (!evm) missing.push('adapter');
  if (openGates.length) missing.push('gateway_gates');
  if (live && live.test < live.of) missing.push('test_network_measurement');
  if (live && live.mainnet < live.of) missing.push('mainnet_measurement');
  if (!recorded(entry.history)) missing.push('archive_depth');
  if (!recorded(entry.rights)) missing.push('source_rights');
  if (entry.cost_status === 'unknown') missing.push('source_cost');
  if (!entry.reviewer || !entry.reviewed_on) missing.push('reviewer');
  const isFixture = hasSource && fixture.kind === 'fixture' && fixture.network.requested === networkId;
  return {
    slug: entry.slug, network: entry.network, family: entry.family,
    decision: entry.decision, reason: entry.reason, effective_source: entry.effective_source,
    identity: { chain_id: state(entry.chain_id), genesis: state(entry.genesis) },
    finality: { rule: state(entry.finality), policy: approved ? 'approved_not_registered' : 'not_approved' },
    registry_chain: reg?.id ?? null,
    adapter: evm ? 'worker/lib/chain/adapters/https-rpc.js' : null,
    evidence: isFixture ? { kind: 'fixture', record: INPUTS.fixture } : { kind: 'none', record: null },
    live_methods: live, open_gates: openGates, missing,
    reopen_condition: entry.reopen_condition,
  };
}

export function build({ admission, gates, methods, fixture, registry, packet }) {
  const chains = registryChains(registry);
  const networks = admission.production.map((e) => row(e, { gates, methods, fixture, chains, packet }));
  const used = new Set(networks.map((n) => n.registry_chain).filter(Boolean));
  const count = (f) => networks.filter(f).length;
  return {
    schema: SCHEMA, issue: 785, pilot: 712,
    note: 'Generated from the inputs below. It admits nothing and records no live measurement.',
    inputs: { ...INPUTS, admission_revision: admission.revision },
    summary: {
      networks: networks.length, admitted: count((n) => n.decision === 'admitted'),
      candidate_only: count((n) => n.decision === 'candidate-only'), blocked: count((n) => n.decision === 'blocked'),
      identity_complete: count((n) => n.identity.genesis.status === 'recorded'),
      fixture_evidence: count((n) => n.evidence.kind === 'fixture'), live_evidence: count((n) => (n.live_methods?.mainnet ?? 0) > 0),
    },
    networks,
    registry_only: chains.filter((c) => !used.has(c.id)).map((c) => ({ ...c, note: 'seeded in the registry; no admission decision, so not a candidate' })),
  };
}

/** Problems that would let a network look further along than its evidence. */
export function problems(record) {
  const out = [], seen = new Set();
  if (record.networks.length !== 25) out.push({ code: 'not_25_networks', n: record.networks.length });
  for (const n of record.networks) {
    if (seen.has(n.slug)) out.push({ code: 'duplicate_network', slug: n.slug });
    seen.add(n.slug);
    if (n.decision === 'admitted' && n.missing.length) out.push({ code: 'admitted_with_missing_evidence', slug: n.slug, missing: n.missing });
    if (n.decision !== 'admitted' && !['fixture', 'none'].includes(n.effective_source)) out.push({ code: 'live_source_without_admission', slug: n.slug });
    if (n.decision === 'blocked' && n.effective_source !== 'none') out.push({ code: 'blocked_network_with_source', slug: n.slug });
    if (n.decision !== 'admitted' && !n.missing.length) out.push({ code: 'not_admitted_without_reason', slug: n.slug });
  }
  return out;
}

const WORDS = {
  cloudflare_native_source: 'a Cloudflare-native source', network_identity: 'network identity', genesis_or_equivalent: 'genesis or equivalent',
  finality_rule: 'a finality rule', approved_finality_policy: 'an approved finality policy', finality_policy_row: 'its approved finality policy written to the registry', adapter: 'a read adapter', gateway_gates: 'the Gateway gates (#786)',
  test_network_measurement: 'test-network measurements (#787)', mainnet_measurement: 'mainnet measurements (#787)', archive_depth: 'archive depth',
  source_rights: 'source rights', source_cost: 'source cost', reviewer: 'a named reviewer',
};
export function render(record) {
  const s = record.summary, L = [];
  L.push('# Network qualification record', '',
    '<!-- Generated by scripts/validation/network-qualification.mjs --write. Do not edit. -->', '',
    `**${s.admitted} of ${s.networks} networks are admitted.** ${s.candidate_only} is a candidate only and ${s.blocked} are blocked. No network has a live measurement.`, '',
    'The adapter column says which existing code could read the network, not that it has. The owner has approved a finality rule only for a network whose list below asks for its registry row; every other network still needs one.', '',
    '| Network | Decision | Chain id | Genesis | Registry row | Adapter | Evidence |', '|---|---|---|---|---|---|---|');
  for (const n of record.networks) {
    L.push(`| ${esc(n.network)} | ${n.decision} | ${n.identity.chain_id.value == null ? 'unverified' : esc(n.identity.chain_id.value)} | ${n.identity.genesis.status} | ${n.registry_chain ?? 'none'} | ${n.adapter ? 'EVM HTTPS' : 'none'} | ${n.evidence.kind} |`);
  }
  L.push('', '## What each network still needs', '');
  const groups = new Map();
  for (const n of record.networks) { const k = n.missing.join(); groups.set(k, [...(groups.get(k) ?? []), n]); }
  for (const [k, ns] of groups) L.push(`- **${ns.map((n) => esc(n.network)).join(', ')}:** ${k.split(',').map((c) => WORDS[c]).join('; ')}.`);
  L.push('', '## Conditions to reopen', '');
  const by = new Map();
  for (const n of record.networks) by.set(n.reopen_condition, [...(by.get(n.reopen_condition) ?? []), n.network]);
  for (const [c, ns] of by) L.push(`- **${ns.length > 3 ? `${ns.length} blocked networks` : ns.map(esc).join(', ')}:** ${esc(c)}`);
  if (record.registry_only.length) L.push('', '## In the registry without a decision', '', ...record.registry_only.map((c) => `- \`${c.id}\` (${c.network_id}): ${c.note}.`));
  return L.join('\n') + '\n';
}

export function load(read = (p) => readFileSync(ROOT + p, 'utf8')) {
  const j = (k) => JSON.parse(read(INPUTS[k]));
  return { admission: j('admission'), gates: j('gates'), methods: j('methods'), fixture: j('fixture'), packet: j('packet'), registry: read(INPUTS.registry) };
}
export const files = (record) => ({ [JSON_PATH]: JSON.stringify(record, null, 2) + '\n', [VIEW_PATH]: render(record) });

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const record = build(load()), bad = problems(record), want = files(record);
  if (process.argv.includes('--write')) for (const [p, t] of Object.entries(want)) writeFileSync(ROOT + p, t);
  const stale = Object.entries(want).filter(([p, t]) => { try { return readFileSync(ROOT + p, 'utf8') !== t; } catch { return true; } }).map(([p]) => p);
  for (const p of bad) console.log(JSON.stringify(p));
  for (const p of stale) console.log(`stale: ${p} (run with --write)`);
  console.log(JSON.stringify(record.summary));
  process.exit(bad.length || stale.length ? 1 : 0);
}
