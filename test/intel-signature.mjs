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
  CONTRACT_MAX_SKEW_S, CONTRACT_MAX_AGE_S, NONCE_RETENTION_S, CONTENT_TYPE_HEADER,
  canonicalRequest, canonicalQuery, canonicalContentType, queryPairs, bodyDigest, signRequest, verifyRequest,
  validateKeyring, loadKeyring, weakPublicKeyReason, rotationPlan,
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
  "processor-2026-12": { identity: "processor", public_key: processor.public_key, not_before: "2026-12-01T00:00:00Z", not_after: NOW + 90 * DAY, status: "active" },
  "collector-revoked": { identity: "collector", public_key: revokedKp.public_key, not_before: NOW - DAY, not_after: NOW + DAY, status: "revoked" },
  "collector-expired": { identity: "collector", public_key: expiredKp.public_key, not_before: NOW - 90 * DAY, not_after: NOW - DAY, status: "retiring" },
  "collector-pending": { identity: "collector", public_key: pendingKp.public_key, not_before: NOW + DAY, not_after: NOW + 90 * DAY, status: "active" },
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
check("contract window ceilings match module", contract.windows.max_skew_s_ceiling === CONTRACT_MAX_SKEW_S && contract.windows.max_age_s_ceiling === CONTRACT_MAX_AGE_S
  && NONCE_RETENTION_S === CONTRACT_MAX_SKEW_S + CONTRACT_MAX_AGE_S && DEFAULT_SKEW_S <= CONTRACT_MAX_SKEW_S && DEFAULT_MAX_AGE_S <= CONTRACT_MAX_AGE_S);
check("contract binds the request Content-Type header", contract.bound_request_headers.content_type.startsWith(CONTENT_TYPE_HEADER + " "));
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
  canon === [SIGNATURE_SCHEME, "1", "POST", "/intel/v1/ingest", "a=1&b=2", AUD, "collector", "collector-2026-12", String(NOW), NONCE, "", digest].join("\n"), canon);
check("canonical form: object, pair-list and string queries agree", canonicalRequest({ ...base, query: { b: "2", a: "1" } }) === canon && canonicalRequest({ ...base, query: [["a", "1"], ["b", "2"]] }) === canon);
check("canonical form: repeated slashes rejected, never collapsed (F5)", throwsCanon(() => canonicalRequest({ ...base, path: "/intel//v1///ingest" }))
  && throwsCanon(() => canonicalRequest({ ...base, path: "//intel/v1/ingest" })) && throwsCanon(() => canonicalRequest({ ...base, path: "/intel/v1/ingest//" })));
check("canonical form: the signed path is the raw path exactly", canonicalRequest({ ...base, path: "/intel/v1/ingest/" }).split("\n")[3] === "/intel/v1/ingest/");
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
  check("verifier audience uppercase variant → invalid_config", await reasonOf(verify(h1, { audience: "Intel-Worker" })) === "invalid_config");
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
  store.sweep(NOW + NONCE_RETENTION_S);
  check("after nonce expiry and sweep the request is still refused by the timestamp window",
    store.size === 0 && await reasonOf(verify(h1, { nonces: store, now: NOW + NONCE_RETENTION_S })) === "timestamp_expired");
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
  check("nonce reservation id is key_id:nonce, expiry is timestamp + contract ceilings (not the local window)",
    calls.length === 1 && calls[0][0] === `collector-2026-12:${h1[HEADERS.nonce]}` && calls[0][1] === NOW + CONTRACT_MAX_AGE_S + CONTRACT_MAX_SKEW_S, calls);
  calls.length = 0;
  await verify(h1, { nonces: spy, skew_s: 0, max_age_s: 10 });
  check("nonce expiry does not shrink with a tighter local window", calls[0][1] === NOW + NONCE_RETENTION_S, calls);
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
{
  // INT-004: a key lives at most its rotation plus its overlap; an identity without a credential, the contract's maximum.
  const C = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/identities.v1.json"), "utf8"));
  const ring = (identity, days, extra = 0) => ({ a: { ...keyring["collector-2026-12"], identity, not_before: NOW, not_after: NOW + days * DAY + extra } });
  for (const [identity, spec] of Object.entries(C.identities)) {
    const c = spec.credentials[0], days = c ? c.rotation_max_days + c.overlap_days : C.max_rotation_days;
    check(`validateKeyring: a ${identity} key may live ${days} days and not a second longer`, validateKeyring(ring(identity, days)).ok && !validateKeyring(ring(identity, days, 1)).ok, validateKeyring(ring(identity, days)));
  }
  let threw = false; try { loadKeyring(ring("collector", 3650)); } catch { threw = true; }
  check("loadKeyring: a ten-year collector key is refused", threw);
  check("validateKeyring: a revoked key over the limit is refused too", !validateKeyring({ a: { ...ring("collector", 3650).a, status: "revoked" } }).ok);
  check("validateKeyring: an identity named like an object method is an error, not a crash", !validateKeyring(ring("toString", 1)).ok);
}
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

