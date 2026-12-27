// Security criteria 20–29 and 48: authorization, tenant separation and
// recipient sharing (S12). One line per check, prefixed with the criterion:
//
//   PASS  [23] ...            the behaviour holds
//   FAIL  [23] ... → detail   a confirmed defect in the code named
//   GAP   [26] ...            not built (or not on this revision); skipped
//
// Main modules are driven directly (D1 shim over the real migrations, real
// worker routes). Modules that are not on main yet are loaded by guarded
// dynamic import from a checkout named by an environment variable:
//
//   SECAUTHZ_PRO_ROOT   another checkout to test instead of this one
//                       (worker/lib/pro/*.js, worker/handlers/reports-v2.js)
//   SECAUTHZ_DIST_ROOT  checkout of claude/eloquent-lamport-b2r2wt
//                       (worker/lib/mcp-grants.js, dev-keys.js, ratings-v2.js,
//                        distribution-batch.js, worker/mcp/server.js)
//
// When a variable is unset the checks for that branch print GAP and are
// skipped. Account export and deletion are exercised only through the
// session-authenticated routes (GET /api/account/export without parameters,
// POST /api/account/delete).
//
// Synthetic identities only (example.com, invented ids). No network.
//   node test/security-authz-sharing.mjs
//   SECAUTHZ_PRO_ROOT=../wtpro SECAUTHZ_DIST_ROOT=../wtdist node test/security-authz-sharing.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { D1, KV } from "./d1.mjs";
import { paidPlan } from "./lib/paid-plan.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { collectAccountExport, SECTIONS } from "../worker/lib/account-export.js";
import { authenticateApiKey, createApiKey } from "../worker/lib/api-keys.js";
import { fixturePayerLedger, reserveFixture } from "./fixtures/hosted-authorization.mjs";
import { compilePlan, planStillValid } from "../worker/lib/agent-plan.js";
import * as PA from "../worker/lib/reliability/publication-authority.js";
import * as RF from "../worker/lib/recovery-fence.js";
import { suiteResult } from "./lib/suite-result.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.join(here, "..", "migrations");
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

let passed = 0, failed = 0;
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x));
function check(n, name, ok, detail) {
  if (ok) { passed++; console.log(`PASS  [${n}] ${name}`); }
  else { failed++; console.log(`FAIL  [${n}] ${name} → ${typeof detail === "string" ? detail : json(detail)}`); }
  return !!ok;
}
const gap = (n, name) => console.log(`GAP   [${n}] ${name}`);
const section = (t) => console.log(`\n── ${t}`);

// Text that must never reach a caller: stack frames, SQL, driver errors.
const SENSITIVE = /\bat .+:\d+:\d+|\bSELECT\b|\bINSERT\b|\bDELETE FROM\b|\bUPDATE\b.+\bSET\b|D1_ERROR|SQLITE|no such table|TypeError|ReferenceError/i;

/* =====================================================================
 * MAIN — account export and deletion (criteria 20, 21, 22, 48)
 * ===================================================================== */
const ORIGIN = "https://defiscoring.com";
const KEY = "secauthz-session-key";
const NOW_MS = 1_765_000_000_000;
const NOW_ISO = new Date(NOW_MS).toISOString();

function harness({ fk = true } = {}) {
  const db = new D1(MIGRATIONS);
  if (!fk) db.db.exec("PRAGMA foreign_keys = OFF");
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN };
  const run = (sql, ...a) => db.db.prepare(sql).run(...a);
  const one = (sql, ...a) => db.db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.db.prepare(sql).all(...a);
  return { db, env, run, one, all };
}

