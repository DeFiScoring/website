// Account linking, export and deletion across sign-in method combinations (#255).
//
// Real routes in worker/index.js over the D1 shim (real migrations):
//   wallet   GET /api/auth/nonce + POST /api/auth/verify (SIWE sign-in) and
//            POST /api/wallets/link (SIWE link onto a signed-in account)
//   email,   createIdentityCookie(), the shared sink both handlers call once
//   Google   the provider has proved the identity (the proofs themselves are
//            covered by auth-email.mjs, auth-google.mjs and the browser test
//            google-signin-e2e.cjs); called with the recent session to link
//   export   GET /api/account/export (signed in)
//   delete   POST /api/account/delete
//
// For each combination: every method signs in to the same account, the
// account lists exactly its methods, export carries exactly that account's
// identities and wallets and no secrets, and deletion leaves no row tied to
// the account (checked over every table with a user_id and every
// foreign-key child), keeps other accounts intact, ends every session, and a
// later sign-in with a former method starts a new, empty account.
//
// Deletion runs with foreign keys ON (as D1 enforces them) and OFF (the
// handler's own stated contract: "the outcome does not depend on whether
// foreign-key enforcement is on"). Rows a handler-level delete misses are
// reported per table.
//
// Then, per combination (S09, #255):
//   explicit delete list  worker/lib/account-delete.js alone with foreign keys
//                         OFF leaves nothing, and a schema guard checks every
//                         user_id table and foreign-key descendant is listed
//   unlink                handleIdentityUnlink: email and Google removal, the
//                         last-method refusal, recency, other walletless
//                         sessions ending, the removed identity starting anew
//   sign out everywhere   handleSignOutAll ends every session of the account
// The handlers are called directly until their routes exist (S03, #200).
//
// Built here vs proposed in #255: see the "built" section printed at the end.
// Synthetic identities only (example.test, fixed test keys). No network.
//   node test/account-matrix.mjs
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { eip191Digest, verifySessionToken } from "../worker/lib/auth.js";
import { createIdentityCookie } from "../worker/handlers/account-session.js";
import { accountWallets, eraseAccount, hashedWallet, RETAINED, USER_SCOPED, WALLET_SCOPED } from "../worker/lib/account-delete.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
  return !!ok;
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const ORIGIN = "https://defiscoring.com";
const KEY = "matrix-session-key";
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
function signMsg(msg, n) {
  const s = secp256k1.sign(eip191Digest(msg), keyFor(n));
  return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0");
}

function harness(fkOn) {
  const db = new D1("./migrations");
  if (!fkOn) db.db.exec("PRAGMA foreign_keys = OFF");
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN };
  const q = (sql, ...a) => db.db.prepare(sql).all(...a);
  const one = (sql, ...a) => db.db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.db.prepare(sql).run(...a);
  let ip = 0;
  async function call(method, path, cookie, body) {
    const headers = { origin: ORIGIN, "cf-connecting-ip": "192.0.2." + (++ip % 250) };
    if (cookie) headers.cookie = cookie;
    if (body) headers["content-type"] = "application/json";
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {}, passThroughOnException() {} });
    const set = res.headers.get("set-cookie");
    let json = {}; const t = await res.text(); try { json = JSON.parse(t); } catch (_) { json = { _raw: t.slice(0, 80) }; }
    return { status: res.status, json, headers: Object.fromEntries(res.headers), cookie: set && /^ds_session=[^;]+/.test(set) && !/Max-Age=0/.test(set) ? set.split(";")[0] : null, setCookie: set };
  }
  const siweMessage = (address, nonce, statement) => [
    "defiscoring.com wants you to sign in with your Ethereum account:", address, "", statement, "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce, "Issued At: " + new Date().toISOString(),
  ].join("\n");
  const m = {
    db, env, q, one, run, call,
    async walletSignIn(n) {
      const nonce = await call("GET", "/api/auth/nonce?address=" + addrFor(n));
      const msg = siweMessage(nonce.json.address_checksum, nonce.json.nonce, "Sign in.");
      const r = await call("POST", "/api/auth/verify", null, { message: msg, signature: signMsg(msg, n) });
      return r.cookie;
    },
    async walletLink(cookie, n) {
      const nonce = await call("GET", "/api/auth/nonce?address=" + addrFor(n) + "&intent=link", cookie);
      const msg = siweMessage(nonce.json.address_checksum, nonce.json.nonce, "Link this wallet to your DeFi Scoring account.");
      return call("POST", "/api/wallets/link", cookie, { message: msg, signature: signMsg(msg, n) });
    },
    // The sink the Google and email handlers call after their provider proof.
    async providerSignIn(provider, subject) {
      return (await createIdentityCookie(env, new Request(ORIGIN + "/"), provider, subject)).split(";")[0];
    },
    async providerLink(cookie, provider, subject) {
      const sessionId = verifySessionToken(cookie.slice("ds_session=".length), KEY);
      try {
        await createIdentityCookie(env, new Request(ORIGIN + "/", { headers: { cookie } }), provider, subject, sessionId);
        return "linked";
      } catch (e) { return e.message; }
    },
    async me(cookie) { const r = await call("GET", "/api/auth/me", cookie); return r.status === 200 ? r.json.user.id : null; },
  };
  return m;
}

