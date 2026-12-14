#!/usr/bin/env node
// Runs every worker test suite and exits non-zero if any check fails.
//
// The suites boot the real worker/index.js against a D1 shim backed by
// node:sqlite (test/d1.mjs), running the real migrations/ — so they exercise
// actual SQL, actual routing, and actual signature verification rather than
// mocks of them. Third-party HTTP (Etherscan, CoinGecko, DefiLlama, Snapshot,
// JSON-RPC) is the only thing stubbed.
//
// Requires Node >= 22.5 for node:sqlite.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSuite, report } from "./lib/run-summary.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

// Every suite runs with test/lib/net-guard.mjs preloaded: a connection to
// anything but loopback is refused and fails the suite (#199). The list of
// suites that may only warn is empty: api-keys and sanctions now answer
// /api/wallet-score from test/lib/wallet-score-upstream.mjs. Keep it empty;
// a suite that needs the network stubs it instead.
const NET_GUARD_WARN = new Set([]);

const SUITES = [
  ["flow",  "SIWE sign-in, sessions, wallet link/unlink/rename"],
  ["account-migration", "walletless account migration preserves populated dependent tables"],
  ["schema-readiness", "schema readiness: ready, pending and drift on SQLite files; histories generated from prerequisites; an unreplayable record is named drift (#82, #559)"],
  ["wallet-factor", "wallet factor changes require recent proofs and revoke affected sessions"],
  ["auth-email", "email sign-in, explicit linking and walletless account lifecycle"],
  ["auth-google", "Google authorization code flow, identity verification and callback binding"],
  ["flow2", "cookie scope, CSRF guard, signature encodings, EIP-1271, retention"],
  ["observations", "price/supply/FX/cap observations: append-only, exact strings, zero vs unavailable, FDV/TVL kept out of caps (#160)"],
  ["score", "portfolio scan, wallet score, price fallbacks, badge"],
  ["score-boundaries", "scoring thresholds just below, at and just above each boundary, per model version; composite adjustments and clamp (#592)"],
  ["score-mutants", "mutation runner for the boundary suite: detected, survived and setup error kept apart; checkout untouched (#592)"],
  ["source-policy", "capitalization source hierarchy: tiers, independence, divergent definitions, no total-for-circulating (#161)"],
  ["governance", "a Snapshot error, partial or malformed answer is unknown, not an observed zero"],
  ["alert-delivery", "alert delivery: idempotent ids, quiet hours across DST, grouping, retry, at-most-once, replay"],
  ["currency", "the score is computed in USD whatever ?fiat= asks for; display currency unaffected"],
  ["freshness", "freshness budgets per dataset: one evaluation, thresholds table-driven, no other comparison"],
  ["validation-archive", "point-in-time archive records, membership and cohort manifests (#245)"],
  ["legacy-health-score", "the legacy POST /api/health-score abstains like /api/wallet-score; no unversioned rows (#173)"],
  ["protocol-score-status", "data-status vocabulary; the protocol score abstains on missing inputs, never 15/100 or HTTP 500 (#119)"],
  ["unavailable-inputs", "one failure table across the wallet, legacy and protocol score routes: no number, no row, no cached number, recovery (#551)"],
  ["legacy-row-carryover", "a pre-fix outage row and its health:v1: entry carried across the fix: no new number, row untouched; readers still showing it are expected failures (#590)"],
  ["dsar",  "wallet-proved account erasure"],
  ["workerd-flow-util", "keyboard-flow dates offline: seeded day and intel export cutoff at year, leap-day and month ends under a stubbed clock; CSV parsed, not pattern-matched (#565)"],
  ["rank-snapshot", "rank snapshots: tie policy, withheld rows, frozen by trigger, restatement, replay hash (#165)"],
  ["read-api-v1-caps", "/api/v1 capitalization, rank and history reads over frozen snapshots; a pinned read keeps its FDV, bytes and day cache (#166, #587)"],
  ["first-cohort", "first-25 cohort end to end on synthetic data; ranked rows reconcile with the observations they cite (#169, #589)"],
  ["alerts", "webhook delivery signing + SSRF guard, unsupported rule kinds"],
  ["scheduled-runs", "every cron writes one job_runs row + log line, also on failure; rule cursor past the cap; run retention"],
  ["ingest", "asset ingestion: own trigger and budget, fixture adapter pages, replay idempotent, resume after abort, isolated from re-score"],
  ["backfill", "backfill: resume after a kill, byte-equal replay, out-of-order pages, gaps, restatements, lease race, reorg rewind, shared budget"],
  ["approval-cursor", "approval-scan cursor durable in D1: KV migration once, KV loss resumes, single writer, KV-only fallback"],
  ["admin-backfill", "admin backfill controls: admin session only, dry run, transitions, audit entry per write, pause by next invocation"],
  ["alert-state", "alert rule state: hysteresis, dwell, gap-safe memory, coverage loss, replay order"],
  ["explain", "AI score explanations: prompts from persisted data, caching, failure modes"],
  ["scenarios", "stress-lab scenarios: exact decimals, stated ranges, insufficient inputs, not a forecast"],
  ["lookthrough", "portfolio look-through: typed positions, duplicates, conservation, cycles, concentration, privacy"],
  ["rescore", "scheduled re-scoring: stalest-first selection, freshness gate, score_change loop"],
  ["rescore-queue", "re-score queue: a failing wallet cannot starve others; back-off, parking, fairness, leases, budget"],
  ["jobs", "job-state migration 0016: runs, CAS checkpoints, leased fair work items, backoff, parking, old-schema tolerance"],
  ["ingest-market", "market ingestion (#162): typed source failures, no zeros, idempotent replay, restatement, budgets and resume, licence gate"],
  ["watchlist", "watched wallets: CRUD, tier caps, isolation, re-score queue membership"],
  ["coverage-inventory", "provider tier order, RPC override and total-failure result per read and chain, pinned to docs/"],
  ["data-plane", "architecture decision record: components by phase, wrangler bindings listed, limit cells sourced, retention per class"],
  ["provider-matrix", "every read x chain x failure kind: documented failure result, tier fallback, no outage read as data"],
  ["job-matrix", "scheduled jobs × provider faults: outcome, nothing fabricated, others processed, retry state, budget (#147)"],
  ["rwa-provenance", "RWA modules disclose curated-dossier provenance and review dates"],
  ["claims", "public pricing and landing claims match what the code enforces"],
  ["report-record", "report records: canonical JSON, content hash, regenerate-and-verify, status, public verify"],
  ["api-contract", "api.md examples replayed against the real router: routes, statuses, response fields"],
  ["release-contract", "release gate evaluator: #246 gates and #83 contracts over pass and one-change failing bundles"],
  ["matrix-evidence", "browser matrix: no engine or no page fails the run, steps bound to views by key, reached and states only from recorded actions (#564)"],
  ["release-boundary", "release boundary: record end state, ledger current and rollback, attestation and publisher per scenario (#126, #133)"],
  ["release-evidence", "release evidence: records, ledger and attestation into one report; outcome-uncertain surfaced, rollback only to a verified release (#133, #488)"],
  ["api-keys", "API key issuance, bearer auth, per-tier metering, revocation, isolation"],
  ["subject", "subject references: every score names its subject type; mismatched models yield no number (#156)"],
  ["sanctions", "OFAC screening: seed floor, KV overlay, feed validation, platform health"],
  ["admin-session", "admin console: is_admin wire type, page gate and /api/admin/* per session state"],
  ["onchain", "native-balance snapshot endpoint: validation, no RPC proxying, unreadable != empty"],
  ["ids", "canonical identifiers: opaque prefixed IDs, deployment natural keys, no reuse (#149)"],
  ["registry", "asset registry schema: provenance on every table, closed-not-deleted rows, as-of reads, indexed lookups (#150)"],
  ["registry-lifecycle", "registry lifecycle: replayable event logs, tombstones, as-of and as-published resolution (#152)"],
  ["reconcile", "provider crosswalk: contract-exact proposals only, conflicts block, outages never delist (#154)"],
  ["registry-parity", "registry seed from in-repo lists: no silent drops, YAML/module parity, idempotent, legacy crosswalk (#159)"],
  ["classification", "asset classes, multi-label primary rule, unclassified outcome, none vs unknown facets (#151)"],
  ["inclusion", "inclusion policy: pure evaluator, one current decision, queue never empty-on-failure, counts reconcile (#153)"],
  ["nav", "sidebar integrity: links resolve, section tags agree, curated pages grouped as research"],
  ["job-lag", "queue lag per job: depth, oldest due, parked, unknown/not-firing/stalled/failing/capped/lagging, admin-only"],
  ["provider-registry", "chain/provider registry: seed pinned to chains.js, routability, identity gate, versioned writes"],
  ["migration-d1-limits", "no migration exceeds D1's compound SELECT cap; 0017 seeds the same rows as its pinned pre-amendment bytes (#82, #575)"],
  ["contract-index", "docs/contract-index.json agrees with migrations/, the /api/v1 registry and test/run.mjs; landed migrations recorded; migrations unchanged against a base (#200, #560)"],
  ["univ3", "Uniswap V3 position math and the value-based liquidity pillar"],
  ["price-identity", "a ticker never prices a contract: same-symbol tokens stay unpriced and are counted (#155)"],
  ["share-card", "social share card: coverage survives into the shared context, no invented scores"],
  ["evidence-types", "evidence taxonomy: envelope validation, credential-free locators, lineage independence, call-site classification"],
  ["replay", "replay datasets: manifest hashes, fail-closed fetch, seeded generator, recorder scrubbing, R2 and queue shims"],
  ["morpho", "Morpho Blue: market discovery, derived per-market health factors, pillar parity"],
  ["cap-math", "capitalization arithmetic: exact BigInt fixed point, one half-even rounding, no peg or 1:1 FX (#163)"],
  ["facts",  "Model version and scored-chain list: site copy pinned to the worker constants"],
  ["site-build", "Pages build: route manifest, nothing internal published, dashboard noindex, parity check is strict"],
  ["pages-router", "route parity: production Worker vs Pages router + API binding, isolation, headers, webhook bytes"],
  ["pages-workflow", "Pages workflow: credential boundary, preview intent, build revision, artifact digest, deployment record"],
  ["pages-pipeline", "Pages pipeline offline: event SHA = release marker = upload commit, artifact digest = upload subject, stop cases"],
  ["verify-pages", "Pages verifier: required revision, pages.dev host check, internal paths 404, bounded transient retries"],
  ["incidents", "reviewer incidents: grouping, model/coverage/input attribution, append-only disposition, fail-closed"],
  ["prerequisites", "later infrastructure prerequisites register: dependency rule by milestone, owner nodes never block M0-M2, activation gates"],
  ["audit-links", "audit table: severity only beside a report-specific link, archives labelled, _audits reflected"],
  ["review-queue", "research review queue: one item contract, duplicate causes, claims, resolution links, audit"],
  ["billing-webhook", "Stripe webhook: failed deliveries retried, in-flight duplicates not acked, canonical state"],
  ["smoke", "the production canary: passes a healthy release, names each way a release can be wrong"],
  ["evidence", "credential-free request identity for evidence locators and replay keys; provisional licence classes"],
  ["outcomes", "outcome labelling and warning metrics: late = missed, censoring, counts-only below the event minimum"],
  ["walk-forward", "walk-forward harness: look-ahead and survivorship guards, insufficient cells, byte-identical reruns"],
  ["baseline-comparison", "paired model-vs-baseline comparison: concordance, subject bootstrap interval, insufficient cells, no unbacked outperformance copy"],
  ["quantity", "quantity contract: five distinct quantities, no shared labels, severity needs direction and horizon"],
  ["research-entry", "research entry points: every /research/ link behind research_entry, wallet path kept, methodology anchors"],
  ["api-legacy-shapes", "frozen legacy score API: golden shapes, scales and band keys, badge/card bytes, no asset severity off /api/v1"],
  ["api-legacy-additive", "additive fields on the legacy payloads: served subject kept as is, only quantity/scale/model added, existing keys never overwritten (#180, #562)"],
  ["asset-bands", "asset-risk bands: worker/browser parity, hysteresis, one primary reason per withheld result"],
  ["model-registry", "model registry: one active per family/class by constraint, append-only transitions, hash guard"],
  ["class-gate", "class readiness gate: five signed-off artifacts before promotion, suspension withholds, public status table"],
  ["lineage", "risk lineage: append-only, idempotent replay, disagreement and missingness recorded, one-query chain"],
  ["snapshot", "risk snapshots: validated atomic publication, revisions, aged fallback, reconstruct equals published"],
  ["model-change", "model change control: review, shadow impact report, canary, guardrail halt, promotion attribution, rollback without deploy"],
  ["overrides", "risk overrides: withhold or less favourable only, mandatory expiry and evidence, fail-closed audit, marked items"],
  ["states", "data states: an outage never reads as a zero; vocabulary matches docs/state-vocabulary.md"],
  ["canvas-inventory", "every chart canvas has a table equivalent, or is listed as non-data or pending (#137)"],
  ["research-index", "public asset index: dated demo fixtures, source adapter stands in for the rankings API, page never ranks"],
  ["research-detail", "asset detail fixtures: contributions sum to the rating, attribution, gaps, withheld shows nothing"],
  ["loadtest", "load-test driver: production refused, five workloads dry-run offline, abort rules, limits and cost never estimated (#203)"],
  ["admin-audit", "admin audit: durable attributable rows, all-or-nothing batch with the action, admin read (#236)"],
  ["ai-narrative", "AI narrative: unavailable on every binding failure, cache keys and staleness, display contract"],
  ["alert-pipeline", "alert persistence: CAS ticks, unique event and delivery ids, bounded retries, replay, coverage loss (#221, #228)"],
  ["ingest-contract", "ingest contract: credential-free dataset identities, fetchable synthetic locators"],
  ["integration-evidence", "integration evidence: stacked-PR carrier checks run read-only, no worktree left behind (#436)"],
  ["portfolio-adapter", "portfolio import and read-only analysis adapter: exact decimals, provenance, no look-ahead (#229-#231)"],
  ["provider-scenarios", "provider scenarios: today's read-path gaps as strict expected failures (#119, #147)"],
  ["release-candidates", "release gates over real candidate code: required producers and findings enforced, dated exceptions only (#246, #83, #124, #554)"],
  ["release-record", "release record: upload and verification as separate outcomes, one end state per run (#132)"],
  ["reviewer-api", "reviewer persistence and API: hash-verified reads, scoped dispositions, CAS, append-only chain (#232-#235)"],
  ["validation-benchmark-rehearsal", "frozen-cohort comparison rehearsal on the #245 archive: hashes, lineage, abstention (#253; synthetic)"],
  ["validation-history-ledger", "validation change log, pinned permalinks and tombstones (#252; synthetic)"],
  ["validation-ops-adapter", "validation adapter and calibration worksheet on reproducible local samples (#247, #254)"],
  ["validation-ops-metrics", "validation operating metrics from synthetic fixtures with hand-computed values (#247)"],
  ["v1-router", "production router hands every /api/v1 path to the one v1 dispatcher: typed JSON, never the text 404 (#455, #200)"],
  ["admin-acceptance-s08", "session 08 acceptance over the composed admin stack: roles, bound step-up grants, credential recovery, audit rows (S08-013..020)"],
  ["admin-authz", "role x action authorization matrix: every principal fixture against every routed /api/admin/* endpoint (#240)"],
  ["admin-stack-upgrade", "admin and node stack migrations applied one at a time over seeded data: rows kept, integrity and guards live (S08-005)"],
  ["authz-identity-fields", "identity-like fields (email, display name, alert channels) are never an authorization source (#238)"],
  ["chain-credentials", "credential references, rotation, revocation and egress/relay limits with fake credentials (#210)"],
  ["endpoint-enrollment", "source enrollment workflow on a synthetic chain and simulated endpoints (#214)"],
  ["enrollment-actions-conformance", "enrollment engine against the operator-action fixtures: invalid transitions, rehearsal walk, vocabularies (#214, #375)"],
  ["owner-lifecycle", "owner lifecycle: bootstrap ceremony, last-owner guard, revocation (#243)"],
  ["restore-guards", "one restored database, both guards: role and credential revocations re-applied from a trusted audit log (S08-N50)"],
  ["roles", "least-privilege role model: permission matrix as data and the decision function (#239)"],
  ["roles-restore", "a revoked operator scope stays revoked after an offline restore (S08-25)"],
  ["step-up", "step-up for sensitive admin actions: policy rows per permission and the challenge flow (#242)"],
];

const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  console.error(`These suites need Node >= 22.5 for node:sqlite (running ${process.versions.node}).`);
  process.exit(1);
}

// Each suite's output is streamed as before; test/lib/run-summary.mjs also
// keeps its check count and first failing check for the summary below.
const results = [];
for (const [name, desc] of SUITES) {
  console.log(`\n\x1b[1m── ${name}\x1b[0m  ${desc}`);
  const r = await runSuite(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", path.join(here, `${name}.mjs`)], {
    cwd: repoRoot,
    env: { ...process.env, DEFI_NET_GUARD: NET_GUARD_WARN.has(name) ? "warn" : "enforce" },
  });
  results.push({ name, ...r });
}

const failed = report(results);
console.log(failed ? `\n\x1b[31m${failed} suite(s) failed\x1b[0m` : "\n\x1b[32mall suites passed\x1b[0m");
process.exit(failed ? 1 : 0);
