// Known answers for every digest, MAC and signature primitive the Worker
// uses (#578), and the package export paths it imports them through.
//
// A dependency update (Dependabot, a lockfile refresh, a runtime bump) that
// changes a hash, an HMAC, a key derivation or an export path fails here with
// the primitive named, before any score, session or evidence hash changes in
// production. Vectors are published test vectors (FIPS 180-4 / NIST CAVP,
// Keccak team, RFC 4231, RFC 8032) and the secp256k1 generator point; nothing
// here is a secret or a customer value. Offline: no network.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/crypto-known-answers.mjs
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 as nobleSha256, sha512 as nobleSha512 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { hmac } from "@noble/hashes/hmac.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
// The curve library and the Worker modules that use it are imported here,
// not statically: an update that removes an export path or an API they use
// (@noble/curves 2.x, #480) then fails a named check instead of stopping
// the file before any check runs.
async function load(spec) {
  try { return await import(spec); } catch (e) { check(`import ${spec}`, false, e.code || e.message); return null; }
}
async function section(name, fn) {
  try { await fn(); } catch (e) { check(`${name}: runs without throwing`, false, String(e?.message || e).slice(0, 300)); }
}
const hex = (b) => Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString("hex");
const subtle = globalThis.crypto.subtle;

// ---- digests -----------------------------------------------------------------------------
const SHA256 = {
  "": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  abc: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq": "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
};
for (const [msg, want] of Object.entries(SHA256)) {
  check(`@noble/hashes sha256(${JSON.stringify(msg.slice(0, 12))}) is the FIPS 180-4 answer`, bytesToHex(nobleSha256(utf8ToBytes(msg))) === want, bytesToHex(nobleSha256(utf8ToBytes(msg))));
  const web = hex(await subtle.digest("SHA-256", new TextEncoder().encode(msg)));
  check(`WebCrypto SHA-256(${JSON.stringify(msg.slice(0, 12))}) is the same answer`, web === want, web);
}
const SHA512_ABC = "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f";
check("@noble/hashes sha512(\"abc\") is the FIPS 180-4 answer", bytesToHex(nobleSha512(utf8ToBytes("abc"))) === SHA512_ABC);
check("WebCrypto SHA-512(\"abc\") is the same answer", hex(await subtle.digest("SHA-512", new TextEncoder().encode("abc"))) === SHA512_ABC);
// Keccak-256 as Ethereum uses it (not NIST SHA3-256, whose empty digest is a7ffc6f8...).
check("keccak_256(\"\") is Ethereum's empty hash, not SHA3-256's", bytesToHex(keccak_256(new Uint8Array())) === "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
check("keccak_256(\"abc\") is the Keccak team's answer", bytesToHex(keccak_256(utf8ToBytes("abc"))) === "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
check("keccak_256 of an ERC-20 transfer signature is its selector",
  bytesToHex(keccak_256(utf8ToBytes("transfer(address,uint256)"))).slice(0, 8) === "a9059cbb");

// ---- MACs (RFC 4231) -----------------------------------------------------------------------
const RFC4231 = [
  { key: "0b".repeat(20), data: hex(utf8ToBytes("Hi There")), sha256: "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7" },
  { key: hex(utf8ToBytes("Jefe")), data: hex(utf8ToBytes("what do ya want for nothing?")), sha256: "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843" },
];
for (const [i, v] of RFC4231.entries()) {
  const n = bytesToHex(hmac(nobleSha256, hexToBytes(v.key), hexToBytes(v.data)));
  check(`@noble/hashes hmac(sha256) RFC 4231 case ${i + 1}`, n === v.sha256, n);
  const k = await subtle.importKey("raw", hexToBytes(v.key), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const w = hex(await subtle.sign("HMAC", k, hexToBytes(v.data)));
  check(`WebCrypto HMAC-SHA-256 RFC 4231 case ${i + 1}`, w === v.sha256, w);
  check(`WebCrypto HMAC verify accepts RFC 4231 case ${i + 1} and rejects a flipped bit`,
    (await subtle.verify("HMAC", k, hexToBytes(v.sha256), hexToBytes(v.data))) &&
    !(await subtle.verify("HMAC", k, hexToBytes(v.sha256.slice(0, -1) + (v.sha256.at(-1) === "0" ? "1" : "0")), hexToBytes(v.data))));
}

// ---- signatures -----------------------------------------------------------------------------
// secp256k1: private key 1 is the generator point; its Ethereum address is fixed.
const secp256k1 = (await load("@noble/curves/secp256k1"))?.secp256k1;
if (secp256k1) await section("secp256k1 generator", () => {
const G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const one = hexToBytes("00".repeat(31) + "01");
check("secp256k1: private key 1 gives the generator point (compressed)", bytesToHex(secp256k1.getPublicKey(one, true)) === G);
const uncompressed = secp256k1.getPublicKey(one, false);
const addr = "0x" + bytesToHex(keccak_256(uncompressed.slice(1))).slice(-40);
check("secp256k1 + keccak_256: private key 1's Ethereum address is 0x7e5f…5bdf", addr === "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf", addr);
const digest = keccak_256(utf8ToBytes("defiscoring known-answer"));
const sig = secp256k1.sign(digest, one);
check("secp256k1: RFC 6979 signing is deterministic", bytesToHex(sig.toCompactRawBytes()) === bytesToHex(secp256k1.sign(digest, one).toCompactRawBytes()));
check("secp256k1: the signature verifies, and recovers the signer's key", secp256k1.verify(sig, digest, G) && bytesToHex(sig.recoverPublicKey(digest).toRawBytes(true)) === G);
check("secp256k1: a different message does not verify", !secp256k1.verify(sig, keccak_256(utf8ToBytes("other")), G));
check("secp256k1: signatures are low-s (EIP-2)", sig.s <= secp256k1.CURVE.n / 2n);
});

// Ed25519, RFC 8032 section 7.1 test 1 (empty message), verified through WebCrypto.
const ED = {
  pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};
const edKey = await subtle.importKey("raw", hexToBytes(ED.pub), { name: "Ed25519" }, false, ["verify"]);
check("WebCrypto Ed25519 verifies RFC 8032 test 1", await subtle.verify("Ed25519", edKey, hexToBytes(ED.sig), new Uint8Array()));
check("WebCrypto Ed25519 rejects RFC 8032 test 1 with one byte changed",
  !(await subtle.verify("Ed25519", edKey, hexToBytes("f" + ED.sig.slice(1)), new Uint8Array())));

// ---- sign-in (SIWE, EIP-191 personal_sign) through worker/lib/auth.js -------------------------
// ERC-2098 "Test Cases" (https://github.com/ethereum/ERCs/blob/master/ERCS/erc-2098.md):
// private key 0x1234567890123456789012345678901234567890123456789012345678901234
// signs "Hello World" and "It's a small(er) world" with personal_sign; r, s,
// v and the 64-byte compact form are copied from the spec. The signer's
// address is not in the spec: it was derived once from that key, and the
// public key was checked independently with OpenSSL (Python cryptography,
// ec.derive_private_key on SECP256K1) before it was committed here.
const ERC2098_ADDRESS = "0x2e988a386a799f506693793c6a5af6b54dfaabfb";
const ERC2098 = [
  { msg: "Hello World", r: "68a020a209d3d56c46f38cc50a33f704f4a9a10a59377f8dd762ac66910e9b90", s: "7e865ad05c4035ab5792787d4a0297a43617ae897930a6fe4d822b8faea52064", v: 27,
    yParityAndS: "7e865ad05c4035ab5792787d4a0297a43617ae897930a6fe4d822b8faea52064" },
  { msg: "It's a small(er) world", r: "9328da16089fcba9bececa81663203989f2df5fe1faa6291a45381c81bd17f76", s: "139c6d6b623b42da56557e5e734a43dc83345ddfadec52cbe24d0cc64f550793", v: 28,
    yParityAndS: "939c6d6b623b42da56557e5e734a43dc83345ddfadec52cbe24d0cc64f550793" },
];
// A sign-in message in the ERC-4361 example's form
// (https://github.com/ethereum/ERCs/blob/master/ERCS/erc-4361.md, "Example message"),
// for the ERC-2098 key's address instead of the example's contract address.
// Signed once with that key (RFC 6979, deterministic); the signature was
// checked with OpenSSL (ECDSA verify on SECP256K1 over the EIP-191 digest
// below) before it was committed. Nothing here is a live key or account.
const SIWE_MESSAGE = `example.com wants you to sign in with your Ethereum account:
0x2e988A386a799F506693793c6A5AF6B54dfAaBfB

I accept the ExampleOrg Terms of Service: https://example.com/tos

URI: https://example.com/login
Version: 1
Chain ID: 1
Nonce: 32891756
Issued At: 2021-09-30T16:25:24Z
Resources:
- ipfs://bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq/
- https://example.com/my-web2-claim.json`;
const SIWE_DIGEST = "033f09d6a120d9b9e0f0487783d294b4cb43694e267a3097c0c405d07401a93e";
const SIWE_SIGNATURE = "0x7bcb9a7d4f97e2df55e86169aeee2703d333313144da64d5dedb4ece42ff792d641b78dab74c0ae54a9ca55d2a13e41e0323c8a900ac31decfe9dd13533c81e61c";
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
// One hex character changed, never to the same character.
const flip = (h, i) => h.slice(0, i) + (h[i] === "0" ? "1" : "0") + h.slice(i + 1);

const auth = await load("../worker/lib/auth.js");
if (auth) {
  await section("ERC-2098 vectors", () => {
    for (const [i, v] of ERC2098.entries()) {
      const full = "0x" + v.r + v.s + v.v.toString(16);
      check(`auth.recoverPersonalSignAddress: ERC-2098 case ${i + 1} (65 bytes, v=${v.v}) recovers the signer`, auth.recoverPersonalSignAddress(v.msg, full) === ERC2098_ADDRESS, auth.recoverPersonalSignAddress(v.msg, full));
      const compact = "0x" + v.r + v.yParityAndS;
      check(`auth.recoverPersonalSignAddress: ERC-2098 case ${i + 1} compact form (64 bytes) recovers the signer`, auth.recoverPersonalSignAddress(v.msg, compact) === ERC2098_ADDRESS, auth.recoverPersonalSignAddress(v.msg, compact));
      const v01 = "0x" + v.r + v.s + (v.v - 27).toString(16).padStart(2, "0");
      check(`auth.recoverPersonalSignAddress: ERC-2098 case ${i + 1} with v as 0/1 recovers the signer`, auth.recoverPersonalSignAddress(v.msg, v01) === ERC2098_ADDRESS);
      check(`auth.recoverPersonalSignAddress: ERC-2098 case ${i + 1} for another message does not recover the signer`, auth.recoverPersonalSignAddress(v.msg + ".", full) !== ERC2098_ADDRESS);
      const high = (SECP256K1_N - BigInt("0x" + v.s)).toString(16).padStart(64, "0");
      const malleated = "0x" + v.r + high + (v.v === 27 ? 28 : 27).toString(16);
      // auth.js folds s into the low half and keeps the v it was given, so the
      // high-s twin of a valid signature recovers some other key: the
      // malleated copy is never accepted for the signer (EIP-2).
      check(`auth.recoverPersonalSignAddress: ERC-2098 case ${i + 1} high-s twin (n - s, v flipped) is not accepted for the signer (EIP-2)`,
        auth.recoverPersonalSignAddress(v.msg, malleated) !== ERC2098_ADDRESS, auth.recoverPersonalSignAddress(v.msg, malleated));
    }
  });
  await section("SIWE known answer", async () => {
    check("auth.eip191Digest of the committed sign-in message is the committed digest", bytesToHex(auth.eip191Digest(SIWE_MESSAGE)) === SIWE_DIGEST, bytesToHex(auth.eip191Digest(SIWE_MESSAGE)));
    check("auth.parseSiweMessage reads the committed message (domain, address, chain, nonce, issued-at)", (() => {
      const p = auth.parseSiweMessage(SIWE_MESSAGE);
      return p && p.domain === "example.com" && p.address.toLowerCase() === ERC2098_ADDRESS && p.chainId === 1 && p.nonce === "32891756" && p.issuedAt === "2021-09-30T16:25:24Z";
    })());
    check("auth.recoverPersonalSignAddress: the committed sign-in signature recovers the committed address", auth.recoverPersonalSignAddress(SIWE_MESSAGE, SIWE_SIGNATURE) === ERC2098_ADDRESS, auth.recoverPersonalSignAddress(SIWE_MESSAGE, SIWE_SIGNATURE));
    check("auth.recoverPersonalSignAddress: one hex character changed in r, s or v does not recover it",
      [2, 70, 131].every((i) => auth.recoverPersonalSignAddress(SIWE_MESSAGE, flip(SIWE_SIGNATURE, i)) !== ERC2098_ADDRESS));
    // verifySiwe end to end at the message's own time, with a nonce store
    // that holds the nonce once, and a chain node that knows no contract
    // wallet at the address (so a mismatch cannot pass as EIP-1271).
    const realNow = Date.now, realFetch = globalThis.fetch;
    Date.now = () => Date.parse("2021-09-30T16:25:30Z");
    globalThis.fetch = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" }), { headers: { "content-type": "application/json" } });
    const env = () => ({ HEALTH_DB: { prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) }) } });
    try {
      const ok = await auth.verifySiwe(env(), { message: SIWE_MESSAGE, signature: SIWE_SIGNATURE, expectedDomains: ["example.com"] });
      check("auth.verifySiwe accepts the committed sign-in message and signature as an EOA sign-in for the committed address",
        ok.ok === true && ok.address === ERC2098_ADDRESS && ok.method === "eoa", ok);
      const bad = await auth.verifySiwe(env(), { message: SIWE_MESSAGE, signature: flip(SIWE_SIGNATURE, 70), expectedDomains: ["example.com"] });
      check("auth.verifySiwe refuses the same message with one hex character of the signature changed", bad.ok === false && bad.error === "signature_address_mismatch", bad);
      const other = await auth.verifySiwe(env(), { message: SIWE_MESSAGE.replace("Nonce: 32891756", "Nonce: 32891757"), signature: SIWE_SIGNATURE, expectedDomains: ["example.com"] });
      check("auth.verifySiwe refuses the signature over a message with one character changed", other.ok === false && other.error === "signature_address_mismatch", other);
    } finally {
      Date.now = realNow; globalThis.fetch = realFetch;
    }
  });
  // EIP-55 (https://eips.ethereum.org/EIPS/eip-55), "Test Cases": the
  // checksum is keccak_256 of the lowercase hex address.
  await section("EIP-55", () => {
    for (const a of ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb"]) {
      check(`auth.toChecksumAddress: EIP-55 test case ${a}`, auth.toChecksumAddress(a.toLowerCase()) === a, auth.toChecksumAddress(a.toLowerCase()));
    }
  });
}

