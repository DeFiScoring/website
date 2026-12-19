/* INT-018 (#1086): signature verification and replay protection for the
 * internal engineering-intelligence pipeline. Ed25519 keys are generated at
 * runtime; nothing secret is committed. Offline: no network, no live store.
 *   node --import ./test/lib/net-guard.mjs test/intel-signature.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SIGNATURE_CONTRACT_VERSION, SIGNATURE_SCHEME, HEADERS, CANONICAL_FIELDS, IDENTITIES, KEY_STATES, METHODS,
  DEFAULT_SKEW_S, DEFAULT_MAX_AGE_S, NONCE_MIN_BYTES, REASONS,
  canonicalRequest, bodyDigest, signRequest, verifyRequest, validateKeyring, rotationPlan,
  memoryNonceStore, generateSigningKeyPair, newNonce, toBase64Url, fromBase64Url, CanonicalError,
} from "../tools/intel/lib/signature.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const throwsCanon = (fn) => { try { fn(); return false; } catch (e) { return e instanceof CanonicalError; } };

const NOW = 1_797_000_000; // fixed clock (unix seconds)
const DAY = 86400;
const AUD = "intel-worker";

// --- keys generated at runtime -----------------------------------------------------------
const collector = await generateSigningKeyPair();
const collectorNext = await generateSigningKeyPair();
const processor = await generateSigningKeyPair();
const other = await generateSigningKeyPair(); // not in the keyring
const revokedKp = await generateSigningKeyPair();
const expiredKp = await generateSigningKeyPair();
const pendingKp = await generateSigningKeyPair();

const keyring = {
  "collector-2026-12": { identity: "collector", public_key: collectorNext.public_key, not_before: NOW - DAY, not_after: NOW + 90 * DAY, status: "active" },
  "collector-2026-09": { identity: "collector", public_key: collector.public_key, not_before: NOW - 90 * DAY, not_after: NOW + 7 * DAY, status: "retiring" },
  "processor-2026-12": { identity: "processor", public_key: processor.public_key, not_before: "2026-01-01T00:00:00Z", not_after: NOW + 90 * DAY, status: "active" },
  "collector-revoked": { identity: "collector", public_key: revokedKp.public_key, not_before: NOW - DAY, not_after: NOW + DAY, status: "revoked" },
  "collector-expired": { identity: "collector", public_key: expiredKp.public_key, not_before: NOW - 100 * DAY, not_after: NOW - DAY, status: "retiring" },
  "collector-pending": { identity: "collector", public_key: pendingKp.public_key, not_before: NOW + DAY, not_after: NOW + 100 * DAY, status: "active" },
};

const REQ = { method: "POST", path: "/intel/v1/ingest", query: { batch: "42" }, body: '{"events":[{"kind":"ci_run","ok":true}]}' };
const sign = (over = {}) => signRequest({
  privateKey: collectorNext.privateKey, key_id: "collector-2026-12", identity: "collector", audience: AUD,
  ...REQ, timestamp: NOW, ...over,
});
const verify = (headers, over = {}) => verifyRequest({
  ...REQ, headers, audience: AUD, keyring, nonces: over.nonces ?? memoryNonceStore(), now: NOW, ...over,
});
const reasonOf = async (p) => (await p).reason;

// --- contract / module agreement ---------------------------------------------------------
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/signed-request.v1.json"), "utf8"));
check("contract version matches module", contract.version === SIGNATURE_CONTRACT_VERSION, [contract.version, SIGNATURE_CONTRACT_VERSION]);
check("contract scheme matches module", contract.scheme === SIGNATURE_SCHEME);
check("contract headers match module", JSON.stringify(contract.headers) === JSON.stringify(HEADERS));
check("contract canonical field order matches module", JSON.stringify(contract.canonical.fields) === JSON.stringify(CANONICAL_FIELDS));
check("contract methods match module", JSON.stringify(contract.canonical.methods) === JSON.stringify(METHODS));
check("contract reasons match the frozen REASONS exactly", JSON.stringify(contract.reasons) === JSON.stringify(Object.keys(REASONS))
  && Object.entries(REASONS).every(([k, v]) => k === v));
check("contract windows match module defaults", contract.windows.skew_s === DEFAULT_SKEW_S && contract.windows.max_age_s === DEFAULT_MAX_AGE_S && contract.windows.nonce_min_bytes === NONCE_MIN_BYTES);
check("contract identities match module", JSON.stringify(contract.identities) === JSON.stringify(IDENTITIES));
check("contract rotation states match module", JSON.stringify(Object.keys(contract.rotation_states)) === JSON.stringify(KEY_STATES));
check("REASONS, HEADERS and CANONICAL_FIELDS are frozen", Object.isFrozen(REASONS) && Object.isFrozen(HEADERS) && Object.isFrozen(CANONICAL_FIELDS));

// --- static scan of the module -----------------------------------------------------------
const src = fs.readFileSync(path.join(root, "tools/intel/lib/signature.js"), "utf8");
const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
check("module has no node: imports and no require()", !/from\s+["']node:|import\(["']node:|\brequire\s*\(/.test(code));
check("module makes no network calls (no fetch, XMLHttpRequest, WebSocket)", !/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(code));
check("module uses globalThis.crypto.subtle only for crypto", /globalThis\.crypto/.test(code) && !/createHmac|createSign|createVerify/.test(code));
check("module embeds no private key material", !/BEGIN [A-Z ]*PRIVATE KEY|"d"\s*:\s*"/.test(src));

// --- canonical form ----------------------------------------------------------------------
const digest = await bodyDigest(REQ.body);
const NONCE = newNonce();
const base = { method: "post", path: "/intel/v1/ingest", query: "b=2&a=1", audience: AUD, identity: "collector", key_id: "collector-2026-12", timestamp: NOW, nonce: NONCE, body_sha256: digest };
const canon = canonicalRequest(base);
check("canonical form: version/scheme first, fixed order, method uppercased, query sorted",
  canon === [SIGNATURE_SCHEME, "1", "POST", "/intel/v1/ingest", "a=1&b=2", AUD, "collector", "collector-2026-12", String(NOW), NONCE, digest].join("\n"), canon);
check("canonical form: object, pair-list and string queries agree", canonicalRequest({ ...base, query: { b: "2", a: "1" } }) === canon && canonicalRequest({ ...base, query: [["a", "1"], ["b", "2"]] }) === canon);
check("canonical form: repeated slashes collapse", canonicalRequest({ ...base, path: "/intel//v1///ingest" }) === canon);
check("bodyDigest: empty body is sha256 of the empty string", (await bodyDigest(null)) === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
check("bodyDigest: string and bytes agree", (await bodyDigest(new TextEncoder().encode(REQ.body))) === digest);
check("newNonce: 128 bits, base64url", fromBase64Url(newNonce()).length === 16 && /^[A-Za-z0-9_-]{22}$/.test(newNonce()));
check("two nonces differ", newNonce() !== newNonce());
check("base64url round trip; non-canonical spelling rejected", toBase64Url(fromBase64Url("AQID")) === "AQID" && (() => { try { fromBase64Url("AQJ"); return false; } catch { return true; } })());

// canonical injection
check("injection: newline in path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel\n/v1" })));
check("injection: CR in path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel\r/v1" })));
check("injection: '..' segment rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel/../admin" })));
check("injection: '..' inside a segment rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel/a..b" })));
check("injection: percent-encoded dot rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel/%2e%2e/admin" })));
check("injection: percent-encoded slash rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel%2Fadmin" })));
check("injection: non-ASCII path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intél" })));
check("injection: space in path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel v1" })));
check("injection: query in path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "/intel?x=1" })));
check("injection: relative path rejected", throwsCanon(() => canonicalRequest({ ...base, path: "intel" })));
check("injection: newline in identity rejected", throwsCanon(() => canonicalRequest({ ...base, identity: "collector\nprocessor" })));
check("injection: newline in audience rejected", throwsCanon(() => canonicalRequest({ ...base, audience: "intel-worker\n" })));
check("injection: newline in query rejected", throwsCanon(() => canonicalRequest({ ...base, query: "a=1\nb=2" })));
check("injection: newline encoded inside a query value is escaped, not emitted", !canonicalRequest({ ...base, query: { a: "1\n2" } }).split("\n")[4].includes("\n") && canonicalRequest({ ...base, query: { a: "1\n2" } }).split("\n").length === CANONICAL_FIELDS.length);
check("canonical: unknown method rejected", throwsCanon(() => canonicalRequest({ ...base, method: "TRACE" })));
check("canonical: uppercase body digest rejected", throwsCanon(() => canonicalRequest({ ...base, body_sha256: digest.toUpperCase() })));
check("canonical: short nonce rejected", throwsCanon(() => canonicalRequest({ ...base, nonce: toBase64Url(new Uint8Array(15)) })));
check("canonical: fractional timestamp rejected", throwsCanon(() => canonicalRequest({ ...base, timestamp: "1797000000.5" })));

// --- positive ----------------------------------------------------------------------------
const h1 = await sign();
check("signRequest emits all contract headers", Object.values(HEADERS).every((n) => typeof h1[n] === "string" && h1[n].length > 0), h1);
const v1 = await verify(h1);
check("positive: a valid signed request verifies with identity and key id", v1.ok === true && v1.identity === "collector" && v1.key_id === "collector-2026-12", v1);
check("positive: headers accepted through a Headers object (case-insensitive)", (await verify(new Headers(h1))).ok === true);
const upperHeaders = Object.fromEntries(Object.entries(h1).map(([k, v]) => [k.toUpperCase(), v]));
check("positive: header names are case-insensitive in a plain object", (await verify(upperHeaders)).ok === true);
const hRet = await sign({ privateKey: collector.privateKey, key_id: "collector-2026-09" });
check("positive: retiring key still verifies inside its overlap window", (await verify(hRet)).ok === true);
check("negative: retiring key rejected after its not_after", await reasonOf(verify(hRet, { now: NOW + 7 * DAY, })) === "key_expired");
const hProc = await sign({ privateKey: processor.privateKey, key_id: "processor-2026-12", identity: "processor" });
check("positive: ISO-8601 key window accepted", (await verify(hProc)).ok === true);
const hEmpty = await sign({ method: "GET", body: null, query: undefined });
check("positive: GET with empty body verifies", (await verify(hEmpty, { method: "get", body: "", query: "" })).ok === true);
check("positive: timestamp at the edge of max age verifies", (await verify(await sign({ timestamp: NOW - DEFAULT_MAX_AGE_S }))).ok === true);
check("positive: timestamp inside forward skew verifies", (await verify(await sign({ timestamp: NOW + DEFAULT_SKEW_S }))).ok === true);

// --- negative: signature -----------------------------------------------------------------
{
  const sig = fromBase64Url(h1[HEADERS.signature]);
  sig[10] ^= 0x01;
  check("bit-flipped signature → bad_signature", await reasonOf(verify({ ...h1, [HEADERS.signature]: toBase64Url(sig) })) === "bad_signature");
}
{
  const forged = await sign({ privateKey: other.privateKey });
  check("signature from a key not in the keyring under a real key id → bad_signature", await reasonOf(verify(forged)) === "bad_signature");
  const procSig = await sign({ privateKey: processor.privateKey });
  check("signature from another identity's key under collector's key id → bad_signature", await reasonOf(verify(procSig)) === "bad_signature");
}
check("truncated signature → malformed", await reasonOf(verify({ ...h1, [HEADERS.signature]: h1[HEADERS.signature].slice(0, 40) })) === "malformed");
check("non-base64url signature → malformed", await reasonOf(verify({ ...h1, [HEADERS.signature]: "!!!" + h1[HEADERS.signature].slice(3) })) === "malformed");

// --- negative: tampering -----------------------------------------------------------------
check("tampered body → body_digest_mismatch", await reasonOf(verify(h1, { body: REQ.body.replace("true", "false") })) === "body_digest_mismatch");
{
  const d2 = await bodyDigest("other");
  check("tampered body with a matching forged digest header → bad_signature", await reasonOf(verify({ ...h1, [HEADERS.content_sha256]: d2 }, { body: "other" })) === "bad_signature");
}
check("tampered path → bad_signature", await reasonOf(verify(h1, { path: "/intel/v1/release" })) === "bad_signature");
check("tampered method → bad_signature", await reasonOf(verify(h1, { method: "PUT" })) === "bad_signature");
check("tampered query value → bad_signature", await reasonOf(verify(h1, { query: { batch: "43" } })) === "bad_signature");
check("added query parameter → bad_signature", await reasonOf(verify(h1, { query: { batch: "42", admin: "1" } })) === "bad_signature");
check("dropped query → bad_signature", await reasonOf(verify(h1, { query: undefined })) === "bad_signature");
check("tampered timestamp header (inside window) → bad_signature", await reasonOf(verify({ ...h1, [HEADERS.timestamp]: String(NOW - 1) })) === "bad_signature");
check("path with '..' at verify time → malformed", await reasonOf(verify(h1, { path: "/intel/v1/../ingest" })) === "malformed");

// --- negative: identity and keys ---------------------------------------------------------
check("header identity swapped to processor → identity_key_mismatch", await reasonOf(verify({ ...h1, [HEADERS.identity]: "processor" })) === "identity_key_mismatch");
check("key id swapped to processor's key → identity_key_mismatch", await reasonOf(verify({ ...h1, [HEADERS.key_id]: "processor-2026-12" })) === "identity_key_mismatch");
check("key id swapped to collector's retiring key → bad_signature", await reasonOf(verify({ ...h1, [HEADERS.key_id]: "collector-2026-09" })) === "bad_signature");
check("unknown key id → unknown_key", await reasonOf(verify({ ...h1, [HEADERS.key_id]: "collector-1999-01" })) === "unknown_key");
check("prototype key id (__proto__-like) → malformed or unknown_key", ["malformed", "unknown_key"].includes(await reasonOf(verify({ ...h1, [HEADERS.key_id]: "constructor" }))));
check("revoked key → key_revoked", await reasonOf(verify(await sign({ privateKey: revokedKp.privateKey, key_id: "collector-revoked" }))) === "key_revoked");
check("expired key → key_expired", await reasonOf(verify(await sign({ privateKey: expiredKp.privateKey, key_id: "collector-expired" }))) === "key_expired");
check("not-yet-valid key → key_not_yet_valid", await reasonOf(verify(await sign({ privateKey: pendingKp.privateKey, key_id: "collector-pending" }))) === "key_not_yet_valid");
check("keyring entry with an unknown status → unknown_key", await reasonOf(verify(h1, { keyring: { ...keyring, "collector-2026-12": { ...keyring["collector-2026-12"], status: "enabled" } } })) === "unknown_key");

// --- negative: audience ------------------------------------------------------------------
{
  const hOther = await sign({ audience: "intel-release" });
  check("request for another audience → wrong_audience", await reasonOf(verify(hOther)) === "wrong_audience");
  check("header audience rewritten to ours → bad_signature", await reasonOf(verify({ ...hOther, [HEADERS.audience]: AUD })) === "bad_signature");
  check("verifier audience uppercase variant → rejected (malformed config)", (await verify(h1, { audience: "Intel-Worker" })).ok === false);
  check("audience header uppercase variant → malformed", await reasonOf(verify({ ...h1, [HEADERS.audience]: "INTEL-WORKER" })) === "malformed");
  check("audience header with trailing space → malformed", await reasonOf(verify({ ...h1, [HEADERS.audience]: AUD + " " })) === "malformed");
  check("audience header with leading tab → malformed", await reasonOf(verify({ ...h1, [HEADERS.audience]: "\t" + AUD })) === "malformed");
  check("audience prefix variant (intel-worker2) → wrong_audience", await reasonOf(verify(await sign({ audience: AUD + "2" }))) === "wrong_audience");
}

// --- negative: timestamp -----------------------------------------------------------------
check("timestamp older than max age → timestamp_expired", await reasonOf(verify(await sign({ timestamp: NOW - DEFAULT_MAX_AGE_S - 1 }))) === "timestamp_expired");
check("timestamp far in the past → timestamp_expired", await reasonOf(verify(await sign({ timestamp: NOW - 30 * DAY }))) === "timestamp_expired");
check("timestamp beyond forward skew → timestamp_in_future", await reasonOf(verify(await sign({ timestamp: NOW + DEFAULT_SKEW_S + 1 }))) === "timestamp_in_future");
check("custom tighter max_age_s honoured", await reasonOf(verify(await sign({ timestamp: NOW - 61 }), { max_age_s: 60 })) === "timestamp_expired");
check("malformed timestamp (ISO string) → malformed", await reasonOf(verify({ ...h1, [HEADERS.timestamp]: "2026-12-19T00:00:00Z" })) === "malformed");
check("malformed timestamp (negative) → malformed", await reasonOf(verify({ ...h1, [HEADERS.timestamp]: "-5" })) === "malformed");
check("malformed timestamp (leading zero) → malformed", await reasonOf(verify({ ...h1, [HEADERS.timestamp]: "0" + NOW })) === "malformed");

// --- negative: headers -------------------------------------------------------------------
for (const [field, name] of Object.entries(HEADERS)) {
  const hh = { ...h1 }; delete hh[name];
  check(`missing ${name} → missing_header`, await reasonOf(verify(hh)) === "missing_header");
}
check("empty nonce header → missing_header", await reasonOf(verify({ ...h1, [HEADERS.nonce]: "" })) === "missing_header");
check("no headers at all → missing_header", await reasonOf(verify(undefined)) === "missing_header");
check("nonce too short (64 bits) → malformed", await reasonOf(verify({ ...h1, [HEADERS.nonce]: toBase64Url(new Uint8Array(8)) })) === "malformed");
check("nonce not base64url → malformed", await reasonOf(verify({ ...h1, [HEADERS.nonce]: "abc+/=defghijklmnopqrstu" })) === "malformed");
check("nonce absurdly long → malformed", await reasonOf(verify({ ...h1, [HEADERS.nonce]: "A".repeat(200) })) === "malformed");
check("duplicate header spellings → malformed", await reasonOf(verify({ ...h1, "X-Intel-Nonce": newNonce() })) === "malformed");
check("array-valued header → malformed", await reasonOf(verify({ ...h1, [HEADERS.nonce]: [h1[HEADERS.nonce], newNonce()] })) === "malformed");
check("Headers object with a duplicated nonce (comma-joined) → malformed", await (async () => {
  const H = new Headers(h1); H.append(HEADERS.nonce, newNonce()); return (await verify(H)).reason === "malformed";
})());

// --- replay ------------------------------------------------------------------------------
{
  const store = memoryNonceStore();
  const a = await verify(h1, { nonces: store });
  const b = await verify(h1, { nonces: store });
  check("replay of an identical request → replay", a.ok === true && b.reason === "replay", [a, b]);
  check("replay one second later still → replay", await reasonOf(verify(h1, { nonces: store, now: NOW + 1 })) === "replay");
  check("replay after the window → timestamp_expired (never accepted)", await reasonOf(verify(h1, { nonces: store, now: NOW + DEFAULT_MAX_AGE_S + 1 })) === "timestamp_expired");
  check("replay with a different nonce but the same signature → bad_signature", await reasonOf(verify({ ...h1, [HEADERS.nonce]: newNonce() }, { nonces: store })) === "bad_signature");
  store.sweep(NOW + DEFAULT_MAX_AGE_S + DEFAULT_SKEW_S + 1);
  check("after nonce expiry and sweep the request is still refused by the timestamp window",
    await reasonOf(verify(h1, { nonces: store, now: NOW + DEFAULT_MAX_AGE_S + DEFAULT_SKEW_S + 1 })) === "timestamp_expired");
  const sameNonceOtherKey = await sign({ privateKey: processor.privateKey, key_id: "processor-2026-12", identity: "processor", nonce: h1[HEADERS.nonce] });
  check("same nonce under a different key id is a different reservation", (await verify(sameNonceOtherKey, { nonces: store })).ok === true);
}
{
  const store = memoryNonceStore();
  const good = await sign();
  const sig = fromBase64Url(good[HEADERS.signature]); sig[0] ^= 0xff;
  const bad = { ...good, [HEADERS.signature]: toBase64Url(sig) };
  const r1 = await verify(bad, { nonces: store });
  check("invalid signature does not consume the nonce", r1.reason === "bad_signature" && store.size === 0, [r1, store.size]);
  const r2 = await verify({ ...good, [HEADERS.audience]: "intel-release" }, { nonces: store });
  check("wrong audience does not consume the nonce", r2.reason === "wrong_audience" && store.size === 0);
  const r3 = await verify(good, { nonces: store, body: "x" });
  check("body mismatch does not consume the nonce", r3.reason === "body_digest_mismatch" && store.size === 0);
  const r4 = await verify(good, { nonces: store });
  const r5 = await verify(good, { nonces: store });
  check("then the genuine request with that nonce succeeds exactly once", r4.ok === true && r5.reason === "replay", [r4, r5]);
}
{
  const store = memoryNonceStore();
  const hc = await sign();
  const all = await Promise.all(Array.from({ length: 25 }, () => verify(hc, { nonces: store })));
  const oks = all.filter((r) => r.ok).length;
  check("25 concurrent verifications of one request: exactly one succeeds, the rest are replay", oks === 1 && all.filter((r) => r.reason === "replay").length === 24, all.map((r) => r.reason || "ok"));
}
{
  // An async shared store with an await between calls still must be atomic per call.
  const inner = memoryNonceStore();
  const asyncStore = { async reserve(id, exp, now) { await new Promise((r) => setTimeout(r, 1)); return inner.reserve(id, exp, now); } };
  const hc = await sign();
  const all = await Promise.all(Array.from({ length: 10 }, () => verify(hc, { nonces: asyncStore })));
  check("concurrent verifications against an async atomic store: exactly one succeeds", all.filter((r) => r.ok).length === 1);
}
{
  const throwing = { reserve() { throw new Error("D1 unavailable"); } };
  check("nonce store throwing → nonce_store_unavailable (fail closed)", await reasonOf(verify(h1, { nonces: throwing })) === "nonce_store_unavailable");
  const rejecting = { reserve: async () => { throw new Error("timeout"); } };
  check("nonce store rejecting → nonce_store_unavailable", await reasonOf(verify(h1, { nonces: rejecting })) === "nonce_store_unavailable");
  check("no nonce store configured → nonce_store_unavailable", await reasonOf(verify(h1, { nonces: null })) === "nonce_store_unavailable");
  const truthy = { reserve: () => 1 };
  check("nonce store returning a non-true truthy value → replay (only literal true accepts)", await reasonOf(verify(h1, { nonces: truthy })) === "replay");
  const calls = [];
  const spy = { reserve: (id, exp) => { calls.push([id, exp]); return true; } };
  await verify(h1, { nonces: spy });
  check("nonce reservation id is key_id:nonce, expiry is timestamp + max_age + skew",
    calls.length === 1 && calls[0][0] === `collector-2026-12:${h1[HEADERS.nonce]}` && calls[0][1] === NOW + DEFAULT_MAX_AGE_S + DEFAULT_SKEW_S, calls);
  const spy2 = { reserve: () => { calls.push("x"); return true; } };
  await verify({ ...h1, [HEADERS.audience]: "intel-release" }, { nonces: spy2 });
  check("nonce store is not called for a rejected request", !calls.includes("x"));
}

// --- keyring validation and rotation -----------------------------------------------------
check("validateKeyring: the test keyring is valid", validateKeyring(keyring).ok, validateKeyring(keyring).errors);
{
  const priv = await crypto.subtle.exportKey("jwk", collector.privateKey);
  const r1 = validateKeyring({ k1: { identity: "collector", public_key: priv, not_before: NOW, not_after: NOW + DAY, status: "active" } });
  check("validateKeyring: JWK carrying a private d member rejected", !r1.ok && r1.errors.some((e) => /private key material/.test(e)), r1.errors);
  const r2 = validateKeyring({ k1: { ...keyring["collector-2026-12"], private_key: "AAAA" } });
  check("validateKeyring: private_key field rejected", !r2.ok && r2.errors.some((e) => /private/.test(e)));
  const r3 = validateKeyring({ k1: { ...keyring["collector-2026-12"], privateKeyPem: "x" } });
  check("validateKeyring: privateKeyPem field rejected", !r3.ok);
  const r4 = validateKeyring({ k1: { ...keyring["collector-2026-12"], secret: "x" } });
  check("validateKeyring: secret field rejected", !r4.ok);
}
{
  const pub = await crypto.subtle.exportKey("jwk", collectorNext.publicKey);
  const jwkRing = { "collector-jwk": { identity: "collector", public_key: { kty: pub.kty, crv: pub.crv, x: pub.x }, not_before: NOW - DAY, not_after: NOW + DAY, status: "active" } };
  check("validateKeyring: public JWK accepted", validateKeyring(jwkRing).ok, validateKeyring(jwkRing).errors);
  const hj = await sign({ key_id: "collector-jwk" });
  check("positive: verification with a public JWK keyring entry", (await verify(hj, { keyring: jwkRing })).ok === true);
}
check("validateKeyring: same public key under two key ids rejected", !validateKeyring({
  a: { ...keyring["collector-2026-12"] }, b: { ...keyring["collector-2026-12"], identity: "processor" },
}).ok);
check("validateKeyring: unknown identity rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], identity: "admin" } }).ok);
check("validateKeyring: unknown status rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], status: "enabled" } }).ok);
check("validateKeyring: inverted window rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], not_before: NOW, not_after: NOW - 1 } }).ok);
check("validateKeyring: missing window rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], not_after: undefined } }).ok);
check("validateKeyring: 31-byte public key rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], public_key: toBase64Url(new Uint8Array(31)) } }).ok);
check("validateKeyring: uppercase key id rejected", !validateKeyring({ A: { ...keyring["collector-2026-12"] } }).ok);
check("validateKeyring: unknown field rejected", !validateKeyring({ a: { ...keyring["collector-2026-12"], algo: "rsa" } }).ok);
check("validateKeyring: array rejected", !validateKeyring([]).ok);
{
  const plan = rotationPlan(keyring, NOW);
  check("rotationPlan: classifies signing / verify_only / pending / expired / revoked",
    JSON.stringify([plan.signing, plan.verify_only, plan.pending, plan.expired, plan.revoked]) ===
    JSON.stringify([["collector-2026-12", "processor-2026-12"], ["collector-2026-09"], ["collector-pending"], ["collector-expired"], ["collector-revoked"]]), plan);
  check("rotationPlan: warns when a verify-only key ends within a week", plan.warnings.some((w) => w.startsWith("collector-2026-09")), plan.warnings);
  const later = rotationPlan(keyring, NOW + 8 * DAY);
  check("rotationPlan: after the overlap the retiring key is expired", later.expired.includes("collector-2026-09") && later.verify_only.length === 0);
  const none = rotationPlan({ x: { ...keyring["collector-2026-09"] } }, NOW);
  check("rotationPlan: warns when an identity has no signing key", none.warnings.some((w) => w === "collector has no signing key"));
  const two = rotationPlan({ a: keyring["collector-2026-12"], b: { ...keyring["collector-2026-09"], status: "active" } }, NOW);
  check("rotationPlan: warns when an identity has two signing keys", two.warnings.some((w) => /2 signing keys/.test(w)));
}

// --- docs present and clean --------------------------------------------------------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/signatures.md"), "utf8");
  check("docs/intel/signatures.md lists every reason", Object.keys(REASONS).every((r) => doc.includes("`" + r + "`")));
  check("docs/intel/signatures.md names every header", Object.values(HEADERS).every((n) => doc.toLowerCase().includes(n)));
  check("docs/intel/signatures.md has no github.com links and no real-time wording", !/github\.com/.test(doc) && !/real[- ]time/i.test(doc));
  check("docs/intel/signatures.md covers rotation, compromise and dependencies", /rotation/i.test(doc) && /compromise/i.test(doc) && /#1087/.test(doc) && /#1081/.test(doc) && /#1072/.test(doc));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
