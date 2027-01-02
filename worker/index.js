/**
 * DeFiScoring – Risk Profiler Worker
 *
 * Routes:
 *   POST /                       -> AI risk profile (cached in PROFILE_CACHE)
 *   POST /profile                -> alias of POST /
 *   GET  /api/portfolio          -> NEW (T3): multi-chain native+ERC-20 scan via
 *                                   worker/handlers/portfolio.js. Replaces
 *                                   /onchain/:wallet for the dashboard once T7
 *                                   ships; both endpoints coexist until then.
 *   GET  /api/defi               -> NEW (T4): Aave V3 + Compound V3 + Uni V3 LP
 *                                   positions per chain via worker/handlers/defi.js.
 *   GET  /api/nfts               -> NEW (T4): NFT collections per chain via
 *                                   worker/handlers/nfts.js (Moralis → Reservoir
 *                                   tier fallback).
 *   GET  /api/wallet-score       -> NEW (T5): multi-chain composite 300-850 score
 *                                   composing T3+T4 outputs into 5 named pillars.
 *                                   Sibling to the legacy POST /api/health-score.
 *   GET  /api/recommendations    -> NEW (T5): score-band-aware protocol recs from
 *                                   the catalog, filtered by risk profile.
 *   GET  /api/protocols          -> NEW (T5): enriched catalog (bundled metadata
 *                                   + live DeFiLlama TVL). 1h cache.
 *   GET  /onchain/:wallet        -> Etherscan V2 multichain history (Eth/Arb/Polygon)
 *   GET  /api/score/:protocol    -> DeFiLlama+Etherscan composite score (cached 6h in DEFI_CACHE)
 *   POST /api/exposure           -> { wallet } -> wallet's contract interactions matched against
 *                                   the published protocol catalog + per-protocol risk score
 *   POST /api/audit              -> { address, chain_id? } -> AI-generated source-code audit
 *                                   (follows proxies, truncates large source, cached 30d)
 *   POST /api/health-score       -> { wallet } -> 300..850 DeFi health score with breakdown +
 *                                   trend history (D1-backed)
 *   GET  /api/health-score/:wallet/history?limit=N -> historical scores for trend chart
 *   GET  /health                 -> { ok, bindings: {...} }
 *
 * Bindings (see wrangler.toml):
 *   env.AI                       – Workers AI (Llama 3.1)
 *   env.PROFILE_CACHE            – KV: AI response cache
 *   env.DEFI_CACHE               – KV: DeFiLlama protocol score cache (6h)
 *   env.CACHE_TTL_SECONDS        – var, default "600"  (AI cache)
 *   env.SCORE_CACHE_TTL_SECONDS  – var, default "21600" (protocol cache, 6h)
 *   env.ETHERSCAN_API_KEY        – secret
 *   env.RPC_URL_<chainId>        – secret (optional). JSON-RPC address of the
 *                                   operator's node for a chain; the first
 *                                   source of its contract reads and balances.
 *   env.MORALIS_KEY              – secret (optional). Token lists: a node has
 *                                   no index of the tokens an address holds.
 *   env.COINGECKO_KEY            – secret (optional). Routes price calls to
 *                                   the Pro API (higher rate limit).
 */

import { serveLegacyProtocol } from "./lib/legacy-additive.js";
import { currentCondition } from "./lib/overrides.js";
import { handlePortfolio }       from "./handlers/portfolio.js";
import { handleDeFi }            from "./handlers/defi.js";
import { handleNfts }            from "./handlers/nfts.js";
import { handleWalletScore } from "./handlers/wallet-score.js";
import { handleRecommendations } from "./handlers/recommendations.js";
import { handleProtocols }       from "./handlers/protocols.js";
import { errorBody } from "./lib/error-body.js";
import { BASE_CORS, json } from "./lib/json-response.js";

// T6 / T6.5 — auth, billing, alerts. See worker/lib/{auth,tiers,stripe,email,
// telegram,alerts}.js for the implementation. Routed below in dispatch().
import { emailConfigured, handleEmailStart, handleEmailVerify } from "./handlers/auth-email.js";
import { googleConfigured, handleGoogleStart, handleGoogleCallback } from "./handlers/auth-google.js";
import { authOrigins, handleIdentities, handleIdentityUnlink, handleSignOutAll } from "./handlers/account-session.js";
import {
  handleAuthNonce, handleAuthVerify, handleAuthLogout, handleAuthMe,
} from "./handlers/auth-siwe.js";
import {
  handleWalletsList, handleWalletLink, handleWalletUnlink, handleWalletUpdate,
} from "./handlers/wallets.js";
// The legacy handleHealthScore below is deliberately frozen, but its band
// thresholds were the last literal copy of 720/660/580 anywhere in the worker
// and would have drifted silently. The call is behaviour-identical.
import { handleScoreBadge } from "./handlers/badge.js";
import { handleShareCard, handleSharePage } from "./handlers/share-card.js";
import { runScheduledRescore } from "./handlers/rescore.js";
import {
  handleWatchedWalletsList, handleWatchedWalletsAdd, handleWatchedWalletsUpdate, handleWatchedWalletsDelete,
} from "./handlers/watched-wallets.js";
import { handleScoreExplanation } from "./handlers/explain.js";
import { authenticateApiKey, chargeApiRequest } from "./lib/api-keys.js";
import {
  handleApiKeysList, handleApiKeysCreate, handleApiKeysRevoke,
} from "./handlers/api-keys.js";
import { anySanctioned, refreshSanctionsList } from "./lib/sanctions.js";
import { blockedResponse } from "./lib/blocked-response.js";
import { handleAdminHealth } from "./handlers/admin/health.js";
import { handleOnchainSnapshot } from "./handlers/onchain-snapshot.js";
import { handleQuota } from "./handlers/quota.js";
import { handleRatingsV2 } from "./handlers/ratings-v2.js";
import {
  handleBillingConfig, handleBillingCheckout, handleBillingPortal,
  handleStripeWebhook,
} from "./handlers/billing.js";
import {
  handleAlertRulesList, handleAlertRuleCreate, handleAlertRuleUpdate, handleAlertRuleDelete,
  handleAlertChannelsList, handleAlertChannelCreate, handleAlertChannelCode, handleAlertChannelVerify, handleAlertChannelDelete,
  handleAlertDeliveriesList,
} from "./handlers/alerts.js";
import { scanAlertRules } from "./handlers/cron.js";
import { runScheduledIngest } from "./handlers/ingest.js";
import { runSnapshotBuild } from "./handlers/build-snapshot.js";
import { runRegistryReconciliation } from "./handlers/reconcile-registry.js";
import { runInclusionEvaluation } from "./handlers/evaluate-inclusion.js";
import { runScheduledControlEvents } from "./lib/control-events-job.js";
import { runScheduledJob } from "./lib/scheduled-run.js";
import { runReviewQueueProducers } from "./lib/review-queue-producers.js";
import { runRetentionPrune } from "./lib/retention-prune.js";
import { handleGas } from "./handlers/gas.js";
import { handleWatchlistGet, handleWatchlistPut, handleWatchlistDelete } from "./handlers/watchlist.js";
import { handleVotesGet, handleVotesPost, handleVotesDelete } from "./handlers/votes.js";
import { handleReportIssue } from "./handlers/report-issue.js";
import { handleIntelEvent, handleIntelSummary, handleIntelExport } from "./handlers/intel-telemetry.js";
import { handleProfile } from "./handlers/profile.js";
import { handleOnchain } from "./handlers/onchain.js";
import { handleProtocolScore } from "./handlers/protocol-score.js";
import { handleExposure } from "./handlers/exposure.js";
import { handleAudit } from "./handlers/contract-review.js";
import { handleHealthScore, handleHealthHistory } from "./handlers/health-score.js";
import { handleChatbotConsent, handleChatbotMessage } from "./handlers/chatbot.js";
import { handleAccountExport, handleAccountDelete } from "./handlers/account-data.js";
import { requireSession } from "./lib/auth.js";
// Stream B — admin SPA backend. Every handler is SIWE-gated via
// requireAdmin (lib/admin.js) and writes to admin_audit_log. Distinct from
// the legacy bearer-token ADMIN_TOKEN flow used by /api/intel/*. The
// shared-secret POST /api/account/retention/run is retired (docs/admin-audit.md):
// use the audited POST /api/admin/retention/run.
import { handleAdminStepUpChallenge, handleAdminStepUpVerify, handleAdminStepUpCancel } from "./handlers/admin/step-up.js";
import { handleAdminUsersList, handleAdminUserDetail, handleAdminUserPatch } from "./handlers/admin/users.js";
import { handleAdminSubsList, handleAdminSubCancel, handleAdminSubRefund, handleAdminSubPatch } from "./handlers/admin/subscriptions.js";
import { handleAdminAlertDeliveries, handleAdminAlertReplay, handleAdminAlertReconcile } from "./handlers/admin/alerts.js";
import { handleAdminLeadsList, handleAdminLeadPatch, handleAdminLeadDelete } from "./handlers/admin/leads.js";
import { handleAdminAuditList } from "./handlers/admin/audit.js";
import { handleAdminRetentionRun } from "./handlers/admin/retention.js";
import { handleAdminBackfill } from "./handlers/admin/backfill.js";
import { handleAdminGovernance } from "./handlers/admin/governance.js";
import { handleAdminConsoleRead } from "./handlers/admin/console-read.js";
import { handleAdminAnswerReviews } from "./handlers/admin/answer-reviews.js";
import { handleV1 } from "./handlers/v1/index.js";
import { handleReportsV2, runSchedules } from "./handlers/reports-v2.js";
import { purgeReportRecords } from "./lib/report-records-d1.js";
import { SECURITY_HEADERS, applySecurityHeaders, withAssetCaching, canonicalRedirect } from "./lib/edge-headers.js";
import { isInternalPath } from "./lib/internal-paths.js";

