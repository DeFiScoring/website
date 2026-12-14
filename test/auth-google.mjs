// Offline authorization-code flow, with a local RSA signer and real D1 migrations.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { D1 } from "./d1.mjs";
import { googleConfigured } from "../worker/handlers/auth-google.js";
import worker from "../worker/index.js";
import { createIdentityCookie } from "../worker/handlers/account-session.js";
import { suiteResult } from "./lib/suite-result.mjs";

const origin = "https://app.example";
const callback = origin + "/api/auth/google/callback";
const env = {
  ACCOUNT_APP_ORIGIN: origin, ACCOUNT_API_ORIGIN: origin, AUTH_GOOGLE_ENABLED: "true",
  GOOGLE_CLIENT_ID: "fixture.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "fixture-secret",
  SESSION_HMAC_KEY: "fixture-session-secret", HEALTH_DB: new D1("./migrations"),
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = { ...publicKey.export({ format: "jwk" }), use: "sig", alg: "RS256", kid: "fixture" };
const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");

async function begin(sessionCookie = null) {
  const urlPath = "/api/auth/google/start" + (sessionCookie ? "?intent=link" : "");
  const headers = sessionCookie ? { cookie: sessionCookie, "sec-fetch-site": "same-origin" } : {};
  const response = await worker.fetch(new Request(origin + urlPath, { headers }), env);
  assert.equal(response.status, 303);
  const url = new URL(response.headers.get("location"));
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("scope"), "openid email");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), callback);
  const cookie = response.headers.getSetCookie()[0];
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  return {
    params: url.searchParams,
    cookie: [cookie.split(";")[0], sessionCookie].filter(Boolean).join("; "),
  };
}

function finish(flow, query = { code: "fixture-code" }) {
  const url = new URL(callback);
  url.search = new URLSearchParams({ state: flow.params.get("state"), ...query });
  return worker.fetch(new Request(url, { headers: { cookie: flow.cookie } }), env);
}

let nonce, challenge, tokenRequests = 0, overrides = {}, unknownKey = false, badSignature = false;
let redirectFrom = null;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, "manual");
  if (url === redirectFrom) return Response.redirect("https://unexpected.example/", 307);
  if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [key] });
  assert.equal(url, "https://oauth2.googleapis.com/token");
  assert.equal(options.body.get("redirect_uri"), callback);
  assert.equal(options.body.get("code"), "fixture-code");
  assert.equal(options.body.get("client_secret"), env.GOOGLE_CLIENT_SECRET);
  assert.equal(createHash("sha256").update(options.body.get("code_verifier")).digest("base64url"), challenge);
  tokenRequests++;
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, azp: env.GOOGLE_CLIENT_ID,
    exp: now + 3600, iat: now, sub: "subject-17", nonce,
    email: "alice@example.test", email_verified: true, ...overrides,
  };
  const payload = b64({ alg: "RS256", kid: unknownKey ? "different" : key.kid }) + "." + b64(claims);
  const signature = sign("RSA-SHA256", Buffer.from(payload), privateKey);
  if (badSignature) signature[0] ^= 1;
  return Response.json({ id_token: payload + "." + signature.toString("base64url") });
};

async function next(sessionCookie) {
  const flow = await begin(sessionCookie);
  nonce = flow.params.get("nonce");
  challenge = flow.params.get("code_challenge");
  return flow;
}

function assertFailed(response) {
  assert.equal(response.headers.get("location"), origin + "/account/?auth_error=google");
  assert.ok(!response.headers.getSetCookie().some(cookie => cookie.startsWith("ds_session=")));
}

async function signedInUser(flow) {
  const response = await finish(flow);
  const result = flow.params.get("prompt") === "select_account" ? "google_link" : "google";
  assert.equal(response.headers.get("location"), origin + "/account/?signin=" + result);
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(c => c.startsWith("__Host-ds_google_flow=;") && c.includes("Max-Age=0")));
  const session = cookies.find(c => c.startsWith("ds_session="));
  assert.ok(session);
  const me = await worker.fetch(new Request(origin + "/api/auth/me", { headers: { cookie: session.split(";")[0] } }), env);
  assert.equal(me.status, 200);
  const { user } = await me.json();
  assert.equal(user.primary_wallet, null);
  assert.equal(user.is_admin, false);
  return user.id;
}