// Rows for one account in every table the export covers (SECTIONS), with
// values unique to the account so a leak is detectable by value.
function seedAccount(h, uid, tag) {
  const w = "0x" + tag.repeat(40);
  const r = h.run;
  r("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)", uid, w, `${tag}-owner@example.com`, NOW_MS, NOW_MS);
  r("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', ?, ?)", `${tag}-owner@example.com`, uid);
  r("INSERT INTO account_identities (provider, subject, user_id) VALUES ('google', ?, ?)", `google-sub-${tag}`, uid);
  r("INSERT INTO wallet_connections (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES (?, ?, ?, 'sig', 'mh', 1, ?, ?)", uid, w, `label-${tag}`, NOW_MS, NOW_MS);
  r("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES (?, 'pro', 'active', ?, ?, ?)", uid, NOW_MS + 1e9, NOW_MS, NOW_MS);
  r("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, ?, 1, ?, ?)", uid, `quota-${tag}`, NOW_MS, NOW_MS + 1e6);
  r("INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES (?, ?, ?, ?, ?)", `ww-${tag}`, uid, "0x" + tag.repeat(39) + "1", `watch-${tag}`, NOW_MS);
  r("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES (?, ?, ?, 'health_factor', ?, '[]', ?, ?)", `ar-${tag}`, uid, w, `{"marker":"rule-${tag}"}`, NOW_MS, NOW_MS);
  r("INSERT INTO alert_channels (id, user_id, kind, destination, label, created_at) VALUES (?, ?, 'email', ?, ?, ?)", `ac-${tag}`, uid, `alerts-${tag}@example.com`, `chan-${tag}`, NOW_MS);
  r("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES (?, ?, ?, ?, ?, 'sent', ?)", `ad-${tag}`, `ar-${tag}`, `ac-${tag}`, uid, NOW_MS, `{"marker":"delivery-${tag}"}`);
  r("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)", `ak-${tag}`, uid, `key-${tag}`, `dsk_${tag}${tag}`, `hash-${tag}`, NOW_MS);
  r("INSERT INTO api_key_usage (key_id, day, requests) VALUES (?, '2026-12-15', 3)", `ak-${tag}`);
  r("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, ?, 'USD', ?, ?)", `pf-${tag}`, uid, `book-${tag}`, NOW_MS, NOW_MS);
  r("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES (?, ?, 'address', ?, ?, ?)", `ps-${tag}`, `pf-${tag}`, w, `src-${tag}`, NOW_MS);
  r("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, file_sha256, preview_json, created_at) VALUES (?, ?, ?, 'confirmed', 'fsha', '{}', ?)", `pr-${tag}`, `pf-${tag}`, `ps-${tag}`, NOW_MS);
  r("INSERT INTO portfolio_positions (portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, provenance_json, created_at) VALUES (?, ?, ?, 'ethereum', ?, 'USDC', '1', '{}', ?)", `pf-${tag}`, `ps-${tag}`, `pr-${tag}`, `asset:${tag}-usdc`, NOW_MS);
  r("INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES (?, ?, 'staff-x', ?, ?, ?)", `an-${tag}`, uid, `note-${tag}`, NOW_MS, NOW_MS);
  // Tables added since (migrations 0056, 0059, 0060, 0064).
  const pf = `pf-${tag}`, acct = `eip155:1:${w}`;
  r("INSERT INTO portfolio_membership_events (portfolio_id, seq, op, account_id, source, purpose, role, flags_json, effective_at, known_at, recorded_at) VALUES (?, 1, 'join', ?, 'linked', ?, 'owner', '{}', ?, ?, ?)", pf, acct, `purpose-${tag}`, NOW_MS, NOW_MS, NOW_MS);
  r("INSERT INTO portfolio_membership_removals (id, user_id, portfolio_id, account_id, seq, effective_at, known_at, recorded_at) VALUES (?, ?, ?, ?, 2, ?, ?, ?)", `rmv_${tag}`, uid, pf, acct, NOW_MS, NOW_MS, NOW_MS);
  r("INSERT INTO wallet_proof_challenges (challenge_id, user_id, portfolio_id, account_id, network, purpose, kind, generation, issued_at, expires_at, policy, statement_hash) VALUES (?, ?, ?, ?, 'eip155:1', 'monitor', 'eoa', 0, ?, ?, 'p1', 'sh')", `pc_${tag}`, uid, pf, acct, NOW_MS, NOW_MS + 1e6);
  r("INSERT INTO wallet_proofs (proof_id, challenge_id, user_id, portfolio_id, account_id, network, purpose, kind, generation, verified_at, expires_at, policy) VALUES (?, ?, ?, ?, ?, 'eip155:1', 'monitor', 'eoa', 0, ?, ?, 'p1')", `prf_${tag}`, `pc_${tag}`, uid, pf, acct, NOW_MS, NOW_MS + 1e6);
  r("INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", `awl_${tag}`, uid, `list-${tag}`, NOW_MS, NOW_MS);
  r("INSERT INTO asset_watchlist_items (list_id, asset_id, note, added_at) VALUES (?, 'ast_fixture', ?, ?)", `awl_${tag}`, `item-note-${tag}`, NOW_MS);
  r("INSERT INTO asset_watchlist_visits (user_id, last_visit_at) VALUES (?, ?)", uid, NOW_MS);
  r("INSERT INTO subject_alert_rules (id, user_id, target_type, target_id, metric, comparator, trigger_level, clear_level, status, version, created_at, updated_at) VALUES (?, ?, 'asset', ?, 'price', 'above', 2, 1, 'active', 1, ?, ?)", `sar_${tag}`, uid, `ast_target-${tag}`, NOW_MS, NOW_MS);
  r("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES (?, ?, 1, ?)", uid, `{"marker":"prefs-${tag}"}`, NOW_MS);
  r("INSERT INTO saved_views (id, user_id, kind, name, params_json, params_schema_version, pin_mode, created_at, updated_at) VALUES (?, ?, 'index', ?, ?, 1, 'live', ?, ?)", `vw_${tag}`, uid, `view-${tag}`, `{"marker":"params-${tag}"}`, NOW_MS, NOW_MS);
  // Stored look-through and scenario runs (#230, #231, migration 0066).
  r("INSERT INTO portfolio_lookthrough_runs (id, portfolio_id, lookthrough_id, contract_version, as_of, currency, max_depth, positions_sha256, input_positions_json, graph_json, edges_json, guards_json, duplicates_json, totals_json, created_at) VALUES (?, ?, ?, '1.0.0', '2026-06-01T00:00:00.000Z', 'USD', 4, 'sha', '[]', '{}', '[]', '[]', '[]', ?, ?)", `lkr-${tag}`, pf, `lkt-${tag}`, `{"marker":"totals-${tag}"}`, NOW_MS);
  r("INSERT INTO portfolio_exposures (run_id, leg_index, position_id, source_id, path, underlying_id, direct, value, status, bridges_json, lineage_json) VALUES (?, 0, ?, ?, 'ast_fixture', 'ast_fixture', 1, '1', 'ok', '[]', '[]')", `lkr-${tag}`, `leg-${tag}`, `ps-${tag}`);
  r("INSERT INTO scenario_runs (id, user_id, portfolio_id, lookthrough_run_id, contract_version, run_json, created_at) VALUES (?, ?, ?, ?, '1.0.0', ?, ?)", `scn-${tag}`, uid, pf, `lkr-${tag}`, `{"marker":"scenario-${tag}"}`, NOW_MS);
  // Snapshot jobs and sealed views (#847, migration 0069).
  r("INSERT INTO portfolio_view_jobs (job_id, user_id, portfolio_id, membership_version, cutoff, policy_revision, policy_json, snapshot_json, required_json, created_at) VALUES (?, ?, ?, 1, ?, 'p', '{}', ?, '[]', ?)", `job_${tag}`, uid, pf, NOW_MS, `{"marker":"viewjob-${tag}"}`, NOW_MS);
  r("INSERT INTO portfolio_views (job_id, seq, view_hash, status, supersedes, view_json, sealed_at) VALUES (?, 1, ?, 'partial', NULL, ?, ?)", `job_${tag}`, `vh-${tag}`, `{"marker":"sealed-${tag}"}`, NOW_MS);
  r("INSERT INTO report_records (id, owner_user_id, record_schema, type, subject_type, subject_id, inputs_json, snapshot_schema, snapshot_json, content_hash, created_at, expires_at) VALUES (?, ?, 'report-record/1', 'asset', 'asset', 'a', '{}', 's', ?, 'sha256:x', ?, '2099-01-01T00:00:00.000Z')", `rpt_${tag.padEnd(26, "0")}`, uid, `{"marker":"stored-${tag}"}`, NOW_ISO);
  r("INSERT INTO report_record_events (report_id, seq, owner_user_id, action, detail_json, at, prev_hash, entry_hash) VALUES (?, 1, ?, 'created', '{}', ?, 'p', 'e')", `rpt_${tag.padEnd(26, "0")}`, uid, NOW_ISO);
  r("INSERT INTO shared_observation_jobs (job_id, source, network, address, filter, lane, active, interval_ms, next_due_at, created_at) VALUES (?, 'fixture', 'eip155:1', ?, 'all', 'background', 1, 1000, ?, ?)", `obs_${tag}`, w, NOW_MS, NOW_MS);
  r("INSERT INTO shared_observations (obs_id, job_id, kind, observed_at, value_json, content_hash, dedupe_key, recorded_at) VALUES (?, ?, 'chain_read', ?, '{}', 'h', 'k', ?)", `sob_${tag}`, `obs_${tag}`, NOW_MS, NOW_MS);
  r("INSERT INTO shared_observation_subscriptions (job_id, portfolio_id, user_id, account_id, membership_version, alerting, created_at) VALUES (?, ?, ?, ?, 1, 0, ?)", `obs_${tag}`, pf, uid, acct, NOW_MS);
  r("INSERT INTO shared_observation_projections (obs_id, portfolio_id, user_id, membership_version, outcome, alerts_json, projected_at) VALUES (?, ?, ?, 1, 'projected', ?, ?)", `sob_${tag}`, pf, uid, `["proj-${tag}"]`, NOW_MS);
  r("INSERT INTO pro_books (book_id, org_id, owner_user_id, kind, client_alias, purpose, created_at) VALUES (?, ?, ?, 'client', ?, 'client_review', ?)", `bk_${tag}`, uid, uid, `alias-${tag}`, NOW_ISO);
  r("INSERT INTO pro_mandates (mandate_id, book_id, user_id, role, purpose, expires_at, created_at) VALUES (?, ?, ?, 'owner', 'client_review', '2099-01-01T00:00:00.000Z', ?)", `md_${tag}`, `bk_${tag}`, uid, NOW_ISO);
  r("INSERT INTO pro_consent_receipts (receipt_id, user_id, book_id, scope, text_digest, granted_at) VALUES (?, ?, ?, 'archive', 'd', ?)", `cr_${tag}`, uid, `bk_${tag}`, NOW_ISO);
  r("INSERT INTO pro_reviews (review_id, book_id, revision_digest, manifest_digest, state, author_user_id, updated_at) VALUES (?, ?, 'd', 'd', 'approved', ?, ?)", `rv_${tag}`, `bk_${tag}`, uid, NOW_ISO);
  r("INSERT INTO pro_issue_jobs (job_id, org_id, idempotency_key, payload_digest, book_id, review_id, revision_digest, formats, state, created_at, updated_at) VALUES (?, ?, 'k', 'd', ?, ?, 'd', '[\"csv\"]', 'finalized', ?, ?)", `job_${tag}`, uid, `bk_${tag}`, `rv_${tag}`, NOW_ISO, NOW_ISO);
  r("INSERT INTO pro_issued (artifact_id, job_id, book_id, revision_digest, format, sha256, manifest_json, signature, key_id, status, issued_at) VALUES (?, ?, ?, 'd', 'csv', 'd', '{}', 's', 'k', 'withdrawn', ?)", `art_${tag}`, `job_${tag}`, `bk_${tag}`, NOW_ISO);
  r("INSERT INTO pro_corrections (correction_id, artifact_id, kind, reason, at) VALUES (?, ?, 'withdrawal', ?, ?)", `co_${tag}`, `art_${tag}`, `reason-${tag}`, NOW_ISO);
  r("INSERT INTO pro_access_grants (grant_id, artifact_id, book_id, recipient_ref, expires_at, created_at) VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z', ?)", `gr_${tag}`, `art_${tag}`, `bk_${tag}`, `rcp_${tag}`, NOW_ISO);
  r("INSERT INTO pro_schedules (schedule_id, book_id, owner_user_id, cadence, tz, template_id, state, created_at, updated_at) VALUES (?, ?, ?, 'weekly', 'UTC', 't', 'active', ?, ?)", `sc_${tag}`, `bk_${tag}`, uid, NOW_ISO, NOW_ISO);
  r("INSERT INTO pro_policy_revisions (book_id, policy_id, version, based_on, policy_json, policy_digest, proposed_by, proposed_at) VALUES (?, ?, 1, 0, ?, 'd', ?, ?)", `bk_${tag}`, `pol_${tag}`, `{"id":"pol_${tag}","owner":"${uid}"}`, uid, NOW_ISO);
  r("INSERT INTO pro_policy_exceptions (exception_id, book_id, policy_id, policy_version, group_key, state, requested_by, assigned_to, expires_at, positions_digest, evidence_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 'proposed', ?, ?, '2099-01-01T00:00:00.000Z', 'd', '[]', ?, ?)", `exc_${tag}`, `bk_${tag}`, `pol_${tag}`, `issuer-${tag}`, uid, uid, NOW_ISO, NOW_ISO);
  r("INSERT INTO pro_policy_exception_events (exception_id, row_version, action, actor_user_id, role, reason, at) VALUES (?, 1, 'proposed', ?, 'owner', ?, ?)", `exc_${tag}`, uid, `excuse-${tag}`, NOW_ISO);
  return { wallet: w, markers: [`pol_${tag}`, `exc_${tag}`, `issuer-${tag}`, `excuse-${tag}`, `viewjob-${tag}`, `sealed-${tag}`, `bk_${tag}`, `alias-${tag}`, `cr_${tag}`, `rv_${tag}`, `art_${tag}`, `reason-${tag}`, `rcp_${tag}`, `sc_${tag}`, `lkr-${tag}`, `lkt-${tag}`, `totals-${tag}`, `leg-${tag}`, `scenario-${tag}`, `purpose-${tag}`, `rmv_${tag}`, `prf_${tag}`, `awl_${tag}`, `list-${tag}`, `item-note-${tag}`, `sar_${tag}`, `ast_target-${tag}`, `prefs-${tag}`, `stored-${tag}`, `vw_${tag}`, `view-${tag}`, `params-${tag}`, `sob_${tag}`, `proj-${tag}`, uid, `${tag}-owner@example.com`, `google-sub-${tag}`, w, `label-${tag}`, `quota-${tag}`, `ww-${tag}`, `watch-${tag}`, `ar-${tag}`, `rule-${tag}`,
    `ac-${tag}`, `alerts-${tag}@example.com`, `ad-${tag}`, `delivery-${tag}`, `ak-${tag}`, `key-${tag}`, `pf-${tag}`, `book-${tag}`, `ps-${tag}`, `pr-${tag}`, `asset:${tag}-usdc`] };
}

