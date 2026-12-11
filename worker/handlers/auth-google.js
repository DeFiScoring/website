// Google OIDC authorization-code flow. Only the validated Google subject
// identifies the account; a verified email is never a linking credential.
import { authOrigins, createIdentityCookie, recentLinkSession } from "./account-session.js";
import { readCookie } from "../lib/auth.js";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const KEYS = "https://www.googleapis.com/oauth2/v3/certs";
const CALLBACK = "/api/auth/google/callback";
const COOKIE = "__Host-ds_google_flow";
const TTL_SECONDS = 600;
const utf8 = new TextEncoder();

export function googleConfigured(env) {
  const origins = authOrigins(env);
  // The callback is a top-level navigation. A session cookie set there must
  // also reach the application's API requests in browsers that partition cookies.
  return Boolean(origins && origins.app === origins.api && env.AUTH_GOOGLE_ENABLED === "true" &&
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.SESSION_HMAC_KEY && env.HEALTH_DB);
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytes(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error("invalid_token");
  const binary = atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function randomValue() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function hash(value) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value))));
}

function browserCookie(value, age) {
  return COOKIE + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + age;
}

function headers() {
  return new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
}

function unavailable() {
  return Response.json({ success: false, error: "google_unavailable" }, { status: 503, headers: headers() });
}

function redirect(location, cookies = []) {
  const result = headers();
  result.set("location", location);
  for (const cookie of cookies) result.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers: result });
}

export async function handleGoogleStart(request, env) {
  const origins = authOrigins(env);
  if (!googleConfigured(env) || new URL(request.url).origin !== origins.api) return unavailable();

  const intent = new URL(request.url).searchParams.get("intent");
  if (intent !== null && intent !== "link") return redirect(origins.app + "/account/?auth_error=google");
  let linkSession = null;
  if (intent === "link") {
    // Intent is an action on an existing account. Top-level cross-site GETs
    // carry Lax cookies, so only begin linking from an explicit app navigation.
    const fetchSite = request.headers.get("sec-fetch-site");
    const referer = request.headers.get("referer");
    if (fetchSite !== "same-origin" &&
        !(fetchSite === null && referer?.startsWith(origins.app + "/"))) {
      return redirect(origins.app + "/account/?auth_error=reauth");
    }
    linkSession = await recentLinkSession(env, request);
    if (!linkSession) return redirect(origins.app + "/account/?auth_error=reauth");
  }

  const state = randomValue();
  const binding = randomValue();
  const verifier = randomValue();
  const nonce = randomValue();
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    response_type: "code",
    scope: "openid email",
    redirect_uri: origins.api + CALLBACK,
    state, nonce,
    ...(linkSession ? { prompt: "select_account" } : {}),
    code_challenge_method: "S256",
    code_challenge: await hash(verifier),
  });
  try {
    await env.HEALTH_DB.prepare(
      "INSERT INTO auth_google_states (id, verifier, nonce, link_session_id, expires_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(await hash(state + "." + binding), verifier, nonce, linkSession, Date.now() + TTL_SECONDS * 1000).run();
  } catch {
    return unavailable();
  }
  return redirect(url.href, [browserCookie(binding, TTL_SECONDS)]);
}