try {
  assert.equal(googleConfigured(env), true);
  for (const [name, value] of [["AUTH_GOOGLE_ENABLED", "false"], ["GOOGLE_CLIENT_SECRET", ""],
    ["ACCOUNT_API_ORIGIN", "https://api.example"], ["HEALTH_DB", null]]) {
    assert.equal(googleConfigured({ ...env, [name]: value }), false);
  }
  assert.equal((await worker.fetch(new Request("https://elsewhere.example/api/auth/google/start"), env)).status, 503);

  const first = await next();
  const unrelated = await begin();
  assertFailed(await finish({ ...first, cookie: unrelated.cookie }));
  assert.equal(tokenRequests, 0);
  const id = await signedInUser(first);
  assertFailed(await finish(first));
  assert.equal(tokenRequests, 1);

  overrides = { email: "renamed@example.test" };
  assert.equal(await signedInUser(await next()), id);
  overrides = { sub: "different-subject" };
  assert.notEqual(await signedInUser(await next()), id);

  for (const changed of [{ iss: "https://elsewhere.example" }, { aud: "other-client" }, { azp: "other-client" },
    { aud: [env.GOOGLE_CLIENT_ID, "unknown-client"] }, { nonce: "different" }, { email_verified: false },
    { exp: 1 }, { iat: Math.floor(Date.now() / 1000) + 900 }, { sub: "" }]) {
    overrides = changed;
    assertFailed(await finish(await next()));
  }
  // Completing an explicit link must preserve the signed-in account and
  // prove the selected provider in the same still-recent session.
  const local = new Request(origin + "/account/");
  const emailCookie = (await createIdentityCookie(env, local, "email", "member@example.test")).split(";")[0];
  const baseline = await worker.fetch(new Request(origin + "/api/auth/me", { headers: { cookie: emailCookie } }), env);
  const emailId = (await baseline.json()).user.id;
  const crossSite = await worker.fetch(new Request(origin + "/api/auth/google/start?intent=link", {
    headers: { cookie: emailCookie, "sec-fetch-site": "cross-site" },
  }), env);
  assert.equal(crossSite.headers.get("location"), origin + "/account/?auth_error=reauth");
  overrides = {};
  assert.equal((await finish(await next(emailCookie))).headers.get("location"), origin + "/account/?auth_error=linked_conflict");
  overrides = { sub: "new-explicit-link" };
  const abandoned = await next(emailCookie);
  assert.equal((await finish({ ...abandoned, cookie: abandoned.cookie.split(";")[0] })).headers.get("location"),
    origin + "/account/?auth_error=reauth");
  const linkedFlow = await next(emailCookie);
  assert.equal(linkedFlow.params.get("prompt"), "select_account");
  assert.equal(await signedInUser(linkedFlow), emailId);
  assert.equal(await signedInUser(await next()), emailId);
  overrides = {};
  unknownKey = true;
  assertFailed(await finish(await next()));
  unknownKey = false;
  badSignature = true;
  assertFailed(await finish(await next()));
  badSignature = false;

  for (const endpoint of ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/certs"]) {
    redirectFrom = endpoint;
    assertFailed(await finish(await next()));
  }
  redirectFrom = null;

  const denied = await next();
  const before = tokenRequests;
  assertFailed(await finish(denied, { error: "access_denied" }));
  assertFailed(await finish(denied));
  const expired = await next();
  await env.HEALTH_DB.prepare("UPDATE auth_google_states SET expires_at = 0").run();
  assertFailed(await finish(expired));
  assert.equal(tokenRequests, before);
  console.log("PASS  Google OIDC configuration, PKCE, browser binding, single use, provider cancellation, claims, signature and existing account sessions");
  suiteResult(1);
} finally {
  globalThis.fetch = originalFetch;
}
