// Durable, attributable admin audit (#236).
//
// Boots the real worker on the D1 shim (whose batch() is all-or-nothing, as
// D1's is) and drives every mutating /api/admin/* route as a synthetic
// administrator signed in over SIWE. Checks, per route: the audit row(s)
// carry actor, scope, action, criticality, before/after, reason, request id,
// outcome and a hash-chain position; a critical action without a reason is
// refused with 400 and changes nothing; with the audit store failing, every
// mutation is refused (503) with its target unchanged and no external call
// made; a fake credential never reaches storage or a response; the chain
// verifier detects an edited and a deleted row; the table is append-only and
// the retention prune leaves it alone.
//
// Keys, addresses, emails and the "credential" are synthetic. Third-party
// HTTP (Stripe, Telegram) is answered by an in-test stub that counts calls.
import fs from "node:fs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1, KV } from "./d1.mjs";
import { eip191Digest } from "../worker/lib/auth.js";
import { ACTIONS, redact, redactText, verifyAuditChain, commitAudited, buildAuditRow, rowHash, AuditError, AUDIT_GUARDS,
  actorWalletStatus, presentAuditRow, storedActorWallet, forgetAuditSchema } from "../worker/lib/audit.js";
import { RECOVERY_AUDIT_ACTIONS, recoveryAuditRow } from "../worker/lib/owner.js";
import { SYSTEM_EXPIRY_ACTOR } from "../worker/lib/roles.js";
import worker from "../worker/index.js";

const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const keyFor = (n) => new Uint8Array(32).fill(n);
function addrFor(n) {
  const pub = secp256k1.getPublicKey(keyFor(n), false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1))).toString("hex").slice(-40);
}
function personalSign(msg, n) {
  const sig = secp256k1.sign(eip191Digest(msg), keyFor(n));
  return "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16).padStart(2, "0");
}
const iso = (d) => new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z");
const siwe = ({ address, nonce }) => [
  "defiscoring.com wants you to sign in with your Ethereum account:", address, "", "Sign in to DeFi Scoring.", "",
  "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1", "Nonce: " + nonce, "Issued At: " + iso(Date.now()),
].join("\n");

// The synthetic "credential". It must never be stored or returned. Built at
// runtime so the source holds no string shaped like a live key.
const FAKE_CRED = ["sk", "live", "FIXTUREnotARealKey0123456789"].join("_");

const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  SESSION_HMAC_KEY: "test-session-key",
  ALLOWED_ORIGINS: ORIGIN,
  STRIPE_SECRET_KEY: "sk_test_fixture_stub_only",
  TELEGRAM_BOT_TOKEN: "000000:fixture",
  AUDIT_ENV: "test",
};
const ctx = { waitUntil() {} };
const db = env.HEALTH_DB;
const q = (sql, ...b) => db.prepare(sql).bind(...b);
const first = (sql, ...b) => q(sql, ...b).first();
const rows = async (sql, ...b) => (await q(sql, ...b).all()).results;

// ---- third-party stub ---------------------------------------------------------
const external = [];
let stripeFails = false;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  external.push(url);
  if (url.startsWith("https://api.stripe.com/")) {
    if (stripeFails) return new Response(JSON.stringify({ error: { message: "stub failure" } }), { status: 500 });
    if (url.includes("/subscriptions/")) return Response.json({ id: "sub_fixture", status: "canceled" });
    if (url.includes("/refunds")) return Response.json({ id: "re_fixture", amount: 1500, status: "succeeded" });
    if (url.includes("/invoices")) return Response.json({ data: [{ status: "paid", charge: "ch_fixture" }] });
  }
  if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: {} });
  return new Response("unexpected host in test: " + url, { status: 599 });
};

async function call(path, { cookie, method = "GET", body } = {}) {
  const headers = { origin: ORIGIN, "cf-ray": "ray-" + Math.random().toString(36).slice(2) };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}
async function signIn(n) {
  const address = addrFor(n);
  const nonce = (await call("/api/auth/nonce?address=" + address)).json;
  const msg = siwe({ address: nonce.address_checksum, nonce: nonce.nonce });
  const res = await worker.fetch(new Request(ORIGIN + "/api/auth/verify", {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ message: msg, signature: personalSign(msg, n) }),
  }), env, ctx);
  const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
  const user = await first("SELECT id FROM users WHERE primary_wallet = ?", address);
  return { address, cookie, id: user.id };
}

const auditCount = async () => (await first("SELECT COUNT(*) AS n FROM admin_audit_log")).n;
const newRows = async (since) => rows("SELECT * FROM admin_audit_log WHERE chain_seq > ? ORDER BY chain_seq", since);
const head = async () => (await first("SELECT COALESCE(MAX(chain_seq), 0) AS s FROM admin_audit_log")).s;

// Fail the audit store the way an outage would: every insert aborts.
const breakAudit = () => db.exec(`CREATE TRIGGER fx_audit_down BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT, 'fixture: audit store down'); END;`);
const healAudit = () => db.exec("DROP TRIGGER fx_audit_down");

function wellFormed(r, action, outcome) {
  return r && r.action === action && r.actor_id && r.actor_wallet && r.scope_env === "test" &&
    r.target_type === ACTIONS[action].resource && r.criticality === ACTIONS[action].criticality &&
    r.created_at > 0 && r.request_id && r.outcome === outcome && r.chain_seq > 0 && r.row_hash;
}

