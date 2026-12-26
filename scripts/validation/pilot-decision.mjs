/* Decision V1 (#832): the Ethereum pilot decision record for #712.
 *
 * Assembles and checks one record: the 25-network result table with the
 * separate test scopes, the eight #712 acceptance lines (one accountable
 * reviewer each), the independent verification of position, scenarios,
 * exceptions and correction chain, unsupported claims, demand thresholds and
 * the signed decision.
 *
 * Rules:
 * - A blocker report is a valid input to a no-go.
 * - An unsigned record is `not_yet_decidable`; it is never read as a go.
 * - A favourable decision never authorizes spending or launch: `authorizes`
 *   is always false for both, and a record that says otherwise is invalid.
 *
 * Pure functions over the record. No network access, no live source, no
 * signature is created here: the reviewer signs outside the repository.
 *
 *   node scripts/validation/pilot-decision.mjs                 print the seed record and its check
 *   node scripts/validation/pilot-decision.mjs --admission F   read the #785 admission table from F (#884's shape)
 *   node scripts/validation/pilot-decision.mjs --write         write docs/decisions/ethereum-pilot-decision.json
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DECISION_VERSION = 'pilot-decision/1';
export const RECORD_PATH = 'docs/decisions/ethereum-pilot-decision.json';
export const ADMISSION_PATH = 'docs/decisions/cloudflare-network-admission.json';

/** The 25 candidates, in the order of #712's network inventory. */
export const NETWORKS = [
  'Ethereum', 'Arbitrum One', 'Base', 'BNB Smart Chain', 'Solana', 'Polygon PoS', 'OP Mainnet',
  'Avalanche C-Chain', 'Sui', 'Aptos', 'Bitcoin', 'Cosmos Hub', 'TON', 'TRON', 'Hyperliquid',
  'Plasma', 'Monad', 'X Layer', 'Gnosis', 'Mantle', 'Unichain', 'Linea', 'Scroll', 'Stellar', 'XRP Ledger',
];
/** Test scopes kept apart from the production candidates. */
export const TEST_SCOPES = ['sepolia', 'fixture-chain'];

/** The eight acceptance items of #712, in order. */
export const ACCEPTANCE_LINES = [
  { id: 'A1', title: 'Machine-readable coverage matrix for the 25 candidates; Ethereum candidate-only; test scopes separate', issues: [785, 786] },
  { id: 'A2', title: 'Qualification cases: identity, history, finality, log ranges, proofs, duplicates, branch replacement, stalls, unsupported methods', issues: [787, 788, 789] },
  { id: 'A3', title: 'Trace one Aave V3 Core position at a single block; reject mixed heights and unknown upgrades', issues: [790, 175, 179] },
  { id: 'A4', title: 'Collateral 12,500 / debt 8,000 / threshold 80%: HF 1.25 → 1.0625 / 1.00 / 0.9375; missing price, zero debt, retractions', issues: [791] },
  { id: 'A5', title: 'Alert lead time, unusable coverage, false alarms and misses: shared repricing vs periodic checks', issues: [792, 227, 505] },
  { id: 'A6', title: 'Four 36-month load profiles: amplification, backlog, storage growth, p95 latency, restore time', issues: [793] },
  { id: 'A7', title: 'Recovery rehearsal: report, versioned REST API and read-only MCP agree after recovery', issues: [807, 244] },
  { id: 'A8', title: 'Buyer interviews, repeat-review and paid-pilot criteria; decision record with reopen evidence', issues: [801, 805, 830] },
];
export const LINE_STATUSES = ['measured', 'fixture', 'blocked', 'not_started'];

/** Stages are separate: a result in one never stands for another. */
export const STAGES = ['synthetic_research', 'licensed_shadow', 'restricted_pilot', 'external_production'];
/** Areas the decision must evaluate (#832 scope). */
export const EVALUATION_AREAS = [
  'test_access', 'source_terms', 'cost_uncertainty', 'incident_replay', 'pro_usability',
  'api_mcp_parity', 'privacy', 'rollback', 'buyer_criteria',
];
export const VERIFICATION_ITEMS = ['position', 'scenarios', 'exceptions', 'correction_chain'];
/** Claims that stay unsupported until evidence names them. */
export const DEFAULT_UNSUPPORTED_CLAIMS = ['uninterrupted_availability', 'independent_finality', 'complete_asset_coverage'];
export const DECISIONS = ['go', 'narrow', 'stop'];

