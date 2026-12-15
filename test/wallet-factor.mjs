// Exercise the wallet-specific part of adding/removing account sign-in methods.
import assert from "node:assert/strict";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { D1 } from "./d1.mjs";
import { createSession, eip191Digest, signSessionToken } from "../worker/lib/auth.js";
import { handleAuthNonce, handleAuthVerify } from "../worker/handlers/auth-siwe.js";
import { handleWalletLink, handleWalletUnlink } from "../worker/handlers/wallets.js";
import { RECENT_FACTOR_MS } from "../worker/lib/identity-session.js";
import { suiteResult } from "./lib/suite-result.mjs";

const db = new D1("./migrations");
const env = { HEALTH_DB: db, SESSION_HMAC_KEY: "test-secret" };
const origin = "https://defiscoring.com";
const linkStatement = "Link this wallet to your DeFi Scoring account.";
const count = (sql, ...args) => db.db.prepare(sql).get(...args).n;
const run = (sql, ...args) => db.db.prepare(sql).run(...args);
const wallet = (key) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(-40);
function request(path, sessionId, method = "GET", body) {
  const headers = { origin, "content-type": "application/json" };
  if (sessionId) headers.cookie = "ds_session=" + signSessionToken(sessionId, env.SESSION_HMAC_KEY);
  return new Request(origin + path, { method, headers, body: body && JSON.stringify(body) });
}
async function challenge(key, sessionId = null, intent = "signin", statement = intent === "link" ? linkStatement : "Sign in.") {
  const query = "/api/auth/nonce?address=" + wallet(key) + (intent === "link" ? "&intent=link" : "");
  const res = await handleAuthNonce(request(query, sessionId), env);
  assert.equal(res.status, 200);
  const { address_checksum, nonce } = await res.json();
  const message = [
    "defiscoring.com wants you to sign in with your Ethereum account:", address_checksum, "", statement, "",
    "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1",
    "Nonce: " + nonce, "Issued At: " + new Date().toISOString(),
  ].join("\n");
  const sig = secp256k1.sign(eip191Digest(message), key);
  const signature = "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16);
  return { message, signature };
}
const link = (session, proof) => handleWalletLink(request("/api/wallets/link", session, "POST", proof), env);
const unlink = (session, addr) => handleWalletUnlink(request("/api/wallets/" + addr, session, "DELETE"), env, addr);
const login = (proof) => handleAuthVerify(request("/api/auth/verify", null, "POST", proof), env);
async function session(id, address = null) {
  return (await createSession(env, { userId: id, walletAddress: address, request: request("/") })).id;
}
async function rejects(response, status, error) {
  const res = await response;
  assert.equal(res.status, status);
  assert.equal((await res.json()).error, error);
}

const mainKey = new Uint8Array(32).fill(3);
const secondary = new Uint8Array(32).fill(7);
const addr = wallet(secondary);
const otherAddr = wallet(mainKey);
for (const id of ["email-user", "other"]) {
  run("INSERT INTO users(id,created_at,last_login_at) VALUES(?,1,1)", id);
  run("INSERT INTO account_identities VALUES('email', ?, ?)", id + "@example.test", id);
  run("INSERT INTO subscriptions(user_id,tier,created_at,updated_at) VALUES(?,'pro',1,1)", id);
}
const ownerSession = await session("email-user");
const secondSession = await session("email-user");
const otherSession = await session("other");
const stale = await session("email-user");
run("UPDATE sessions SET created_at = ? WHERE id = ?", Date.now() - RECENT_FACTOR_MS - 1000, stale);
await rejects(handleAuthNonce(request("/api/auth/nonce?intent=link", stale), env), 403, "recent_signin_required");
await rejects(link(stale, {}), 403, "recent_signin_required");
await rejects(unlink(stale, addr), 403, "recent_signin_required");

// Each account-management challenge belongs to its initiating session and intent.
await rejects(link(ownerSession, await challenge(secondary, null, "signin", linkStatement)), 401, "unknown_or_expired_nonce");
const proof = await challenge(secondary, ownerSession, "link");
await rejects(login(proof), 401, "unknown_or_expired_nonce");
await rejects(link(secondSession, proof), 401, "unknown_or_expired_nonce");
await rejects(link(otherSession, proof), 401, "unknown_or_expired_nonce");
await rejects(link(ownerSession, await challenge(secondary, ownerSession, "link", "Sign in.")), 401, "link_statement_required");
assert.equal((await link(ownerSession, proof)).status, 200);
await rejects(link(otherSession, await challenge(secondary, otherSession, "link")), 409, "wallet_owned_by_another_user");
assert.equal((await login(await challenge(secondary))).status, 200);
assert.equal(count("SELECT count(*) n FROM users"), 2);

await assert.rejects(session("other", addr), /account_unavailable/);
const s1 = await session("email-user", addr);
const s2 = await session("email-user", addr.toUpperCase());
run("INSERT INTO wallet_connections VALUES(?,?,?,?,?,0,1,1,NULL)", "email-user", otherAddr, null, "sig", "hash");
const unrelated = await session("email-user", otherAddr);
const result = await unlink(s1, addr); // Unlinking may revoke the initiating session.
assert.equal((await result.json()).removed, 1);
for (const id of [s1, s2]) assert.equal(count("SELECT count(*) n FROM sessions WHERE id=?", id), 0);
for (const id of [ownerSession, otherSession, unrelated]) assert.equal(count("SELECT count(*) n FROM sessions WHERE id=?", id), 1);
await assert.rejects(session("email-user", addr), /account_unavailable/);

run("UPDATE users SET suspended_at=100 WHERE id='email-user'");
await assert.rejects(session("email-user"), /account_unavailable/);
await assert.rejects(session("email-user", otherAddr), /account_unavailable/);
await rejects(login(await challenge(mainKey)), 403, "account_unavailable");
run("UPDATE users SET suspended_at=NULL, is_admin=1 WHERE id='email-user'");
await assert.rejects(session("email-user"), /account_unavailable/);
assert.ok(await session("email-user", otherAddr));
await rejects(unlink(unrelated, otherAddr), 409, "last_signin_method");

console.log("PASS wallet factor ownership, session-bound intent, conflicts, recent proof, revocation and suspension");
suiteResult(1);
