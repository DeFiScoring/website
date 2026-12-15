// Account export with personal-feature data (#255; owner decision 2026-12-15).
//
// worker/lib/account-export.js over the D1 shim with the real migrations:
//   - every seeded row of the account appears in its section, and nothing
//     from another account does;
//   - no secret or internal column is ever exported (checked against the
//     seeded secret values, not only column names);
//   - a section that cannot be read is listed in `unavailable`, `complete` is
//     false, and it is null, never an empty list; other sections are intact;
//   - an account with nothing saved gets empty lists and complete: true;
//   - schema guard: every table with a user_id column is exported or listed in
//     NOT_EXPORTED with a reason, so a new personal table needs a decision.
// Through GET /api/account/export: once S03 wires the module into the handler
// (requested on #200), the route must return exactly the module's sections;
// until then that is printed as a note.
// Synthetic users only; no network.  node test/account-export.mjs
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createSession, signSessionToken } from "../worker/lib/auth.js";
import { collectAccountExport, SECTIONS, NOT_EXPORTED } from "../worker/lib/account-export.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const db = new D1("./migrations");
const run = (sql, ...a) => db.db.prepare(sql).run(...a);
const q = (sql, ...a) => db.db.prepare(sql).all(...a);
const NOW = 1_765_000_000_000;
const SECRETS = ["HASH-SECRET", "VERIFY-TOKEN-SECRET", "CHANNEL-SIGNING-SECRET", "cus_SECRET", "sub_SECRET", "STRIPE-META-SECRET", "ROW-JSON-SECRET", "ERROR-SECRET", "FILE-SHA-SECRET", "SIWE-SIGNATURE-SECRET", "PREVIEW-SECRET"];

function seed(uid, tag) {
  const w = "0x" + (tag === "a" ? "a" : "b").repeat(40);
  run("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)", uid, w, `${tag}@example.test`, NOW, NOW);
  run("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', ?, ?)", `${tag}@example.test`, uid);
  run("INSERT INTO account_identities (provider, subject, user_id) VALUES ('google', ?, ?)", `google-${tag}`, uid);
  run("INSERT INTO wallet_connections (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES (?, ?, 'main', 'SIWE-SIGNATURE-SECRET', 'MSGHASH', 1, ?, ?)", uid, w, NOW, NOW);
  run("INSERT INTO subscriptions (user_id, tier, status, stripe_customer_id, stripe_subscription_id, metadata, current_period_end, created_at, updated_at) VALUES (?, 'pro', 'active', 'cus_SECRET', 'sub_SECRET', 'STRIPE-META-SECRET', ?, ?, ?)", uid, NOW + 1e9, NOW, NOW);
  run("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', 2, ?, ?)", uid, NOW, NOW + 1e6);
  run("INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES (?, ?, ?, 'cold', ?)", `ww-${tag}`, uid, "0x" + "c".repeat(40), NOW);
  run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES (?, ?, ?, 'health_factor', '{\"threshold\":1.2}', '[\"email\"]', ?, ?)", `ar-${tag}`, uid, w, NOW, NOW);
  run("INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, verification_token, secret, created_at) VALUES (?, ?, 'email', ?, 'inbox', 1, 'VERIFY-TOKEN-SECRET', 'CHANNEL-SIGNING-SECRET', ?)", `ac-${tag}`, uid, `alerts-${tag}@example.test`, NOW);
  run("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message, row_json) VALUES (?, ?, ?, ?, ?, 'sent', '{\"hf\":1.1}', 'ERROR-SECRET', 'ROW-JSON-SECRET')", `ad-${tag}`, `ar-${tag}`, `ac-${tag}`, uid, NOW);
  run("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, last_used_at) VALUES (?, ?, 'prod', 'dsk_ab12', ?, ?, ?)", `ak-${tag}`, uid, `HASH-SECRET-${tag}`, NOW, NOW);
  run("INSERT INTO api_key_usage (key_id, day, requests) VALUES (?, '2026-12-15', 7)", `ak-${tag}`);
  run("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, 'book', 'USD', ?, ?)", `pf-${tag}`, uid, NOW, NOW);
  run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES (?, ?, 'address', ?, 'src', ?)", `ps-${tag}`, `pf-${tag}`, w, NOW);
  run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, file_sha256, preview_json, created_at) VALUES (?, ?, ?, 'confirmed', 'FILE-SHA-SECRET', 'PREVIEW-SECRET', ?)", `pr-${tag}`, `pf-${tag}`, `ps-${tag}`, NOW);
  run("INSERT INTO portfolio_positions (portfolio_id, source_id, run_id, chain, asset_id, raw_ref, quantity, provenance_json, created_at) VALUES (?, ?, ?, 'ethereum', 'asset:usdc', 'USDC', '100', '{\"from\":\"fixture\"}', ?)", `pf-${tag}`, `ps-${tag}`, `pr-${tag}`, NOW);
  run("INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES (?, ?, 'staff', 'STAFF-NOTE', ?, ?)", `an-${tag}`, uid, NOW, NOW);
  run("INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)", `SESSION-ID-${tag}`, uid, NOW, NOW + 1e9, NOW);
}
seed("user-a", "a");
seed("user-b", "b");