// ---- billing webhook signature through worker/lib/stripe.js --------------------------------
// The Stripe-Signature scheme: v1 = HMAC-SHA256(secret, `${t}.${body}`), hex.
// The literal below was computed with Python's hmac/hashlib, not with the
// library under test. The secret is a test string, not a Stripe secret.
const STRIPE = {
  secret: "known-answer-test-secret",
  t: 1700000000,
  body: '{"id":"evt_known_answer","object":"event","type":"invoice.paid"}',
  v1: "288264b76ac8c58b635d9e803950362e8ff5999943215077c2b9686cb32767b4",
};
const stripe = await load("../worker/lib/stripe.js");
if (stripe) await section("Stripe webhook", async () => {
  const realNow = Date.now;
  Date.now = () => (STRIPE.t + 10) * 1000;
  try {
    const ok = await stripe.verifyWebhook(STRIPE.body, `t=${STRIPE.t},v1=${STRIPE.v1}`, STRIPE.secret);
    check("stripe.verifyWebhook accepts the committed header for the committed body and secret", ok?.id === "evt_known_answer", ok);
    check("stripe.verifyWebhook refuses the header with one hex character of v1 changed",
      (await stripe.verifyWebhook(STRIPE.body, `t=${STRIPE.t},v1=${flip(STRIPE.v1, 5)}`, STRIPE.secret)) === null);
    check("stripe.verifyWebhook refuses the committed header for a body with one character changed",
      (await stripe.verifyWebhook(STRIPE.body.replace("paid", "paie"), `t=${STRIPE.t},v1=${STRIPE.v1}`, STRIPE.secret)) === null);
  } finally {
    Date.now = realNow;
  }
});