async function sessionCookie(h, uid) {
  const s = await createSession(h.env, { userId: uid, walletAddress: null, request: new Request(ORIGIN + "/") });
  return "ds_session=" + signSessionToken(s.id, KEY);
}
async function call(h, method, p, { cookie, body, origin = ORIGIN } = {}) {
  const headers = { "cf-connecting-ip": "192.0.2.10" };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(ORIGIN + p, { method, headers, body: body ? JSON.stringify(body) : undefined }), h.env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json: j, headers: Object.fromEntries(res.headers) };
}
function userTables(h) {
  return h.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name)
    .filter((t) => h.all(`PRAGMA table_info("${t}")`).some((c) => c.name === "user_id"));
}
function rowsOf(h, uid) {
  const left = {};
  for (const t of userTables(h)) { const n = h.one(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = ?`, uid).n; if (n) left[t] = n; }
  for (const [t, col, par] of [["api_key_usage", "key_id", "SELECT id FROM api_keys"], ["portfolio_sources", "portfolio_id", "SELECT id FROM portfolios"],
    ["portfolio_positions", "portfolio_id", "SELECT id FROM portfolios"], ["portfolio_import_runs", "portfolio_id", "SELECT id FROM portfolios"],
    ["portfolio_lookthrough_runs", "portfolio_id", "SELECT id FROM portfolios"], ["portfolio_exposures", "run_id", "SELECT id FROM portfolio_lookthrough_runs"], ["portfolio_views", "job_id", "SELECT job_id FROM portfolio_view_jobs"]]) {
    // children of this account's parents, plus orphans left by a parent delete
    const n = h.one(`SELECT COUNT(*) AS n FROM "${t}" WHERE ${col} LIKE ? OR ${col} NOT IN (${par})`, `%-${uid === "usr-secauthz-a" ? "a" : "b"}`).n;
    if (n) left[t] = n;
  }
  return left;
}

section("main · [20] export holds only the signed-in account's records");
{
  const h = harness();
  const A = seedAccount(h, "usr-secauthz-a", "a");
  const B = seedAccount(h, "usr-secauthz-b", "b");
  const tables = [...new Set(Object.values(SECTIONS).flatMap((s) => s.tables))];
  const unseeded = tables.filter((t) => {
    const cols = h.all(`PRAGMA table_info("${t}")`).map((c) => c.name);
    if (cols.includes("user_id")) return !h.one(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = 'usr-secauthz-b'`).n;
    return !h.one(`SELECT COUNT(*) AS n FROM "${t}"`).n;
  });
  check(20, `both accounts have rows in every exported table (${tables.length} tables)`, !unseeded.length, unseeded);

  const exA = await collectAccountExport(h.db, "usr-secauthz-a");
  const textA = json(exA);
  const bInA = B.markers.filter((m) => textA.includes(m));
  check(20, "collectAccountExport(A): complete, and no value of account B in any section", exA.complete === true && !bInA.length, { complete: exA.complete, leaked: bInA });
  const emptyA = Object.keys(SECTIONS).filter((k) => k !== "subscription" && !(Array.isArray(exA[k]) && exA[k].length));
  check(20, "collectAccountExport(A): every section carries A's own rows (the comparison is not vacuous)", !emptyA.length && exA.subscription, emptyA);
  const exB = await collectAccountExport(h.db, "usr-secauthz-b");
  const aInB = A.markers.filter((m) => json(exB).includes(m));
  check(20, "collectAccountExport(B): no value of account A", !aInB.length, aInB);

  const cA = await sessionCookie(h, "usr-secauthz-a");
  const r = await call(h, "GET", "/api/account/export", { cookie: cA });
  const leak = B.markers.filter((m) => r.text.includes(m));
  check(20, "GET /api/account/export with A's session: 200, profile A, A's identities and wallet, nothing of B",
    r.status === 200 && r.json?.profile?.id === "usr-secauthz-a" && (r.json.sign_in_identities || []).length === 2 &&
    (r.json.linked_wallets || []).every((w) => w.wallet_address === A.wallet) && !leak.length, { status: r.status, leak });
  check(20, "export response is a no-store attachment", /no-store/.test(r.headers["cache-control"] || "") && /attachment/.test(r.headers["content-disposition"] || ""), r.headers);
  if (!("watched_wallets" in (r.json || {}))) gap(20, "route returns profile, identities and wallets only; worker/lib/account-export.js sections are not wired into handleAccountExport (worker/index.js:2406; #255, requested from S03 on #200)");
}

section("main · [22] export and deletion cannot be aimed at another account");
{
  const h = harness();
  seedAccount(h, "usr-secauthz-a", "a");
  const B = seedAccount(h, "usr-secauthz-b", "b");
  const cA = await sessionCookie(h, "usr-secauthz-a");
  const cB = await sessionCookie(h, "usr-secauthz-b");
  const beforeA = rowsOf(h, "usr-secauthz-a");

  const ex = await call(h, "GET", "/api/account/export?user_id=usr-secauthz-a&id=usr-secauthz-a&user=usr-secauthz-a", { cookie: cB });
  check(22, "B's session with ?user_id=/id=/user= naming A: export is B's own (parameters ignored)",
    ex.status === 200 && ex.json?.profile?.id === "usr-secauthz-b" && !ex.text.includes("a-owner@example.com"), { status: ex.status, profile: ex.json?.profile?.id });
  const noSess = await call(h, "GET", "/api/account/export");
  check(22, "export without a session: 401, no account data", noSess.status === 401 && !/owner@example\.com|usr-secauthz/.test(noSess.text), { status: noSess.status });
  const forged = await call(h, "GET", "/api/account/export", { cookie: "ds_session=" + signSessionToken("not-a-session", "wrong-key") });
  check(22, "export with a forged session cookie: 401", forged.status === 401, forged.status);

  const csrf = await call(h, "POST", "/api/account/delete", { cookie: cA, origin: "https://attacker.example.com" });
  check(22, "cross-site POST /api/account/delete with A's cookie: refused, A untouched", csrf.status === 403 && json(rowsOf(h, "usr-secauthz-a")) === json(beforeA), { status: csrf.status });
  const anon = await call(h, "POST", "/api/account/delete", { body: { user_id: "usr-secauthz-a" } });
  check(22, "delete without a session (body names A): 401, A untouched", anon.status === 401 && json(rowsOf(h, "usr-secauthz-a")) === json(beforeA), anon.status);

  const del = await call(h, "POST", "/api/account/delete?user_id=usr-secauthz-a&id=usr-secauthz-a", { cookie: cB, body: { user_id: "usr-secauthz-a", id: "usr-secauthz-a", wallet: "0x" + "a".repeat(40) } });
  const afterA = rowsOf(h, "usr-secauthz-a");
  check(22, "B's session deleting with A named in query and body: only B is erased, every row of A remains",
    del.status === 200 && json(afterA) === json(beforeA) && !Object.keys(rowsOf(h, "usr-secauthz-b")).length, { status: del.status, afterA, beforeA });
  check(22, "the erasure response names only B's wallet", JSON.stringify(del.json?.wallets_erased || []) === JSON.stringify([B.wallet]), del.json?.wallets_erased);
  check(22, "A's session still works after B's deletion", (await call(h, "GET", "/api/account/export", { cookie: cA })).json?.profile?.id === "usr-secauthz-a", null);
  check(22, "B's old session no longer exports anything", (await call(h, "GET", "/api/account/export", { cookie: cB })).status === 401, null);
}