// ---------------------------------------------------------------------------
// CORS — origin allowlist driven by env.ALLOWED_ORIGINS (comma-separated).
// "*" is still supported for transitional/dev use, but as soon as a session
// cookie ships (Phase 2), the deploy must set an explicit allowlist because
// `Access-Control-Allow-Credentials: true` is incompatible with a wildcard
// origin.
//
// We always echo the matched origin (not "*") and add `Vary: Origin` so any
// cache layer keys responses correctly.
// ---------------------------------------------------------------------------
function parseAllowedOrigins(env) {
  const raw = String(env && env.ALLOWED_ORIGINS || "").trim();
  if (!raw || raw === "*") return ["*"];
  return raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}
function corsHeadersFor(request, env) {
  const allowed = parseAllowedOrigins(env);
  const origin = request.headers.get("Origin") || "";
  const out = { ...BASE_CORS };
  // T6.5 — session cookies require Allow-Credentials, but the browser refuses
  // to honor it together with Allow-Origin: "*". So we only set credentials
  // when we echo a specific origin back.
  if (allowed.includes("*")) {
    out["Access-Control-Allow-Origin"] = "*";
  } else if (origin && allowed.includes(origin)) {
    out["Access-Control-Allow-Origin"] = origin;
    out["Access-Control-Allow-Credentials"] = "true";
  } else {
    // Unknown origin: still safe to omit the header (browser blocks the read).
    // Same-origin requests (no Origin header) are unaffected.
    if (!origin) out["Access-Control-Allow-Origin"] = allowed[0] || "*";
  }
  return out;
}
// Final outgoing response middleware. Applied to *every* response by the
// fetch() entrypoint so we don't have to plumb (request, env) into every
// handler / json() helper. Order matters: CORS overrides must run AFTER
// handlers (which may have set the legacy wildcard via the json() helper)
// so the request-aware allowlist wins.
function finalizeResponse(response, request, env) {
  const cors = corsHeadersFor(request, env);
  const h = new Headers(response.headers);
  // Override any legacy wildcard CORS the handler may have stamped on.
  for (const [k, v] of Object.entries(cors)) h.set(k, v);
  // Add security headers (HSTS, CSP, XFO, etc.) where missing.
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!h.has(k)) h.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}

// ---------------------------------------------------------------------------
// Phase 4 — OFAC SDN screening.
//
// The list, its refresh and its status now live in worker/lib/sanctions.js so
// the seed set, the KV overlay and the cron refresh are all one thing. The
// check remains fail-closed and the 403 remains deliberately generic — never
// leak why, never confirm a hit, never reveal which address tripped it.
// ---------------------------------------------------------------------------

// Collect EVERY 0x… address that appears anywhere in the request — URL
// path, every query-param value, and recursively every string in the JSON
// body. We return an array (lowercased, deduplicated) so the sanctions
// check can scan all of them and the per-address rate limiter has a
// stable identity to key on. Reads request.clone() so the original body
// stays consumable by handlers.
async function extractAddressesFromRequest(request) {
  const ADDR_RE_GLOBAL = /0x[a-fA-F0-9]{40}/g;
  const found = new Set();
  const pushFromString = (s) => {
    if (typeof s !== "string") return;
    const m = s.match(ADDR_RE_GLOBAL);
    if (m) for (const a of m) found.add(a.toLowerCase());
  };
  try {
    const url = new URL(request.url);
    pushFromString(url.pathname);
    for (const v of url.searchParams.values()) pushFromString(v);
  } catch { /* fall through */ }
  if (request.method === "POST" || request.method === "PUT" || request.method === "PATCH") {
    try {
      const body = await request.clone().json();
      const walk = (node, depth) => {
        if (depth > 6 || node == null) return;
        if (typeof node === "string") return pushFromString(node);
        if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
        if (typeof node === "object") { for (const k of Object.keys(node)) walk(node[k], depth + 1); }
      };
      walk(body, 0);
    } catch { /* not JSON, ignore */ }
  }
  return Array.from(found);
}