(async () => {
  const admin = await signIn(0xa1);
  await q("UPDATE users SET is_admin = 1 WHERE id = ?", admin.id).run();
  const target = await signIn(0xa2);
  const now = Date.now();
  await q("UPDATE subscriptions SET tier = 'pro', stripe_customer_id = 'cus_fixture', stripe_subscription_id = 'sub_fixture', status = 'active' WHERE user_id = ?", target.id).run();
  await q("INSERT INTO chatbot_leads (email, consented_at, last_seen_at) VALUES ('lead@example.test', ?, ?)", now, now).run();
  await q("INSERT INTO chatbot_leads (email, consented_at, last_seen_at) VALUES ('keep@example.test', ?, ?)", now, now).run();
  await q("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, is_active, created_at, updated_at) VALUES ('r_fx', ?, ?, 'health_factor', '{}', 1, ?, ?)", target.id, target.address, now, now).run();
  await q("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c_fx', ?, 'telegram', '12345', 1, ?)", target.id, now).run();
  await q("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d_fx', 'r_fx', 'c_fx', ?, ?, 'failed', '{\"text\":\"hi\"}')", target.id, now).run();
  // A legacy row written before migration 0028.
  await q("INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, created_at) VALUES ('legacy1', ?, ?, 'user.suspend', 'user', ?, 1)", admin.id, admin.address, target.id).run();

  const A = { cookie: admin.cookie };
  const userPath = `/api/admin/users/${target.id}`;

  // ---- support view: the deliveries list shows where, never secrets or tenant content (S03 #759 task 19)
  {
    const HOOK = "https://hooks.example.test/services/T000/B000/fixtureSecretToken?sig=fixtureSig";
    await q("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, secret, created_at) VALUES ('c_fx_hook', ?, 'webhook', ?, 1, 'whsec_fixture', ?)", target.id, HOOK, now).run();
    await q("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('c_fx_mail', ?, 'email', 'tenant.private@example.test', 1, ?)", target.id, now).run();
    await q("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, error_message) VALUES ('d_fx_hook', 'r_fx', 'c_fx_hook', ?, ?, 'failed', '{\"text\":\"tenant position 123.45 USDC\"}', ?)", target.id, now, `POST ${HOOK} returned 500`).run();
    await q("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d_fx_mail', 'r_fx', 'c_fx_mail', ?, ?, 'sent', '{\"text\":\"tenant position 123.45 USDC\"}')", target.id, now).run();
    const list = await call("/api/admin/alerts/deliveries?limit=50", A);
    const raw = JSON.stringify(list.json);
    const byId = Object.fromEntries((list.json.deliveries || []).map((d) => [d.id, d]));
    check("support view: the deliveries list answers 200 with the fixture rows", list.status === 200 && byId.d_fx_hook && byId.d_fx_mail && byId.d_fx, list.status);
    check("support view: no webhook token, signature or channel secret in the response",
      !/fixtureSecretToken|fixtureSig|whsec_fixture|"secret"/.test(raw), raw.slice(0, 400));
    check("support view: no tenant alert content (payload_json) in the response",
      !/payload_json|tenant position/.test(raw), raw.slice(0, 400));
    check("support view: destinations are masked but still say where it went",
      byId.d_fx_hook?.destination === "https://hooks.example.test/…" && byId.d_fx_mail?.destination === "t…@example.test" && byId.d_fx?.destination === "…2345",
      [byId.d_fx_hook?.destination, byId.d_fx_mail?.destination, byId.d_fx?.destination]);
    check("support view: a URL quoted in error text keeps only its origin",
      byId.d_fx_hook?.error_message === "POST https://hooks.example.test/… returned 500", byId.d_fx_hook?.error_message);
    const anon = await call("/api/admin/alerts/deliveries");
    check("support view: without an admin session the list is refused", anon.status === 401 || anon.status === 403, anon.status);
    await q("DELETE FROM alert_deliveries WHERE id IN ('d_fx_hook','d_fx_mail')").run();
    await q("DELETE FROM alert_channels WHERE id IN ('c_fx_hook','c_fx_mail')").run();
  }
  const subPath = `/api/admin/subscriptions/${target.id}`;

  // ---- critical without a reason: 400, nothing changes, nothing recorded ----
  const noReason = [
    ["PATCH user suspend", userPath, "PATCH", { suspended: true }],
    ["PATCH sub tier", subPath, "PATCH", { tier: "plus" }],
    ["POST sub cancel", subPath + "/cancel", "POST", { atPeriodEnd: true }],
    ["POST sub refund", subPath + "/refund", "POST", {}],
    ["DELETE lead", "/api/admin/leads/lead%40example.test", "DELETE", {}],
    ["POST retention", "/api/admin/retention/run", "POST", {}],
  ];
  const c0 = await auditCount(); const x0 = external.length;
  for (const [label, path, method, body] of noReason) {
    const r = await call(path, { ...A, method, body });
    check(`no reason: ${label} → 400 reason_required`, r.status === 400 && r.json?.error === "reason_required", [r.status, r.json]);
  }
  const blank = await call(userPath, { ...A, method: "PATCH", body: { suspended: true, reason: "   " } });
  check("no reason: whitespace-only reason is refused", blank.status === 400, blank.status);
  check("no reason: nothing was recorded and no external call was made",
    (await auditCount()) === c0 && external.length === x0, [await auditCount(), c0, external.slice(x0)]);
  const untouched = await first("SELECT u.suspended_at, s.tier, s.status FROM users u JOIN subscriptions s ON s.user_id = u.id WHERE u.id = ?", target.id);
  check("no reason: targets unchanged", untouched.suspended_at === null && untouched.tier === "pro" && untouched.status === "active", untouched);
  check("no reason: the lead still exists", !!(await first("SELECT 1 AS x FROM chatbot_leads WHERE email='lead@example.test'")), null);

  // ---- audit store down: every mutation refused, target unchanged ------------
  breakAudit();
  const down = [
    ["user suspend", userPath, "PATCH", { suspended: true, reason: "fixture" }],
    ["user note", userPath, "PATCH", { note: "fixture" }],
    ["sub tier", subPath, "PATCH", { tier: "plus", reason: "fixture" }],
    ["sub cancel", subPath + "/cancel", "POST", { reason: "fixture" }],
    ["sub refund", subPath + "/refund", "POST", { chargeId: "ch_fixture", reason: "fixture" }],
    ["alert replay", "/api/admin/alerts/deliveries/d_fx/replay", "POST", {}],
    ["lead opt-out", "/api/admin/leads/lead%40example.test", "PATCH", { optOut: true }],
    ["lead delete", "/api/admin/leads/lead%40example.test", "DELETE", { reason: "fixture" }],
    ["retention", "/api/admin/retention/run", "POST", { reason: "fixture" }],
  ];
  const x1 = external.length;
  for (const [label, path, method, body] of down) {
    const r = await call(path, { ...A, method, body });
    check(`audit store down: ${label} → 503 audit_unavailable`, r.status === 503 && r.json?.error === "audit_unavailable", [r.status, r.json]);
  }
  healAudit();
  const after = await first("SELECT u.suspended_at, s.tier, s.status FROM users u JOIN subscriptions s ON s.user_id = u.id WHERE u.id = ?", target.id);
  check("audit store down: user and subscription unchanged", after.suspended_at === null && after.tier === "pro" && after.status === "active", after);
  const lead = await first("SELECT marketing_opt_out FROM chatbot_leads WHERE email='lead@example.test'");
  check("audit store down: lead neither opted out nor deleted", lead && lead.marketing_opt_out === 0, lead);
  check("audit store down: no note written, no delivery replayed",
    (await first("SELECT COUNT(*) AS n FROM admin_notes")).n === 0 &&
    (await first("SELECT COUNT(*) AS n FROM alert_deliveries")).n === 1, null);
  check("audit store down: no Stripe or Telegram call was made", external.length === x1, external.slice(x1));
  check("audit store down: the next request after recovery succeeds",
    (await call(userPath, { ...A, method: "PATCH", body: { note: "after recovery" } })).status === 200, null);

  // ---- every mutating route: exactly the expected audit rows ------------------
  async function expectRows(label, fn, spec) {
    const s = await head();
    const r = await fn();
    const got = await newRows(s);
    check(`${label} → ${spec.status}`, r.status === spec.status, [r.status, r.json]);
    const outcomes = got.map((g) => g.outcome).join(",");
    check(`${label}: rows ${spec.outcomes.join(",")}`, outcomes === spec.outcomes.join(","), got.map((g) => [g.action, g.outcome]));
    check(`${label}: each row carries actor, scope, action, before/after, time, request id, outcome, chain`,
      got.length && got.every((g, i) => wellFormed(g, spec.action, spec.outcomes[i])), got[0]);
    if (got.length === 2) {
      check(`${label}: completion row points at its intent and shares the request id`,
        got[1].completes_id === got[0].id && got[1].request_id === got[0].request_id, [got[0].id, got[1].completes_id]);
    }
    if (spec.reason) check(`${label}: reason stored`, got.every((g) => g.reason === spec.reason), got.map((g) => g.reason));
    return got;
  }
  await q("INSERT INTO step_up_grants (id, principal_id, wallet_address, action, payload_digest, method_class, nonce, statement, status, challenge_issued_at, challenge_expires_at) VALUES ('su_fx', ?, ?, 'roles.grant', 'd', 'wallet_signature', 'n', 's', 'verified', 1, 2)", target.id, "0x" + "1".repeat(40)).run();
  await expectRows("PATCH user (suspend)", () => call(userPath, { ...A, method: "PATCH", body: { suspended: true, reason: "fixture: abuse report" } }),
    { status: 200, action: "user.patch", outcomes: ["succeeded"], reason: "fixture: abuse report" });
  check("a suspension also ends the account's open confirmations", (await first("SELECT status FROM step_up_grants WHERE id = 'su_fx'")).status === "cancelled");
  const sus = await first("SELECT suspended_at FROM users WHERE id = ?", target.id);
  check("PATCH user (suspend): the change landed with its row", sus.suspended_at > 0, sus);
  await expectRows("PATCH user (note only, routine, no reason needed)", () => call(userPath, { ...A, method: "PATCH", body: { note: "routine note" } }),
    { status: 200, action: "user.note", outcomes: ["succeeded"] });
  await expectRows("PATCH subscription tier", () => call(subPath, { ...A, method: "PATCH", body: { tier: "plus", reason: "fixture: goodwill" } }),
    { status: 200, action: "sub.tier_override", outcomes: ["succeeded"], reason: "fixture: goodwill" });
  await expectRows("POST cancel", () => call(subPath + "/cancel", { ...A, method: "POST", body: { atPeriodEnd: true, reason: "fixture: request" } }),
    { status: 200, action: "sub.cancel", outcomes: ["intent", "succeeded"], reason: "fixture: request" });
  // A fake credential arriving as input must be redacted wherever it lands.
  const refundRows = await expectRows("POST refund", () => call(subPath + "/refund", { ...A, method: "POST", body: { chargeId: FAKE_CRED, amountCents: 1500, reason: "fixture: duplicate charge" } }),
    { status: 200, action: "sub.refund", outcomes: ["intent", "succeeded"], reason: "fixture: duplicate charge" });
  check("redaction: the fake credential is replaced by a reference id in the stored row",
    refundRows.every((r) => !JSON.stringify(r).includes(FAKE_CRED)) && /redacted:[0-9a-f]{12}/.test(refundRows[0].after_json), refundRows[0].after_json);
  stripeFails = true;
  await expectRows("POST cancel when Stripe fails (502)", () => call(subPath + "/cancel", { ...A, method: "POST", body: { atPeriodEnd: false, reason: "fixture: retry" } }),
    { status: 502, action: "sub.cancel", outcomes: ["intent", "failed"] });
  stripeFails = false;
  check("Stripe failure: subscription row not changed by the failed cancel",
    (await first("SELECT status FROM subscriptions WHERE user_id = ?", target.id)).status === "active", null);
  {
    // A replay goes only where a live alert may go.
    const replay = (id = "d_fx") => call(`/api/admin/alerts/deliveries/${id}/replay`, { ...A, method: "POST", body: {} });
    const offered = async () => (await call("/api/admin/alerts/deliveries", A)).json.deliveries.find((d) => d.id === "d_fx").can_replay;
    const x = external.length;
    await q("UPDATE users SET suspended_at = 1 WHERE id = ?", target.id).run();
    const susp = await replay(), o1 = await offered();
    await q("UPDATE users SET suspended_at = NULL WHERE id = ?", target.id).run();
    await q("UPDATE alert_channels SET is_verified = 0 WHERE id = 'c_fx'").run();
    const unv = await replay(), o2 = await offered();
    await q("UPDATE alert_channels SET is_verified = 1 WHERE id = 'c_fx'").run();
    await q("UPDATE alert_deliveries SET status = 'deferred' WHERE id = 'd_fx'").run();
    const held = await replay(), o3 = await offered();
    await q("UPDATE alert_deliveries SET status = 'failed' WHERE id = 'd_fx'").run();
    check("replay is refused for a suspended member, an unverified channel and an alert still held", susp.json.error === "user_suspended" && unv.json.error === "channel_not_verified" &&
      held.json.error === "not_finished" && [susp, unv, held].every((r) => r.status === 409) && external.length === x, [susp.json, unv.json, held.json]);
    check("…and the list does not offer it", !o1 && !o2 && !o3 && (await offered()), [o1, o2, o3]);
    // What the scan stores: figures, no words. And a refusal by Telegram is not a delivery.
    await q("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('d_fig', 'r_fx', 'c_fx', ?, 1, 'failed', '{\"kind\":\"health_factor\",\"reason\":\"x\",\"snapshot\":{\"hf\":1.23,\"threshold\":1.5,\"direction\":\"below\"}}')", target.id).run();
    const real = globalThis.fetch, texts = [];
    let answer = () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    globalThis.fetch = async (u, i) => { if (!/telegram/.test(String(u))) return real(u, i); texts.push(String(i?.body)); return answer(); };
    const good = await replay("d_fig");
    answer = () => new Response(JSON.stringify({ ok: false, description: "chat not found" }), { status: 400 });
    const bad = await replay("d_fig");
    answer = () => { throw new Error("socket closed"); };
    const lost = await replay("d_fig");
    globalThis.fetch = real;
    const stored = (r) => first("SELECT status, reason, delivered_at FROM alert_deliveries WHERE id = ?", r.json.delivery_id);
    check("replay writes the alert again from its stored figures", good.json.success === true && /1\.23/.test(texts[0]) && !/no body/.test(texts[0]), [good.json, texts[0]]);
    check("replay: a refusal is recorded as failed, a lost answer as unknown", bad.json.success === false && (await stored(bad)).status === "failed" && (await stored(bad)).delivered_at == null &&
      lost.json.success === false && (await stored(lost)).reason === "outcome_unknown", [bad.json, lost.json]);
    const n = external.length, second = await replay(lost.json.delivery_id);
    check("replay: a lost answer is settled first, never sent again blindly", second.status === 409 && second.json.error === "outcome_unknown" && external.length === n &&
      (await call("/api/admin/alerts/deliveries", A)).json.deliveries.some((d) => d.id === lost.json.delivery_id && d.can_reconcile && !d.can_replay), second);
    await q("DELETE FROM alert_deliveries WHERE rule_id = 'r_fx' AND id <> 'd_fx'").run();
  }
  await expectRows("POST alert replay (routine, external)", () => call("/api/admin/alerts/deliveries/d_fx/replay", { ...A, method: "POST", body: {} }),
    { status: 200, action: "alert.replay", outcomes: ["intent", "succeeded"] });
  // #757: a send whose outcome nobody knows is reconciled by a person, never sent again blindly.
  {
    const add = (id, status, firedAt) => q("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, event_id, reason, error_message) VALUES (?, 'r_fx', 'c_fx', ?, ?, ?, '{\"text\":\"tenant text\"}', 'r_fx:0', 'outcome_unknown', 'outcome_unknown:timeout')", id, target.id, firedAt, status).run();
    const old = Date.now() - 3600_000, path = (id, act) => `/api/admin/alerts/deliveries/${id}/${act}`;
    const row = (id) => first("SELECT status, reason, error_message, delivered_at FROM alert_deliveries WHERE id = ?", id);
    await add("d_open", "sending", old); await add("d_open2", "sending", old); await add("d_live", "sending", Date.now());
    const x = external.length, post = (id, body, act = "reconcile") => call(path(id, act), { ...A, method: "POST", body });
    const list = (await call("/api/admin/alerts/deliveries?status=sending", A)).json.deliveries;
    check("uncertain send: the list offers reconciling only once the live send's lease is over", list.length === 3 && list.every((d) => d.can_reconcile === (d.id !== "d_live")), list);
    check("uncertain send: the list calls its outcome unknown and offers no replay", list.every((d) => d.outcome_unknown === (d.id !== "d_live") && d.can_replay === false), list);
    const blind = await post("d_open", { reason: "fixture" }, "replay");
    check("uncertain send: replay is refused", blind.status === 409 && blind.json.error === "outcome_unknown", blind);
    const h = await head();
    const refusals = [[await post("d_open", { outcome: "sent", reason: "x" }), 400, "outcome_invalid"], [await post("d_open", { outcome: "toString", reason: "x" }), 400, "outcome_invalid"], [await post("d_open", { outcome: "delivered" }), 400, "reason_required"],
      [await post("d_live", { outcome: "delivered", reason: "x" }), 409, "still_sending"], [await post("d_fx", { outcome: "delivered", reason: "x" }), 409, "outcome_already_known"], [await post("nope", { outcome: "delivered", reason: "x" }), 404, "delivery_not_found"]];
    check("reconcile: wrong outcome, no reason, a live send, a known outcome and an unknown id are refused", refusals.every(([r, s, e]) => r.status === s && r.json.error === e), refusals.map(([r]) => [r.status, r.json]));
    check("reconcile: a refusal changes nothing and writes no audit row", (await row("d_open")).status === "sending" && (await head()) === h, null);
    breakAudit();
    const down = await post("d_open", { outcome: "delivered", reason: "x" });
    healAudit();
    check("reconcile: without the audit store nothing is recorded", down.status === 503 && (await row("d_open")).status === "sending", down);
    await expectRows("POST alert reconcile (delivered)", () => post("d_open", { outcome: "delivered", reason: "fixture: receiver log shows it" }),
      { status: 200, action: "alert.reconcile", outcomes: ["succeeded"], reason: "fixture: receiver log shows it" });
    const a = await first("SELECT target_id, actor_id, after_json FROM admin_audit_log WHERE action = 'alert.reconcile' ORDER BY chain_seq DESC LIMIT 1");
    check("reconcile: the audit row names the actor, the delivery and the original event, and no tenant text or destination", a.target_id === "d_open" && !!a.actor_id && JSON.parse(a.after_json).event_id === "r_fx:0" && !/12345|tenant text/.test(JSON.stringify(a)), a);
    const done = await row("d_open");
    check("reconcile: delivered becomes sent, with no invented delivery time", done.status === "sent" && done.reason === "confirmed_delivered" && done.delivered_at === null && done.error_message === null, done);
    const race = await Promise.all([post("d_open2", { outcome: "delivered", reason: "a" }), post("d_open2", { outcome: "not_delivered", reason: "b" })]);
    const rows = await first("SELECT COUNT(*) AS n FROM admin_audit_log WHERE action = 'alert.reconcile' AND target_id = 'd_open2' AND outcome = 'succeeded'");
    check("reconcile: two people at once, one outcome and one audit row", race.map((r) => r.status).sort().join() === "200,409" && rows.n === 1, [race.map((r) => r.json), rows]);
    await add("d_dig1", "sending", old); await add("d_dig2", "sending", old); await q("UPDATE alert_deliveries SET message_id = 'msg_fx' WHERE id IN ('d_dig1','d_dig2')").run();
    const dig = await post("d_dig1", { outcome: "not_delivered", reason: "fixture" });
    check("reconcile: a digest is one message, so both of its alerts are settled", dig.json.alerts === 2 && (await row("d_dig1")).status === "failed" && (await row("d_dig2")).reason === "confirmed_not_delivered", dig);
    await add("d_held", "sending", old); await q("UPDATE alert_deliveries SET claimed_at = ? WHERE id = 'd_held'", Date.now()).run();
    check("reconcile: an alert held overnight and being sent now is still sending", (await post("d_held", { outcome: "delivered", reason: "x" })).json.error === "still_sending");
    check("reconcile: nothing was sent", external.length === x, external.slice(x));
    await q("DELETE FROM alert_deliveries WHERE id IN ('d_open','d_open2','d_live','d_dig1','d_dig2','d_held')").run();
  }
  await expectRows("PATCH lead opt-out (routine)", () => call("/api/admin/leads/lead%40example.test", { ...A, method: "PATCH", body: { optOut: true } }),
    { status: 200, action: "lead.opt_out", outcomes: ["succeeded"] });
  // The advisors' start form takes any address without proving who owns it.
  const again = [await call("/api/chatbot/consent", { method: "POST", body: { email: "lead@example.test", marketing: true } }),
    await call("/api/chatbot/consent", { method: "POST", body: { email: "lead@example.test", consent: true } })];
  check("lead opt-out: the public form cannot undo it, and does not say so",
    again.every((r) => r.status === 200) && again[0].text === again[1].text && (await first("SELECT marketing_opt_out FROM chatbot_leads WHERE email='lead@example.test'")).marketing_opt_out === 1, again.map((r) => [r.status, r.text]));
  await expectRows("DELETE lead", () => call("/api/admin/leads/lead%40example.test", { ...A, method: "DELETE", body: { reason: "fixture: erasure request" } }),
    { status: 200, action: "lead.delete", outcomes: ["succeeded"], reason: "fixture: erasure request" });
  check("DELETE lead: the lead is gone", !(await first("SELECT 1 AS x FROM chatbot_leads WHERE email='lead@example.test'")), null);
  const auditBefore = await auditCount();
  await expectRows("POST retention run", () => call("/api/admin/retention/run", { ...A, method: "POST", body: { reason: "fixture: monthly" } }),
    { status: 200, action: "retention.run", outcomes: ["intent", "succeeded"], reason: "fixture: monthly" });
  check("retention: the prune deletes no audit row (including the 1970 legacy row)",
    (await auditCount()) === auditBefore + 2 && !!(await first("SELECT 1 AS x FROM admin_audit_log WHERE id='legacy1'")), null);

  // ---- coverage: every mutating admin handler goes through recordAudited ------
  const handlerSrc = fs.readdirSync("worker/handlers/admin").map((f) => [f, fs.readFileSync("worker/handlers/admin/" + f, "utf8")]);
  // Every exported admin handler is named in exactly one group, so a new one
  // fails here until someone says how it is audited.
  const READS = ["UsersList", "UserDetail", "IncidentsRead", "UniverseRead", "UniversePreview", "OwnerStatus", "SubsList", "ProviderRegistry",
    "Health", "NodesList", "NodeDetail", "Evidence", "CredentialInventory", "AuditList", "ModelsRead", "RolesList", "RolesMe", "ConsoleRead", "LeadsList", "AlertDeliveries", "CorrectionsQueue"];
  const DIRECT = ["UserPatch", "SubCancel", "SubRefund", "SubPatch", "UniverseChange", "ComputeImport", "RetentionRun", "Backfill", "LeadPatch", "LeadDelete", "AlertReplay", "AlertReconcile", "CorrectionDecision"];
  // Committed with commitAudited inside worker/lib (roles, owner, endpoint and credential modules).
  const IN_LIB = ["RoleGrant", "RoleChange", "RoleRevoke", "RoleRevokeAll", "OwnerBootstrap", "RecoveryRequest", "RecoveryVerify", "RecoveryCancel", "RecoveryComplete",
    "NodeRegister", "NodeTransition", "CredentialAdd", "CredentialOperation"];
  // A person's own step-up challenge (#242) changes no other record;
  // step_up_grants is its own log, and the consumption is audited with the
  // stepped-up mutation.
  const SELF_STATE = ["StepUpChallenge", "StepUpVerify", "StepUpCancel"];
  // Dispatchers that only choose one of the handlers above.
  const DISPATCH = ["Governance"];
  const exported = handlerSrc.flatMap(([f, src]) => [...src.matchAll(/export async function handleAdmin(\w+)\(/g)].map((m) => [f, m[1], src]));
  const groups = [...READS, ...DIRECT, ...IN_LIB, ...SELF_STATE, ...DISPATCH];
  check(`coverage: all ${exported.length} admin handlers are classified once`, new Set(groups).size === groups.length
    && JSON.stringify(exported.map(([, n]) => n).sort()) === JSON.stringify([...groups].sort()),
    { unclassified: exported.map(([, n]) => n).filter((n) => !groups.includes(n)), gone: groups.filter((n) => !exported.some(([, e]) => e === n)) });
  // A handler's own code, up to the next export or, for a thin wrapper, its file.
  const unaudited = exported.filter(([, n]) => DIRECT.includes(n)).filter(([, , src]) => !src.includes("recordAudited(")).map(([f, n]) => `${f}:${n}`);
  const libSrc = ["roles", "owner"].map((f) => fs.readFileSync(`worker/lib/${f}.js`, "utf8"));
  check(`coverage: the ${DIRECT.length} handlers that write themselves commit through recordAudited`, unaudited.length === 0, unaudited);
  check("coverage: the role and owner modules commit through commitAudited", libSrc.every((src) => src.includes("commitAudited(")), null);
  const writesInRead = exported.filter(([, n]) => READS.includes(n)).filter(([, n, src]) => {
    const body = src.slice(src.indexOf(`function handleAdmin${n}(`)); const end = body.indexOf("\nexport ", 1);
    return /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/.test(end < 0 ? body : body.slice(0, end));
  }).map(([f, n]) => `${f}:${n}`);
  check("coverage: no handler classed as a read contains a write statement", writesInRead.length === 0, writesInRead);
  check("coverage: no admin handler uses the best-effort auditLog", handlerSrc.every(([, src]) => !/\bauditLog\(/.test(src)), null);

  // ---- redaction: unit level ----------------------------------------------------
  const red = redact("sub.refund", { charge_id: "whsec_abcdefgh123", amount_cents: 5, refund_id: "Bearer abcdefghijkl", secret: FAKE_CRED, extra: FAKE_CRED });
  check("redaction: fields outside the allowlist are dropped", !("secret" in red) && !("extra" in red), red);
  check("redaction: webhook secrets and bearer tokens become references", /^redacted:/.test(red.charge_id) && /^redacted:/.test(red.refund_id) && red.amount_cents === 5, red);
  check("redaction: the same secret maps to the same reference (correlatable)",
    redact("sub.refund", { charge_id: FAKE_CRED }).charge_id === redact("sub.refund", { charge_id: FAKE_CRED }).charge_id, null);

  // ---- redaction: text a person typed, through the real route -------------------
  const typed = "fixture: key " + FAKE_CRED + " was pasted here";
  const pasted = await call(userPath, { ...A, method: "PATCH", body: { suspended: false, reason: typed, note: typed } });
  const stored = [(await first("SELECT reason AS t FROM admin_audit_log WHERE reason LIKE '%was pasted here'")), (await first("SELECT body AS t FROM admin_notes WHERE body LIKE '%was pasted here'"))];
  check("redaction: a credential typed into a reason or a note is stored as a reference, the rest is kept",
    pasted.status === 200 && stored.every((r) => r && /^fixture: key redacted:[0-9a-f]{12} was pasted here$/.test(r.t)), { status: pasted.status, stored });
  check("redaction: an ordinary reason is stored as typed", redactText("refund per ticket 4512, 0x" + "ab".repeat(20)) === "refund per ticket 4512, 0x" + "ab".repeat(20), null);

  // ---- the read endpoint: reason shown, legacy rows not backfilled, nothing secret
  const list = await call("/api/admin/audit?limit=500&verify=1", A);
  check("GET /api/admin/audit → 200", list.status === 200, list.status);
  check("GET /api/admin/audit: the fake credential appears in no response", !list.text.includes(FAKE_CRED), null);
  const legacy = list.json.entries.find((e) => e.id === "legacy1");
  check("GET /api/admin/audit: every row says whether its actor has a wallet, and none is an empty string",
    list.json.entries.every((e) => ["present", "none", "system"].includes(e.actor_wallet_status) && e.actor_wallet !== ""), null);
  check("legacy row: recorded:false and null reason/outcome/scope (never guessed)",
    legacy && legacy.recorded === false && legacy.reason === null && legacy.outcome === null && legacy.scope_env === null, legacy);
  check("GET /api/admin/audit: reasons are returned for display", list.json.entries.some((e) => e.reason === "fixture: monthly"), null);
  check("chain: verifier passes over the untouched store", list.json.chain && list.json.chain.ok && list.json.chain.checked >= 14, list.json.chain);
  const nonAdmin = await call("/api/admin/audit", { cookie: target.cookie });
  check("GET /api/admin/audit: non-admin gets no rows", nonAdmin.status !== 200 && !nonAdmin.text.includes("entries"), nonAdmin.status);

  // ---- append-only ----------------------------------------------------------------
  let refused = 0;
  try { db.db.prepare("UPDATE admin_audit_log SET reason = 'x' WHERE chain_seq = 1").run(); } catch (e) { refused += /append_only/.test(e.message); }
  try { db.db.prepare("DELETE FROM admin_audit_log WHERE chain_seq = 1").run(); } catch (e) { refused += /append_only/.test(e.message); }
  check("append-only: UPDATE and DELETE on admin_audit_log are refused", refused === 2, refused);

  // ---- tamper evidence: someone with raw DB access edits and deletes --------------
  const all = await rows("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq");
  check("chain: offline verifier agrees with the endpoint", verifyAuditChain(all).ok, verifyAuditChain(all).problems);
  const edited = all.map((r) => r.chain_seq === 3 ? { ...r, reason: "rewritten" } : r);
  const ve = verifyAuditChain(edited);
  check("chain: an edited row is detected", !ve.ok && ve.problems.some((p) => p.seq === 3 && p.kind === "edited"), ve.problems);
  const deleted = all.filter((r) => r.chain_seq !== 5);
  const vd = verifyAuditChain(deleted);
  check("chain: a deleted row is detected", !vd.ok && vd.problems.some((p) => p.seq === 5 && p.kind === "missing"), vd.problems);
  const rehashed = all.map((r) => r.chain_seq === 4 ? (() => { const x = { ...r, reason: "forged" }; x.row_hash = rowHash(x); return x; })() : r);
  const vr = verifyAuditChain(rehashed);
  check("chain: an edit that re-hashes its own row still breaks the next link", !vr.ok && vr.problems.some((p) => p.seq === 5 && p.kind === "broken_link"), vr.problems);
  db.exec("DROP TRIGGER trg_admin_audit_no_delete");
  db.exec("DELETE FROM admin_audit_log WHERE chain_seq = 2");
  const viaApi = await call("/api/admin/audit?verify=1", A);
  check("chain: the endpoint reports a row deleted directly in the database",
    viaApi.json.chain && !viaApi.json.chain.ok && viaApi.json.chain.problems.some((p) => p.seq === 2 && p.kind === "missing"), viaApi.json.chain);

  // ---- concurrent writers keep one linear chain -----------------------------------
  const fresh = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test" };
  const actor = { id: "fixture-admin", primary_wallet: "0x" + "00".repeat(20) };
  const mk = (i) => buildAuditRow(fresh, { actor, action: "lead.opt_out", targetId: "t" + i, after: { marketing_opt_out: 1 } });
  await Promise.all([0, 1, 2].map((i) => commitAudited(fresh, mk(i))));
  const freshRows = (await fresh.HEALTH_DB.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
  check("concurrency: three simultaneous writes take seq 1,2,3 and verify",
    freshRows.map((r) => r.chain_seq).join() === "1,2,3" && verifyAuditChain(freshRows).ok, freshRows.map((r) => r.chain_seq));

  // ---- walletless and system actors: actor_wallet is null with a status (#236) ------------------
  {
    const wenv = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test" };
    const wdb = wenv.HEALTH_DB;
    const walletless = { id: "fixture-walletless-user", primary_wallet: null };
    const system = SYSTEM_EXPIRY_ACTOR;
    const withWallet = { id: "fixture-admin", primary_wallet: "0x" + "11".repeat(20) };
    const mkRow = (actor, i) => buildAuditRow(wenv, { actor, action: "lead.opt_out", targetId: "w" + i, after: { marketing_opt_out: 1 } });
    check("actor wallet: a walletless actor's row is built with actor_wallet null, never \"\"", mkRow(walletless, 0).actor_wallet === null, mkRow(walletless, 0).actor_wallet);
    check("actor wallet: a system actor's row is built with actor_wallet null (system:expiry has no wallet)",
      system.primary_wallet === null && mkRow(system, 0).actor_wallet === null, mkRow(system, 0).actor_wallet);
    check("actor wallet: status is present / system / none",
      actorWalletStatus(withWallet) === "present" && actorWalletStatus(system) === "system" && actorWalletStatus(walletless) === "none"
        && actorWalletStatus({ actor_id: "system:guard", actor_wallet: "" }) === "system", null);
    // Before the proposed migration: the column is NOT NULL (0009), so the legacy encoding is kept.
    await commitAudited(wenv, mkRow(walletless, 1));
    await commitAudited(wenv, mkRow(system, 2));
    await commitAudited(wenv, mkRow(withWallet, 3));
    let wrows = (await wdb.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
    check("before the migration: a missing wallet is stored as \"\" (column NOT NULL) and the chain verifies",
      wrows[0].actor_wallet === "" && wrows[1].actor_wallet === "" && verifyAuditChain(wrows).ok, wrows.map((r) => r.actor_wallet));
    check("before the migration: readers see null with a status (presentAuditRow)",
      presentAuditRow(wrows[0]).actor_wallet === null && presentAuditRow(wrows[0]).actor_wallet_status === "none"
        && presentAuditRow(wrows[1]).actor_wallet_status === "system" && presentAuditRow(wrows[2]).actor_wallet === withWallet.primary_wallet
        && presentAuditRow(wrows[2]).actor_wallet_status === "present", wrows.map(presentAuditRow).map((r) => [r.actor_wallet, r.actor_wallet_status]));
    // The proposed migration, on top of the real migrations.
    const count = wrows.length;
    wdb.db.exec(fs.readFileSync("test/fixtures/admin-audit/proposed-actor-wallet-nullable.sql", "utf8"));
    forgetAuditSchema(wdb);
    const col = wdb.db.prepare("PRAGMA table_info(admin_audit_log)").all().find((c) => c.name === "actor_wallet");
    check("proposed migration: actor_wallet accepts NULL", Number(col.notnull) === 0, col);
    const objs = wdb.db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'admin_audit_log' AND type <> 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((o) => o.type + ":" + o.name).join();
    check("proposed migration: the five indexes and both append-only triggers are re-created",
      objs === "index:idx_admin_audit_actor,index:idx_admin_audit_chain_seq,index:idx_admin_audit_completes,index:idx_admin_audit_created,index:idx_admin_audit_target,trigger:trg_admin_audit_no_delete,trigger:trg_admin_audit_no_update", objs);
    const kept = (await wdb.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
    check("proposed migration: every row kept unchanged, and the chain still verifies",
      kept.length === count && JSON.stringify(kept) === JSON.stringify(wrows) && verifyAuditChain(kept).ok, kept.length);
    let blocked = 0;
    for (const sql of ["UPDATE admin_audit_log SET reason = 'x' WHERE chain_seq = 1", "DELETE FROM admin_audit_log WHERE chain_seq = 1"]) {
      try { wdb.db.exec(sql); } catch (e) { if (/append_only/.test(e.message)) blocked++; }
    }
    check("proposed migration: the table is still append-only (UPDATE and DELETE refused)", blocked === 2, blocked);
    await commitAudited(wenv, mkRow(walletless, 4));
    await commitAudited(wenv, mkRow(system, 5));
    await commitAudited(wenv, mkRow(withWallet, 6));
    wrows = (await wdb.prepare("SELECT * FROM admin_audit_log ORDER BY chain_seq").all()).results;
    check("after the migration: walletless and system rows store NULL, a wallet row stores the wallet",
      wrows[3].actor_wallet === null && wrows[4].actor_wallet === null && wrows[5].actor_wallet === withWallet.primary_wallet, wrows.slice(3).map((r) => r.actor_wallet));
    check("after the migration: one chain verifies across rows written before and after", verifyAuditChain(wrows).ok && wrows.length === 6, verifyAuditChain(wrows).problems);
    check("after the migration: a duplicate chain position is still refused (unique chain_seq)",
      (() => { try { wdb.db.prepare("INSERT INTO admin_audit_log (id, actor_id, action, created_at, chain_seq) VALUES ('dup', 'x', 'lead.opt_out', 1, 1)").run(); return false; } catch { return true; } })(), null);
    check("storedActorWallet: keeps a real wallet whatever the column", (await storedActorWallet(wdb, withWallet.primary_wallet)) === withWallet.primary_wallet, null);
  }

  // ---- owner recovery (#243): ACTIONS rows and trigger guards -----------------------------
  {
    const names = Object.keys(RECOVERY_AUDIT_ACTIONS);
    check("recovery: ACTIONS has owner.recovery_{request,verify,cancel,complete,restore_guard}",
      ["request", "verify", "cancel", "complete", "restore_guard"].every((k) => ACTIONS["owner.recovery_" + k]) && names.length === 5, names);
    for (const a of names) {
      check(`recovery: ACTIONS["${a}"] matches owner.js RECOVERY_AUDIT_ACTIONS (criticality, resource, fields)`,
        JSON.stringify(ACTIONS[a]) === JSON.stringify(RECOVERY_AUDIT_ACTIONS[a]), [ACTIONS[a], RECOVERY_AUDIT_ACTIONS[a]]);
    }
    const renv = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "test" };
    const actor = { id: "u_fx_recovery", primary_wallet: "0x" + "ab".repeat(20), role: "recovery_beneficiary" };
    const row = recoveryAuditRow(renv, { actor, action: "owner.recovery_request", targetId: "rcv_fx", before: null,
      after: { kind: "lost_key", status: "requested", beneficiary_id: actor.id, record_ref: "fake-private-record", note: "dropped" }, reason: "fixture", now: 1 });
    check("recovery: a row keeps only its allowlisted fields (no record reference, no free text)",
      row.action === "owner.recovery_request" && row.criticality === "critical" && row.target_type === "owner_recovery"
        && JSON.stringify(JSON.parse(row.after_json)) === JSON.stringify({ kind: "lost_key", beneficiary_id: actor.id, status: "requested" }), row.after_json);
    await commitAudited(renv, row);
    check("recovery: the row commits and the chain verifies", verifyAuditChain((await renv.HEALTH_DB.prepare("SELECT * FROM admin_audit_log").all()).results).ok);
    // Each recovery trigger message is refused as its own 409, with nothing written.
    const gdb = renv.HEALTH_DB;
    gdb.db.exec("CREATE TABLE fx_guard (k TEXT)");
    for (const code of ["recovery_not_ready", "recovery_closed", "recovery_binding_immutable"]) {
      check(`recovery: ${code} is a declared audit guard (409)`, AUDIT_GUARDS.some((g) => g.code === code && g.status === 409), AUDIT_GUARDS);
      gdb.db.exec(`CREATE TRIGGER fx_guard_t BEFORE INSERT ON fx_guard BEGIN SELECT RAISE(ABORT, '${code}'); END;`);
      const before = (await gdb.prepare("SELECT COUNT(*) n FROM admin_audit_log").first()).n;
      let err = null;
      try { await commitAudited(renv, recoveryAuditRow(renv, { actor, action: "owner.recovery_complete", targetId: "rcv_fx", before: null, after: { status: "completed" }, reason: "fixture", now: 2 }),
        [gdb.prepare("INSERT INTO fx_guard (k) VALUES ('x')")]); } catch (e) { err = e; }
      const after = (await gdb.prepare("SELECT COUNT(*) n FROM admin_audit_log").first()).n;
      check(`recovery: a trigger raising ${code} → AuditError ${code} (409), no audit row and no change`,
        err instanceof AuditError && err.code === code && err.status === 409 && after === before
          && (await gdb.prepare("SELECT COUNT(*) n FROM fx_guard").first()).n === 0, [err && err.code, err && err.status, before, after]);
      gdb.db.exec("DROP TRIGGER fx_guard_t");
    }
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
