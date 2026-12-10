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
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

// Every suite runs with test/lib/net-guard.mjs preloaded: a connection to
// anything but loopback is refused and fails the suite (#199). These suites
// still make unstubbed upstream reads through /api/wallet-score, so the
// guard only reports them. Remove each entry once its reads are stubbed.
const NET_GUARD_WARN = new Set(["api-keys", "sanctions"]);

const SUITES = [
  ["flow",  "SIWE sign-in, sessions, wallet link/unlink/rename"],
  ["account-migration", "walletless account migration preserves populated dependent tables"],
  ["wallet-factor", "wallet factor changes require recent proofs and revoke affected sessions"],
  ["auth-email", "email sign-in, explicit linking and walletless account lifecycle"],
  ["auth-google", "Google authorization code flow, identity verification and callback binding"],
  ["flow2", "cookie scope, CSRF guard, signature encodings, EIP-1271, retention"],
  ["score", "portfolio scan, wallet score, price fallbacks, badge"],
  ["governance", "a Snapshot error, partial or malformed answer is unknown, not an observed zero"],
  ["currency", "the score is computed in USD whatever ?fiat= asks for; display currency unaffected"],
  ["freshness", "freshness budgets per dataset: one evaluation, thresholds table-driven, no other comparison"],
  ["dsar",  "wallet-proved account erasure"],
  ["rank-snapshot", "rank snapshots: tie policy, withheld rows, frozen by trigger, restatement, replay hash (#165)"],
  ["alerts", "webhook delivery signing + SSRF guard, unsupported rule kinds"],
  ["explain", "AI score explanations: prompts from persisted data, caching, failure modes"],
  ["rescore", "scheduled re-scoring: stalest-first selection, freshness gate, score_change loop"],
  ["jobs", "job-state migration 0016: runs, CAS checkpoints, leased fair work items, backoff, parking, old-schema tolerance"],
  ["watchlist", "watched wallets: CRUD, tier caps, isolation, re-score queue membership"],
  ["coverage-inventory", "provider tier order, RPC override and total-failure result per read and chain, pinned to docs/"],
  ["rwa-provenance", "RWA modules disclose curated-dossier provenance and review dates"],
  ["claims", "public pricing and landing claims match what the code enforces"],
  ["api-contract", "api.md examples replayed against the real router: routes, statuses, response fields"],
  ["api-keys", "API key issuance, bearer auth, per-tier metering, revocation, isolation"],
  ["sanctions", "OFAC screening: seed floor, KV overlay, feed validation, platform health"],
  ["admin-session", "admin console: is_admin wire type, page gate and /api/admin/* per session state"],
  ["onchain", "native-balance snapshot endpoint: validation, no RPC proxying, unreadable != empty"],
  ["nav", "sidebar integrity: links resolve, section tags agree, curated pages grouped as research"],
  ["provider-registry", "chain/provider registry: seed pinned to chains.js, routability, identity gate, versioned writes"],
  ["univ3", "Uniswap V3 position math and the value-based liquidity pillar"],
  ["share-card", "social share card: coverage survives into the shared context, no invented scores"],
  ["evidence-types", "evidence taxonomy: envelope validation, credential-free locators, lineage independence, call-site classification"],
  ["replay", "replay datasets: manifest hashes, fail-closed fetch, seeded generator, recorder scrubbing, R2 and queue shims"],
  ["morpho", "Morpho Blue: market discovery, derived per-market health factors, pillar parity"],
  ["cap-math", "capitalization arithmetic: exact BigInt fixed point, one half-even rounding, no peg or 1:1 FX (#163)"],
  ["facts",  "Model version and scored-chain list: site copy pinned to the worker constants"],
  ["audit-links", "audit table: severity only beside a report-specific link, archives labelled, _audits reflected"],
  ["billing-webhook", "Stripe webhook: failed deliveries retried, in-flight duplicates not acked, canonical state"],
  ["smoke", "the production canary: passes a healthy release, names each way a release can be wrong"],
  ["quantity", "quantity contract: five distinct quantities, no shared labels, severity needs direction and horizon"],
  ["states", "data states: an outage never reads as a zero; vocabulary matches docs/state-vocabulary.md"],
  ["canvas-inventory", "every chart canvas has a table equivalent, or is listed as non-data or pending (#137)"],
  ["research-index", "public asset index: dated demo fixtures, source adapter stands in for the rankings API, page never ranks"],
  ["research-detail", "asset detail fixtures: contributions sum to the rating, attribution, gaps, withheld shows nothing"],
  ["research-compare", "peer comparison: comparability checks per fixture case, order kept, trimming, no winner language"],
  ["research-export", "evidence export: JSON/CSV parity, units on every value, recompute, licence markers, formula-safe CSV, as-of"],
  ["portfolio-analysis", "portfolio exposure view (#224): renders the #426 frozen payload; subtotal wording, failed read never zero, denominators, scenario ranges, disclaimer, copy bans"],
  ["view-state", "saved views (#233): canonical params stable under reordering, transient/unknown/invalid keys, compare order, schema migration, pin on open"],
  ["threshold-rule", "threshold rules (#227): validation by direction and #221 hysteresis, preview, #221 state words, catalogue-only metrics, replay labelled as past data"],
  ["asset-watchlist", "asset watchlists (#226): item states, change since added without invented values, legacy list read-only, no browser storage, contract routes only"],
  ["access-classes", "access map (#223): one class per page and /api/v1 route, published data public, tiers and pricing agree, typed refusals"],
  ["rating-citation", "rating citation (#220): component, citable fixtures, model versions in the changelog, JSON feed, permalink states, no accuracy claims"],
];

const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  console.error(`These suites need Node >= 22.5 for node:sqlite (running ${process.versions.node}).`);
  process.exit(1);
}

let failed = 0;
for (const [name, desc] of SUITES) {
  console.log(`\n\x1b[1m── ${name}\x1b[0m  ${desc}`);
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", path.join(here, `${name}.mjs`)], {
      cwd: repoRoot, stdio: "inherit",
      env: { ...process.env, DEFI_NET_GUARD: NET_GUARD_WARN.has(name) ? "warn" : "enforce" },
    });
    p.on("close", resolve);
  });
  if (code !== 0) failed++;
}

console.log(failed ? `\n\x1b[31m${failed} suite(s) failed\x1b[0m` : "\n\x1b[32mall suites passed\x1b[0m");
process.exit(failed ? 1 : 0);
