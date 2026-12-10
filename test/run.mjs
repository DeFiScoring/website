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
  ["nft-status", "NFT reader: provider exhaustion is unavailable, never zero, never cached; unknown floor is null"],
  ["nft-status-matrix", "NFT six-condition status matrix: unlabelled or expired stored entries are never a value (#124)"],
  ["causal-outage", "one outage followed from the source to cache, protocol, exposure, badge, NFT, wallet score, alert and RWA export (#124)"],
  ["fx-status", "a missing FX rate prices the portfolio in USD and says so; never relabels USD as the requested currency"],
  ["portfolio-rwa-exposure", "portfolio RWA: unpriced excluded, no invented values, no default score, demo marked"],
  ["rwa-report-snapshot", "RWA export: one typed snapshot, no scraping, no invented holdings; HTML/JSON/CSV/PDF parity"],
  ["rwa-asset-score", "no issuer is assumed and no RWA score is published without dated evidence per factor (#121)"],
  ["rwa-dossier-modules", "the six RWA research modules show nothing without a dated research record; no default issuer or generic profile (#128)"],
  ["protocol-score-status", "data-status vocabulary; protocol score abstains on missing inputs, never caches unreadable upstream"],
  ["status-matrix", "status carried through cache, API, exposure, badge and alerts; six feed conditions (#124)"],
  ["wallet-score-inputs", "a wallet score computed while inputs failed is partial and not stored; score_change never fires on an outage (#124)"],
  ["quantity", "quantity contract: five distinct quantities, no shared labels, severity needs direction and horizon"],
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