// Every table that carries a user_id, and every foreign-key child of a table.
function userTables(h) {
  return h.q("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name)
    .filter((t) => h.q(`PRAGMA table_info("${t}")`).some((c) => c.name === "user_id"));
}
function orphans(h) {
  const out = {};
  for (const { name } of h.q("SELECT name FROM sqlite_master WHERE type='table'")) {
    for (const fk of h.q(`PRAGMA foreign_key_list("${name}")`)) {
      if (fk.table !== "users" && !["api_keys", "portfolios", "portfolio_sources", "alert_rules", "alert_channels"].includes(fk.table)) continue;
      const n = h.one(`SELECT COUNT(*) AS n FROM "${name}" c WHERE c."${fk.from}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "${fk.table}" p WHERE p."${fk.to}" = c."${fk.from}")`).n;
      if (n) out[`${name}.${fk.from}→${fk.table}`] = n;
    }
  }
  return out;
}

// Personal data in every user-owned area, so deletion has something to miss.
let seq = 0;
function seed(h, uid, wallet) {
  const id = (p) => p + "-" + uid + "-" + (++seq);
  const now = Date.now();
  const w = wallet || addrFor(200 + (seq % 50));
  h.run("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, ?)", id("ww"), uid, addrFor(150), now);
  const rule = id("ar"), chan = id("ac"), key = id("ak"), pf = id("pf"), src = id("ps");
  h.run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, created_at, updated_at) VALUES (?, ?, ?, 'health_factor', '{}', ?, ?)", rule, uid, w, now, now);
  h.run("INSERT INTO alert_channels (id, user_id, kind, destination, created_at) VALUES (?, ?, 'email', 'alerts@example.test', ?)", chan, uid, now);
  h.run("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES (?, ?, ?, ?, ?, 'sent', '{}')", id("ad"), rule, chan, uid, now);
  h.run("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, 'fixture', 'dsk_fix', ?, ?)", key, uid, "hash-" + key, now);
  h.run("INSERT INTO api_key_usage (key_id, day, requests) VALUES (?, '2026-12-15', 3)", key);
  h.run("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES (?, 'ai.explain.day', 1, ?, ?)", uid, now, now + 1e6);
  h.run("INSERT INTO portfolios (id, user_id, name, created_at, updated_at) VALUES (?, ?, 'fixture', ?, ?)", pf, uid, now, now);
  h.run("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, created_at) VALUES (?, ?, 'address', ?, ?)", src, pf, w, now);
  h.run("INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES (?, ?, 'staff-fixture', 'fixture note', ?, ?)", id("an"), uid, now, now);
  const su = id("su");
  h.run("INSERT INTO step_up_grants (id, principal_id, wallet_address, action, payload_digest, method_class, nonce, statement, status, challenge_issued_at, challenge_expires_at, verified_at, grant_expires_at) VALUES (?, ?, ?, 'roles.grant', 'd', 'wallet_signature', ?, 'fixture', 'verified', 1, 2, 1, 9)", su, uid, w, id("nonce"));
  h.run("INSERT INTO step_up_consumptions (grant_id, principal_id, action, payload_digest, request_id, consumed_at) VALUES (?, ?, 'roles.grant', 'd', 'rq', 2)", su, uid);
  // Per-rule alert state and portfolio contents: children of the rows above.
  h.run("INSERT INTO alert_events (id, rule_id, type, at, event_json, created_at) VALUES (?, ?, 'fired', ?, '{}', ?)", id("ae"), rule, now, now);
  h.run("INSERT INTO alert_observations (rule_id, at, obs_json) VALUES (?, ?, '{}')", rule, now);
  h.run("INSERT INTO alert_rule_state (rule_id, version, memory_json, write_token, updated_at) VALUES (?, 1, '{}', 'fixture-token', ?)", rule, now);
  const run = id("pr");
  h.run("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES (?, ?, ?, 'confirmed', '{}', ?)", run, pf, src, now);
  h.run("INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, raw_ref, quantity, provenance_json, created_at) VALUES (?, ?, ?, ?, 'fixture', '1', '{}', ?)", id("pp"), pf, src, run, now);
  if (wallet) {
    h.run("INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 700, ?)", wallet, now);
    h.run("INSERT INTO watchlists (wallet, item, kind, added_at) VALUES (?, 'aave', 'protocol', ?)", wallet, now);
    h.run("INSERT INTO community_votes (wallet, protocol_slug, vote, created_at, updated_at) VALUES (?, 'aave', 1, ?, ?)", wallet, now, now);
  }
}

