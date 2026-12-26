import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { createIdentityCookie } from "../worker/handlers/account-session.js";
import { suiteResult } from "./lib/suite-result.mjs";

const origin = "https://example.test";
const db = new D1("./migrations");
const transportKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const env = {
  HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "unit-test",
  ACCOUNT_API_ORIGIN: origin, ACCOUNT_APP_ORIGIN: origin, AUTH_EMAIL_ENABLED: "true",
  GOOGLE_SA_EMAIL: "sender@example.test", GMAIL_SENDER: "sender@example.test", GOOGLE_SA_PRIVATE_KEY: transportKey,
  STRIPE_SECRET_KEY: "unit-test",
};
let delivered;
let deliveryFailure = false;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (raw, options) => {
  const url = new URL(raw);
  if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test", expires_in: 3600 });
  assert.equal(url.hostname, "gmail.googleapis.com");
  const mime = Buffer.from(JSON.parse(options.body).raw, "base64url").toString("utf8");
  delivered = /Enter (\d{8}) in the DeFi Scoring sign-in form/.exec(mime)?.[1];
  assert.ok(delivered);
  if (deliveryFailure === "late") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  if (deliveryFailure === "lost") throw new TypeError("network connection lost");
  return deliveryFailure ? new Response("", { status: 503 }) : Response.json({ id: "fixture" });
};