// ---------------------------------------------------------------------------
// KV-backed sliding-window rate limiter for expensive endpoints (AI calls,
// GitHub issue creation, telemetry ingest). Returns null if allowed, or a
// 429 Response if not. Uses DEFI_CACHE so we don't need a new binding.
//
// Two flavours:
//   • rateLimit()           — keys on (path, IP)
//   • rateLimitByAddress()  — keys on (path, normalized wallet address)
// Call BOTH at the entry of any address-aware endpoint to defend against
// botnets that rotate IPs but reuse a wallet, AND single hosts hammering
// many wallets.
// ---------------------------------------------------------------------------
async function rateLimit(request, env, key, max, windowSec) {
  if (!env.DEFI_CACHE) return null;            // fail open if KV unavailable
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "anon";
  const bucket = "rl:" + key + ":ip:" + ip;
  const now = Math.floor(Date.now() / 1000);
  let count = 0;
  try {
    const cur = await env.DEFI_CACHE.get(bucket);
    count = cur ? parseInt(cur, 10) || 0 : 0;
  } catch { /* fail open */ }
  if (count >= max) {
    const cors = corsHeadersFor(request, env);
    return new Response(
      JSON.stringify({ success: false, error: "Rate limit exceeded. Try again shortly." }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(windowSec),
          ...cors,
        },
      }
    );
  }
  // Best-effort increment; KV is eventually-consistent so this isn't atomic
  // but it's good enough for spam mitigation.
  try {
    await env.DEFI_CACHE.put(bucket, String(count + 1), { expirationTtl: windowSec });
  } catch { /* fail open */ }
  return null;
}

async function rateLimitByAddress(request, env, addr, key, max, windowSec) {
  if (!env.DEFI_CACHE || !addr) return null;
  const bucket = "rl:" + key + ":addr:" + addr.toLowerCase();
  let count = 0;
  try {
    const cur = await env.DEFI_CACHE.get(bucket);
    count = cur ? parseInt(cur, 10) || 0 : 0;
  } catch { /* fail open */ }
  if (count >= max) {
    const cors = corsHeadersFor(request, env);
    return new Response(
      JSON.stringify({ success: false, error: "Rate limit exceeded for this address. Try again shortly." }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(windowSec),
          ...cors,
        },
      }
    );
  }
  try {
    await env.DEFI_CACHE.put(bucket, String(count + 1), { expirationTtl: windowSec });
  } catch { /* fail open */ }
  return null;
}

export default {
  async fetch(request, env) {
    try {
      // Canonical host is the apex. www requests are permanently redirected
      // so SIWE, cookies, and badge URLs stay on one origin. The Pages router
      // answers www with the same helper (lib/edge-headers.js).
      const canonical = canonicalRedirect(request);
      if (canonical) return finalizeResponse(canonical, request, env);

      // Phase 4: fail-closed sanctions check before any handler runs.
      // We collect EVERY address that appears in the URL or anywhere in
      // the JSON body and block if ANY one matches the SDN list. The
      // error is intentionally generic ("Request blocked.") — never leak
      // why, never confirm a hit on the SDN list, never reveal which of
      // multiple addresses tripped the check.
      const peekedAddrs = await extractAddressesFromRequest(request);
      if (await anySanctioned(peekedAddrs, env)) {
        return finalizeResponse(blockedResponse(request), request, env);
      }
      const peekedAddr = peekedAddrs[0] || null;
      const response = await dispatch(request, env, peekedAddr);
      return finalizeResponse(response, request, env);
    } catch (e) {
      return finalizeResponse(
        new Response(
          JSON.stringify(errorBody("worker", e, "internal_error")),
          { status: 500, headers: { "Content-Type": "application/json" } }
        ),
        request, env
      );
    }
  },
  // Cron Trigger handler. Configured in wrangler.jsonc `triggers.crons`:
  //   "17 3 * * *"    — daily 03:17 UTC: runRetentionPrune (Phase 4), sanctions refresh, review-queue producers (#235), registry jobs (#153, #154; off by default)
  //   "*/5 * * * *"   — every 5 min: scanAlertRules (T6)
  //   "*/15 * * * *"  — every 15 min: runScheduledRescore (watched-wallet re-score)
  //   "*/30 * * * *"  — every 30 min: runScheduledIngest (asset ingestion, #144; off by default)
  //                     runSnapshotBuild (rank snapshots, #165) and runScheduledControlEvents (#508), both off by default
  // We dispatch by event.cron so a missed/added trigger doesn't accidentally
  // run the wrong job.
  async scheduled(event, env, ctx) {
    // A promise handed to waitUntil that rejects is an UNHANDLED rejection: the
    // whole invocation is recorded `outcome: "exception"` and the only message
    // Cloudflare shows is the cron expression itself — "*/15 * * * *" — with the
    // real cause in a separate log line you have to correlate by requestId.
    // That is how a missing D1 table (migration 0012, never applied) presented:
    // one useful error and one useless one, every fifteen minutes.
    //
    // Naming the job keeps the attribution the bare form throws away. This does
    // not swallow anything: it logs at error level with the original message.
    //
    // Every job also writes exactly one job_runs row (outcome, counts,
    // subrequests; a throw is recorded as `failed`) and one structured
    // `job_run` log line via runScheduledJob (#142, #148).
    const track = (job, fn) =>
      ctx.waitUntil(
        runScheduledJob(env, job, fn, { scheduledTime: event.scheduledTime ?? null }).catch((e) =>
          console.error(`[scheduled:${job}] threw:`, (e && e.stack) || (e && e.message) || String(e))
        )
      );

    if (event.cron === "17 3 * * *") {
      track("retention-prune", () => runRetentionPrune(env));
      // Same tick: sanctions overlay and review-queue producers, each independent (a failure skips no other).
      track("review-queue", () => runReviewQueueProducers(env));
      track("sanctions-refresh", () =>
        refreshSanctionsList(env).then((r) => {
          if (!r.ok && !r.skipped) console.warn("[sanctions] refresh failed:", JSON.stringify(r));
          return r;
        })
      );
      // Recurring report drafts (#782) and removal of saved reports past their date (#234). Each is skipped while its switch is off.
      track("report-drafts", () => runSchedules(env).then((r) => ({ ...r, ok: !r.failed })));
      track("report-retention", () => purgeReportRecords(env));
      // Registry jobs (#154, #153): `skipped` while their switch is off or no source is registered. A conflict found today counts in tomorrow's decisions.
      track("reconcile-registry", (run) => runRegistryReconciliation(env, { run }));
      track("evaluate-inclusion", (run) => runInclusionEvaluation(env, { run }));
      return;
    }
    if (event.cron === "*/5 * * * *") {
      track("alert-scan", () => scanAlertRules(env, ctx));
      return;
    }
    if (event.cron === "*/15 * * * *") {
      track("rescore", () => runScheduledRescore(env, ctx));
      return;
    }
    // Asset ingestion (#144): own trigger, budget, job_runs rows and checkpoints. Off (`skipped`) unless INGEST_ENABLED=1.
    if (event.cron === "*/30 * * * *") {
      track("ingest", (run) => runScheduledIngest(env, ctx, { run }));
      // Rank snapshots (#165) read only what is stored, so they need no order with ingestion:
      // an incomplete crawl waits for a later tick. Off (`skipped`) unless RANK_SNAPSHOT_JOB_ENABLED=1.
      track("build-snapshot", (run) => runSnapshotBuild(env, { run }));
      track("control-events", () => runScheduledControlEvents(env)); // #508: `skipped` unless CONTROL_EVENTS_ENABLED=1
      return;
    }
    // Unknown cron — log and bail rather than guessing.
    console.warn("[scheduled] unknown cron pattern:", event.cron);
  },
};