// Combinations: first method signs up; the rest are linked from a recent session.
const COMBOS = [
  ["wallet"], ["email"], ["google"],
  ["email", "google"], ["google", "email"],
  ["wallet", "email"], ["wallet", "google"],
  ["email", "wallet"], ["google", "wallet"],
  ["email", "google", "wallet"], ["wallet", "google", "email"],
];
// Tables the delete handler does not erase itself; with foreign keys ON (D1's
// default) they go by ON DELETE CASCADE. The fix is a worker/index.js change
// requested from S03 (#255, #200). Ratchet: a table missed that is not listed
// here fails; when the fix lands, the note below asks for this list to shrink.
// worker/lib/account-delete.js is the complete list (checked below with
// foreign keys off); the handler calls it once S03 wires it in.
// Empty since the route uses the complete list: a table left behind fails.
const FK_OFF_KNOWN = new Set();
const built = { linking: new Set(), export: new Set(), delete: new Set() };
const misses = { fkOn: {}, fkOff: {} };

for (const fkOn of [true, false]) {
  console.log(`\n── foreign keys ${fkOn ? "ON (as D1 enforces them)" : "OFF (the delete handler's own stated contract)"}`);
  for (const [ci, combo] of COMBOS.entries()) {
    const h = harness(fkOn);
    const label = combo.join("+");
    const n = 10 + ci;                                   // this combo's wallet key
    const subj = { email: `Matrix${ci}@example.test`, google: `google-sub-${ci}` };
    // A bystander account with its own data, which must survive.
    const bystander = await h.providerSignIn("email", `bystander${ci}@example.test`);
    const byId = await h.me(bystander);
    seed(h, byId, null);

    // Sign up with the first method, link the others.
    let cookie = combo[0] === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(combo[0], subj[combo[0]]);
    const uid = await h.me(cookie);
    const linkOut = [];
    for (const method of combo.slice(1)) {
      if (method === "wallet") { const r = await h.walletLink(cookie, n); linkOut.push(r.status === 200 && r.json.success ? "linked" : r.json.error || r.status); }
      else linkOut.push(await h.providerLink(cookie, method, subj[method]));
    }
    const wallet = combo.includes("wallet") ? addrFor(n) : null;
    if (fkOn) {
      check(`${label}: every link succeeds from a recent session`, linkOut.every((x) => x === "linked"), linkOut);
      // Each method on its own signs in to the same account.
      const ids = [];
      for (const method of combo) ids.push(method === "wallet" ? await h.me(await h.walletSignIn(n)) : await h.me(await h.providerSignIn(method, subj[method])));
      check(`${label}: each method signs in to the same account`, uid && ids.every((x) => x === uid), { uid, ids });
      const ident = (await h.call("GET", "/api/auth/identities", cookie)).json;
      check(`${label}: the account lists exactly its methods`, ["wallet", "email", "google"].every((k) => ident[k] === combo.includes(k)), ident);
      check(`${label}: it is named by its sign-in email only when it has one`, ident.email_address === (combo.includes("email") ? subj.email : null), ident);
      if (results.slice(-3).every(Boolean)) built.linking.add(label);
    }

    seed(h, uid, wallet);
    if (fkOn) {
      const ex = await h.call("GET", "/api/account/export", cookie);
      const body = ex.json, text = JSON.stringify(body);
      const ids = (body.sign_in_identities || []).map((r) => r.provider + ":" + r.subject).sort();
      const want = combo.filter((x) => x !== "wallet").map((x) => x + ":" + subj[x]).sort();
      const wallets = (body.linked_wallets || []).map((r) => r.wallet_address.toLowerCase());
      const ok = check(`${label}: export is the account's own: profile, ${want.length} identit${want.length === 1 ? "y" : "ies"}, ${wallet ? 1 : 0} wallet`,
        ex.status === 200 && body.profile && body.profile.id === uid && JSON.stringify(ids) === JSON.stringify(want) &&
        JSON.stringify(wallets) === JSON.stringify(wallet ? [wallet.toLowerCase()] : []), { status: ex.status, ids, want, wallets });
      // Value-based: the stored SIWE signatures and message hashes, API key
      // hashes and session ids must not appear (the key's display prefix may).
      const secretValues = [
        ...h.q("SELECT signature AS v FROM wallet_connections WHERE user_id = ? UNION ALL SELECT message_hash FROM wallet_connections WHERE user_id = ?", uid, uid).map((r) => r.v),
        ...h.q("SELECT key_hash AS v FROM api_keys WHERE user_id = ?", uid).map((r) => r.v),
        ...h.q("SELECT id AS v FROM sessions WHERE user_id = ?", uid).map((r) => r.v),
      ].filter(Boolean);
      const leak = ["bystander", KEY].filter((s) => text.includes(s)).concat(secretValues.filter((v) => text.includes(v)).map((v) => v.slice(0, 10) + "…"));
      check(`${label}: export carries no other account's data and no secret (key hash, SIWE signature, session key)`, !leak.length, leak);
      if ("watched_wallets" in body) {
        misses.exportSections = "profile, sign-in identities, linked wallets, subscription, quotas, watched wallets, alerts, API key metadata, portfolios";
        check(`${label}: export includes the account's personal-feature data (owner decision 2026-12-15)`,
          body.complete === true && body.watched_wallets.length === 1 && body.alert_rules.length === 1 && body.alert_channels.length === 1 &&
          body.api_keys.length === 1 && body.api_keys[0].usage.length === 1 && body.portfolios.length === 1 && body.portfolios[0].sources.length === 1 && body.quotas.length === 1,
          { complete: body.complete, unavailable: body.unavailable });
      }
      check(`${label}: export is a no-store attachment`, /no-store/.test(ex.headers["cache-control"] || "") && /attachment/.test(ex.headers["content-disposition"] || ""), ex.headers);
      if (ok) built.export.add(label);
    }

    // Addresses given to an advisor: the one a code can sign in with, and one
    // that was only typed into the account and may belong to somebody else.
    const typed = `typed${ci}@example.test`, signInLead = subj.email.toLowerCase();
    h.run("UPDATE users SET email = ? WHERE id = ?", typed, uid);
    for (const e of [signInLead, typed]) h.run("INSERT INTO chatbot_leads (email, consented_at, last_seen_at) VALUES (?, 1, 1)", e);

    // Delete, then look everywhere.
    const del = await h.call("POST", "/api/account/delete", cookie);
    const left = {};
    for (const t of userTables(h)) { const c = h.one(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = ?`, uid).n; if (c) left[t] = c; }
    for (const [t, col] of [["health_scores", "wallet"], ["watchlists", "wallet"], ["community_votes", "wallet"]]) {
      if (wallet) { const c = h.one(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ? COLLATE NOCASE`, wallet).n; if (c) left[t] = c; }
    }
    Object.assign(left, orphans(h));
    const tag = fkOn ? "fkOn" : "fkOff";
    for (const t of Object.keys(left)) (misses[tag][t] = misses[tag][t] || []).push(label);
    check(`${label} [FK ${fkOn ? "on" : "off"}]: delete answers 200 success and clears the cookie`, del.status === 200 && del.json.success === true && /Max-Age=0/.test(del.setCookie || ""), { status: del.status, json: del.json });
    if (fkOn) check(`${label} [FK on]: no row tied to the account remains (every user_id table, wallet tables, FK children)`, !Object.keys(left).length, left);
    else {
      const fresh = Object.keys(left).filter((t) => !FK_OFF_KNOWN.has(t.split(".")[0]));
      check(`${label} [FK off]: the route leaves no row behind without cascades`, !fresh.length, fresh);
    }
    check(`${label} [FK ${fkOn ? "on" : "off"}]: the bystander account and its data are untouched`,
      (await h.me(bystander)) === byId && h.one("SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?", byId).n === 1 && h.one("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?", byId).n === 1, null);
    const leads = h.q("SELECT email FROM chatbot_leads ORDER BY email").map((r) => r.email);
    check(`${label} [FK ${fkOn ? "on" : "off"}]: the address an advisor was given goes with the account only when the account signs in with it`,
      JSON.stringify(leads) === JSON.stringify(combo.includes("email") ? [typed] : [signInLead, typed]), leads);
    check(`${label} [FK ${fkOn ? "on" : "off"}]: the old session no longer resolves`, (await h.me(cookie)) === null, null);
    if (fkOn) {
      const again = [];
      for (const method of combo) {
        const c = method === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(method, subj[method]);
        const id = await h.me(c);
        const ex = (await h.call("GET", "/api/account/export", c)).json;
        again.push({ method, fresh: !!id && id !== uid, methods: (ex.sign_in_identities || []).length + (ex.linked_wallets || []).length,
          watched: h.one("SELECT COUNT(*) AS n FROM watched_wallets WHERE user_id = ?", id).n });
        await h.call("POST", "/api/account/delete", c);
      }
      check(`${label}: after deletion each former method starts a new, empty account with only that method`, again.every((a) => a.fresh && a.methods === 1 && a.watched === 0), again);
      if (results.slice(-5).every(Boolean)) built.delete.add(label);
    }
  }
}

