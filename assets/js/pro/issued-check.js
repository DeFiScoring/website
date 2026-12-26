// assets/js/pro/issued-check.js
// ----------------------------------------------------------------------------
// Checks an issued file on the reader's device (#781). Two separate answers:
// are these the issued bytes, and does the issuer's signature hold? A key that
// is unknown, or a browser without Ed25519, means "not checked", never "altered".
//
//   checkIssuedFile(bytes, { manifest, signature, public_key, status }, subtle) → { ok, file_ok, result, title, text }
// ----------------------------------------------------------------------------

import { canonicalJson, sha256Hex } from "./canon.js";

const unhex = (s) => Uint8Array.from(String(s).match(/../g) || [], (h) => parseInt(h, 16));

async function signatureState({ manifest, signature, public_key }, subtle) {
  if (!public_key) return "unknown_key";
  let key;
  try { key = await subtle.importKey("raw", unhex(public_key), { name: "Ed25519" }, false, ["verify"]); } catch { return "not_supported"; }
  try { return (await subtle.verify({ name: "Ed25519" }, key, unhex(signature), new TextEncoder().encode(canonicalJson(manifest)))) ? "good" : "bad_signature"; } catch { return "bad_signature"; }
}

export async function checkIssuedFile(bytes, copy, subtle = globalThis.crypto?.subtle) {
  const same = sha256Hex(bytes) === copy.manifest.artifact_sha256;
  const signature = await signatureState(copy, subtle);
  const out = (result, title, text) => ({ ok: result === "verified", file_ok: same && signature !== "bad_signature", result, title, text });
  if (signature === "bad_signature") return out("bad_signature", "Signature does not match", "The issue record is not the one that was signed. Do not rely on this report; ask the sender.");
  if (!same) return out("bytes_mismatch", "Different file", "This file is not the one that was issued. It was changed, or it is another report.");
  if (signature === "unknown_key") return out("unknown_key", "Signature not checked", "The file matches the issue record, but the signing key is not available, so the signature could not be checked.");
  if (signature === "not_supported") return out("not_supported", "Signature not checked", "The file matches the issue record. This browser cannot check the signature; a newer one can.");
  return out("verified", "File and signature match", copy.status === "superseded" ? "This is the file that was issued, but a newer copy has replaced it." : "This is the file that was issued, unchanged.");
}
