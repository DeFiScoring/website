// Outbound connector protocol, platform side (#207 design, #213 slice).
//
// A connector beside a private node dials out to the platform and holds one
// session per registry endpoint (#204). This module is transport-agnostic:
// it consumes and produces message strings, so the same code runs behind a
// WebSocket held by a Durable Object (binding per #193, wiring via #200) and
// behind the in-memory duplex used in tests. It never opens a connection.
//
// Handshake (Ed25519, WebCrypto; domain-separated payloads):
//   C→P hello     { endpointId, connectorNonce, ts }
//   P→C challenge { sessionId, platformNonce, ts, sig_P(challenge|endpointId|connectorNonce|platformNonce|sessionId|ts) }
//   C→P auth      { sessionId, network:{networkId,genesisHash}, ts, sig_C(auth|endpointId|connectorNonce|platformNonce|sessionId|networkId|genesisHash|ts) }
//   P→C ready     { sessionId, limits }
// The connector verifies sig_P with the pinned platform public key (mutual
// authentication); the platform verifies sig_C with the endpoint's enrolled
// public key, refuses a revoked credential, a skewed clock, a reused nonce
// and a network identity that differs from the registry (wrong-network).
//
// After `ready`: P→C request { cid, op, request, deadline }; C→P response
// { cid, envelope }. Requests carry typed operations only (#205); a caller
// target key is refused before sending.
import { OPERATIONS } from "../interface.js";

export const PROTOCOL = "defiscoring-connector/1";
export const SESSION_STATES = Object.freeze([
  "connecting", "authenticated", "serving", "draining", "disconnected", "revoked", "wrong-network",
]);
// Design defaults (#207 §3, §8). These are this protocol's own limits, chosen
// below any platform limit; the platform limits themselves are confirmed
// against current Cloudflare documentation in the design document.
export const DEFAULT_LIMITS = Object.freeze({
  maxMessageBytes: 256 * 1024,
  maxInflight: 8,
  requestTimeoutMs: 10_000,
  handshakeTimeoutMs: 10_000,
  maxSessionMs: 6 * 3600_000,
  clockSkewMs: 60_000,
});
export const TARGET_KEYS = Object.freeze(["url", "target", "host", "endpoint_url", "rpc_url", "baseUrl", "base_url", "address_override", "upstream"]);

const enc = new TextEncoder();
const b64 = (u8) => { let s = ""; for (const b of new Uint8Array(u8)) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(String(s)), (c) => c.charCodeAt(0));
export const byteLength = (s) => enc.encode(s).length;