// A real calendar day: Date.parse() reads 2026-02-30 as 2 March.
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(Date.parse(s)).toISOString().slice(0, 10) === s;
const person = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;
const LIVE_SOURCES_NONE = new Set(['fixture', 'none', null, undefined]);

/** One row of the network table, from an admission entry in #884's shape (or none). */
export function networkRow(name, entry) {
  if (!entry) {
    return {
      network: name, slug: null, decision: 'not_assessed', effective_source: 'none', live_route: false,
      reopen_condition: 'A #785 admission decision for this network with reviewer and date (admission table not on this revision).',
      reviewer: null, reviewed_on: null, evidence_basis: null,
    };
  }
  const decision = entry.decision ?? 'not_assessed';
  return {
    network: entry.network, slug: entry.slug ?? null, decision,
    effective_source: entry.effective_source ?? 'none',
    live_route: !LIVE_SOURCES_NONE.has(entry.effective_source),
    reopen_condition: entry.reopen_condition ?? null,
    reviewer: entry.reviewer ?? null, reviewed_on: entry.reviewed_on ?? null,
    evidence_basis: entry.evidence_basis ?? null,
  };
}

/** The 25-row table in #712 order, plus the test scopes. */
export function networkTable(admission) {
  const prod = admission?.production ?? [];
  const byName = new Map(prod.map((e) => [e.network, e]));
  const rows = NETWORKS.map((n) => networkRow(n, byName.get(n)));
  const extra = prod.filter((e) => !NETWORKS.includes(e.network)).map((e) => networkRow(e.network, e));
  const declared = [
    { slug: 'sepolia', network: 'Sepolia', namespace: 'test', purpose: 'Gateway test reads (#787)' },
    { slug: 'fixture-chain', network: 'Fixture chain', namespace: 'fixture', purpose: 'offline fixtures' },
  ];
  const test_scopes = (admission?.test_namespaces ?? declared).map((t) => ({ slug: t.slug, network: t.network, namespace: t.namespace, purpose: t.purpose ?? null }));
  const seen = prod.map((e) => e.network);
  const admission_issues = admission ? {
    missing: NETWORKS.filter((n) => !byName.has(n)),
    duplicate: [...new Set(seen.filter((n, i) => seen.indexOf(n) !== i))],
  } : null;
  return { rows: [...rows, ...extra], test_scopes, admission_issues, source: admission ? { issue: admission.issue ?? null, revision: admission.revision ?? null } : null };
}

/** Structural problems with the network table. */
export function networkProblems(table, { production_slugs } = {}) {
  const out = [];
  const names = table.rows.map((r) => r.network);
  const dup = [...new Set([...names.filter((n, i) => names.indexOf(n) !== i), ...(table.admission_issues?.duplicate ?? [])])];
  if (dup.length) out.push({ code: 'duplicate_network', networks: dup });
  // A network absent from a supplied admission table is reported, not silently filled.
  const missing = [...new Set([...NETWORKS.filter((n) => !names.includes(n)), ...(table.admission_issues?.missing ?? [])])];
  if (missing.length) out.push({ code: 'missing_network', networks: missing });
  const extra = names.filter((n) => !NETWORKS.includes(n));
  if (extra.length) out.push({ code: 'unexpected_network', networks: extra });
  for (const r of table.rows) {
    if (r.decision !== 'admitted') {
      if (r.live_route) out.push({ code: 'live_route_without_admission', network: r.network, effective_source: r.effective_source });
      if (!nonEmpty(r.reopen_condition)) out.push({ code: 'missing_reopen_condition', network: r.network });
    } else if (!nonEmpty(r.reviewer) || !isDate(r.reviewed_on)) {
      out.push({ code: 'admission_without_reviewer', network: r.network });
    }
    if (r.evidence_basis === 'bridge_event') out.push({ code: 'bridge_event_as_coverage', network: r.network });
  }
  const scopeSlugs = table.test_scopes.map((t) => t.slug);
  for (const s of TEST_SCOPES) if (!scopeSlugs.includes(s)) out.push({ code: 'missing_test_scope', scope: s });
  const prodSlugs = production_slugs ?? table.rows.map((r) => r.slug).filter(Boolean);
  for (const t of table.test_scopes) {
    if (t.namespace === 'production' || prodSlugs.includes(t.slug)) out.push({ code: 'test_scope_mixed_with_production', scope: t.slug });
  }
  return out;
}