// ── Explicit delete list (worker/lib/account-delete.js), foreign keys OFF ──
// The helper alone, with no cascade to help it, must leave nothing behind.
console.log("\n── explicit delete list (worker/lib/account-delete.js), foreign keys OFF");
{
  const h = harness(true);
  const covered = new Set([...USER_SCOPED.map(([t]) => t), ...WALLET_SCOPED.map(([t]) => t), ...Object.keys(RETAINED)]);
  const scoped = new Set(userTables(h));
  for (let grew = true; grew;) {
    grew = false;
    for (const { name } of h.q("SELECT name FROM sqlite_master WHERE type='table'")) {
      if (!scoped.has(name) && h.q(`PRAGMA foreign_key_list("${name}")`).some((fk) => scoped.has(fk.table))) { scoped.add(name); grew = true; }
    }
  }
  const uncovered = [...scoped].filter((t) => !covered.has(t));
  check("every user_id table and every foreign-key descendant is in the explicit delete list or RETAINED", !uncovered.length, uncovered);
}
const SALT = "fixture-intel-salt";
for (const [ci, combo] of COMBOS.entries()) {
  const h = harness(false);
  const label = combo.join("+");
  const n = 10 + ci;
  const subj = { email: `erase${ci}@example.test`, google: `google-erase-${ci}` };
  const bystander = await h.providerSignIn("email", `erase-bystander${ci}@example.test`);
  const byId = await h.me(bystander);
  seed(h, byId, null);
  const byWallet = addrFor(90 + ci);
  h.run("INSERT INTO intel_events (id, hashed_wallet, event_type, created_at) VALUES (?, ?, 'score_render', ?)", "ie-by-" + ci, await hashedWallet(byWallet, SALT), Date.now());
  let cookie = combo[0] === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(combo[0], subj[combo[0]]);
  const uid = await h.me(cookie);
  for (const method of combo.slice(1)) {
    if (method === "wallet") await h.walletLink(cookie, n); else await h.providerLink(cookie, method, subj[method]);
  }
  const wallet = combo.includes("wallet") ? addrFor(n) : null;
  seed(h, uid, wallet);
  if (wallet) h.run("INSERT INTO intel_events (id, hashed_wallet, event_type, created_at) VALUES (?, ?, 'score_render', ?)", "ie-" + ci, await hashedWallet(wallet, SALT), Date.now());
  const user = h.one("SELECT id, primary_wallet FROM users WHERE id = ?", uid);
  const wallets = await accountWallets(h.db, user);
  const report = await eraseAccount(h.db, { userId: uid, wallets, intelSalt: SALT });
  const left = {};
  for (const t of userTables(h)) { const c = h.one(`SELECT COUNT(*) AS n FROM "${t}" WHERE user_id = ?`, uid).n; if (c) left[t] = c; }
  for (const [t] of WALLET_SCOPED) if (wallet) { const c = h.one(`SELECT COUNT(*) AS n FROM ${t} WHERE wallet = ? COLLATE NOCASE`, wallet).n; if (c) left[t] = c; }
  if (wallet) { const c = h.one("SELECT COUNT(*) AS n FROM intel_events WHERE id = ?", "ie-" + ci).n; if (c) left.intel_events = c; }
  Object.assign(left, orphans(h));
  check(`${label} [helper, FK off]: no row tied to the account remains, cascade not needed`, !Object.keys(left).length && !Object.keys(report.errors).length, { left, errors: report.errors });
  const want = ["watched_wallets", "api_keys", "api_key_usage", "portfolios", "portfolio_sources", "portfolio_positions", "portfolio_import_runs", "admin_notes", "step_up_consumptions", "step_up_grants", "alert_events", "alert_observations", "alert_rule_state", "users"];
  check(`${label} [helper, FK off]: the report counts the tables the handler used to leave to cascade`, want.every((t) => report.deleted[t] === 1) && (!wallet || report.deleted.intel_events === 1), report.deleted);
  check(`${label} [helper, FK off]: the bystander account, its data and its intel row are untouched`,
    (await h.me(bystander)) === byId && h.one("SELECT COUNT(*) AS n FROM portfolio_positions p JOIN portfolios f ON f.id = p.portfolio_id WHERE f.user_id = ?", byId).n === 1 &&
    h.one("SELECT COUNT(*) AS n FROM alert_rule_state s JOIN alert_rules r ON r.id = s.rule_id WHERE r.user_id = ?", byId).n === 1 &&
    h.one("SELECT COUNT(*) AS n FROM intel_events WHERE id = ?", "ie-by-" + ci).n === 1, null);
  check(`${label} [helper, FK off]: the old session no longer resolves`, (await h.me(cookie)) === null, null);
}

