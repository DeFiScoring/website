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
import { secp256k1 } from "@noble/curves/secp256k1";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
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

// Ed25519, RFC 8032 section 7.1 test 1 (empty message), verified through WebCrypto.
const ED = {
  pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};
const edKey = await subtle.importKey("raw", hexToBytes(ED.pub), { name: "Ed25519" }, false, ["verify"]);
check("WebCrypto Ed25519 verifies RFC 8032 test 1", await subtle.verify("Ed25519", edKey, hexToBytes(ED.sig), new Uint8Array()));
check("WebCrypto Ed25519 rejects RFC 8032 test 1 with one byte changed",
  !(await subtle.verify("Ed25519", edKey, hexToBytes("f" + ED.sig.slice(1)), new Uint8Array())));

// ---- export paths ----------------------------------------------------------------------------
// Every bare package subpath the Worker imports must resolve through the
// package's export map (@noble/hashes 2 dropped `sha256`; @noble/curves 2
// dropped `secp256k1`: #478, #480).
function* jsFiles(dir) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) yield* jsFiles(p);
    else if (/\.(m?js)$/.test(f)) yield p;
  }
}
const imported = new Set();
for (const f of jsFiles(path.join(root, "worker"))) {
  for (const m of readFileSync(f, "utf8").matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?from\s+["'](@noble\/[^"']+)["']/g)) imported.add(m[1]);
}
check("the Worker imports @noble subpaths (the list below is not empty)", imported.size > 0, [...imported]);
for (const spec of [...imported].sort()) {
  let ok = false, err = null;
  try { await import(spec); ok = true; } catch (e) { err = e.code || e.message; }
  check(`export path ${spec} resolves`, ok, err);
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