/** Acceptance lines: present, complete, and a blocked or unstarted line names its blocker. */
export function lineProblems(lines) {
  const problems = []; const gaps = [];
  const ids = lines.map((l) => l.id);
  for (const want of ACCEPTANCE_LINES) if (!ids.includes(want.id)) problems.push({ code: 'missing_line', line: want.id });
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) problems.push({ code: 'duplicate_line', lines: [...new Set(dup)] });
  for (const l of lines) {
    if (!LINE_STATUSES.includes(l.status)) problems.push({ code: 'bad_line_status', line: l.id, status: l.status });
    if (!isDate(l.reassess_on)) problems.push({ code: 'missing_reassess_date', line: l.id });
    if (['blocked', 'not_started'].includes(l.status) && !nonEmpty(l.blocker)) problems.push({ code: 'blocked_without_blocker', line: l.id });
    if (l.status === 'measured' && !nonEmpty(l.revision)) problems.push({ code: 'measured_without_revision', line: l.id });
    if (l.status === 'measured' && l.stage === 'synthetic_research') problems.push({ code: 'synthetic_reported_as_measured', line: l.id });
    if (l.stage && !STAGES.includes(l.stage)) problems.push({ code: 'bad_stage', line: l.id, stage: l.stage });
    if (!nonEmpty(l.reviewer)) gaps.push({ code: 'no_accountable_reviewer', line: l.id });
    if (!(Array.isArray(l.evidence) && l.evidence.length)) gaps.push({ code: 'no_evidence_location', line: l.id });
  }
  return { problems, gaps };
}

/** Independent verification: the verifier is named and is not the author. */
export function verificationState(verification = {}) {
  return Object.fromEntries(VERIFICATION_ITEMS.map((k) => {
    const v = verification[k];
    if (!v || !nonEmpty(v.verified_by)) return [k, 'unverified'];
    // An unnamed author cannot be shown to be someone else.
    if (!person(v.author)) return [k, 'author_unknown'];
    if (person(v.verified_by) === person(v.author)) return [k, 'not_independent'];
    return [k, v.result === 'pass' ? 'verified' : v.result === 'fail' ? 'failed' : 'unverified'];
  }));
}

/** Claims named as supported need evidence; the defaults stay unsupported without it. */
export function unsupportedClaims(claims = {}) {
  const names = new Set([...DEFAULT_UNSUPPORTED_CLAIMS, ...Object.keys(claims)]);
  return [...names].filter((c) => !(claims[c] && Array.isArray(claims[c].evidence) && claims[c].evidence.length && claims[c].supported === true)).sort();
}

const SIGNATURE_FIELDS = ['signer', 'role', 'signed_on', 'decision', 'scope', 'reevaluation_trigger', 'stop_condition'];

/** The outcome. Unsigned → not_yet_decidable. A go needs measured lines and independent verification. */
export function decide(record, { now = Date.now() } = {}) {
  const problems = [];
  const sig = record.signature;
  const authorizes = { spending: false, launch: false };
  if (record.authorizes && (record.authorizes.spending || record.authorizes.launch)) problems.push({ code: 'decision_authorizes_spending_or_launch' });
  if (sig && (sig.authorizes_spending || sig.authorizes_launch)) problems.push({ code: 'decision_authorizes_spending_or_launch' });

  const lines = record.lines ?? [];
  const blocked = lines.filter((l) => l.status === 'blocked' || l.status === 'not_started').map((l) => l.id);
  const fixtureOnly = lines.filter((l) => l.status === 'fixture').map((l) => l.id);
  const ver = verificationState(record.verification);
  const unverified = Object.entries(ver).filter(([, s]) => s !== 'verified').map(([k]) => k);

  const missingSig = !sig ? SIGNATURE_FIELDS : SIGNATURE_FIELDS.filter((f) => !nonEmpty(sig[f]));
  if (sig && !missingSig.includes('signed_on') && (!isDate(sig.signed_on) || Date.parse(sig.signed_on) > now)) missingSig.push('signed_on');
  if (sig && sig.decision && !DECISIONS.includes(sig.decision)) problems.push({ code: 'bad_decision', decision: sig.decision });

  let status;
  if (missingSig.length) status = 'not_yet_decidable';
  else if (sig.decision === 'go') {
    // A go rests on every line, each with its reviewer and its evidence.
    const ln = lineProblems(lines);
    const unsupported = [...ln.problems, ...ln.gaps];
    // Whoever wrote the evidence does not also decide on it.
    const self_signed = VERIFICATION_ITEMS.filter((k) => person(record.verification?.[k]?.author) === person(sig.signer));
    if (blocked.length || fixtureOnly.length || unverified.length || unsupported.length || self_signed.length) {
      problems.push({ code: 'go_without_evidence', blocked, fixture_only: fixtureOnly, unverified, unsupported, self_signed });
      status = 'not_yet_decidable';
    } else status = 'go';
  } else status = sig.decision;

  if (!(Array.isArray(record.demand_thresholds) && record.demand_thresholds.length)) problems.push({ code: 'missing_demand_thresholds' });
  else for (const t of record.demand_thresholds) {
    if (!nonEmpty(t.metric) || t.threshold == null || !['pending', 'met', 'not_met'].includes(t.status)) problems.push({ code: 'bad_demand_threshold', metric: t.metric ?? null });
  }
  return {
    status, proposed: record.proposed_decision ?? null, unsigned_fields: missingSig, authorizes,
    blocked_lines: blocked, fixture_only_lines: fixtureOnly, verification: ver, problems,
    // A blocker report is a valid input to a no-go: stop and narrow need no clean lines.
    blocker_supports_no_go: blocked.length > 0,
  };
}

