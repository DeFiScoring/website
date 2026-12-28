// Reference connector process logic (#213). Runs beside a node, never in the
// Worker bundle. It dials out (the caller supplies the connection), proves
// its enrolled identity, verifies the platform's signature with a pinned
// public key, and serves typed read-only operations by forwarding them to
// ONE configured local adapter — never to a caller-supplied target.
//
// Local enforcement mirrors the platform's (defence in depth):
//   - operation allowlist = the #205 typed set, minus the index operations;
//   - any request key naming a target is refused;
//   - responses above the message limit are answered `malformed/oversized`;
//   - nothing secret is logged: log lines carry ids and codes only.
import { OPERATIONS } from "../../worker/lib/chain/interface.js";
import {
  PROTOCOL, DEFAULT_LIMITS, payload, sign, verify, randomId, decode, hasTargetKey, byteLength,
} from "../../worker/lib/chain/connector/protocol.js";

export const LOCAL_ALLOWLIST = Object.freeze(Object.keys(OPERATIONS).filter((op) => !op.startsWith("index") && op !== "getFeeData"));

/**
 * createReferenceConnector(options)
 *   endpointId        the enrolled registry endpoint
 *   privateKey        CryptoKey (Ed25519) — generated and kept on the connector host
 *   platformPublicKey CryptoKey (Ed25519) — pinned at enrollment
 *   local             { adapter: #205 adapter over the fixed local node address,
 *                       identity(): Promise<{ networkId, genesisHash }> as the node reports it }
 *   send(text)        write to the outbound connection
 *   log(line)         operator log
 */
export function createReferenceConnector({ endpointId, privateKey, platformPublicKey, local, send, clock = () => Date.now(), log = () => {}, limits = {} }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  let state = "connecting", connectorNonce = null, sessionId = null;
  const stats = { served: 0, refused: 0, forwarded: 0 };
  const out = (m) => send(JSON.stringify(m));
  const reply = (cid, envelope) => {
    let s = JSON.stringify({ t: "response", cid, envelope });
    if (byteLength(s) > L.maxMessageBytes) {
      s = JSON.stringify({ t: "response", cid, envelope: { ok: false, error: { code: "malformed", detail: "oversized" } } });
      log(`refused cid=${cid} reason=oversized`);
    }
    send(s);
  };

  return {
    get state() { return state; },
    get sessionId() { return sessionId; },
    get stats() { return { ...stats }; },
    /** Begin the handshake on a fresh outbound connection. */
    start() {
      connectorNonce = randomId("cn_", 16);
      state = "connecting";
      out({ t: "hello", v: PROTOCOL, endpointId, connectorNonce, ts: clock() });
    },
    async receive(text) {
      const d = decode(text, L.maxMessageBytes);
      if (d.error) { log(`refused frame reason=${d.error}`); return; }
      const m = d.msg;
      if (m.t === "challenge") {
        if (state !== "connecting") return;
        const good = await verify(platformPublicKey, m.sig, payload.challenge(m, endpointId, connectorNonce));
        if (!good || !Number.isFinite(m.ts) || Math.abs(clock() - m.ts) > L.clockSkewMs) { state = "disconnected"; log("platform authentication failed"); return; }
        const network = await local.identity();
        const a = { t: "auth", sessionId: m.sessionId, network, ts: clock() };
        a.sig = await sign(privateKey, payload.auth(a, endpointId, connectorNonce, m.platformNonce));
        sessionId = m.sessionId;
        out(a);
        return;
      }
      if (m.t === "ready") { state = "serving"; log(`serving session=${sessionId}`); return; }
      if (m.t === "request") {
        if (state !== "serving") return;
        if (!LOCAL_ALLOWLIST.includes(m.op)) { stats.refused++; log(`refused cid=${m.cid} reason=operation_not_allowed`); return reply(m.cid, { ok: false, error: { code: "unsupported", detail: "operation_not_allowed" } }); }
        if (hasTargetKey(m.request)) { stats.refused++; log(`refused cid=${m.cid} reason=caller_target`); return reply(m.cid, { ok: false, error: { code: "malformed", detail: "caller_target_refused" } }); }
        stats.forwarded++;
        let env;
        try { env = await local.adapter[m.op](m.request || {}); }
        catch { env = { ok: false, error: { code: "unavailable", detail: "local_node" } }; }
        if (env.ok) stats.served++;
        return reply(m.cid, env);
      }
    },
    closed() { state = "disconnected"; },
  };
}