export function randomId(prefix, bytes = 16) {
  const u = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Canonical signed payloads, one per direction, so a signature cannot be reflected. */
export const payload = {
  challenge: (m, endpointId, connectorNonce) => [PROTOCOL, "challenge", endpointId, connectorNonce, m.platformNonce, m.sessionId, m.ts].join("|"),
  auth: (m, endpointId, connectorNonce, platformNonce) => [PROTOCOL, "auth", endpointId, connectorNonce, platformNonce, m.sessionId,
    m.network && m.network.networkId, m.network && m.network.genesisHash, m.ts].join("|"),
};

export async function sign(privateKey, text) { return b64(await crypto.subtle.sign("Ed25519", privateKey, enc.encode(text))); }
export async function verify(publicKey, sigB64, text) {
  try { return await crypto.subtle.verify("Ed25519", publicKey, unb64(sigB64), enc.encode(text)); } catch { return false; }
}
export async function importPublicKey(rawB64) {
  return crypto.subtle.importKey("raw", unb64(rawB64), { name: "Ed25519" }, false, ["verify"]);
}
export async function exportPublicKey(key) { return b64(await crypto.subtle.exportKey("raw", key)); }

/** Parse one inbound message with the size limit applied before JSON parsing. */
export function decode(text, maxBytes) {
  if (typeof text !== "string") return { error: "malformed" };
  if (byteLength(text) > maxBytes) return { error: "oversized" };
  try { const m = JSON.parse(text); return m && typeof m === "object" && typeof m.t === "string" ? { msg: m } : { error: "malformed" }; }
  catch { return { error: "malformed" }; }
}

export function hasTargetKey(request) {
  if (!request || typeof request !== "object") return false;
  return Object.keys(request).some((k) => TARGET_KEYS.includes(k));
}

/** Single-use nonce store with expiry (per Durable Object instance in the Worker). */
export function createNonceStore({ clock = () => Date.now(), ttlMs = 2 * DEFAULT_LIMITS.clockSkewMs } = {}) {
  const seen = new Map();
  return {
    /** true if first use; false if seen within ttl */
    use(n) {
      const t = clock();
      for (const [k, at] of seen) if (t - at > ttlMs) seen.delete(k);
      if (seen.has(n)) return false;
      seen.set(n, t); return true;
    },
    size: () => seen.size,
  };
}

/**
 * createPlatformSession(options) — one connection from one connector.
 *   endpoint        { id, chainId, expected:{networkId,genesisHash}, publicKey (CryptoKey, enrolled) }
 *   platformKey     CryptoKey (Ed25519 private) — a Worker secret in production, a fixture here
 *   credentialState (endpointId) => "active" | "revoked" | other   (#210)
 *   nonces          createNonceStore()
 *   send(text)      write to the connection
 *   close(code)     close the connection
 *   onEvent(e)      lineage / audit events (no secrets: ids and codes only)
 */
export function createPlatformSession({ endpoint, platformKey, credentialState, nonces, send, close, clock = () => Date.now(), limits = {}, onEvent = () => {} }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  let state = "connecting";
  const sessionId = randomId("ses_", 12);
  let connectorNonce = null, platformNonce = null, servingAt = null;
  const pending = new Map();
  let cidSeq = 0;
  const event = (type, extra = {}) => onEvent({ type, endpointId: endpoint.id, sessionId, at: clock(), ...extra });

  const handshakeTimer = setTimeout(() => { if (state === "connecting" || state === "authenticated") end("disconnected", "handshake_timeout"); }, L.handshakeTimeoutMs);

  function settleAll(code, detail) {
    for (const [cid, p] of pending) { clearTimeout(p.timer); p.resolve({ ok: false, error: { code, detail } }); pending.delete(cid); }
  }
  function end(next, reason) {
    if (["disconnected", "revoked", "wrong-network"].includes(state)) return;
    clearTimeout(handshakeTimer);
    state = next;
    settleAll("unavailable", next === "revoked" ? "revoked" : "disconnected");
    event("session_end", { state: next, reason });
    try { close(next === "revoked" ? 4003 : next === "wrong-network" ? 4009 : 1000); } catch { /* transport gone */ }
  }
  const out = (m) => { const s = JSON.stringify(m); if (byteLength(s) > L.maxMessageBytes) throw new Error("outbound_oversized"); send(s); };

  async function onHello(m) {
    if (state !== "connecting" || connectorNonce) return end("disconnected", "unexpected_hello");
    if (m.v !== PROTOCOL || m.endpointId !== endpoint.id) return end("disconnected", "wrong_endpoint_or_version");
    if (credentialState(endpoint.id) !== "active") { event("auth_refused", { reason: "credential_not_active" }); return end("revoked", "credential_not_active"); }
    if (!Number.isFinite(m.ts) || Math.abs(clock() - m.ts) > L.clockSkewMs) { event("auth_refused", { reason: "clock_skew" }); return end("disconnected", "clock_skew"); }
    if (typeof m.connectorNonce !== "string" || m.connectorNonce.length < 16 || !nonces.use("c:" + m.connectorNonce)) {
      event("auth_refused", { reason: "nonce_replay" }); return end("disconnected", "nonce_replay");
    }
    connectorNonce = m.connectorNonce;
    platformNonce = randomId("pn_", 16);
    nonces.use("p:" + platformNonce);
    const ch = { t: "challenge", sessionId, platformNonce, ts: clock() };
    ch.sig = await sign(platformKey, payload.challenge(ch, endpoint.id, connectorNonce));
    if (state !== "connecting") return;            // ended while signing
    out(ch);
  }

  async function onAuth(m) {
    if (state !== "connecting" || !platformNonce || m.sessionId !== sessionId) { event("auth_refused", { reason: "unexpected_auth" }); return end("disconnected", "unexpected_auth"); }
    if (!Number.isFinite(m.ts) || Math.abs(clock() - m.ts) > L.clockSkewMs) { event("auth_refused", { reason: "clock_skew" }); return end("disconnected", "clock_skew"); }
    const nonce = platformNonce;
    platformNonce = null;  // single use, whatever the outcome, and before the first wait
    const ok = await verify(endpoint.publicKey, m.sig, payload.auth(m, endpoint.id, connectorNonce, nonce));
    if (state !== "connecting") return;            // timed out, closed or revoked meanwhile: an ended session stays ended
    if (!ok) { event("auth_refused", { reason: "bad_signature" }); return end("disconnected", "bad_signature"); }
    if (credentialState(endpoint.id) !== "active") { event("auth_refused", { reason: "credential_not_active" }); return end("revoked", "credential_not_active"); }
    state = "authenticated";
    const net = m.network || {};
    if (net.networkId !== endpoint.expected.networkId || String(net.genesisHash).toLowerCase() !== String(endpoint.expected.genesisHash).toLowerCase()) {
      event("auth_refused", { reason: net.networkId !== endpoint.expected.networkId ? "wrong_network_id" : "wrong_genesis" });
      return end("wrong-network", "network_identity");
    }
    clearTimeout(handshakeTimer);
    state = "serving"; servingAt = clock();
    event("session_serving");
    out({ t: "ready", sessionId, limits: { maxMessageBytes: L.maxMessageBytes, maxInflight: L.maxInflight, maxSessionMs: L.maxSessionMs } });
  }

  function onResponse(m) {
    const p = pending.get(m.cid);
    if (!p) { event("late_or_unknown_response"); return; }  // timed out or never asked: ignored
    // A credential revoked while the read was out: the answer is discarded with the session.
    if (credentialState(endpoint.id) !== "active") return end("revoked", "credential_revoked");
    pending.delete(m.cid); clearTimeout(p.timer);
    const env = m.envelope;
    if (!env || typeof env !== "object" || typeof env.ok !== "boolean") return p.resolve({ ok: false, error: { code: "malformed", detail: "envelope" } });
    p.resolve(env);
  }

  return {
    get state() { return state; },
    get sessionId() { return sessionId; },
    get inflight() { return pending.size; },
    endpointId: endpoint.id,

    /** Feed one inbound message string. */
    async receive(text) {
      if (["disconnected", "revoked", "wrong-network"].includes(state)) return;
      const d = decode(text, L.maxMessageBytes);
      if (d.error === "oversized") {
        // The reference connector never sends one (it answers `malformed/oversized`
        // for that cid instead), so an oversized frame is a protocol violation: it is
        // dropped unparsed and the session ends; in-flight reads fail as unavailable.
        event("message_refused", { reason: "oversized" });
        return end("disconnected", "oversized_message");
      }
      if (d.error) { event("message_refused", { reason: "malformed" }); return; }
      const m = d.msg;
      try {
        if (m.t === "hello") return await onHello(m);
        if (m.t === "auth") return await onAuth(m);
        if (m.t === "response" && (state === "serving" || state === "draining")) return onResponse(m);
        event("message_refused", { reason: "unexpected_type" });
      } catch { end("disconnected", "protocol_error"); }
    },

    /** Send one typed read. Resolves to the connector's envelope or a closed-set error. */
    request(op, request = {}, { timeoutMs = L.requestTimeoutMs } = {}) {
      if (!OPERATIONS[op]) return Promise.resolve({ ok: false, error: { code: "unsupported", detail: "not_a_read_operation" } });
      if (hasTargetKey(request)) return Promise.resolve({ ok: false, error: { code: "malformed", detail: "caller_target_refused" } });
      if (state !== "serving") return Promise.resolve({ ok: false, error: { code: "unavailable", detail: state === "draining" ? "draining" : "no_session" } });
      if (credentialState(endpoint.id) !== "active") { end("revoked", "credential_revoked"); return Promise.resolve({ ok: false, error: { code: "unavailable", detail: "revoked" } }); }
      if (clock() - servingAt >= L.maxSessionMs) { this.drain("max_session"); return Promise.resolve({ ok: false, error: { code: "unavailable", detail: "draining" } }); }
      if (pending.size >= L.maxInflight) return Promise.resolve({ ok: false, error: { code: "rate_limited", detail: "max_inflight" } });
      // Bound to this session: a late reply from a replaced session carries an id
      // no other session issued, so it can never answer a new session's read (S08-074).
      const cid = sessionId + ":" + (++cidSeq);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (pending.delete(cid)) resolve({ ok: false, error: { code: "timeout", detail: "request_timeout" } }); }, timeoutMs);
        pending.set(cid, { resolve, timer });
        try { out({ t: "request", cid, op, request, deadline: clock() + timeoutMs }); }
        catch { pending.delete(cid); clearTimeout(timer); resolve({ ok: false, error: { code: "malformed", detail: "request_oversized" } }); }
      });
    },

    /** Stop taking new requests; close once in-flight requests settle. */
    drain(reason = "planned") {
      if (state !== "serving") return;
      state = "draining"; event("session_draining", { reason });
      const wait = () => (pending.size ? setTimeout(wait, 5) : end("disconnected", "drained"));
      wait();
    },
    /** Revocation (#210): close now, fail in-flight requests, refuse reconnects via credentialState. */
    revoke() { end("revoked", "credential_revoked"); },
    /** The transport closed. */
    closed() { end("disconnected", "transport_closed"); },
  };
}