/** Full check over an assembled record. */
export function checkRecord(record, { now = Date.now() } = {}) {
  const net = networkProblems(record.networks);
  const ln = lineProblems(record.lines ?? []);
  const outcome = decide(record, { now });
  const areas = record.evaluation ?? {};
  const missingAreas = EVALUATION_AREAS.filter((a) => !areas[a] || !nonEmpty(areas[a].state));
  const missingEvidence = ['test_log', 'capacity_assumptions'].filter((k) => {
    const v = record[k];
    return !v || !(nonEmpty(v.location) || v.status === 'missing');
  });
  const problems = [
    ...net, ...ln.problems, ...outcome.problems,
    ...missingAreas.map((a) => ({ code: 'missing_evaluation_area', area: a })),
    ...missingEvidence.map((k) => ({ code: 'evidence_neither_linked_nor_marked_missing', field: k })),
  ];
  // A go beside an open problem is not a go.
  if (outcome.status === 'go' && problems.length) outcome.status = 'not_yet_decidable';
  return { ok: problems.length === 0, problems, gaps: ln.gaps, outcome };
}

/* -------------------------------------------------------------------------
 * Seed record: the state on this revision. Every line cites where its
 * evidence is, or what blocks it. Nothing here is a reviewer's judgement.
 * ---------------------------------------------------------------------- */
const REASSESS = '2027-01-15';
export function seedLines() {
  const L = (id, status, stage, evidence, blocker) => ({ id, title: ACCEPTANCE_LINES.find((a) => a.id === id).title, reviewer: null, revision: null, status, stage, evidence, blocker, reassess_on: REASSESS });
  return [
    L('A1', 'fixture', 'synthetic_research', ['docs/decisions/cloudflare-network-admission.json', 'test/gateway-eligibility.mjs'], 'Account-specific rights, review and expiry are unresolved (#785, #786)'),
    L('A2', 'fixture', 'synthetic_research', ['test/strict-gateway.mjs', 'test/ingest-outbox.mjs', 'test/fork-recovery.mjs', 'test/qualification-gaps.mjs', 'test/pilot-rehearsal.mjs'], 'Approved live test access and measured archive, recovery and finality are outstanding (#787–#789)'),
    L('A3', 'fixture', 'synthetic_research', ['test/lending-pilot.mjs C6', 'test/lending-fail-closed.mjs', 'scripts/oracle/lending_position_oracle.py'], 'No approved deployment-era snapshot or independently reconciled live position (#790)'),
    L('A4', 'fixture', 'synthetic_research', ['test/position-math.mjs', 'test/loan-health.mjs', 'test/pro-acceptance.mjs', 'scripts/oracle/lending_position_oracle.py'], 'Repeat the arithmetic reconciliation at the admitted deployment and revision (#791)'),
    L('A5', 'fixture', 'synthetic_research', ['test/lending-pilot.mjs C8', 'test/fixtures/lending-pilot/alert-scenarios.json'], 'Licensed historical incident replay and actual delivery latency are outstanding (#792)'),
    L('A6', 'fixture', 'synthetic_research', ['test/cost-model.mjs', 'scripts/validation/lending-storage-bench.mjs', 'docs/rehearsals/2026-12-23-pilot-pipeline.json', 'docs/validation/risk/session-11-lending-qualification.md'], 'Account billing, RPC fees, queue age, retry rates and production timings are unmeasured (#793)'),
    L('A7', 'fixture', 'synthetic_research', ['docs/validation/risk/S4-S5-I5-I6-S8-804-808.md'], null),
    L('A8', 'blocked', 'synthetic_research', ['docs/validation/risk/S1-801-willingness-to-pay.md', 'docs/validation/risk/S6-S7-830-831-pilot-economics.md'], 'No interviews or priced offers: owner-only outreach (#801, #830)'),
  ];
}