async function googleSubject(idToken, clientId, expectedNonce) {
  if (typeof idToken !== "string" || idToken.length > 16384) throw new Error("invalid_token");
  const segments = idToken.split(".");
  if (segments.length !== 3) throw new Error("invalid_token");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const header = JSON.parse(decoder.decode(bytes(segments[0])));
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid ||
      header.crit !== undefined || header.b64 !== undefined) throw new Error("invalid_header");

  // Always fetch from Google's fixed JWKS origin. Let Cloudflare cache the
  // public key set according to Google's rotation/cache headers.
  const keys = await fetch(KEYS, { redirect: "manual", cf: { cacheEverything: true } });
  if (!keys.ok) throw new Error("keys_unavailable");
  const { keys: jwks } = await keys.json();
  const jwk = jwks.find(k => k.kid === header.kid && k.kty === "RSA" &&
    (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"));
  if (!jwk) throw new Error("unknown_key");
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
  const valid = await crypto.subtle.verify(algorithm.name, key, bytes(segments[2]),
    utf8.encode(segments[0] + "." + segments[1]));
  if (!valid) throw new Error("invalid_signature");

  const c = JSON.parse(decoder.decode(bytes(segments[1])));
  const audiences = Array.isArray(c.aud) ? c.aud : [c.aud];
  const now = Math.floor(Date.now() / 1000);
  if (!["https://accounts.google.com", "accounts.google.com"].includes(c.iss) ||
      audiences.length !== 1 || audiences[0] !== clientId ||
      (c.azp !== undefined && c.azp !== clientId) || c.nonce !== expectedNonce ||
      !Number.isSafeInteger(c.exp) || c.exp <= now || !Number.isSafeInteger(c.iat) ||
      c.iat > now + 60 || c.iat >= c.exp ||
      (c.nbf !== undefined && (!Number.isSafeInteger(c.nbf) || c.nbf > now + 60)) ||
      typeof c.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(c.sub) ||
      typeof c.email !== "string" || !c.email || ![true, "true"].includes(c.email_verified)) {
    throw new Error("invalid_claims");
  }
  return c.sub;
}

export async function handleGoogleCallback(request, env) {
  const origins = authOrigins(env);
  const url = new URL(request.url);
  if (!googleConfigured(env) || url.origin !== origins.api) return unavailable();
  const failure = origins.app + "/account/?auth_error=google";
  const state = url.searchParams.get("state") || "";
  const binding = readCookie(request, COOKIE) || "";
  const opaque = /^[A-Za-z0-9_-]{43}$/;
  if (!opaque.test(state) || !opaque.test(binding)) return redirect(failure);
  let cookies = [];
  let stage = "consume_state";
  try {
    const attempt = await env.HEALTH_DB.prepare(
      "DELETE FROM auth_google_states WHERE id = ? AND expires_at > ? RETURNING verifier, nonce, link_session_id"
    ).bind(await hash(state + "." + binding), Date.now()).first();
    if (!attempt) return redirect(failure);
    cookies = [browserCookie("", 0)];
    const code = url.searchParams.get("code");
    if (url.searchParams.has("error") || !code || code.length > 4096) return redirect(failure, cookies);
    stage = "exchange_code";
    // Reject 3xx below without forwarding the code or client secret. Manual
    // mode works on Workers without the fetch_redirect_error compatibility flag.
    const response = await fetch(TOKEN, {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({
        grant_type: "authorization_code", code, code_verifier: attempt.verifier,
        client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: origins.api + CALLBACK,
      }),
    });
    if (!response.ok) {
      console.warn("Google sign-in token exchange rejected", response.status);
      return redirect(failure, cookies);
    }
    const { id_token } = await response.json();
    stage = "validate_identity";
    const subject = await googleSubject(id_token, env.GOOGLE_CLIENT_ID, attempt.nonce);
    stage = "create_session";
    try {
      cookies.push(await createIdentityCookie(env, request, "google", subject, attempt.link_session_id));
    } catch (error) {
      if (attempt.link_session_id && error.message === "linked_conflict") {
        return redirect(origins.app + "/account/?auth_error=linked_conflict", cookies);
      }
      if (attempt.link_session_id && error.message === "recent_signin_required") {
        return redirect(origins.app + "/account/?auth_error=reauth", cookies);
      }
      throw error;
    }
    const result = attempt.link_session_id ? "google_link" : "google";
    return redirect(origins.app + "/account/?signin=" + result, cookies);
  } catch {
    // Do not log provider responses, OAuth codes, tokens, or identity data.
    console.warn("Google sign-in callback failed", stage);
    return redirect(failure, cookies);
  }
}