section("main · [21] deletion and dependent records");
for (const fk of [true, false]) {
  const h = harness({ fk });
  seedAccount(h, "usr-secauthz-a", "a");
  seedAccount(h, "usr-secauthz-b", "b");
  const beforeB = rowsOf(h, "usr-secauthz-b");
  const cA = await sessionCookie(h, "usr-secauthz-a");
  const del = await call(h, "POST", "/api/account/delete", { cookie: cA });
  const left = rowsOf(h, "usr-secauthz-a");
  check(21, `[FK ${fk ? "on" : "off"}] delete answers 200 and leaves the other account's rows intact`, del.status === 200 && json(rowsOf(h, "usr-secauthz-b")) === json(beforeB), { status: del.status });
  if (fk) {
    check(21, "[FK on, as D1 enforces] no row of the deleted account remains in any user_id table or child table", !Object.keys(left).length, left);
  } else if (Object.keys(left).length) {
    gap(21, `[FK off] handler-level delete leaves ${Object.keys(left).sort().join(", ")} to ON DELETE CASCADE (worker/index.js:2487 handleAccountDelete; same list as FK_OFF_KNOWN in test/account-matrix.mjs; complete deletion is #875)`);
  } else {
    check(21, "[FK off] handler deletes every dependent row itself", true);
  }
}

section("main · [48] failures in export and deletion are non-sensitive");
{
  const h = harness();
  seedAccount(h, "usr-secauthz-a", "a");
  seedAccount(h, "usr-secauthz-b", "b");
  const cA = await sessionCookie(h, "usr-secauthz-a");
  const faulty = (match) => new Proxy(h.db, {
    get(t, p) {
      if (p !== "prepare") { const v = t[p]; return typeof v === "function" ? v.bind(t) : v; }
      return (sql) => {
        if (!match.test(sql)) return t.prepare(sql);
        const boom = async () => { throw new Error("D1_ERROR: no such table: secret_internal_table: SQLITE_ERROR at SELECT * FROM x"); };
        const f = { bind: () => f, all: boom, first: boom, run: boom };
        return f;
      };
    },
  });
  for (const [label, p, method, match, where] of [
    ["export (identities read fails)", "/api/account/export", "GET", /FROM account_identities/,
      "handleAccountExport's session branch (worker/index.js:2410-2413) has no try/catch, and the top-level handler (worker/index.js:2329) returns \"Internal error: \" + e.message, so the D1 driver message reaches the caller"],
    ["delete (alert_rules delete fails)", "/api/account/delete", "POST", /DELETE FROM alert_rules/, "worker/index.js:2504-2511"],
  ]) {
    const saved = h.env.HEALTH_DB;
    h.env.HEALTH_DB = faulty(match);
    let r;
    try { r = await call(h, method, p, { cookie: cA }); } catch (e) { r = { status: "threw", text: String(e && e.message) }; }
    h.env.HEALTH_DB = saved;
    check(48, `${label}: no driver error, SQL or stack in the response, no other account's ids`, typeof r.status === "number" && !SENSITIVE.test(r.text) && !/usr-secauthz-b|b-owner/.test(r.text),
      `${r.status} ${r.text.slice(0, 140)} — ${where}`);
  }
  const u = await call(h, "GET", "/api/account/export", { cookie: "ds_session=" + signSessionToken("sess-unknown", KEY) });
  check(48, "401 for an unknown session carries a reason code only (no ids, no stack)", u.status === 401 && !SENSITIVE.test(u.text) && !/usr-|sess-unknown/.test(u.text), u.text);
}

/* =====================================================================
 * MAIN — tenant checks in usage-ledger.js and agent-plan.js (23)
 * ===================================================================== */