// ---- 1. Complete export of the account's own data ---------------------------------------
const ex = await collectAccountExport(db, "user-a");
const text = JSON.stringify(ex);
check("complete: true and nothing unavailable", ex.complete === true && ex.unavailable.length === 0, ex.unavailable);
check("sign-in identities: email and Google", JSON.stringify(ex.sign_in_identities) === JSON.stringify([{ provider: "email", subject: "a@example.test" }, { provider: "google", subject: "google-a" }]), ex.sign_in_identities);
check("linked wallet with label and primary flag", ex.linked_wallets.length === 1 && ex.linked_wallets[0].wallet_address === "0x" + "a".repeat(40) && ex.linked_wallets[0].is_primary === 1, ex.linked_wallets);
check("subscription: tier and status, no Stripe identifiers or metadata", ex.subscription && ex.subscription.tier === "pro" && !("stripe_customer_id" in ex.subscription) && !("metadata" in ex.subscription), ex.subscription);
check("quotas", ex.quotas.length === 1 && ex.quotas[0].quota_key === "ai.explain.day" && ex.quotas[0].used === 2, ex.quotas);
check("watched wallets", ex.watched_wallets.length === 1 && ex.watched_wallets[0].label === "cold", ex.watched_wallets);
check("alert rules with params and channels as objects", ex.alert_rules.length === 1 && ex.alert_rules[0].params.threshold === 1.2 && ex.alert_rules[0].channels[0] === "email", ex.alert_rules);
check("alert channels: destination and verification state, no token or secret", ex.alert_channels.length === 1 && ex.alert_channels[0].destination === "alerts-a@example.test" && !("verification_token" in ex.alert_channels[0]) && !("secret" in ex.alert_channels[0]), ex.alert_channels);
check("alert deliveries with their payload, no internals", ex.alert_deliveries.length === 1 && ex.alert_deliveries[0].payload.hf === 1.1 && !("row_json" in ex.alert_deliveries[0]) && !("error_message" in ex.alert_deliveries[0]), ex.alert_deliveries);
check("API keys: name, prefix, dates and per-day usage; no hash", ex.api_keys.length === 1 && ex.api_keys[0].prefix === "dsk_ab12" && ex.api_keys[0].usage[0].requests === 7 && !("key_hash" in ex.api_keys[0]), ex.api_keys);
const pf = ex.portfolios[0] || {};
check("portfolio with its sources, positions and import runs", ex.portfolios.length === 1 && pf.sources.length === 1 && pf.positions.length === 1 && pf.positions[0].provenance.from === "fixture" && pf.import_runs.length === 1 && !("file_sha256" in pf.import_runs[0]) && !("preview_json" in pf.import_runs[0]), pf);
const leaked = SECRETS.filter((s) => text.includes(s)).concat(["STAFF-NOTE", "SESSION-ID-a"].filter((s) => text.includes(s)));
check("no secret, internal value, staff note or session id anywhere in the export", !leaked.length, leaked);
const foreign = ["user-b", "b@example.test", "google-b", "0x" + "b".repeat(40), "ww-b", "ar-b", "ac-b", "ak-b", "pf-b"].filter((s) => text.includes(s));
check("nothing from another account", !foreign.length, foreign);
check("says what is not included and where to get it", ex.not_included.some((s) => /address export/.test(s)) && ex.not_included.some((s) => /Staff notes/.test(s)), ex.not_included);