// ---------------------------------------------------------------------------
// CSRF guard for state-changing API calls.
//
// The session cookie is sent with SameSite=None when the dashboard and the
// worker live on different hosts (see worker/lib/auth.js → cookieAttrs), which
// is what makes wallet sign-in work at all in the deployed topology. SameSite
// is therefore no longer doing any CSRF work, so the Origin header has to.
//
// A cross-site attacker can forge a `POST /api/account/delete` from their own
// page — the browser will attach the cookie — but it cannot forge the Origin
// header. So: any mutating /api/ request that arrives with an Origin we don't
// recognise is refused before it reaches a handler.
//
// Exempt: requests with no Origin at all (curl, server-to-server, the Stripe
// webhook — which authenticates by signature, not cookie). A browser always
// sends Origin on cross-origin requests, so "no Origin" is never the attack.
// ---------------------------------------------------------------------------
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function csrfBlocked(request, env, url) {
  if (!MUTATING_METHODS.has(request.method)) return null;
  if (!url.pathname.startsWith("/api/")) return null;

  const origin = request.headers.get("Origin");
  if (!origin) {
    // No Origin. Modern browsers always send one cross-site, but honour
    // Sec-Fetch-Site when it's present and says otherwise.
    const site = request.headers.get("Sec-Fetch-Site");
    if (site && site !== "same-origin" && site !== "none") {
      return forbidden(request, env, "cross_site_request_blocked");
    }
    return null;
  }

  let originHost;
  try { originHost = new URL(origin).host.toLowerCase(); } catch {
    return forbidden(request, env, "invalid_origin");
  }
  if (originHost === url.host.toLowerCase()) return null;   // same-origin

  const allowed = parseAllowedOrigins(env);
  if (allowed.includes("*")) return null;                   // dev/transitional
  const allowedHosts = allowed.map((o) => {
    try { return new URL(o).host.toLowerCase(); } catch { return null; }
  }).filter(Boolean);
  if (allowedHosts.includes(originHost)) return null;

  return forbidden(request, env, "origin_not_allowed");
}

function forbidden(request, env, reason) {
  return new Response(
    JSON.stringify({ success: false, error: "forbidden", reason }),
    { status: 403, headers: { "Content-Type": "application/json", ...corsHeadersFor(request, env) } },
  );
}