async function call(path, body, cookie, source = origin, ip = "192.0.2.9") {
  const method = body === undefined ? "GET" : "POST";
  return worker.fetch(new Request(origin + path, {
    method, headers: { origin: source, ...(cookie ? { cookie } : {}), "cf-connecting-ip": ip, "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), env);
}
async function start(email, cookie, intent) {
  const r = await call("/api/auth/email/start", { email, intent }, cookie);
  assert.equal(r.status, 202);
  const { challenge_id } = await r.json();
  return { challenge_id, code: delivered };
}
const verify = (body, cookie) => call("/api/auth/email/verify", body, cookie);
const session = res => res.headers.get("set-cookie").split(";")[0];
const mailbox = "risk@example.test";

try {
  assert.deepEqual(await (await call("/api/auth/methods")).json(), { wallet: true, email: true, google: false });
  env.AUTH_EMAIL_ENABLED = "false";
  assert.equal((await call("/api/auth/email/start", { email: mailbox })).status, 503);
  env.AUTH_EMAIL_ENABLED = "true";
  assert.equal((await call("/api/auth/email/start", { email: "a@example.test\r\nCc: random@example.test" })).status, 400);
  assert.equal((await call("/api/auth/email/start", { email: mailbox }, null, "https://different.test")).status, 403);
  assert.equal((await call("/api/auth/email/start", { email: mailbox, intent: "link" })).status, 403);

  const first = await start(mailbox);
  const [one, two] = await Promise.all([verify(first), verify(first)]);
  assert.deepEqual([one.status, two.status].sort(), [200, 401]);
  const signed = [one, two].find(r => r.status === 200);
  assert.match(signed.headers.get("set-cookie"), /HttpOnly/);
  const cookie = session(signed);
  const me = await (await call("/api/auth/me", undefined, cookie)).json();
  assert.equal(me.user.primary_wallet, null);
  assert.equal(me.user.is_admin, false);
  assert.equal(me.user.email, null, "account email must not opt someone into alerts");
  assert.equal(me.subscription.tier, "free");
  assert.deepEqual(await (await call("/api/auth/identities", undefined, cookie)).json(),
    { success: true, email: true, wallet: false, google: false, email_address: mailbox });
  assert.deepEqual((await (await call("/api/wallets", undefined, cookie)).json()).wallets, []);
  assert.equal((await (await call("/api/billing/portal", {}, cookie)).json()).error, "no_billing_account");
  const exported = await (await call("/api/account/export", undefined, cookie)).json();
  assert.equal(exported.profile.id, me.user.id);
  assert.equal(exported.sign_in_identities[0].subject, mailbox);
  assert.equal((await call("/api/account/export")).status, 401);

  const googleCookie = (await createIdentityCookie(env, new Request(origin), "google", "fixture-sub")).split(";")[0];
  const googleUser = (await (await call("/api/auth/me", undefined, googleCookie)).json()).user;
  // Even matching contact data never lets a mailbox inherit an account.
  await db.prepare("UPDATE users SET email=? WHERE id=?").bind(mailbox, googleUser.id).run();
  assert.notEqual(googleUser.id, me.user.id);
  const conflicting = await start(mailbox, googleCookie, "link");
  assert.equal((await verify(conflicting, googleCookie)).status, 409);
  const linkedMailbox = "linked@example.test";
  const link = await start(linkedMailbox, googleCookie, "link");
  assert.equal((await verify(link, cookie)).status, 403, "link proof is bound to its initiating session");
  const again = await start(linkedMailbox, googleCookie, "link");
  assert.equal((await verify(again, googleCookie)).status, 200);
  const next = await start(linkedMailbox);
  const linked = await verify(next);
  assert.equal((await (await call("/api/auth/me", undefined, session(linked))).json()).user.id, googleUser.id);
  assert.equal((await call("/api/auth/email/start", { email: linkedMailbox })).status, 429);

  const locked = await start("attempts@example.test");
  for (let n = 0; n < 5; n++) {
    const wrong = locked.code === "00000000" ? "00000001" : "00000000";
    assert.equal((await verify({ ...locked, code: wrong })).status, 401);
  }
  assert.equal((await verify(locked)).status, 401);
  const expired = await start("expired@example.test");
  await db.prepare("UPDATE auth_email_challenges SET expires_at = 0 WHERE id = ?").bind(expired.challenge_id).run();
  assert.equal((await verify(expired)).status, 401);
  deliveryFailure = true;
  const failedSend = await call("/api/auth/email/start", { email: "bounce@example.test" });
  assert.equal(failedSend.status, 503);
  assert.equal(await db.prepare("SELECT id FROM auth_email_challenges WHERE email='bounce@example.test'").first(), null);
  // Taken by the mail provider, but not answered in time: the mail arrives, so its code has to work.
  deliveryFailure = "late";
  const late = await call("/api/auth/email/start", { email: "late@example.test" }, undefined, origin, "192.0.2.10");
  assert.equal(late.status, 202);
  assert.equal((await verify({ challenge_id: (await late.json()).challenge_id, code: delivered })).status, 200);
  // A broken connection is reported, as before.
  deliveryFailure = "lost";
  assert.equal((await call("/api/auth/email/start", { email: "lost@example.test" }, undefined, origin, "192.0.2.10")).status, 503);
  deliveryFailure = false;

  await db.prepare("UPDATE sessions SET created_at=0 WHERE user_id=?").bind(googleUser.id).run();
  assert.equal((await call("/api/auth/email/start", { email: mailbox, intent: "link" }, googleCookie)).status, 403);
  const logout = await call("/api/auth/logout", {}, googleCookie);
  assert.equal(logout.status, 200);
  assert.equal((await call("/api/auth/me", undefined, googleCookie)).status, 401);
  // An ordinary mailbox session cannot inherit a privileged role if promoted later.
  await db.prepare("UPDATE users SET is_admin=1 WHERE id=?").bind(me.user.id).run();
  assert.equal((await call("/api/auth/me", undefined, cookie)).status, 401);
  const promoted = await start(mailbox);
  assert.equal((await verify(promoted)).status, 503);
  await db.prepare("UPDATE users SET is_admin=0 WHERE id=?").bind(me.user.id).run();
  const deletion = await call("/api/account/delete", {}, cookie);
  assert.equal(deletion.status, 200);
  assert.equal((await deletion.json()).deleted.account_identities, 1);
  assert.equal((await call("/api/auth/me", undefined, cookie)).status, 401);
  assert.ok(await db.prepare("SELECT id FROM users WHERE id=?").bind(googleUser.id).first());
  console.log("PASS email authentication, walletless account lifecycle and explicit linking");
  suiteResult(1);
} finally {
  globalThis.fetch = originalFetch;
}