export function seedRecord(admission = null) {
  return {
    version: DECISION_VERSION,
    issue: 832,
    pilot: 712,
    scope: 'Ethereum lending pilot (Aave V3 Core), fixtures only on this revision',
    stages: Object.fromEntries(STAGES.map((s) => [s, s === 'synthetic_research' ? 'in_progress' : 'not_started'])),
    networks: networkTable(admission),
    lines: seedLines(),
    verification: Object.fromEntries(VERIFICATION_ITEMS.map((k) => [k, { author: null, verified_by: null, result: null }])),
    evaluation: {
      test_access: { state: 'approved_not_provisioned', note: 'Sepolia test access approved 2026-12-23 (D06). The test_access gate is unresolved and no endpoint or credential exists; fixtures only.' },
      source_terms: { state: 'unresolved', note: 'C2 worksheet (#786) is owner-only.' },
      cost_uncertainty: { state: 'unknown', note: 'Unquoted source fees stay unknown (#793).' },
      incident_replay: { state: 'fixture', note: 'Synthetic scenarios only (#792, #955).' },
      pro_usability: { state: 'fixture', note: 'Emulated browser checks only; no study with people (#805).' },
      api_mcp_parity: { state: 'fixture', note: 'Surface parity on fixtures (#807).' },
      privacy: { state: 'fixture', note: 'Tenant-separation fixtures (#822); no independent review.' },
      rollback: { state: 'fixture', note: 'Fork rewind and restore fences on fixtures (#789, #755).' },
      buyer_criteria: { state: 'pending', note: 'Thresholds below; no study has run.' },
    },
    unsupported_claims: unsupportedClaims({}),
    demand_thresholds: [
      { metric: 'independent buyers accepting dated priced scopes (#830 start gate)', threshold: 2, status: 'pending' },
      { metric: 'teams with qualified reviews in >= 3 of 4 eligible weeks (#830 repeat-use gate)', threshold: 2, status: 'pending' },
      { metric: 'paid continuations with a defined sustainable scope (#831)', threshold: 2, status: 'pending' },
    ],
    test_log: { status: 'missing', note: 'No live test log: Sepolia test access is approved (D06), but no endpoint exists and the test_access gate is unresolved.' },
    capacity_assumptions: { status: 'fixture', location: 'docs/architecture/pilot-cost-profiles.json', note: 'Synthetic 36-month activity and local D1/R2 benchmark. Hosted capacity, storage retention and source charges remain unverified.' },
    proposed_decision: 'not_yet_decidable',
    // The owner's stated direction. It is not a signature and decide() never reads it.
    owner_direction: { direction: 'narrow', given_by: 'role:owner', given_on: '2026-12-23', scope: 'Ethereum fixtures and Sepolia test access only; no spending' },
    signature: null,
    authorizes: { spending: false, launch: false },
  };
}

function main(argv) {
  const ai = argv.indexOf('--admission');
  const path = ai >= 0 ? argv[ai + 1] : ADMISSION_PATH;
  const admission = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const rec = seedRecord(admission);
  const chk = checkRecord(rec);
  const out = { ...rec, check: { ok: chk.ok, problems: chk.problems, gaps: chk.gaps.length, outcome: chk.outcome.status } };
  if (argv.includes('--write')) writeFileSync(RECORD_PATH, JSON.stringify(out, null, 2) + '\n');
  console.log(`admission: ${admission ? path : 'not on this revision'}`);
  console.log(`networks: ${rec.networks.rows.length}, test scopes: ${rec.networks.test_scopes.length}`);
  console.log(`structural problems: ${chk.problems.length}; gaps: ${chk.gaps.length}; outcome: ${chk.outcome.status}`);
  for (const p of chk.problems) console.log('  ' + JSON.stringify(p));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