// ---- report content hash through worker/lib/report-record.js ---------------------------------
// The canonical JSON and its SHA-256 were computed with Python
// (json.dumps(sort_keys=True, separators=(",", ":")) and hashlib.sha256).
const REPORT = {
  record: { id: "not-hashed", requested_by: "not-hashed", record_schema: "report-record/1", type: "asset", subject: { type: "asset", id: "asset:known-answer" },
    created_at: "2026-01-01T00:00:00.000Z", inputs: { snapshot_ids: ["snap-1"], model_versions: ["asset-v1"], registry_version: "reg-1" },
    snapshot_schema: "asset-snapshot/1", snapshot: { schema_version: "asset-snapshot/1", score: 71, band: "B", weights: [0.5, 0.25] } },
  canonical: '{"created_at":"2026-01-01T00:00:00.000Z","inputs":{"model_versions":["asset-v1"],"registry_version":"reg-1","snapshot_ids":["snap-1"]},"record_schema":"report-record/1","snapshot":{"band":"B","schema_version":"asset-snapshot/1","score":71,"weights":[0.5,0.25]},"snapshot_schema":"asset-snapshot/1","subject":{"id":"asset:known-answer","type":"asset"},"type":"asset"}',
  hash: "sha256:b37f1fa5a45b67352d0538d6bb976070526d7ebe9d8e6cc92105600e63d7aa0a",
};
const rr = await load("../worker/lib/report-record.js");
if (rr) await section("report content hash", () => {
  const { id, requested_by, ...content } = REPORT.record;
  check("report-record.canonicalJson of the committed content is the committed string", rr.canonicalJson(content) === REPORT.canonical, rr.canonicalJson(content));
  check("report-record.contentHash of the committed record is the committed digest", rr.contentHash(REPORT.record) === REPORT.hash, rr.contentHash(REPORT.record));
  check("report-record.contentHash changes when one snapshot value changes",
    rr.contentHash({ ...REPORT.record, snapshot: { ...REPORT.record.snapshot, score: 72 } }) !== REPORT.hash);
});

