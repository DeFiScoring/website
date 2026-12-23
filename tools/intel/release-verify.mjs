#!/usr/bin/env node
// Offline verification of a signed intelligence release (INT-027, #1095).
//
//   node tools/intel/release-verify.mjs --release <envelope.json> --keys <trusted-keys.json> --now <ISO>
//        [--current <current.json>] [--objects <dir>]
//
// trusted-keys.json: { "<key_id>": { "jwk": { "kty": "OKP", "crv": "Ed25519", "x": "…" }, "revoked_at"?: ISO } }
//   public keys only; a file holding a private key ("d") is refused.
// current.json: { "generation": N, "manifest_digest": "sha256:…" } of the release now active.
// --objects: a directory of files named by their sha256 hex; every listed object is re-hashed.
//
// Prints one JSON line { ok, reason, ... } and exits 0 only when the release verifies.
// Reads local files only; no network, no key generation, nothing written.

import fs from "node:fs";
import path from "node:path";
import { verifyRelease } from "./lib/release-manifest.mjs";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const out = (o, code) => { console.log(JSON.stringify(o)); process.exit(code); };

const releasePath = arg("release");
const keysPath = arg("keys");
const now = arg("now");
if (!releasePath || !keysPath || !now) out({ ok: false, reason: "usage", usage: "--release <file> --keys <file> --now <ISO> [--current <file>] [--objects <dir>]" }, 2);

let raw, envelope, keyFile, current = null;
try {
  raw = fs.readFileSync(releasePath);
  envelope = JSON.parse(raw.toString("utf8"));
  keyFile = JSON.parse(fs.readFileSync(keysPath, "utf8"));
  if (arg("current")) current = JSON.parse(fs.readFileSync(arg("current"), "utf8"));
} catch { out({ ok: false, reason: "unreadable-input" }, 2); }

const trustedKeys = {};
for (const [keyId, k] of Object.entries(keyFile ?? {})) {
  if (!k || typeof k !== "object" || !k.jwk || k.jwk.d !== undefined) out({ ok: false, reason: "keys-file-invalid", key_id: keyId.slice(0, 64) }, 2);
  try {
    trustedKeys[keyId] = { publicKey: await crypto.subtle.importKey("jwk", { kty: k.jwk.kty, crv: k.jwk.crv, x: k.jwk.x }, { name: "Ed25519" }, false, ["verify"]), revoked_at: k.revoked_at };
  } catch { out({ ok: false, reason: "keys-file-invalid", key_id: keyId.slice(0, 64) }, 2); }
}

const dir = arg("objects");
const getObject = dir ? async (digest) => {
  const h = String(digest).replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  try { return new Uint8Array(fs.readFileSync(path.join(dir, h))); } catch { return null; }
} : undefined;

const r = await verifyRelease(envelope, { trustedKeys, now, current, getObject, rawBytes: new Uint8Array(raw) });
out(r, r.ok ? 0 : 1);