// ---- 2. A section that cannot be read is unknown, not empty --------------------------------
for (const [key, match] of [["watched_wallets", /FROM watched_wallets/], ["api_keys", /FROM api_key_usage/], ["portfolios", /FROM portfolio_positions/]]) {
  const faulty = new Proxy(db, {
    get(t, p) {
      if (p !== "prepare") { const v = t[p]; return typeof v === "function" ? v.bind(t) : v; }
      return (sql) => {
        if (!match.test(sql)) return t.prepare(sql);
        const f = { bind: () => f, all: async () => { throw new Error("D1_ERROR: injected"); }, first: async () => { throw new Error("D1_ERROR: injected"); } };
        return f;
      };
    },
  });
  const r = await collectAccountExport(faulty, "user-a");
  const others = Object.keys(SECTIONS).filter((k) => k !== key);
  check(`${key} read fails: complete false, listed unavailable, null (not []), other sections intact`,
    r.complete === false && JSON.stringify(r.unavailable) === JSON.stringify([key]) && r[key] === null && others.every((k) => r[k] !== null && r[k] !== undefined), { complete: r.complete, unavailable: r.unavailable, value: r[key] });
}

// ---- 3. An account with nothing saved ----------------------------------------------------
run("INSERT INTO users (id, created_at, last_login_at) VALUES ('user-empty', ?, ?)", NOW, NOW);
{
  const r = await collectAccountExport(db, "user-empty");
  const lists = Object.keys(SECTIONS).filter((k) => k !== "subscription");
  check("empty account: every list empty, subscription null, complete true", r.complete === true && lists.every((k) => Array.isArray(r[k]) && r[k].length === 0) && r.subscription === null, r);
}

// ---- 4. Schema guard: every personal table has a decision --------------------------------
{
  const tables = q("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name)
    .filter((t) => q(`PRAGMA table_info("${t}")`).some((c) => c.name === "user_id"));
  const covered = new Set(Object.values(SECTIONS).flatMap((s) => s.tables).concat(Object.keys(NOT_EXPORTED)));
  const undecided = tables.filter((t) => !covered.has(t));
  check(`every table with a user_id (${tables.length}) is exported or excluded with a reason`, !undecided.length, undecided);
  const children = ["api_key_usage", "portfolio_sources", "portfolio_positions", "portfolio_import_runs"];
  check("child tables keyed through a parent are exported with it", children.every((t) => covered.has(t)), children.filter((t) => !covered.has(t)));
}

// ---- 5. Through the route ----------------------------------------------------------------
{
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: "https://defiscoring.com" };
  const s = await createSession(env, { userId: "user-a", walletAddress: null, request: new Request("https://defiscoring.com/") });
  const res = await worker.fetch(new Request("https://defiscoring.com/api/account/export", { headers: { origin: "https://defiscoring.com", cookie: "ds_session=" + signSessionToken(s.id, "k") } }), env, { waitUntil() {}, passThroughOnException() {} });
  const body = await res.json();
  check("route: 200, no-store attachment, the session's own profile", res.status === 200 && /no-store/.test(res.headers.get("cache-control") || "") && /attachment/.test(res.headers.get("content-disposition") || "") && body.profile && body.profile.id === "user-a", { status: res.status });
  if ("complete" in body) {
    const fresh = await collectAccountExport(db, "user-a");
    check("route returns exactly the module's sections", Object.keys(SECTIONS).every((k) => JSON.stringify(body[k]) === JSON.stringify(fresh[k])) && body.complete === fresh.complete, null);
  } else {
    console.log("note  the route still returns identities and wallets only; wiring worker/lib/account-export.js into handleAccountExport is requested from S03 (#200)");
  }
}

const failed = results.filter((x) => !x).length;
console.log(`\naccount-export: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