// ---- export paths ----------------------------------------------------------------------------
// Every bare @noble subpath imported by the Worker, the scripts and the tests
// must resolve through the installed package's export map (@noble/hashes 2
// dropped `sha256`; @noble/curves 2 dropped `secp256k1`: #478, #480). A
// failure names each file and line that imports the path.
function* jsFiles(dir) {
  for (const f of readdirSync(dir)) {
    if (f === "node_modules" || f.startsWith(".")) continue;
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) yield* jsFiles(p);
    else if (/\.(m?js|cjs)$/.test(f)) yield p;
  }
}
const imported = new Map(); // spec -> ["file:line", ...]
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](@noble\/[^"']+)["']/g;
for (const dir of ["worker", "scripts", "test"]) {
  for (const f of jsFiles(path.join(root, dir))) {
    const rel = path.relative(root, f).split(path.sep).join("/");
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const m of line.matchAll(IMPORT_RE)) {
        if (!imported.has(m[1])) imported.set(m[1], []);
        imported.get(m[1]).push(`${rel}:${i + 1}`);
      }
    });
  }
}
// This file's own probe of a removed path is not an import of it.
const self = "test/crypto-known-answers.mjs";
for (const [spec, at] of imported) { const keep = at.filter((x) => !(spec === "@noble/hashes/sha256" && x.startsWith(self + ":"))); if (keep.length) imported.set(spec, keep); else imported.delete(spec); }
check("worker/, scripts/ and test/ import @noble subpaths (the list below is not empty)", imported.size > 0, [...imported.keys()]);
check("the Worker's own imports are in the list", [...imported.values()].flat().some((x) => x.startsWith("worker/lib/auth.js:")), [...imported.values()].flat().slice(0, 5));
for (const spec of [...imported.keys()].sort()) {
  let ok = false, err = null;
  try { await import(spec); ok = true; } catch (e) { err = e.code || e.message; }
  check(`export path ${spec} resolves (imported at ${imported.get(spec).length} place${imported.get(spec).length === 1 ? "" : "s"})`, ok, { error: err, imported_at: imported.get(spec) });
}
let removed = null;
try { await import("@noble/hashes/sha256"); removed = "resolved"; } catch (e) { removed = e.code; }
check("the check catches a removed export: @noble/hashes/sha256 (dropped in 2.x, #478) does not resolve", removed === "ERR_PACKAGE_PATH_NOT_EXPORTED", removed);
for (const pkg of ["@noble/hashes", "@noble/curves"]) {
  // package.json is not in these export maps; read it from the install directly.
  const j = JSON.parse(readFileSync(path.join(root, "node_modules", pkg, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")).packages[`node_modules/${pkg}`]?.version;
  check(`${pkg}: the installed version is the lockfile's (${lock})`, j.version === lock, { installed: j.version, lock });
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