async function dispatch(request, env, peekedAddr) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeadersFor(request, env) });
    }
    const url = new URL(request.url);

    const blockedCsrf = csrfBlocked(request, env, url);
    if (blockedCsrf) return blockedCsrf;

    if (url.pathname === "/health") {
      return json({
        ok: true,
        // The commit this worker was deployed from (deploy.yml's RELEASE_SHA)
        // and its Cloudflare version id (#585): liveness alone cannot tell a
        // fresh release from the previous one. null where the deploy set none.
        release: env.RELEASE_SHA || null,
        version: env.CF_VERSION_METADATA?.id || null,
        bindings: {
          AI: !!env.AI,
          PROFILE_CACHE: !!env.PROFILE_CACHE,
          DEFI_CACHE: !!env.DEFI_CACHE,
          ETHERSCAN_API_KEY: !!env.ETHERSCAN_API_KEY,
        },
      });
    }

    // Public /api/v1 reads (#157, #158, #166, #167): one prefix branch, one
    // dispatcher (#455, worker/handlers/v1/index.js). handleV1 owns every
    // /api/v1 path and answers an unowned one with a typed 404; new v1 routes
    // join its V1_ROUTES, never a second branch here (#200). The only write,
    // POST /api/v1/corrections, is limited to 5/min/IP and fails closed.
    if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
      const res = await handleV1(request, env, { rateLimit: (r) => rateLimit(r, env, "/api/v1/corrections", 5, 60) });
      if (res) return res;
    }

    // Pro reports (#774; docs/data-contracts/reports-v2.md): each route but capabilities is off until its PRO_REPORT_FLAGS flag.
    if (url.pathname === "/api/v2/reports" || url.pathname.startsWith("/api/v2/reports/")) {
      return handleReportsV2(request, env, { session: requireSession, r2: env.PRO_REPORTS_R2, queue: env.PRO_REPORTS_QUEUE });
    }
    // Ratings, evidence and stress for API keys (#797): sandbox data, off until RATINGS_V2_ENABLED is "true".
    if (url.pathname.startsWith("/v2/")) {
      const res = await handleRatingsV2(request, env);
      if (res) return res;
    }
    if (request.method === "GET" && url.pathname.startsWith("/onchain/")) {
      return handleOnchain(url.pathname.slice("/onchain/".length), env);
    }

    // T3 — new modular portfolio handler. Lives in worker/handlers/portfolio.js
    // and uses worker/lib/{chains,providers,prices,cache}.js. Accepts either
    // ?wallet= or ?address= so it's drop-in compatible with the existing
    // dashboard.js while the SPA rewrite (T7) is in flight.
    //
    // Rate-limited because each scan fans out to many third-party calls
    // (11 chains × {native + tokentx + balanceOf …}). Per-IP keeps a single
    // host from amplifying load; per-address keeps a botnet rotating IPs
    // but reusing one wallet from doing the same. Both fail open if KV is
    // unavailable — same posture as the existing rateLimit() helpers.
    if (request.method === "GET" && url.pathname === "/api/portfolio") {
      const blockedIp = await rateLimit(request, env, "/api/portfolio", 30, 60); // 30/min/IP
      if (blockedIp) return blockedIp;
      const portfolioAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
      if (portfolioAddr) {
        const blockedAddr = await rateLimitByAddress(
          request, env, portfolioAddr, "/api/portfolio", 10, 60      // 10/min/address
        );
        if (blockedAddr) return blockedAddr;
      }
      return handlePortfolio(request, env, corsHeadersFor(request, env));
    }

    // P1 — diagnostic snapshot for /api/portfolio. Returns provider keys
    // status + per-chain success/failure summary so we can verify after
    // a key or node change without exposing balances or PII. The route is
    // public-safe: it accepts an `address` query param, runs the standard
    // scan, but only returns the diagnostic fields (no token list, no
    // amounts). Lets us answer "did Polygon scan succeed via Moralis or
    // fall back to Etherscan?" with one curl.
    if (request.method === "GET" && url.pathname === "/api/portfolio/_diag") {
      const blockedIp = await rateLimit(request, env, "/api/portfolio/_diag", 6, 60); // 6/min/IP
      if (blockedIp) return blockedIp;
      const diagAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
      if (!/^0x[a-fA-F0-9]{40}$/.test(diagAddr)) {
        return new Response(JSON.stringify({ success: false, error: "address required" }),
          { status: 400, headers: { "content-type": "application/json", ...corsHeadersFor(request, env) } });
      }
      // Reuse the live scan so the diag matches what real callers see.
      const r = await handlePortfolio(
        new Request(url.origin + "/api/portfolio?address=" + diagAddr +
                    "&fiat=" + (url.searchParams.get("fiat") || "USD"),
                    { method: "GET", headers: request.headers }),
        env, corsHeadersFor(request, env)
      );
      const body = await r.json().catch(() => ({}));
      const summary = {
        success: !!body.success,
        address: diagAddr,
        keys_present: {
          ...Object.fromEntries(["ETH_RPC_URL", "RPC_URL_1", "RPC_URL_10", "RPC_URL_42161", "RPC_URL_8453", "RPC_URL_137"].map((n) => [n, !!env[n]])),
          MORALIS_KEY: !!env.MORALIS_KEY,
          ETHERSCAN_API_KEY: !!env.ETHERSCAN_API_KEY,
          COINGECKO_KEY: !!env.COINGECKO_KEY,
        },
        providerHealth: body.providerHealth || {},
        chains: (body.chains || []).map((c) => ({
          chain: c.chain,
          ok: !c.errors,
          tokenCount: (c.tokens || []).length,
          totalFiat: c.totalFiat || 0,
          sources: c.sources || [],
          errors: c.errors || null,
        })),
        portfolioFiat: body.portfolioFiat || 0,
        activeChains: body.activeChains || 0,
        totalTokens: body.totalTokens || 0,
      };
      return new Response(JSON.stringify(summary, null, 2), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store",
                   ...corsHeadersFor(request, env) },
      });
    }

    // T4 — DeFi positions handler. Reads Aave V3 / Compound V3 / Uni V3 LP
    // counts via eth_call across every chain in parallel. Same rate-limit
    // posture as /api/portfolio because each scan fans out to ~3 RPC calls
    // per chain × 11 chains = 33 round-trips worst case.
    if (request.method === "GET" && url.pathname === "/api/defi") {
      const blockedIp = await rateLimit(request, env, "/api/defi", 30, 60);
      if (blockedIp) return blockedIp;
      const defiAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
      if (defiAddr) {
        const blockedAddr = await rateLimitByAddress(
          request, env, defiAddr, "/api/defi", 10, 60
        );
        if (blockedAddr) return blockedAddr;
      }
      return handleDeFi(request, env, corsHeadersFor(request, env));
    }

    // T4 — NFT collections handler. Moralis (when MORALIS_KEY is set) →
    // Reservoir (keyless). Cheaper per call than /api/defi (1 HTTP per chain),
    // but cached longer (5 min) since NFT holdings move slowly.
    if (request.method === "GET" && url.pathname === "/api/nfts") {
      const blockedIp = await rateLimit(request, env, "/api/nfts", 30, 60);
      if (blockedIp) return blockedIp;
      const nftAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
      if (nftAddr) {
        const blockedAddr = await rateLimitByAddress(
          request, env, nftAddr, "/api/nfts", 10, 60
        );
        if (blockedAddr) return blockedAddr;
      }
      return handleNfts(request, env, corsHeadersFor(request, env));
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/score/")) {
      const slug = url.pathname.slice("/api/score/".length);
      return serveLegacyProtocol(await handleProtocolScore(slug, env), { slug, db: env.HEALTH_DB, conditionFor: currentCondition }); // #180, #156, #525: added at serve time
    }

    // T5 — multi-chain composite wallet score (300-850). Sibling endpoint
    // to the legacy POST /api/health-score (which is Eth-only and stays
    // wired for existing front-end consumers). Internally fans out to
    // /api/portfolio + /api/defi + Snapshot + Etherscan first-tx, so it's
    // the most expensive endpoint we ship — same rate-limit posture.
    if (request.method === "GET" && url.pathname === "/api/score-explanation") {
      const blocked = await rateLimit(request, env, "/api/score-explanation", 20, 60);
      if (blocked) return blocked;
      return handleScoreExplanation(request, env);
    }

    // Native-balance snapshot for the browser dashboard. Deliberately a
    // narrow endpoint rather than an RPC proxy — see the handler's header.
    if (request.method === "GET" && url.pathname === "/api/onchain/snapshot") {
      const blockedSnap = await rateLimit(request, env, "/api/onchain/snapshot", 30, 60);
      if (blockedSnap) return blockedSnap;
      return handleOnchainSnapshot(request, env, corsHeadersFor(request, env));
    }

    if (request.method === "GET" && url.pathname === "/api/wallet-score") {
      // API keys are ADDITIVE. This endpoint stays public under the shared IP
      // limit exactly as /pricing/ promises; presenting a valid key swaps that
      // shared limit for the account's own metered daily budget. A key that is
      // present but unusable (unknown, revoked) is an error, not a silent
      // downgrade to anonymous — otherwise a customer whose key was revoked
      // sees intermittent success and never learns why.
      const apiAuth = await authenticateApiKey(request, env);
      if (apiAuth && apiAuth.error) {
        return new Response(JSON.stringify({ success: false, error: apiAuth.error }), {
          status: apiAuth.status,
          headers: { "Content-Type": "application/json", ...corsHeadersFor(request, env) },
        });
      }
      if (apiAuth) {
        const charge = await chargeApiRequest(env, apiAuth);
        if (!charge.ok) {
          const { ok, status, ...detail } = charge;
          const headers = { "Content-Type": "application/json", ...corsHeadersFor(request, env) };
          if (status === 429 && detail.retry_at) {
            headers["Retry-After"] = String(Math.max(1, Math.ceil((detail.retry_at - Date.now()) / 1000)));
          }
          return new Response(JSON.stringify({ success: false, ...detail }), { status, headers });
        }
      } else {
        const blockedIp = await rateLimit(request, env, "/api/wallet-score", 30, 60);
        if (blockedIp) return blockedIp;
        const wsAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
        if (wsAddr) {
          const blockedAddr = await rateLimitByAddress(
            request, env, wsAddr, "/api/wallet-score", 10, 60
          );
          if (blockedAddr) return blockedAddr;
        }
      }
      return handleWalletScore(request, env, corsHeadersFor(request, env));
    }

    // T5 — score-band-aware protocol recommendations. Cheap when called
    // with explicit ?band= (no wallet scan); expensive when wallet provided
    // since it derives the band from /api/wallet-score internally. Same
    // rate-limit posture as the heavier endpoints.
    if (request.method === "GET" && url.pathname === "/api/recommendations") {
      const blockedIp = await rateLimit(request, env, "/api/recommendations", 30, 60);
      if (blockedIp) return blockedIp;
      const recAddr = (url.searchParams.get("address") || url.searchParams.get("wallet") || "").toLowerCase();
      if (recAddr) {
        const blockedAddr = await rateLimitByAddress(
          request, env, recAddr, "/api/recommendations", 10, 60
        );
        if (blockedAddr) return blockedAddr;
      }
      return handleRecommendations(request, env, corsHeadersFor(request, env));
    }

    // T5 — enriched protocol catalog (bundled metadata + live DeFiLlama TVL).
    // Lighter than the wallet-scoped endpoints (no per-IP/wallet limits needed,
    // 1h cache) — just the standard IP rate limit.
    if (request.method === "GET" && url.pathname === "/api/protocols") {
      const blockedIp = await rateLimit(request, env, "/api/protocols", 60, 60);
      if (blockedIp) return blockedIp;
      return handleProtocols(request, env, corsHeadersFor(request, env));
    }

    // Rate limit the expensive AI/GitHub endpoints (KV-backed sliding window
    // by IP, plus a per-address cap on address-aware endpoints). Caps are
    // generous for legit users, tight enough to deter scripted abuse of the
    // Workers AI bill, and address-keyed so botnets that rotate IPs can't
    // amplify via a single wallet.
    if (request.method === "POST" && (
      url.pathname === "/" ||
      url.pathname === "/profile" ||
      url.pathname === "/api/profile" ||
      url.pathname === "/api/exposure" ||
      url.pathname === "/api/audit" ||
      url.pathname === "/api/health-score" ||
      url.pathname === "/api/chatbot/message" ||
      url.pathname === "/api/report-issue" ||
      url.pathname === "/api/intel/event"
    )) {
      const ipLimit =
        url.pathname === "/api/report-issue" ? 5 :
        url.pathname === "/api/intel/event"  ? 30 :
        20;
      const blocked = await rateLimit(request, env, url.pathname, ipLimit, 60);
      if (blocked) return blocked;
      if (peekedAddr) {
        const addrLimit =
          url.pathname === "/api/report-issue" ? 10 :   // 10/hr per address
          url.pathname === "/api/intel/event"  ? 60 :   // 60/min per address
          30;                                            // 30/min per address default
        const windowSec = url.pathname === "/api/report-issue" ? 3600 : 60;
        const addrBlocked = await rateLimitByAddress(
          request, env, peekedAddr, url.pathname, addrLimit, windowSec
        );
        if (addrBlocked) return addrBlocked;
      }
      // /api/intel/event payloads carry only a `hashedWallet` (sha256 of the
      // address) — extractAddressesFromRequest can't see it. Pull it out
      // here and key a separate per-identity bucket on the hash so botnets
      // rotating IPs but reusing one wallet still hit a cap.
      if (url.pathname === "/api/intel/event") {
        try {
          const b = await request.clone().json();
          const hw = String((b && b.hashedWallet) || "").trim().toLowerCase();
          if (/^[a-f0-9]{64}$/.test(hw)) {
            const blockedHw = await rateLimitByAddress(
              request, env, hw, "/api/intel/event:hw", 60, 60
            );
            if (blockedHw) return blockedHw;
          }
        } catch { /* not JSON, the handler will reject */ }
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exposure") {
      return handleExposure(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/audit") {
      return handleAudit(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/health-score") {
      return handleHealthScore(request, env);
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/health-score/") && url.pathname.endsWith("/history")) {
      const wallet = url.pathname.slice("/api/health-score/".length, -"/history".length);
      return handleHealthHistory(wallet, env, url, request);
    }

    if (url.pathname === "/api/gas" && request.method === "GET") {
      return handleGas(env, json);
    }

    if (url.pathname.startsWith("/api/votes/")) {
      const slug = url.pathname.slice("/api/votes/".length).replace(/\/$/, "");
      if (request.method === "GET")    return handleVotesGet(slug, env, url);
      if (request.method === "POST")   return handleVotesPost(slug, request, env);
      if (request.method === "DELETE") return handleVotesDelete(slug, env, url);
    }

    if (url.pathname.startsWith("/api/watchlist/")) {
      const wallet = url.pathname.slice("/api/watchlist/".length).replace(/\/$/, "");
      if (request.method === "GET")    return handleWatchlistGet(wallet, env);
      if (request.method === "PUT")    return handleWatchlistPut(wallet, request, env);
      if (request.method === "DELETE") return handleWatchlistDelete(wallet, env);
    }

    // -----------------------------------------------------------------------
    // T6.5 — SIWE authentication.
    //   GET  /api/auth/nonce   — mint a 5-minute single-use nonce
    //   POST /api/auth/verify  — consume nonce, set ds_session cookie
    //   POST /api/auth/logout  — destroy session + clear cookie
    //   POST /api/auth/sessions/revoke-all — end every session (#255)
    //   DELETE /api/auth/identities/{email|google} — remove a sign-in method (#255)
    //   GET  /api/auth/me      — current session's user + subscription tier
    // -----------------------------------------------------------------------
    if (url.pathname === "/api/auth/methods" && request.method === "GET") {
      const origins = authOrigins(env);
      const reachable = origins?.api === url.origin && (!request.headers.get("origin") || request.headers.get("origin") === origins.app);
      return Response.json({ wallet: true, email: reachable && emailConfigured(env), google: reachable && googleConfigured(env) }, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api/auth/email/start" && request.method === "POST") return handleEmailStart(request, env);
    if (url.pathname === "/api/auth/email/verify" && request.method === "POST") return handleEmailVerify(request, env);
    if (url.pathname === "/api/auth/google/start" && request.method === "GET") {
      const throttled = await rateLimit(request, env, "/api/auth/google/start", 20, 600);
      return throttled || handleGoogleStart(request, env);
    }
    if (url.pathname === "/api/auth/identities" && request.method === "GET") return handleIdentities(request, env);
    if (url.pathname === "/api/auth/google/callback" && request.method === "GET") return handleGoogleCallback(request, env);
    if (url.pathname === "/api/auth/nonce"  && request.method === "GET")  return handleAuthNonce(request, env);
    if (url.pathname === "/api/auth/verify" && request.method === "POST") return handleAuthVerify(request, env);
    if (url.pathname.startsWith("/api/auth/identities/") && request.method === "DELETE") return handleIdentityUnlink(request, env, url.pathname.slice("/api/auth/identities/".length));
    if (url.pathname === "/api/auth/logout" && request.method === "POST") return handleAuthLogout(request, env);
    if (url.pathname === "/api/auth/sessions/revoke-all" && request.method === "POST") return handleSignOutAll(request, env);
    if (url.pathname === "/api/auth/me"     && request.method === "GET")  return handleAuthMe(request, env);
    // Quota observability — dashboard widget polls this for a snapshot of
    // every quota key in the active tier (rolling-window counters + live
    // cardinality counts). See worker/handlers/quota.js for the rationale
    // (vs. attaching X-Quota-* headers to every JSON response).
    if (url.pathname === "/api/quota"       && request.method === "GET")  return handleQuota(request, env);

    // --- API keys: the licensing primitive ---------------------------------
    // Session-authenticated management of the keys that authenticate the
    // metered API (see /api/wallet-score). Rate-limited: issuing is a write.
    if (url.pathname === "/api/keys") {
      const blockedKeys = await rateLimit(request, env, "/api/keys", 30, 60);
      if (blockedKeys) return blockedKeys;
      if (request.method === "GET")  return handleApiKeysList(request, env);
      if (request.method === "POST") return handleApiKeysCreate(request, env);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/keys/")) {
      const blockedKeyDel = await rateLimit(request, env, "/api/keys", 30, 60);
      if (blockedKeyDel) return blockedKeyDel;
      return handleApiKeysRevoke(request, env, url.pathname.slice("/api/keys/".length));
    }

    // -----------------------------------------------------------------------
    // T6.5 — Multi-wallet linking.
    //   GET    /api/wallets               list linked wallets
    //   POST   /api/wallets/link          attach a new wallet via SIWE
    //   DELETE /api/wallets/{address}     unlink a non-primary wallet
    // -----------------------------------------------------------------------
    if (url.pathname === "/api/wallets" && request.method === "GET") return handleWalletsList(request, env);
    if (url.pathname === "/api/wallets/link" && request.method === "POST") return handleWalletLink(request, env);
    if (url.pathname.startsWith("/api/wallets/") && request.method === "DELETE") {
      const addr = url.pathname.slice("/api/wallets/".length).replace(/\/$/, "");
      return handleWalletUnlink(request, env, addr);
    }
    // PATCH /api/wallets/{addr} — rename + retag (address-book follow-up)
    if (url.pathname.startsWith("/api/wallets/") && request.method === "PATCH") {
      const addr = url.pathname.slice("/api/wallets/".length).replace(/\/$/, "");
      return handleWalletUpdate(request, env, addr);
    }

    // -----------------------------------------------------------------------
    // T7-followup — Public score badge SVG. No auth, edge-cached 5min.
    //   GET /badge/{0x…}.svg
    // Sourced from the latest persisted health_scores row; never triggers
    // a fresh scan. Same domain we already serve assets from, so it
    // unfurls correctly in Discord/Slack/etc. /badge/ itself is the page that
    // builds the embed code, so it goes to the static site.
    // -----------------------------------------------------------------------
    if (request.method === "GET" && url.pathname.startsWith("/badge/") && url.pathname !== "/badge/") {
      return handleScoreBadge(request, env, url.pathname.slice("/badge/".length));
    }

    // Social share card: the same persisted score at poster size, plus the
    // page whose og:/twitter: tags point at it. Both public and cacheable —
    // neither triggers a scan.
    if (request.method === "GET" && url.pathname.startsWith("/card/")) {
      return handleShareCard(request, env, url.pathname.slice("/card/".length));
    }
    if (request.method === "GET" && url.pathname.startsWith("/share/")) {
      return handleSharePage(request, env, url.pathname.slice("/share/".length).replace(/\/$/, ""));
    }

    // -----------------------------------------------------------------------
    // T6.5 — Stripe billing.
    //   GET  /api/billing/config       publishable key + price IDs (public)
    //   POST /api/billing/checkout     create checkout session (auth required)
    //   POST /api/billing/portal       open customer portal (auth required)
    //   POST /api/webhooks/stripe      idempotent subscription sync (signed)
    // -----------------------------------------------------------------------
    if (url.pathname === "/api/billing/config"   && request.method === "GET")  return handleBillingConfig(request, env);
    if (url.pathname === "/api/billing/checkout" && request.method === "POST") return handleBillingCheckout(request, env);
    if (url.pathname === "/api/billing/portal"   && request.method === "POST") return handleBillingPortal(request, env);
    if (url.pathname === "/api/webhooks/stripe"  && request.method === "POST") return handleStripeWebhook(request, env);

    // -----------------------------------------------------------------------
    // T6 — Alert rules + channels + delivery audit log.
    //   /api/alerts/rules              GET list, POST create
    //   /api/alerts/rules/{id}         PUT update, DELETE remove
    //   /api/alerts/channels           GET list, POST create (sends it a code)
    //   /api/alerts/channels/{id}      DELETE remove
    //   /api/alerts/channels/{id}/code     POST sends another code
    //   /api/alerts/channels/{id}/verify   POST { code } confirms the channel
    //   /api/alerts/deliveries         GET recent audit log
    // -----------------------------------------------------------------------
    // User-scoped wallet watchlist — distinct from the legacy per-wallet
    // protocol watchlist at /api/watchlist/{wallet} below.
    if (url.pathname === "/api/watched-wallets") {
      if (request.method === "GET")  return handleWatchedWalletsList(request, env);
      if (request.method === "POST") return handleWatchedWalletsAdd(request, env);
    }
    if (url.pathname.startsWith("/api/watched-wallets/")) {
      const wid = url.pathname.slice("/api/watched-wallets/".length).replace(/\/$/, "");
      if (request.method === "PUT")    return handleWatchedWalletsUpdate(request, env, wid);
      if (request.method === "DELETE") return handleWatchedWalletsDelete(request, env, wid);
    }

    if (url.pathname === "/api/alerts/rules") {
      if (request.method === "GET")  return handleAlertRulesList(request, env);
      if (request.method === "POST") return handleAlertRuleCreate(request, env);
    }
    if (url.pathname.startsWith("/api/alerts/rules/")) {
      const id = url.pathname.slice("/api/alerts/rules/".length).replace(/\/$/, "");
      if (request.method === "PUT")    return handleAlertRuleUpdate(request, env, id);
      if (request.method === "DELETE") return handleAlertRuleDelete(request, env, id);
    }
    if (url.pathname === "/api/alerts/channels") {
      if (request.method === "GET")  return handleAlertChannelsList(request, env);
      if (request.method === "POST") return handleAlertChannelCreate(request, env);
    }
    if (url.pathname.startsWith("/api/alerts/channels/") && url.pathname.endsWith("/code")) {
      const id = url.pathname.slice("/api/alerts/channels/".length, -"/code".length);
      if (request.method === "POST") return handleAlertChannelCode(request, env, id);
    }
    if (url.pathname.startsWith("/api/alerts/channels/") && url.pathname.endsWith("/verify")) {
      const id = url.pathname.slice("/api/alerts/channels/".length, -"/verify".length);
      if (request.method === "POST") return handleAlertChannelVerify(request, env, id);
    }
    if (url.pathname.startsWith("/api/alerts/channels/") && request.method === "DELETE") {
      const id = url.pathname.slice("/api/alerts/channels/".length).replace(/\/$/, "");
      return handleAlertChannelDelete(request, env, id);
    }
    if (url.pathname === "/api/alerts/deliveries" && request.method === "GET") {
      return handleAlertDeliveriesList(request, env);
    }

    // -----------------------------------------------------------------------
    // Stream B — Admin SPA endpoints. All under /api/admin/*. Every handler
    // calls requireAdmin() internally (which wraps requireSession()), so
    // they're SIWE-gated and require users.is_admin = 1 on the calling user.
    // No bearer-token shortcut here — that's reserved for /api/intel/*.
    // -----------------------------------------------------------------------
    // Platform health — the checks whose failure mode is silence.
    if (url.pathname === "/api/admin/health" && request.method === "GET") {
      return handleAdminHealth(request, env);
    }
    // Step-up for sensitive actions (#242). Answers step_up_unavailable until
    // the owner sets STEP_UP_FRESHNESS_MS.
    if (request.method === "POST" && url.pathname === "/api/admin/step-up/challenge") return handleAdminStepUpChallenge(request, env);
    if (request.method === "POST" && url.pathname === "/api/admin/step-up/verify") return handleAdminStepUpVerify(request, env);
    if (request.method === "POST" && url.pathname === "/api/admin/step-up/cancel") return handleAdminStepUpCancel(request, env);
    // Staff roles, owner ceremony and recovery (#239, #240, #243): off by default.
    if (url.pathname.startsWith("/api/admin/roles") || url.pathname.startsWith("/api/admin/owner/")) {
      const res = await handleAdminGovernance(request, env, url, { rateLimit: (r) => rateLimit(r, env, "/api/admin/governance", 30, 60) });
      if (res) return res;
    }
    if (url.pathname === "/api/admin/users" && request.method === "GET") {
      return handleAdminUsersList(request, env, url);
    }
    if (url.pathname.startsWith("/api/admin/users/")) {
      const id = url.pathname.slice("/api/admin/users/".length).replace(/\/$/, "");
      if (request.method === "GET")   return handleAdminUserDetail(request, env, id);
      if (request.method === "PATCH") return handleAdminUserPatch(request, env, id);
    }
    if (url.pathname === "/api/admin/subscriptions" && request.method === "GET") {
      return handleAdminSubsList(request, env, url);
    }
    if (url.pathname.startsWith("/api/admin/subscriptions/")) {
      const rest = url.pathname.slice("/api/admin/subscriptions/".length).replace(/\/$/, "");
      // {userId}/cancel | {userId}/refund | {userId} (PATCH)
      const slash = rest.indexOf("/");
      const userId = slash === -1 ? rest : rest.slice(0, slash);
      const action = slash === -1 ? "" : rest.slice(slash + 1);
      if (action === "cancel" && request.method === "POST") return handleAdminSubCancel(request, env, userId);
      if (action === "refund" && request.method === "POST") return handleAdminSubRefund(request, env, userId);
      if (action === ""       && request.method === "PATCH") return handleAdminSubPatch(request, env, userId);
    }
    if (url.pathname === "/api/admin/alerts/deliveries" && request.method === "GET") {
      return handleAdminAlertDeliveries(request, env, url);
    }
    if (url.pathname.startsWith("/api/admin/alerts/deliveries/") && url.pathname.endsWith("/replay") && request.method === "POST") {
      const id = url.pathname.slice("/api/admin/alerts/deliveries/".length, -"/replay".length);
      return handleAdminAlertReplay(request, env, id);
    }
    if (url.pathname.startsWith("/api/admin/alerts/deliveries/") && url.pathname.endsWith("/reconcile") && request.method === "POST") {
      return handleAdminAlertReconcile(request, env, url.pathname.slice("/api/admin/alerts/deliveries/".length, -"/reconcile".length));
    }
    if (url.pathname === "/api/admin/leads" && request.method === "GET") {
      return handleAdminLeadsList(request, env, url);
    }
    if (url.pathname.startsWith("/api/admin/leads/")) {
      const email = decodeURIComponent(url.pathname.slice("/api/admin/leads/".length).replace(/\/$/, ""));
      if (request.method === "PATCH")  return handleAdminLeadPatch(request, env, email);
      if (request.method === "DELETE") return handleAdminLeadDelete(request, env, email);
    }
    if (url.pathname === "/api/admin/audit" && request.method === "GET") {
      return handleAdminAuditList(request, env, url);
    }
    if (url.pathname === "/api/admin/backfill" || url.pathname.startsWith("/api/admin/backfill/")) {
      return handleAdminBackfill(request, env, url);
    }
    if (url.pathname === "/api/admin/retention/run" && request.method === "POST") {
      // Both manual and scheduled paths use the same retention helper.
      return handleAdminRetentionRun(request, env, runRetentionPrune);
    }
    // Review of challenged research-assistant answers (#806): off by default.
    if (url.pathname.startsWith("/api/admin/answer-reviews")) {
      const res = await handleAdminAnswerReviews(request, env, url);
      if (res) return res;
    }
    // Nodes, models, universe and incident history: read-only, off by default (#244, #241).
    if (url.pathname.startsWith("/api/admin/")) {
      const read = await handleAdminConsoleRead(request, env, url);
      if (read) return read;
    }

    if (request.method === "POST" && (url.pathname === "/" || url.pathname === "/profile" || url.pathname === "/api/profile")) {
      return handleProfile(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/report-issue") {
      return handleReportIssue(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/chatbot/consent") {
      return handleChatbotConsent(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/chatbot/message") {
      return handleChatbotMessage(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/intel/event") {
      return handleIntelEvent(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/intel/summary") {
      return handleIntelSummary(request, env, url);
    }
    if (request.method === "GET" && url.pathname === "/api/intel/export") {
      return handleIntelExport(request, env, url);
    }

    // -----------------------------------------------------------------------
    // Phase 4 — DSAR (Data Subject Access Request) endpoints.
    //
    //   GET  /api/account/export?address=0x…   → JSON dump of every row tied
    //                                            to that address (read-only).
    //   POST /api/account/delete                → erase the signed-in user and
    //                                            every wallet they have proved
    //                                            ownership of via SIWE.
    //
    // Export is intentionally NOT auth-gated: it returns nothing the
    // requester couldn't see by reading the chain + their own localStorage,
    // and it gives privacy regulators a working DSAR path on day one. The
    // signed-link-via-email variant from the spec is queued for Phase 2.
    // -----------------------------------------------------------------------
    if (request.method === "GET" && url.pathname === "/api/account/export") {
      return handleAccountExport(request, env, url);
    }
    if (request.method === "POST" && url.pathname === "/api/account/delete") {
      return handleAccountDelete(request, env);
    }

    // Two built pages live under /api/: the API reference and the migration
    // notes it links to. Every other path here without an owner is a typed 404.
    const apiPage = ["GET", "HEAD"].includes(request.method) &&
      (url.pathname === "/api/" || url.pathname === "/api/migration/");
    if (url.pathname === "/api" || (url.pathname.startsWith("/api/") && !apiPage)) {
      return json({ success: false, error: "not_found" }, 404);
    }

    // Anything not handled above is a static asset request – delegate to the
    // attached Pages-style assets binding so the Jekyll site is served from
    // the same Worker.
    //
    // Internal paths (worker/lib/internal-paths.js, the runtime side of
    // scripts/publish-manifest.json; #555) are a real 404, never the assets
    // binding's single-page fallback (the home page with 200), so /SECRETS.md
    // or /docs/… cannot look served. Ordinary unknown pages keep that fallback.
    if (isInternalPath(url.pathname)) {
      return applySecurityHeaders(new Response(request.method === "HEAD" ? null : "Not found", {
        status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      }));
    }
    if (env.ASSETS) {
      try {
        const r = await env.ASSETS.fetch(request);
        // Layer security headers (HSTS, CSP, X-Frame-Options, Permissions-
        // Policy, COOP, CORP, Referrer-Policy, X-Content-Type-Options) on
        // every static response. Workers config (`wrangler.jsonc`) does NOT
        // pick up `cloudflare.toml` headers, so the Worker is the source of
        // truth here.
        return applySecurityHeaders(withAssetCaching(r, url));
      } catch (e) {
        return new Response(errorBody("assets", e, "Asset error").error, { status: 500 });
      }
    }
    return new Response("Not found", { status: 404, headers: corsHeadersFor(request, env) });
}