section("main · [23] tenant checks in the usage ledger and plan compiler");
{
  const L = fixturePayerLedger({ payer_id: "pay_secauthz_1", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-1" });
  // The price acceptance covers exactly the scope reserved (#860), so a refusal
  // below is about the tenant and not about a missing acceptance.
  const accepted = (s) => ({ ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id, payer_id: "pay_secauthz_1",
    max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: 2_000 } });
  const scope = (o = {}) => accepted({ member_id: "m1", book_id: "b1", tariff_revision: "t1", rate_revision: "r1", policy_version: "pol-1", membership_version: 1, current_membership_version: 1,
    permission: true, quote_expires_at: 2_000, period: "2026-12", max_nano: 1_000_000n, plan_hash: "plan-x", ...o });
  check(23, "ledger: a book that is not this payer's is refused (no_book_cap)", reserveFixture(L, { key: "k-foreign-book", scope: scope({ book_id: "b-other-tenant" }), now: 1_000 }).code === "no_book_cap", null);
  check(23, "ledger: a member that is not this payer's is refused (no_member_cap)", reserveFixture(L, { key: "k-foreign-member", scope: scope({ member_id: "m-other-tenant" }), now: 1_000 }).code === "no_member_cap", null);
  check(23, "ledger: a stale membership version is refused", reserveFixture(L, { key: "k-stale", scope: scope({ membership_version: 0 }), now: 1_000 }).code === "stale_membership", null);
  check(23, "ledger: dispatch/settle/refund of a job key this payer never reserved are refused",
    L.dispatch("k-other-payer").code === "no_reservation" && L.settle("k-other-payer", { nano: 1n, accepted_digest: "d" }, 1_000).code === "no_reservation" && L.refund("k-other-payer", "rf", 1n, 1_000).code === "not_settled", null);
  const L2 = fixturePayerLedger({ payer_id: "pay_secauthz_2", period: "2026-12", caps: { payer: 100_000_000n, members: { m1: 60_000_000n }, books: { b1: 100_000_000n } }, policy_version: "pol-1" });
  const mine = reserveFixture(L, { key: "shared-key", scope: scope(), now: 1_000 });
  check(23, "ledger: control: this payer's own member and book can reserve", mine.ok === true, mine);
  check(23, "ledger: one payer's job is invisible to another payer's ledger (same key)", L2.dispatch("shared-key").code === "no_reservation", null);

  const view = { book_id: "book_secauthz_1", view_hash: "sha256:view-1", membership_version: 3, cutoff: 1_780_000_000_000, policy_revision: "pol-1", status: "complete" };
  const foreign = compilePlan({ view, mode: "deterministic", questions: ["liquidation_shock"], consent_version: 2, book_id: "book_other_tenant" });
  check(23, "plan: a request naming another book than the sealed view is refused, with no plan", foreign.ok === false && foreign.code === "book_mismatch" && foreign.plan === undefined, foreign);
  const p = compilePlan({ view, mode: "deterministic", questions: ["liquidation_shock"], consent_version: 2 });
  check(23, "plan: the book comes from the sealed view", p.ok && p.plan.book_id === "book_secauthz_1", p);
  check(23, "plan: control: the plan is valid against its own view, membership and consent", planStillValid(p.plan, { view_hash: view.view_hash, membership_version: 3, consent_version: 2 }).ok === true, null);
  const other = planStillValid(p.plan, { view_hash: "sha256:view-of-other-book", membership_version: 3, consent_version: 2 });
  check(23, "plan: a plan is not valid against another book's view or a changed membership/consent",
    !other.ok && !planStillValid(p.plan, { view_hash: view.view_hash, membership_version: 4, consent_version: 2 }).ok && !planStillValid(p.plan, { view_hash: view.view_hash, membership_version: 3, consent_version: 3 }).ok, other);
}

/* =====================================================================
 * MAIN — cache, restore and replay primitives (27, 28, 29)
 * ===================================================================== */
section("main · [27] [28] [29] publication authority, restore fencing, key replay");
{
  const pkg = { id: "pkg-1", state: PA.AUTHORITY_STATE.CURRENT, etag: '"e1"', observed_at: "2026-12-01T00:00:00Z", evidence_complete: true, private: true };
  check(27, "publication-authority: a current package may revalidate (304) when unchanged", PA.decide(pkg, { if_none_match: '"e1"' }).verdict === PA.VERDICT.REVALIDATE, null);
  const w = PA.decide({ ...pkg, state: PA.AUTHORITY_STATE.WITHDRAWN }, { if_none_match: '"e1"' });
  check(27, "publication-authority: after withdrawal the cached ETag is denied, never a 304 endorsement", w.verdict === PA.VERDICT.DENIED && w.http_endorse === false, w);
  check(27, "publication-authority: unknown authority or a control-read outage denies", PA.decide({ ...pkg, state: PA.AUTHORITY_STATE.UNKNOWN }).verdict === PA.VERDICT.DENIED && PA.decide(pkg, { control_read_ok: false }).verdict === PA.VERDICT.DENIED, null);
  check(27, "publication-authority: a private package is never put in a shared cache", PA.cacheable(pkg, true).ok === false && PA.cacheable(pkg, false).ok === true, null);
  gap(27, "main has no recipient link or recipient cache to revoke; publication-authority.js is a verdict function only (wiring in open PR #924 for #754; recipient links are #781 on claude/inspiring-carson-zplqv9)");

  const fence = RF.createControlRecord({ generation: 5, leases: { w: { generation: 5, at: "t" } } });
  check(28, "recovery-fence: a pre-restore writer (older generation) is refused", (await fence.begin({ lease: { writer: "w", generation: 4 }, ref: "r", kind: "write" })).error === "stale_generation", null);
  check(28, "recovery-fence: publication stays closed without new generation, reconciliation and approval", (await RF.reopen(fence, { generation: 5 })).ok === false && !(await RF.publicationOpen(null)), null);
  gap(28, "main has no revocation record for links/consent and nothing re-applies revocations after a D1 restore; recovery-fence.js fences writers and evidence only (#751, recorded blocked by S14)");

  const h = harness();
  h.run("INSERT INTO users (id, created_at, last_login_at) VALUES ('usr-secauthz-k', ?, ?)", NOW_MS, NOW_MS);
  const k = await createApiKey(h.env, "usr-secauthz-k", "replay", NOW_MS);
  const req = () => new Request(ORIGIN + "/api/v1/x", { headers: { authorization: "Bearer " + k.raw } });
  const ok = await authenticateApiKey(req(), h.env);
  h.run("UPDATE api_keys SET revoked_at = ? WHERE id = ?", NOW_MS + 1, k.id);
  const replay = await authenticateApiKey(req(), h.env);
  check(29, "api-keys: replaying a bearer key after revocation is refused (401 api_key_revoked)", ok.user_id === "usr-secauthz-k" && replay.status === 401 && replay.error === "api_key_revoked", replay);
}

/* =====================================================================
 * BRANCH MODULES — guarded loading
 * ===================================================================== */
async function loadRoot(envVar, branch, files, fallback) {
  const root = process.env[envVar] || fallback;
  if (!root) return { missing: `${envVar} unset` };
  const abs = path.resolve(root);
  const mods = {};
  for (const [name, rel] of Object.entries(files)) {
    const f = path.join(abs, rel);
    if (!fs.existsSync(f)) return { missing: `${rel} not found under ${envVar}` };
    try { mods[name] = await import(pathToFileURL(f).href); } catch (e) { return { missing: `${rel} failed to load (${String(e && e.message).slice(0, 80)})` }; }
  }
  return { root: abs, mods };
}

/* ---------------------------------------------------------------------
 * Pro reports: books, consent, recipient links. On main, so this always runs.
 * --------------------------------------------------------------------- */
const PRO_BRANCH = "main";
const pro = await loadRoot("SECAUTHZ_PRO_ROOT", PRO_BRANCH, {
  books: "worker/lib/pro/books.js", dist: "worker/lib/pro/distribution.js", issuance: "worker/lib/pro/issuance.js", handler: "worker/handlers/reports-v2.js",
}, path.join(here, ".."));
section(`pro reports · ${PRO_BRANCH}`);
if (pro.missing) {
  for (const n of [23, 24, 25, 26, 27, 28, 29, 48]) console.log(`GAP   [${n}] worker/lib/pro/{books,distribution}.js not on main (branch ${PRO_BRANCH}); ${pro.missing}`);
} else {
  const { books: Bk, dist: D, issuance: I, handler: HV } = pro.mods;
  const fresh = () => new D1(path.join(pro.root, "migrations"));
  const NOW = "2026-12-10T12:00:00Z";
  const LATER = "2026-12-11T12:00:00Z";
  const EXP = "2026-12-20T00:00:00Z";
  const db = fresh();
  // Tenant 1 (org-sec-1) and tenant 2 (org-sec-2), each with a client book.
  paidPlan(db, "own-t1");
  await Bk.createBook(db, { book_id: "bk_sec_t1", org_id: "org-sec-1", owner_user_id: "own-t1", kind: "client", client_alias: "Alias T1", purpose: "client_review", now: NOW });
  paidPlan(db, "own-t2");
  await Bk.createBook(db, { book_id: "bk_sec_t2", org_id: "org-sec-2", owner_user_id: "own-t2", kind: "client", client_alias: "Alias T2 secret", purpose: "client_review", now: NOW });
  await Bk.grantMandate(db, { mandate_id: "md_rev_t1", book_id: "bk_sec_t1", user_id: "rev-t1", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
  await Bk.grantMandate(db, { mandate_id: "md_rev_t2", book_id: "bk_sec_t2", user_id: "rev-t2", role: "reviewer", purpose: "client_review", expires_at: "2027-01-01T00:00:00Z", now: NOW });
  const { review_id: rv2 } = await Bk.openReview(db, { book_id: "bk_sec_t2", revision_digest: "sha256:rev-t2", manifest_digest: "sha256:rev-t2", author: "own-t2", now: NOW });
  await Bk.transition(db, { review_id: rv2, to: "submitted", actor: "own-t2", now: NOW });
  const { review_id: rv1 } = await Bk.openReview(db, { book_id: "bk_sec_t1", revision_digest: "sha256:rev-t1", manifest_digest: "sha256:rev-t1", author: "own-t1", now: NOW });
  await Bk.transition(db, { review_id: rv1, to: "submitted", actor: "own-t1", now: NOW });
  await Bk.transition(db, { review_id: rv1, to: "approved", actor: "rev-t1", now: NOW });

  // [23] tenant checks on reads and writes
  const foreignRead = await Bk.authorizeBook(db, { user_id: "own-t1", book_id: "bk_sec_t2", action: "read", now: NOW });
  check(23, "pro books: tenant 1 owner reading tenant 2's book is refused", foreignRead.ok === false && foreignRead.status === 404, foreignRead);
  const foreignWrite = await Bk.transition(db, { review_id: rv2, to: "approved", actor: "rev-t1", now: NOW });
  check(23, "pro books: tenant 1 reviewer approving tenant 2's review is refused and nothing changes",
    !foreignWrite.ok && (await db.prepare("SELECT state FROM pro_reviews WHERE review_id = ?").bind(rv2).first()).state === "submitted", foreignWrite);
  const inbox1 = await Bk.inbox(db, { user_id: "rev-t1", now: NOW });
  check(23, "pro books: a reviewer's inbox never lists another tenant's reviews", !inbox1.some((r) => r.book_id === "bk_sec_t2"), inbox1);
  await Bk.recordConsent(db, { receipt_id: "rc_sec_t2", user_id: "own-t2", book_id: "bk_sec_t2", scope: "archive", now: NOW });
  check(23, "pro consent: tenant 2's consent is not active for tenant 1's user", !(await Bk.activeConsent(db, { user_id: "own-t1", scope: "archive", book_id: "bk_sec_t2" })), null);

  // Handler routes (flags on; session injected the way test/pro-review.mjs does).
  const env = { HEALTH_DB: db, PRO_REPORT_FLAGS: JSON.stringify({ client_books: true, report_issuance: true, report_sharing: true }), PRO_ISSUANCE_ACCOUNTS: JSON.stringify(["own-t1", "own-t2"]) };
  const hv = async (user, method, p, body, headers = {}) => {
    const res = await HV.handleReportsV2(new Request("https://x.test/api/v2/reports" + p, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined }),
      env, { session: async () => ({ user: { id: user } }), now: () => NOW, r2: pro.r2 });
    return { status: res.status, text: await res.text(), headers: Object.fromEntries(res.headers) };
  };
  await I.createIssueJob(db, { org_id: "own-t2", idempotency_key: "idem-sec-t2-0001", book_id: "bk_sec_t2", review_id: rv2, revision_digest: "sha256:rev-t2", formats: ["json"], archive: false, now: NOW });
  const job2 = (await db.prepare("SELECT job_id FROM pro_issue_jobs WHERE org_id = 'own-t2'").first()).job_id;
  const issueForeign = await hv("own-t1", "POST", "", { idempotency_key: "idem-sec-x-0001", book_id: "bk_sec_t2", review_id: rv2, formats: ["json"] });
  check(23, "pro handler: POST /api/v2/reports for another tenant's book is refused, no job created",
    issueForeign.status === 404 && !(await db.prepare("SELECT 1 FROM pro_issue_jobs WHERE idempotency_key = 'idem-sec-x-0001'").first()), issueForeign);

  // [24] no existence oracle; identifiers
  const missingRead = await Bk.authorizeBook(db, { user_id: "own-t1", book_id: "bk_sec_does_not_exist", action: "read", now: NOW });
  check(24, "pro books: another tenant's book and a nonexistent book give the identical refusal", json(foreignRead) === json(missingRead), { foreignRead, missingRead });
  const tMissing = await Bk.transition(db, { review_id: "rv_nonexistent_000000000000", to: "approved", actor: "rev-t1", now: NOW });
  check(24, "pro books: approving another tenant's review and a nonexistent review give the identical refusal", json(foreignWrite) === json(tMissing), { foreignWrite, tMissing });
  for (const [label, a, b] of [
    ["GET /capabilities?book=", ["GET", "/capabilities?book=bk_sec_t2"], ["GET", "/capabilities?book=bk_sec_nope"]],
    ["GET /{job_id}", ["GET", "/" + job2], ["GET", "/job_000000000000000000000000"]],
    ["POST /{review_id}/approve", ["POST", `/${rv2}/approve`, {}], ["POST", "/rv_000000000000000000000000/approve", {}]],
    ["POST / (issue)", ["POST", "", { idempotency_key: "idem-sec-y-0001", book_id: "bk_sec_t2", review_id: rv2, formats: ["json"] }], ["POST", "", { idempotency_key: "idem-sec-z-0001", book_id: "bk_sec_nope", review_id: "rv_x", formats: ["json"] }]],
  ]) {
    const ra = await hv("rev-t1", ...a), rb = await hv("rev-t1", ...b);
    check(24, `pro handler ${label}: other tenant's id and nonexistent id answer identically`, ra.status === rb.status && ra.text === rb.text, { foreign: [ra.status, ra.text], missing: [rb.status, rb.text] });
    check(48, `pro handler ${label}: refusal names no other-tenant identifier, SQL or stack`, !/bk_sec_t2|org-sec-2|own-t2|Alias T2|sha256:rev-t2/.test(ra.text) && !SENSITIVE.test(ra.text), ra.text);
  }
  gap(24, `pro book ids are caller-supplied (worker/lib/pro/books.js:56 createBook) and recipient tokens come from an injected random() (distribution.js:28); no generator on the branch guarantees unguessable ids (branch ${PRO_BRANCH})`);

  // An issued artifact through the real issuance path (archive on, in-memory R2).
  const bucket = new Map();
  const r2 = { async put(k, bytes, meta) { bucket.set(k, { bytes, sha256: meta.sha256 }); }, async head(k) { const o = bucket.get(k); return o ? { sha256: o.sha256 } : null; }, async get(k) { const o = bucket.get(k); return o ? { bytes: o.bytes } : null; } };
  pro.r2 = r2;
  const signer = I.ed25519Signer("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "sec-test-key"); // RFC 8032 test vector 1
  await Bk.recordConsent(db, { receipt_id: "rc_sec_t1_archive", user_id: "own-t1", book_id: "bk_sec_t1", scope: "archive", now: NOW });
  const j1 = await I.createIssueJob(db, { org_id: "own-t1", idempotency_key: "idem-sec-t1-0001", book_id: "bk_sec_t1", review_id: rv1, revision_digest: "sha256:rev-t1", formats: ["json", "csv"], archive: true, now: NOW });
  const p1 = await I.processIssueJob(db, j1.job.id, { now: NOW, recheck: async () => ({ ok: true }), render: async (job, f) => new TextEncoder().encode(`{"fixture":"${f}-t1"}`), r2, signer });
  const [artJ, artC] = ["json", "csv"].map((f) => p1.artifacts.find((a) => a.format === f));
  let seq = 0;
  const rnd = () => `tok_sec_${(++seq).toString(36)}_${"q".repeat(24)}`;

  // [25] consent scoped to recipient and purpose
  check(25, "consent: archive consent for book T1 does not authorize another book, another purpose or another user",
    await Bk.activeConsent(db, { user_id: "own-t1", scope: "archive", book_id: "bk_sec_t1" }) &&
    !(await Bk.activeConsent(db, { user_id: "own-t1", scope: "archive", book_id: "bk_sec_other" })) &&
    !(await Bk.activeConsent(db, { user_id: "own-t1", scope: "ai", book_id: "bk_sec_t1" })) &&
    !(await Bk.activeConsent(db, { user_id: "own-t1", scope: "client_share", book_id: "bk_sec_t1" })) &&
    !(await Bk.activeConsent(db, { user_id: "rev-t1", scope: "archive", book_id: "bk_sec_t1" })), null);
  const gr = await HV.grantsFor(env, { id: "own-t1" }, "bk_sec_other");
  check(25, "consent: the handler's archive grant for another book is false", gr.archive_consent === false, gr);
  const noConsent = await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_x", expires_at: EXP, now: NOW, random: rnd });
  check(25, "without the owner's client_share consent no recipient link is issued", noConsent.reason === "share_consent_required", noConsent);
  const share = (n) => Bk.recordConsent(db, { receipt_id: `rc_sec_t1_share_${n}`, user_id: "own-t1", book_id: "bk_sec_t1", scope: "client_share", now: NOW });
  await share(1);
  const gX = await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_x", expires_at: EXP, now: NOW, random: rnd });
  const gY = await D.createGrant(db, { artifact_id: artC.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_y", expires_at: EXP, now: NOW, random: rnd });
  const hX = await D.history(db, { token: gX.token, now: NOW });
  const rXcsv = await D.retrieve(db, r2, { token: gX.token, format: "csv", now: NOW });
  check(25, "recipient X's link opens only artifact A (its own format), not the artifact shared with Y", hX.status === 200 && hX.body.sha256 === artJ.manifest.artifact_sha256 && rXcsv.status === 404, { hX: hX.body?.sha256, csv: rXcsv.status });
  await D.revokeGrant(db, { grant_id: gY.grant_id, now: NOW });
  check(25, "revoking recipient Y does not affect recipient X, and Y is refused", (await D.retrieve(db, r2, { token: gX.token, format: "json", now: NOW })).status === 200 && (await D.retrieve(db, r2, { token: gY.token, format: "csv", now: NOW })).status === 404, null);
  // Withdrawal of the client_share purpose: the branch's consent text says recipients lose access immediately.
  await Bk.revokeConsent(db, { user_id: "own-t1", scope: "client_share", book_id: "bk_sec_t1", now: NOW });
  const afterWithdraw = await D.retrieve(db, r2, { token: gX.token, format: "json", now: NOW });
  check(25, "withdrawing client_share consent ends recipient access (assets/js/pro/scope.js:61: \"Recipients lose access immediately\")",
    afterWithdraw.status === 404,
    `client_share revoked for bk_sec_t1, recipient link still answers ${afterWithdraw.status}`);
  await share(2);
  check(25, "a later consent does not reopen the link that was withdrawn", (await D.retrieve(db, r2, { token: gX.token, format: "json", now: NOW })).status === 404, null);

  // [26] expiry with an injected clock
  const gE = await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_e", expires_at: EXP, now: NOW, random: rnd });
  const at = async (now) => (await D.retrieve(db, r2, { token: gE.token, format: "json", now })).status;
  check(26, "recipient link: 1 s before expiry → 200", (await at("2026-12-19T23:59:59Z")) === 200, null);
  check(26, "recipient link: exactly at expiry → refused (same timestamp format)", (await at(EXP)) === 404, null);
  check(26, "recipient link: after expiry → refused, also for a conditional request", (await at("2026-12-20T00:00:01Z")) === 404 &&
    (await D.retrieve(db, r2, { token: gE.token, format: "json", if_none_match: `"${artJ.manifest.artifact_sha256}"`, now: "2026-12-20T00:00:01Z" })).status === 404, null);
  const msClock = new Date(Date.parse(EXP)).toISOString();   // the handler's default clock format (reports-v2.js:73)
  const atMs = await at(msClock);
  check(26, `recipient link: exactly at expiry with the handler's clock format (${msClock}) → refused`, atMs === 404,
    `served ${atMs}: expiry is a string comparison (worker/lib/pro/distribution.js:48 \`g.expires_at > now\`); "${EXP}" > "${msClock}" lexically, so a second-precision expires_at stays open for up to 999 ms past expiry when now comes from new Date().toISOString() (worker/handlers/reports-v2.js:73)`);
  await Bk.grantMandate(db, { mandate_id: "md_cv_sec", book_id: "bk_sec_t1", user_id: "viewer-t1", role: "client_viewer", purpose: "client_review", expires_at: EXP, now: NOW });
  const mAt = await Bk.authorizeBook(db, { user_id: "viewer-t1", book_id: "bk_sec_t1", action: "read_issued", now: msClock });
  check(26, "client_viewer mandate: exactly at expiry with the handler's clock format → refused", mAt.ok === false,
    `authorized: same lexical comparison in worker/lib/pro/books.js:51 \`m.expires_at > now\``);

  // [27] revocation vs cached access
  const gC = await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_c", expires_at: EXP, now: NOW, random: rnd });
  const first = await D.retrieve(db, r2, { token: gC.token, format: "json", now: NOW });
  check(27, "served copy is no-store/private (no shared or browser cache may keep it)", first.status === 200 && /no-store/.test(first.headers["cache-control"]) && /private/.test(first.headers["cache-control"]), first.headers);
  await D.revokeGrant(db, { grant_id: gC.grant_id, now: LATER });
  const cond = await D.retrieve(db, r2, { token: gC.token, format: "json", if_none_match: first.headers.etag, now: LATER });
  check(27, "after revocation a conditional request with the cached ETag gets 404, not 304, and no ETag", cond.status === 404 && !cond.headers.etag && cond.body === null, cond);
  const viaHandler = await hv("nobody", "GET", `/${artJ.artifact_id}/files/json`, null, { authorization: "Bearer " + gC.token, "if-none-match": first.headers.etag });
  check(27, "after revocation the Worker route answers 404 no-store with an empty body", viaHandler.status === 404 && /no-store/.test(viaHandler.headers["cache-control"] || "") && viaHandler.text === "", viaHandler);
  check(27, "after revocation the history view returns no metadata", (await D.history(db, { token: gC.token, now: LATER })).body === null, null);

  // [28] restore from an older snapshot
  const gR = await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_r", expires_at: EXP, now: NOW, random: rnd });
  await D.revokeGrant(db, { grant_id: gR.grant_id, now: LATER });
  db.db.exec("DROP TRIGGER pro_access_grants_stay_revoked; DROP TRIGGER pro_revocation_log_no_delete;"); // a restore loads older rows; it does not update current ones
  const outOfBand = (await db.prepare("SELECT kind, ref_id, at FROM pro_revocation_log ORDER BY seq").all()).results;
  await db.prepare("UPDATE pro_access_grants SET revoked_at = NULL WHERE grant_id = ?").bind(gR.grant_id).run();    // restored pre-revocation row
  await db.prepare("DELETE FROM pro_revocation_log WHERE ref_id = ?").bind(gR.grant_id).run();                      // the log is in the same D1 and is restored too
  const beforeReconcile = await D.retrieve(db, r2, { token: gR.token, format: "json", now: LATER });
  if (beforeReconcile.status === 200) gap(28, `after a restore and before reconcileAfterRestore() the old link is served again: no restore fence in worker/lib/pro/distribution.js, and pro_revocation_log lives in the restored D1 (no out-of-band copy on branch ${PRO_BRANCH}; #751)`);
  else check(28, "restored link is closed before reconciliation", true);
  const rec = await D.reconcileAfterRestore(db, outOfBand);
  check(28, "reconcileAfterRestore with a revocation log newer than the snapshot closes the link again", rec.applied >= 1 && (await D.retrieve(db, r2, { token: gR.token, format: "json", now: LATER })).status === 404, rec);

  // [29] replay after revocation
  let replayed = "refused";
  try { await D.createGrant(db, { artifact_id: artJ.artifact_id, book_id: "bk_sec_t1", recipient_ref: "rcp_r", expires_at: EXP, now: LATER, random: () => gR.token }); replayed = "accepted"; } catch { /* PK conflict */ }
  check(29, "re-sending the original grant (same token) after revocation does not re-open it", replayed === "refused" && (await D.retrieve(db, r2, { token: gR.token, format: "json", now: LATER })).status === 404, replayed);
  check(29, "replaying the revoked token on retrieval and history is refused every time",
    (await Promise.all([1, 2, 3].map(() => D.retrieve(db, r2, { token: gC.token, format: "json", now: LATER })))).every((r) => r.status === 404), null);

  // [48] denied answers are indistinguishable and carry nothing
  const denials = [
    await D.retrieve(db, r2, { token: gC.token, format: "json", now: LATER }),                      // revoked
    await D.retrieve(db, r2, { token: gE.token, format: "json", now: "2026-12-21T00:00:00Z" }),    // expired
    await D.retrieve(db, r2, { token: "tok_never_issued_" + "z".repeat(20), format: "json", now: NOW }), // unknown
  ];
  check(48, "revoked, expired and unknown recipient links get one indistinguishable answer (no metadata)", denials.every((d) => json(d) === json(denials[0])) && denials[0].body === null, denials.map((d) => d.status));
}

/* ---------------------------------------------------------------------
 * Distribution / MCP (claude/eloquent-lamport-b2r2wt)
 * --------------------------------------------------------------------- */
const DIST_BRANCH = "claude/eloquent-lamport-b2r2wt";
const dist = await loadRoot("SECAUTHZ_DIST_ROOT", DIST_BRANCH, {
  G: "worker/lib/mcp-grants.js", K: "worker/lib/dev-keys.js", V: "worker/lib/ratings-v2.js", BT: "worker/lib/distribution-batch.js",
  server: "worker/mcp/server.js", fx: "test/fixtures/distribution/store.mjs",
});
section(`distribution / MCP · ${DIST_BRANCH}`);
if (dist.missing) {
  for (const n of [23, 24, 25, 26, 27, 28, 29, 48]) console.log(`GAP   [${n}] worker/lib/{mcp-grants,dev-keys,ratings-v2,distribution-batch}.js not on main (branch ${DIST_BRANCH}); ${dist.missing}`);
} else {
  const { G, K, V, BT, server: SV, fx } = dist.mods;
  const H = 3600_000, DAY = 24 * H;
  let clock = fx.T0 + 2 * H;
  let seq = 0;
  const random = (n) => (++seq).toString(16).padStart(n * 2, "0").slice(-n * 2);
  const { S, store } = fx.buildStore();
  const gs = G.emptyGrantStore();
  const tenants = new Map([["ten_fixture_a", { id: "ten_fixture_a", strict: false }], ["ten_fixture_b", { id: "ten_fixture_b", strict: false }]]);
  const srv = SV.createMcpServer({ resource: "https://mcp.invalid/mcp", authorizationServers: ["https://auth.invalid"], allowedOrigins: [], store, grants: gs, tenants,
    quota: fx.quotaCounter({ limit: 10_000 }), now: () => clock, mayRead: () => true });
  const host = { id: "host_generic", name: "Generic client", external: true };
  const rpc = async (token, method, params) => {
    const res = await srv.fetch(new Request("https://mcp.invalid/mcp", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) }));
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: Object.fromEntries(res.headers) };
  };
  const tool = (t, name, args) => rpc(t, "tools/call", { name, arguments: args });
  const grant = (o = {}) => {
    const p = G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_sec_a", host, books: ["book_north"], scopes: ["rating:read", "evidence:read", "stress:run", "report:status"],
      expires_at: clock + 30 * DAY, now: clock, random, ownedBooks: ["book_north"], ...o });
    const c = G.confirmGrant(gs, p.proposal_id, { user: o.user || "usr_sec_a", now: clock, random });
    return { ...c, proposal_id: p.proposal_id };
  };
  const gA = grant();

  // [23] tenant checks
  const xt = await tool(gA.token_for_oauth_layer, "get_rating", { kind: "wallet", subject: S.otherTenantWallet });
  check(23, "mcp: a tenant A grant reading tenant B's subject gets the masked not_available, no payload", xt.body.result?.structuredContent?.error?.code === "not_available" && !/"value"/.test(xt.text), xt.body);
  check(23, "mcp grants: a book the user does not hold cannot be granted", G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_sec_a", host, books: ["book_east"], scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: ["book_north"] }).code === "book_not_permitted", null);
  check(23, "mcp grants: another user cannot revoke or confirm this user's grant/proposal", G.revokeGrant(gs, gA.grant_id, { user: "usr_sec_b", now: clock }).code === "not_found" &&
    G.confirmGrant(gs, G.proposeGrant(gs, { tenant: tenants.get("ten_fixture_a"), user: "usr_sec_a", host, scopes: ["rating:read"], expires_at: clock + DAY, now: clock, random, ownedBooks: [] }).proposal_id, { user: "usr_sec_b", now: clock, random }).code === "not_proposal_owner", null);
  const ctxB = { auth: { tenant: "ten_fixture_b", key_id: "key_b", env: "sandbox", scopes: ["ratings:read", "evidence:read", "stress:run"], books: ["book_east"] }, quota: fx.quotaCounter(), now: clock };
  check(23, "ratings-v2: tenant B's key reading tenant A's evidence gets not_found", V.getEvidence(ctxB, store, { id: fx.EX104 ?? "ev_0000000000000104" }).code === "not_found", null);
  const bs = BT.emptyBatchStore();
  const jb = BT.createBatch(bs, { tenant: "ten_fixture_a", key_id: "key_a", idempotency_key: "idem-sec-a", rows: [{ kind: "asset", subject: S.asset }], now: clock });
  const jbB = BT.createBatch(bs, { tenant: "ten_fixture_b", key_id: "key_b", idempotency_key: "idem-sec-a", rows: [{ kind: "asset", subject: S.protocol }], now: clock });
  check(23, "batch: the same idempotency key in two tenants makes two separate jobs", jb.ok && jbB.ok && jb.job.job_id !== jbB.job.job_id && !jbB.replayed, { jb, jbB });
  check(23, "batch: another tenant cannot run, read or cancel the job (not_found)",
    BT.runBatch(bs, jb.job.job_id, { ctx: ctxB, store }).code === "not_found" && BT.readResults(bs, jb.job.job_id, { auth: ctxB.auth, store, now: clock }).code === "not_found" &&
    BT.cancelBatch(bs, jb.job.job_id, { tenant: "ten_fixture_b" }).code === "not_found" && bs.jobs.get(jb.job.job_id).state === "queued", null);
  // dev keys: writes by key_id
  const ks = K.emptyKeyStore();
  const PEPPER = "fixture-pepper-not-a-secret";
  const members = new Set(["ten_fixture_a:usr_sec_a", "ten_fixture_b:usr_sec_b"]);
  const kreq = { tenant: "ten_fixture_a", env: "sandbox", scopes: ["ratings:read"], books: ["book_north"], tenantBooks: ["book_north"], expires_at: clock + 30 * DAY, label: "sec", created_by: "usr_sec_a" };
  const kA = K.confirmKey(ks, K.draftKey(ks, kreq, { now: clock, random }).draft_id, { now: clock, random, pepper: PEPPER, actor: "usr_sec_a" });
  const isKeyAdmin = (t, u) => members.has(`${t}:${u}`);
  const xRevoke = K.revokeKey(ks, kA.key.key_id, { now: clock, actor: "usr_sec_b", isKeyAdmin });
  const stillA = K.authenticate(ks, kA.raw, { now: clock + 1, pepper: PEPPER, isActiveMember: (t, u) => members.has(`${t}:${u}`) });
  check(23, "dev keys: a member of tenant B cannot revoke tenant A's key by key_id", xRevoke.ok === false && stillA.ok === true,
    `revokeKey(…, { actor: "usr_sec_b" }) on tenant A's key → ${json({ ok: xRevoke.ok, tenant: xRevoke.key?.tenant })}, A's key now ${stillA.code || "ok"}: worker/lib/dev-keys.js:112-118 revokeKey (and rotateKey :96-110, which also cuts the old key's expiry at :107) never compare the actor with the key's tenant or creator; compare mcp-grants.js revokeGrant, which does. No route wraps it yet`);

  // [24] identifiers / oracle
  const ghost = "subj_" + "0".repeat(16);
  const r1 = await tool(gA.token_for_oauth_layer, "get_rating", { kind: "wallet", subject: S.otherTenantWallet });
  const r2 = await tool(gA.token_for_oauth_layer, "get_rating", { kind: "wallet", subject: ghost });
  check(24, "mcp get_rating: other tenant's subject and a nonexistent subject answer identically", json(r1.body.result) === json(r2.body.result), { foreign: r1.body.result, missing: r2.body.result });
  const s1 = await tool(gA.token_for_oauth_layer, "stress_position", { position: S.otherTenantWallet, shock_pct: "-15" });
  const s2 = await tool(gA.token_for_oauth_layer, "stress_position", { position: ghost, shock_pct: "-15" });
  check(24, "mcp stress_position: other tenant's subject and a nonexistent subject answer identically", json(s1.body.result) === json(s2.body.result),
    `other tenant's wallet → ${s1.body.result?.structuredContent?.error?.code}, nonexistent → ${s2.body.result?.structuredContent?.error?.code}: worker/lib/ratings-v2.js:277 postStress returns unsupported_kind for any existing non-position subject before gate() checks the tenant, so a caller learns that another tenant's subject id exists and is not a position (the module header, ratings-v2.js:12, promises no oracle)`);
  const sid = V.opaqueSubjectId("wallet", "fixture-wallet-north-1", fx.SALT);
  check(24, "subject ids are salted opaque hashes (not derivable without the salt)", sid === S.wallet && V.opaqueSubjectId("wallet", "fixture-wallet-north-1", "other-salt") !== sid && /^subj_[0-9a-f]{16}$/.test(sid), sid);
  gap(24, `mcp grant ids and tokens come from an injected random() (mcp-grants.js:85-86); no production generator on branch ${DIST_BRANCH}`);

  // [25] consent scoped to recipient (host) and purpose (scope/book)
  const pubOnly = grant({ books: [], scopes: ["rating:read"] });
  const deniedBook = await tool(pubOnly.token_for_oauth_layer, "get_rating", { kind: "wallet", subject: S.wallet });
  check(25, "mcp: a public-only grant does not authorize a book read (masked not_available)", deniedBook.body.result?.structuredContent?.error?.code === "not_available", deniedBook.body);
  const noScope = await tool(pubOnly.token_for_oauth_layer, "stress_position", { position: S.position, shock_pct: "-15" });
  check(25, "mcp: a grant for purpose rating:read does not authorize stress:run (403 insufficient_scope)", noScope.status === 403 && /insufficient_scope/.test(noScope.headers["www-authenticate"] || ""), noScope.status);
  const otherHost = grant({ host: { id: "host_other", name: "Other", external: true } });
  G.revokeGrant(gs, otherHost.grant_id, { user: "usr_sec_a", now: clock });
  check(25, "mcp: consent is per host: revoking host Y's grant leaves host X working, Y refused",
    (await tool(gA.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset })).status === 200 && (await tool(otherHost.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset })).status === 401, null);

  // [26] expiry
  const gE = grant({ expires_at: clock + H });
  const atE = (t) => G.grantFor(gs, gE.token_for_oauth_layer, { now: t, tenants });
  check(26, "mcp grant: 1 ms before expiry valid; exactly at and after expiry refused (expired)", atE(clock + H - 1).ok && atE(clock + H).code === "expired" && atE(clock + H + 1).code === "expired", null);

  // [27] revocation vs cached access
  const ok200 = await tool(gA.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset });
  check(27, "mcp responses are no-store", /no-store/.test(ok200.headers["cache-control"] || ""), ok200.headers);
  const gRv = grant();
  await tool(gRv.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset });
  G.revokeGrant(gs, gRv.grant_id, { user: "usr_sec_a", now: clock });
  const after = await tool(gRv.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset });
  check(27, "mcp: the first call after revocation is refused (401), no payload", after.status === 401 && !/68\.25|"rating"/.test(after.text), after.status);

  // [28] restore
  gap(28, `mcp grants live in an in-memory store (emptyGrantStore, mcp-grants.js:51); there is no persisted revocation record or restore path to test (branch ${DIST_BRANCH}; #751)`);

  // [29] replay
  check(29, "mcp: re-confirming the original proposal after revocation is refused (no_proposal)", G.confirmGrant(gs, gRv.proposal_id, { user: "usr_sec_a", now: clock, random }).code === "no_proposal", null);
  check(29, "mcp: replaying the revoked token is refused on every request", (await Promise.all([1, 2, 3].map(() => tool(gRv.token_for_oauth_layer, "get_rating", { kind: "asset", subject: S.asset })))).every((r) => r.status === 401), null);
  const kB = K.confirmKey(ks, K.draftKey(ks, { ...kreq, label: "replay" }, { now: clock, random }).draft_id, { now: clock, random, pepper: PEPPER, actor: "usr_sec_a" });
  K.revokeKey(ks, kB.key.key_id, { now: clock, actor: "usr_sec_a", isKeyAdmin });
  check(29, "dev keys: replaying a revoked key is refused", K.authenticate(ks, kB.raw, { now: clock, pepper: PEPPER, isActiveMember: () => true }).code === "revoked", null);

  // [48] refusals
  const refusals = [xt, r2, after, await rpc("mcp_" + "0".repeat(48), "tools/call", { name: "get_rating", arguments: { kind: "asset", subject: S.asset } })];
  check(48, "mcp refusals carry a code only: no other-tenant id, internal id, SQL or stack", refusals.every((r) => !SENSITIVE.test(r.text) && !/ten_fixture_b|book_east|fixture-wallet|usr_sec/.test(r.text)), refusals.map((r) => r.text.slice(0, 120)));
  const resp = V.toResponse(V.getEvidence(ctxB, store, { id: "ev_0000000000000104" }));
  const rtext = await resp.text();
  check(48, "ratings-v2 HTTP refusal: fixed message, no tenant or book name", resp.status === 404 && !/ten_fixture|book_/.test(rtext) && !SENSITIVE.test(rtext), rtext);
}

console.log("");
suiteResult(passed, failed);
