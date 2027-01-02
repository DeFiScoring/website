// Page cursors (#1881): signed, and bound to one query, chain, generation,
// checkpoint and project. They hold no key and give no right by themselves.
import { LIMITS } from "../../../scripts/chain-history-spec.mjs";
import { refuse } from "./request.js";

const text = new TextEncoder(), b64 = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const un64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export function createCursors({ secret, now }) {
  if (!(secret instanceof Uint8Array) || secret.length < 32) throw new TypeError("the cursor secret needs at least 32 bytes");
  // Made in the first request and kept as a value: a Worker may not wait for a promise of another request.
  let made = null;
  const key = async () => (made ??= await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  return {
    /** bound: { query, chain, owner }, place: { generation, checkpoint, after, expires } */
    async seal(bound, place) {
      const body = b64(text.encode(JSON.stringify({ ...bound, ...place })));
      return body + "." + b64(new Uint8Array(await crypto.subtle.sign("HMAC", await key(), text.encode(body))));
    },
    async open(cursor, bound) {
      const [body, mac, more] = cursor.length > 4096 ? [] : cursor.split(".");
      let o = null;
      try { if (body && mac && more === undefined && await crypto.subtle.verify("HMAC", await key(), un64(mac), text.encode(body))) o = JSON.parse(new TextDecoder().decode(un64(body))); } catch { /* not one of ours */ }
      if (!o || ["query", "chain", "owner"].some((k) => o[k] !== bound[k])) refuse("cursor_invalid");
      if (now() >= o.expires) refuse("cursor_expired");
      return o;
    },
    expiry: () => now() + LIMITS.cursor_ttl_s * 1000,
  };
}