// ── The route when something is missing or unreadable ──
{
  const h = harness(true);
  h.db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE saved_views; DROP TABLE wallet_proofs;");
  const c = await h.walletSignIn(90);
  const del = await h.call("POST", "/api/account/delete", c);
  check("delete on a database that awaits a migration: 200, the absent tables are not reported as failures", del.status === 200 && !del.json.errors && (await h.me(c)) === null, del.json);
}
{
  const h = harness(true);
  const c = await h.walletSignIn(91);
  const uid = await h.me(c);
  const prepare = h.db.prepare;
  h.db.prepare = function (sql) { if (/^SELECT wallet_address FROM wallet_connections WHERE user_id/.test(sql)) throw new Error("D1_ERROR: fixture"); return prepare.call(this, sql); };
  const del = await h.call("POST", "/api/account/delete", c);
  h.db.prepare = prepare;
  check("delete when the linked wallets cannot be read: 503, nothing erased, the session still works", del.status === 503 && del.json.error === "wallets_unavailable" && (await h.me(c)) === uid && h.one("SELECT COUNT(*) AS n FROM wallet_connections WHERE user_id = ?", uid).n === 1, del);
}

// ── Unlink (email, Google) and sign out everywhere ──
// Driven through the routes of the Worker.
console.log("\n── unlink and sign out everywhere (DELETE /api/auth/identities/{provider}, POST /api/auth/sessions/revoke-all)");
const unlink = (h, cookie, provider) => h.call("DELETE", "/api/auth/identities/" + provider, cookie);
const signOutAll = (h, cookie) => h.call("POST", "/api/auth/sessions/revoke-all", cookie);
const sessionIdOf = (cookie) => verifySessionToken(cookie.slice("ds_session=".length), KEY);
for (const [ci, combo] of COMBOS.entries()) {
  const h = harness(true);
  const label = combo.join("+");
  const n = 40 + ci;
  const subj = { email: `unlink${ci}@example.test`, google: `google-unlink-${ci}` };
  const bystander = await h.providerSignIn("email", `unlink-bystander${ci}@example.test`);
  let cookie = combo[0] === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(combo[0], subj[combo[0]]);
  const uid = await h.me(cookie);
  for (const method of combo.slice(1)) {
    if (method === "wallet") await h.walletLink(cookie, n); else await h.providerLink(cookie, method, subj[method]);
  }
  // Another session per method, as from a second device.
  const others = {};
  for (const method of combo) others[method] = method === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(method, subj[method]);

  // Refusals that change nothing.
  const bad = await unlink(h, cookie, "wallet");
  check(`${label}: unlink refuses a provider it does not handle (wallets use DELETE /api/wallets/{address}): 400 invalid_provider`, bad.status === 400 && bad.json.error === "invalid_provider", bad);
  const absent = ["email", "google"].find((p) => !combo.includes(p));
  if (absent) {
    const r = await unlink(h, cookie, absent);
    check(`${label}: unlinking ${absent}, which is not linked: 404 identity_not_linked`, r.status === 404 && r.json.error === "identity_not_linked", r);
  }
  const provider = combo.find((p) => p !== "wallet");
  if (provider) {
    h.run("UPDATE sessions SET created_at = ? WHERE id = ?", Date.now() - 11 * 60 * 1000, sessionIdOf(cookie));
    const stale = await unlink(h, cookie, provider);
    check(`${label}: unlink from a session older than 10 minutes: 403 recent_signin_required, nothing removed`,
      stale.status === 403 && stale.json.error === "recent_signin_required" && h.one("SELECT COUNT(*) AS n FROM account_identities WHERE user_id = ? AND provider = ?", uid, provider).n === 1, stale);
    cookie = combo[0] === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(combo[0], subj[combo[0]]);
  }

  // Remove email and Google in turn; the last way in is refused.
  const providers = combo.filter((p) => p !== "wallet");
  for (const [i, p] of providers.entries()) {
    const last = i === providers.length - 1 && !combo.includes("wallet");
    const walletlessBefore = h.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND wallet_address IS NULL", uid).n;
    const r = await unlink(h, cookie, p);
    const linked = h.one("SELECT COUNT(*) AS n FROM account_identities WHERE user_id = ? AND provider = ?", uid, p).n;
    if (last) {
      check(`${label}: removing ${p}, the last sign-in method: 409 last_signin_method, still linked, no session ended`,
        r.status === 409 && r.json.error === "last_signin_method" && linked === 1 &&
        h.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND wallet_address IS NULL", uid).n === walletlessBefore, r);
      continue;
    }
    check(`${label}: removing ${p}: 200 no-store, the identity is gone`, r.status === 200 && r.json.success && r.json.removed === p && /no-store/.test(r.headers["cache-control"] || "") && linked === 0, r);
    const ident = (await h.call("GET", "/api/auth/identities", cookie)).json;
    check(`${label}: after removing ${p} the account no longer lists it, and the current session still works`, ident[p] === false && (await h.me(cookie)) === uid, ident);
    const walletSession = combo.includes("wallet") ? await h.me(others.wallet) : uid;
    check(`${label}: after removing ${p} other walletless sessions end; wallet sessions and the bystander stay`,
      r.json.sessions_ended === walletlessBefore - (combo[0] === "wallet" ? 0 : 1) &&
      h.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND wallet_address IS NULL AND id <> ?", uid, sessionIdOf(cookie)).n === 0 &&
      walletSession === uid && (await h.me(bystander)) !== null, { ended: r.json.sessions_ended, walletlessBefore });
    const again = await h.me(await h.providerSignIn(p, subj[p]));
    check(`${label}: signing in with the removed ${p} identity now starts a separate account`, again && again !== uid, { again, uid });
  }

  // Sign out everywhere.
  const cookies = [cookie, ...Object.values(others)];
  for (const method of combo.filter((m) => m === "wallet" || h.one("SELECT COUNT(*) AS n FROM account_identities WHERE user_id = ? AND provider = ?", uid, m).n)) {
    cookies.push(method === "wallet" ? await h.walletSignIn(n) : await h.providerSignIn(method, subj[method]));
  }
  const live = h.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", uid).n;
  const out = await signOutAll(h, cookie);
  const still = [];
  for (const c of cookies) if ((await h.me(c)) !== null) still.push(c.slice(0, 20));
  check(`${label}: sign out everywhere ends all ${live} sessions of the account and clears the cookie`,
    out.status === 200 && out.json.sessions_ended === live && /Max-Age=0/.test(out.setCookie || "") && !still.length &&
    h.one("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", uid).n === 0, { out, still });
  check(`${label}: sign out everywhere leaves the account, its methods and other accounts' sessions alone`,
    (await h.me(bystander)) !== null && h.one("SELECT COUNT(*) AS n FROM users WHERE id = ?", uid).n === 1 &&
    (await h.me(combo.includes("wallet") ? await h.walletSignIn(n) : await h.providerSignIn(providers[providers.length - 1], subj[providers[providers.length - 1]]))) === uid, null);
  const after = await signOutAll(h, cookie);
  check(`${label}: sign out everywhere with the ended session: 401`, after.status === 401, after.status);
}

console.log("\n── built on this revision");
console.log(`linking: ${built.linking.size}/${COMBOS.length} combinations; export: ${built.export.size}/${COMBOS.length}; deletion (FK on): ${built.delete.size}/${COMBOS.length}`);
for (const tag of ["fkOn", "fkOff"]) {
  const m = misses[tag];
  console.log(`rows left after delete, FK ${tag === "fkOn" ? "on" : "off"}: ${Object.keys(m).length ? Object.entries(m).map(([t, l]) => `${t} (${l.length} combos)`).join(", ") : "none"}`);
}
{
  const missed = new Set(Object.keys(misses.fkOff).map((t) => t.split(".")[0]));
  const children = ["api_key_usage", "portfolio_sources", "alert_events", "alert_observations", "alert_rule_state", "portfolio_positions", "portfolio_import_runs"];
  const closed = [...FK_OFF_KNOWN].filter((t) => !missed.has(t) && !children.includes(t));
  if (closed.length) console.log(`note  the delete handler now erases ${closed.join(", ")} itself: remove ${closed.length === 1 ? "it" : "them"} from FK_OFF_KNOWN`);
}
console.log(`export covers: ${misses.exportSections || "profile, sign-in identities, linked wallets (personal-feature data once worker/lib/account-export.js is wired in, #255)"}; the wallet DSAR export (?address=) covers health scores, watchlists, votes and intel events.`);
console.log("built and routed (#255): unlinking an email or Google method with the last-method guard; sign out of all sessions; the complete delete list.");
console.log("proposed in #255, not built: account recovery for a lost method; identity-collision recovery (docs/account-sign-in-methods.md).");

const failed = results.filter((x) => !x).length;
console.log(`\naccount-matrix: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