// --- review regressions (independent review of #1086, attacks A1–A21) ----------------------
const sameCanon = (a, b) => canonicalQuery(a) === canonicalQuery(b);
const signQ = (query, over = {}) => sign({ query, ...over });
{
  // A1 / F2a: "+" is a space, exactly as URLSearchParams reads it.
  const h = await signQ("q=a%2Bb");
  check("A1: signed q=a%2Bb, sent q=a+b (server reads 'a b') → bad_signature", await reasonOf(verify(h, { query: "q=a+b" })) === "bad_signature");
  check("A1: '+' decodes to a space like URLSearchParams", JSON.stringify(queryPairs("q=a+b")) === JSON.stringify([...new URLSearchParams("q=a+b")]) && sameCanon("q=a+b", "q=a%20b") && !sameCanon("q=a+b", "q=a%2Bb"));
  // A2 / F2b: order of repeated names is preserved.
  const h2 = await signQ("limit=10&limit=1000");
  check("A2: limit=10&limit=1000 ≠ limit=1000&limit=10 → bad_signature", !sameCanon("limit=10&limit=1000", "limit=1000&limit=10") && await reasonOf(verify(h2, { query: "limit=1000&limit=10" })) === "bad_signature");
  check("A2: names are sorted, repeated values keep their order", canonicalQuery("z=1&limit=10&a=2&limit=1000") === "a=2&limit=10&limit=1000&z=1");
  check("A2: interleaving of different names does not matter", sameCanon("a=1&b=2&a=3", "b=2&a=1&a=3"));
  // A3 / F1: URLSearchParams is iterated, Map and other objects rejected.
  const h3 = await signQ(new URLSearchParams("batch=42"));
  check("A3: URLSearchParams canonicalises to its pairs", canonicalQuery(new URLSearchParams("batch=42&x=1")) === "batch=42&x=1");
  check("A3: signed URLSearchParams(batch=42), sent batch=42&admin=1 → bad_signature",
    await reasonOf(verify(h3, { query: new URL("https://x/intel/v1/ingest?batch=42&admin=1").searchParams })) === "bad_signature");
  check("A3: URLSearchParams, string, pair list and object agree", (await verify(h3, { query: "?batch=42" })).ok === true
    && sameCanon(new URLSearchParams("batch=42"), [["batch", "42"]]) && sameCanon("batch=42", { batch: "42" }));
  check("A3: Map query → CanonicalError", throwsCanon(() => canonicalQuery(new Map([["a", "1"]]))));
  check("A3: Map query at verify time → malformed", await reasonOf(verify(h1, { query: new Map([["batch", "42"]]) })) === "malformed");
  check("A3: class instance, Date, number and boolean queries → CanonicalError",
    [new (class Q { constructor() { this.a = "1"; } })(), new Date(0), 5, true].every((q) => throwsCanon(() => canonicalQuery(q))));
  check("A3: null-prototype object accepted", canonicalQuery(Object.assign(Object.create(null), { a: "1" })) === "a=1");
  // A5 / F2d: array values and non-string values rejected.
  check("A5: {a:['1','2']} → CanonicalError (no longer equal to a=1,2)", throwsCanon(() => canonicalQuery({ a: ["1", "2"] })));
  check("A5: non-string object values → CanonicalError", throwsCanon(() => canonicalQuery({ a: 1 })) && throwsCanon(() => canonicalQuery({ a: null })));
  check("A5: malformed pair-list entries → CanonicalError", [[["a"]], [["a", 1]], [["a", "1", "x"]], ["a=1"]].every((q) => throwsCanon(() => canonicalQuery(q))));
  // A4 / F2c: documented equivalences that match the server's parsed view.
  check("A4: 'k' and 'k=' are the same pair (URLSearchParams reads both as '')", sameCanon("dry_run", "dry_run=")
    && new URLSearchParams("dry_run").get("dry_run") === new URLSearchParams("dry_run=").get("dry_run"));
  check("A4: empty pairs are skipped like URLSearchParams", sameCanon("a=1&&b=2&", "a=1&b=2") && [...new URLSearchParams("a=1&&b=2&")].length === 2);
  check("A4: 'k=' differs from 'k=0' and from no k", !sameCanon("k=", "k=0") && !sameCanon("k=", ""));
  check("query: one leading '?' is optional", sameCanon("?a=1", "a=1") && canonicalQuery("??a=1") === "%3Fa=1");
  check("query: malformed percent escapes rejected", throwsCanon(() => canonicalQuery("a=%zz")) && throwsCanon(() => canonicalQuery("a=%2")) && throwsCanon(() => canonicalQuery("a=%C3")));
  check("query: lone surrogate rejected", throwsCanon(() => canonicalQuery([["a", "\uD800"]])));
  check("query: canonical encoding is strict RFC 3986 with uppercase hex", canonicalQuery([["k ~*", "a&b=c+é!'()"]]) === "k%20~%2A=a%26b%3Dc%2B%C3%A9%21%27%28%29");
  check("query: percent-hex case does not matter (same decoded value)", sameCanon("a=%2b", "a=%2B"));
}
{
  // F2 property test: canonical(a) == canonical(b) iff the per-name value lists are equal, in order;
  // and string / URLSearchParams / pair-list inputs agree with URLSearchParams' parsed view.
  let seed = 0x1086;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const atoms = ["", "a", "b", "+", " ", "&", "=", "%", "%2B", "é", "~", "*", "?", "#", "/"];
  const str = () => Array.from({ length: rnd(3) }, () => atoms[rnd(atoms.length)]).join("");
  const pairsOf = () => Array.from({ length: rnd(4) }, () => [["a", "b", "+", " "][rnd(4)], ["", "1", "+", " ", "%2B"][rnd(5)]]);
  const view = (pairs) => {
    const m = new Map();
    for (const [k, v] of pairs) { if (!m.has(k)) m.set(k, []); m.get(k).push(v); }
    return JSON.stringify([...m.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)));
  };
  let mismatches = 0, equalCases = 0, viewMismatch = 0;
  for (let i = 0; i < 4000; i++) {
    const a = pairsOf();
    const b = rnd(2) ? pairsOf() : [...a].sort(() => rnd(3) - 1);
    const ca = canonicalQuery(a), cb = canonicalQuery(b);
    if ((ca === cb) !== (view(a) === view(b))) mismatches++;
    if (ca === cb) equalCases++;
    const c = Array.from({ length: rnd(4) }, () => [str(), str()]);
    const usp = new URLSearchParams(c);
    const viaString = canonicalQuery(usp.toString());
    if (viaString !== canonicalQuery(c) || canonicalQuery(usp) !== canonicalQuery(c)) viewMismatch++;
    if (JSON.stringify(queryPairs(usp.toString())) !== JSON.stringify([...new URLSearchParams(usp.toString())])) viewMismatch++;
  }
  check("property: canonical(a)==canonical(b) iff per-name value lists equal in order (4000 cases)", mismatches === 0 && equalCases > 200, { mismatches, equalCases });
  check("property: string, URLSearchParams and pair-list inputs agree with URLSearchParams' parsed view", viewMismatch === 0, { viewMismatch });
}
{
  // A6 / F5: repeated slashes rejected at verify time; the path is never rewritten.
  const h = await sign();
  check("A6: signed /intel/v1/ingest, sent //intel//v1/ingest → malformed", await reasonOf(verify(h, { path: "//intel//v1/ingest" })) === "malformed");
  check("A6: trailing slash is a different path → bad_signature", await reasonOf(verify(h, { path: "/intel/v1/ingest/" })) === "bad_signature");
  check("A6: signing a path with '//' throws", await signRequest({ privateKey: collectorNext.privateKey, key_id: "collector-2026-12", identity: "collector", audience: AUD, ...REQ, path: "/a//b" }).then(() => false, (e) => e instanceof CanonicalError));
}
{
  // A9 / F3: windows must be integers in [0, ceiling]; anything else fails closed.
  const future = await sign({ timestamp: NOW + 100000 });
  const old = await sign({ timestamp: NOW - 100000 });
  check("A9: skew_s '300' (string) → invalid_config", await reasonOf(verify(future, { skew_s: "300" })) === "invalid_config");
  check("A9b: max_age_s NaN → invalid_config", await reasonOf(verify(old, { max_age_s: NaN })) === "invalid_config");
  check("A9c: max_age_s Number(undefined) → invalid_config", await reasonOf(verify(old, { max_age_s: Number(undefined) })) === "invalid_config");
  const bad = [null, -1, 1.5, 901, Infinity, -Infinity, "60", true, {}, 2 ** 53];
  let allBad = true;
  for (const v of bad) {
    if (await reasonOf(verify(h1, { skew_s: v })) !== "invalid_config") allBad = false;
    if (await reasonOf(verify(h1, { max_age_s: v })) !== "invalid_config") allBad = false;
  }
  check("F3: null, negative, fractional, > 900, infinite, string, boolean, object windows → invalid_config", allBad);
  check("F3: windows at the ceiling (900) and at 0 are accepted config", (await verify(await sign(), { skew_s: CONTRACT_MAX_SKEW_S, max_age_s: CONTRACT_MAX_AGE_S })).ok === true
    && (await verify(await sign(), { skew_s: 0, max_age_s: 0 })).ok === true);
  check("F3: omitted windows use the defaults", (await verify(await sign({ timestamp: NOW - DEFAULT_MAX_AGE_S }), { skew_s: undefined, max_age_s: undefined })).ok === true);
  const store = memoryNonceStore();
  check("F3: invalid_config wins over a valid signature and does not consume the nonce", await reasonOf(verify(h1, { nonces: store, skew_s: "300" })) === "invalid_config" && store.size === 0);
  check("F3: missing or non-object keyring → invalid_config", await reasonOf(verify(h1, { keyring: null })) === "invalid_config" && await reasonOf(verify(h1, { keyring: [] })) === "invalid_config");
  check("F3: unparsable clock → invalid_config", await reasonOf(verify(h1, { now: "yesterday" })) === "invalid_config");
}
{
  // Inclusive window bounds, with custom windows.
  const o = { skew_s: 60, max_age_s: 120 };
  check("window: timestamp exactly t+skew_s accepted (inclusive)", (await verify(await sign({ timestamp: NOW + 60 }), o)).ok === true);
  check("window: timestamp t+skew_s+1 → timestamp_in_future", await reasonOf(verify(await sign({ timestamp: NOW + 61 }), o)) === "timestamp_in_future");
  check("window: timestamp exactly t-max_age_s accepted (inclusive)", (await verify(await sign({ timestamp: NOW - 120 }), o)).ok === true);
  check("window: timestamp t-max_age_s-1 → timestamp_expired", await reasonOf(verify(await sign({ timestamp: NOW - 121 }), o)) === "timestamp_expired");
}
{
  // A11 / F4: a shared store across verifiers with different windows.
  const st = memoryNonceStore();
  const h = await sign();
  const a = await verify(h, { nonces: st, now: NOW, max_age_s: 10, skew_s: 0 });
  st.sweep(NOW + 11);
  const b = await verify(h, { nonces: st, now: NOW + 200 });
  check("A11c: verifier A (10s/0s) accepts, sweep, verifier B (defaults) → replay", a.ok === true && b.reason === "replay", [a, b]);
  const st2 = memoryNonceStore();
  const h2 = await sign();
  const c = await verify(h2, { nonces: st2, now: NOW + DEFAULT_MAX_AGE_S }); st2.sweep(NOW + DEFAULT_MAX_AGE_S);
  check("A11: accepted at the max-age edge, swept, replayed → replay", c.ok === true && await reasonOf(verify(h2, { nonces: st2, now: NOW + DEFAULT_MAX_AGE_S })) === "replay");
  const st3 = memoryNonceStore();
  const h3 = await sign();
  await verify(h3, { nonces: st3, skew_s: CONTRACT_MAX_SKEW_S, max_age_s: CONTRACT_MAX_AGE_S });
  st3.sweep(NOW + CONTRACT_MAX_AGE_S);
  check("F4: widest verifier: still replay at ts + ceiling after a sweep", await reasonOf(verify(h3, { nonces: st3, now: NOW + CONTRACT_MAX_AGE_S, skew_s: CONTRACT_MAX_SKEW_S, max_age_s: CONTRACT_MAX_AGE_S })) === "replay");
}
{
  // A14: malleated signature S+L.
  const hh = await sign();
  const sig = fromBase64Url(hh[HEADERS.signature]);
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  let sc = 0n; for (let i = 31; i >= 0; i--) sc = (sc << 8n) | BigInt(sig[32 + i]);
  sc += L;
  const ns = new Uint8Array(sig); for (let i = 0; i < 32; i++) { ns[32 + i] = Number(sc & 255n); sc >>= 8n; }
  check("A14: malleated signature (S+L) → malformed", sc === 0n && await reasonOf(verify({ ...hh, [HEADERS.signature]: toBase64Url(ns) })) === "malformed");
  const allFF = new Uint8Array(sig); allFF.fill(0xff, 32);
  check("A14: scalar of all 0xff → malformed", await reasonOf(verify({ ...hh, [HEADERS.signature]: toBase64Url(allFF) })) === "malformed");
}
{
  // Small-order and non-canonical public keys.
  const hex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
  const weak = {
    zero: "00".repeat(32),
    identity: "01" + "00".repeat(31),
    identity_signbit: "01" + "00".repeat(30) + "80",
    order2: "ec" + "ff".repeat(30) + "7f",
    order4_signbit: "00".repeat(31) + "80",
    order8: "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    order8b: "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    y_eq_p: "ed" + "ff".repeat(30) + "7f",
    y_eq_p_plus_1: "ee" + "ff".repeat(30) + "7f",
  };
  let rejected = 0;
  for (const [name, h] of Object.entries(weak)) {
    const r = validateKeyring({ k1: { ...keyring["collector-2026-12"], public_key: toBase64Url(hex(h)) } });
    if (!r.ok && r.errors.some((e) => /small-order|non-canonical/.test(e))) rejected++;
    else console.log("   not rejected:", name, r.errors);
  }
  check("validateKeyring: all-zero, identity and other small-order / non-canonical points rejected", rejected === Object.keys(weak).length, rejected);
  check("weakPublicKeyReason: a generated key is fine", weakPublicKeyReason(fromBase64Url(collector.public_key)) === null);
  check("verifyRequest: an identity-point key in an unvalidated keyring → unknown_key",
    await reasonOf(verify(h1, { keyring: { "collector-2026-12": { ...keyring["collector-2026-12"], public_key: toBase64Url(hex(weak.identity)) } } })) === "unknown_key");
  check("validateKeyring: JWK small-order x rejected", !validateKeyring({ k1: { ...keyring["collector-2026-12"], public_key: { kty: "OKP", crv: "Ed25519", x: toBase64Url(hex(weak.zero)) } } }).ok);
}
{
  // A17: JWK members.
  const jwk = { kty: "OKP", crv: "Ed25519", x: collectorNext.public_key, alg: "RS256", use: "enc", key_ops: ["encrypt"] };
  const kr = { "collector-2026-12": { ...keyring["collector-2026-12"], public_key: jwk } };
  check("A17: JWK with alg RS256 / use enc / key_ops encrypt rejected by validateKeyring", !validateKeyring(kr).ok);
  check("A17: and refused by verifyRequest → unknown_key", await reasonOf(verify(h1, { keyring: kr })) === "unknown_key");
  const okJwk = { kty: "OKP", crv: "Ed25519", x: collectorNext.public_key, alg: "EdDSA", use: "sig", key_ops: ["verify"], kid: "c" };
  check("JWK with alg EdDSA, use sig, key_ops verify accepted", validateKeyring({ "collector-2026-12": { ...keyring["collector-2026-12"], public_key: okJwk } }).ok
    && (await verify(h1, { keyring: { "collector-2026-12": { ...keyring["collector-2026-12"], public_key: okJwk } } })).ok === true);
  check("A20: same key raw and as JWK under two key ids rejected", !validateKeyring({
    a: { ...keyring["collector-2026-12"] }, b: { ...keyring["collector-2026-12"], identity: "release", public_key: { kty: "OKP", crv: "Ed25519", x: collectorNext.public_key } } }).ok);
}
{
  // A21: rotationPlan never classifies an unusable entry as signing.
  const plan = rotationPlan({
    x: { identity: "collector", status: "active", not_before: "x", not_after: "y" },
    y: { identity: "collector", status: "ACTIVE", not_before: NOW - DAY, not_after: NOW + DAY },
    z: { identity: "collector", status: "active", not_before: NOW + DAY, not_after: NOW - DAY },
    w: null,
  }, NOW);
  check("A21: garbage window, unknown status, inverted window, null entry → invalid, never signing",
    plan.signing.length === 0 && JSON.stringify(plan.invalid) === JSON.stringify(["w", "x", "y", "z"]) && plan.warnings.some((w) => /x is invalid/.test(w)), plan);
  check("rotationPlan: the valid test keyring has no invalid entries", rotationPlan(keyring, NOW).invalid.length === 0);
}
{
  // loadKeyring validates and deep-freezes.
  const loaded = loadKeyring(keyring);
  check("loadKeyring: returns a deep-frozen copy", Object.isFrozen(loaded) && Object.isFrozen(loaded["collector-2026-12"]) && loaded !== keyring);
  let threw = null;
  try { loadKeyring({ a: { ...keyring["collector-2026-12"], status: "enabled" } }); } catch (e) { threw = e; }
  check("loadKeyring: throws with the validation errors on a bad keyring", threw && Array.isArray(threw.errors) && threw.errors.length > 0);
  check("verifyRequest works with a loaded keyring", (await verify(await sign(), { keyring: loaded })).ok === true);
  let mutated = false;
  try { loaded["collector-2026-12"].status = "revoked"; mutated = loaded["collector-2026-12"].status === "revoked"; } catch { mutated = false; }
  check("loadKeyring: entries cannot be changed after loading", !mutated);
}
{
  // Content-Type is bound.
  const hj = await sign({ content_type: "application/json" });
  check("content-type: signRequest returns the content-type header it signed", hj[CONTENT_TYPE_HEADER] === "application/json");
  check("content-type: verified from the request's own header", (await verify(hj)).ok === true);
  check("content-type: changed to text/plain → bad_signature", await reasonOf(verify({ ...hj, [CONTENT_TYPE_HEADER]: "text/plain" })) === "bad_signature");
  check("content-type: dropped → bad_signature", await reasonOf(verify((({ [CONTENT_TYPE_HEADER]: _, ...rest }) => rest)(hj))) === "bad_signature");
  check("content-type: added to a request signed without one → bad_signature", await reasonOf(verify({ ...h1, "Content-Type": "application/json" })) === "bad_signature");
  check("content-type: case and spacing normalised", (await verify({ ...hj, [CONTENT_TYPE_HEADER]: "Application/JSON " })).ok === true
    && canonicalContentType("Application/JSON ; Charset=\"UTF-8\"") === "application/json;charset=utf-8");
  check("content-type: charset is part of the binding", await reasonOf(verify({ ...hj, [CONTENT_TYPE_HEADER]: "application/json; charset=utf-8" })) === "bad_signature");
  check("content-type: other parameters → malformed", await reasonOf(verify({ ...hj, [CONTENT_TYPE_HEADER]: "multipart/form-data; boundary=x" })) === "malformed");
  check("content-type: duplicated header → malformed", await (async () => { const H = new Headers(hj); H.append("content-type", "text/plain"); return (await verify(H)).reason === "malformed"; })());
  check("content-type: line break / garbage → CanonicalError", throwsCanon(() => canonicalContentType("application/json\n")) && throwsCanon(() => canonicalContentType("json")) && throwsCanon(() => canonicalContentType("a/b;charset=")));
  check("content-type: explicit content_type argument overrides the header", (await verify(hj, { content_type: "application/json" })).ok === true
    && await reasonOf(verify(hj, { content_type: "" })) === "bad_signature");
}
{
  // Documented: method names are uppercased (fetch normalises standard methods the same way).
  check("method: lowercase 'post' verifies as POST (documented)", (await verify(await sign(), { method: "post" })).ok === true);
}

// --- docs present and clean --------------------------------------------------------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/signatures.md"), "utf8");
  check("docs/intel/signatures.md lists every reason", Object.keys(REASONS).every((r) => doc.includes("`" + r + "`")));
  check("docs/intel/signatures.md names every header", Object.values(HEADERS).every((n) => doc.toLowerCase().includes(n)));
  check("docs/intel/signatures.md has no github.com links and no real-time wording", !/github\.com/.test(doc) && !/real[- ]time/i.test(doc));
  check("docs/intel/signatures.md documents loadKeyring, query rules, content type and window ceilings",
    /loadKeyring/.test(doc) && /if and only if/.test(doc) && /stably sorted by encoded\s+name only/.test(doc) && /content-type/.test(doc) && /900/.test(doc) && /1800/.test(doc));
  check("docs/intel/signatures.md covers rotation, compromise and dependencies", /rotation/i.test(doc) && /compromise/i.test(doc) && /#1087/.test(doc) && /#1081/.test(doc) && /#1072/.test(doc));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
