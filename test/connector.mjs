// Outbound connector (#213 slice, #207 walk-throughs): platform session,
// connector adapter and reference connector over an in-memory duplex, with the
// reference connector forwarding to the fixture-chain JSON-RPC shim (#206) on
// 127.0.0.1. Offline: any fetch leaving loopback is refused and asserted.
// Keys are Ed25519 fixtures generated at runtime.
import * as iface from "../worker/lib/chain/interface.js";
import { createPlatformSession, createNonceStore, DEFAULT_LIMITS, SESSION_STATES, TARGET_KEYS, exportPublicKey } from "../worker/lib/chain/connector/protocol.js";
import { createConnectorAdapter } from "../worker/lib/chain/adapters/connector.js";
import { createHttpsRpcAdapter } from "../worker/lib/chain/adapters/https-rpc.js";
import { createReferenceConnector, LOCAL_ALLOWLIST } from "../tools/connector/reference.mjs";
import { runConformance } from "./chain-conformance.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { serve } from "./sim/rpc-shim.mjs";

import { PROTOCOL, payload as authPayload, sign as signPayload } from "../worker/lib/chain/connector/protocol.js";
const results = [];
const outputs = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  try { outputs.push(JSON.stringify(detail) ?? ""); } catch { outputs.push(String(detail)); }
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const realFetch = globalThis.fetch;
const outbound = [];
globalThis.fetch = (url, init) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") { outbound.push(u.hostname); return Promise.reject(new Error("outbound network disabled")); }
  return realFetch(url, init);
};
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 40) { for (let i = 0; i < n; i++) await tick(); }
const gen = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);

// ---- fixture chains -----------------------------------------------------------
const A = "0x" + "aa".repeat(20), B = "0x" + "bb".repeat(20), C = "0x" + "cc".repeat(20);
function makeChain(seed, networkId) {
  const ch = createChain({ profile: "evm", seed, networkId, confirmations: 4 });
  ch.fund(A, 1_000n); ch.advance(1);
  ch.mint(A, 500n); ch.mint(B, 300n); ch.advance(1);
  ch.pay(A, C, 100n); ch.advance(1);
  ch.transfer(A, C, 50n); ch.advance(1);
  ch.advance(12);
  ch.finalize(ch.head.number - 4);
  return ch;
}
const chainX = makeChain("connector-x", "eip155:31337");
const chainY = makeChain("connector-y", "eip155:31338");
const expectedOf = (ch) => ({ networkId: ch.networkId, genesisHash: ch.genesisHash });

const servers = [];
const platformKeys = await gen();
const platformPub = platformKeys.publicKey;
const platformPubB64 = await exportPublicKey(platformPub);
const credentials = new Map();         // endpointId → "active" | "revoked"   (#210 stand-in)
const nonces = createNonceStore();
const logs = [];                       // connector + platform log lines, scanned for secrets
const events = [];

/** A node behind a connector: shim + local adapter fixed to that one address. */
async function node(ch, opts = {}) {
  const ep = createEndpoint(ch, { id: opts.id || "node-" + ch.seed, ...opts });
  const srv = await serve(ep); servers.push(srv);
  let seq = 0;
  const rpc = async (method, params = []) => (await (await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) })).json()).result;
  const transport = { async send(body) { const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return r.json(); } };
  const adapter = createHttpsRpcAdapter({ endpointId: "local", expected: expectedOf(ch), transport, readClass: "interactive", clock: () => ch.clock.now() * 1000 });
  return {
    ep, srv,
    local: {
      adapter: opts.wrapAdapter ? opts.wrapAdapter(adapter.adapter) : adapter.adapter,
      async identity() { const id = await rpc("eth_chainId"); const g = await rpc("eth_getBlockByNumber", ["0x0", false]); return { networkId: "eip155:" + Number(BigInt(id)), genesisHash: g.hash }; },
    },
  };
}

/**
 * Connect a reference connector to a platform session over an in-memory duplex.
 * `tap` sees every frame ({dir, text}) and may return a replacement or null (drop).
 */
async function connect({ endpointId, ch, nodeHandle, connectorKey, platformKey = platformKeys.privateKey, pinnedPlatform = platformPub, enrolledPublic, limits = {}, tap, clockOffsetMs = 0 }) {
  let open = true;
  let platform, connector;
  const frames = [];
  const deliver = (dir, text, to) => {
    if (!open) return;
    const t = tap ? tap({ dir, text }) : text;
    if (t == null) return;
    frames.push({ dir, text: t });
    setImmediate(() => { if (open) to.receive(t); });
  };
  const shut = () => { if (!open) return; open = false; connector.closed(); platform.closed(); };
  platform = createPlatformSession({
    endpoint: { id: endpointId, chainId: ch.seed, expected: expectedOf(ch), publicKey: enrolledPublic },
    platformKey, credentialState: (id) => credentials.get(id) || "unknown", nonces, limits,
    send: (s) => deliver("p2c", s, connector), close: () => shut(),
    onEvent: (e) => { events.push(e); logs.push(JSON.stringify(e)); },
  });
  connector = createReferenceConnector({
    endpointId, privateKey: connectorKey, platformPublicKey: pinnedPlatform, local: nodeHandle.local, limits,
    send: (s) => deliver("c2p", s, platform), log: (l) => logs.push(l), clock: () => Date.now() + clockOffsetMs,
  });
  connector.start();
  // The handshake includes a real loopback read of the node identity: wait on state, not ticks.
  for (let i = 0; i < 400 && (platform.state === "connecting" || platform.state === "authenticated" || (platform.state === "serving" && connector.state !== "serving")) && connector.state !== "disconnected"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return { platform, connector, frames, disconnect: shut, isOpen: () => open };
}

async function enrolled(endpointId) {
  const keys = await gen();
  credentials.set(endpointId, "active");
  return { connectorKey: keys.privateKey, enrolledPublic: keys.publicKey, pubB64: await exportPublicKey(keys.publicKey) };
}

try {
  check("session states match the design", SESSION_STATES.join() === "connecting,authenticated,serving,draining,disconnected,revoked,wrong-network", SESSION_STATES);
  check("the connector's local allowlist is the #205 typed set (reads only; index operations not offered over a node, fees not through a connector)",
    LOCAL_ALLOWLIST.every((op) => iface.OPERATIONS[op]) && LOCAL_ALLOWLIST.length === Object.keys(iface.OPERATIONS).length - 4 && !LOCAL_ALLOWLIST.includes("getFeeData"), LOCAL_ALLOWLIST);

  // ------------------------------------------------------------- 1. clean session
  const nx = await node(chainX, { id: "x-node" });
  const kx = await enrolled("ep-x");
  let cx = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, ...kx });
  check("1 clean session: handshake reaches serving on both sides", cx.platform.state === "serving" && cx.connector.state === "serving" && cx.connector.sessionId === cx.platform.sessionId, { p: cx.platform.state, c: cx.connector.state });
  const observations = [];
  let currentX = cx.platform;
  const adapterX = createConnectorAdapter({ endpointId: "ep-x", session: () => currentX, clock: () => chainX.clock.now() * 1000, onObservation: (o) => observations.push(o) });
  {
    const truth = createSimulator205Adapter(iface, createEndpoint(chainX, { id: "truth-x" }), { expected: expectedOf(chainX) });
    const b5 = chainX.blockByNumber(5);
    const tb = await truth.getBalanceAt({ address: A, block: 5 });
    const tn = await truth.getNonceAt({ address: A, block: 5 });
    const tl = await truth.getLogs({ fromBlock: 1, toBlock: chainX.finalizedNumber });
    const dead = createConnectorAdapter({ endpointId: "ep-x", session: () => null });
    const kit = await runConformance({
      name: "connector adapter", adapter: adapterX, failing: dead,
      fixture: {
        network: expectedOf(chainX), head: { number: chainX.head.number, hash: chainX.head.hash },
        finalized: { number: chainX.finalizedNumber, hash: chainX.blockByNumber(chainX.finalizedNumber).hash },
        block: { number: 5, hash: b5.hash, parentHash: b5.parentHash },
        account: { address: A, balanceAtBlock: tb.value, nonceAtBlock: tn.value, atBlock: 5 },
        logs: { fromBlock: 1, toBlock: chainX.finalizedNumber, count: tl.value.length },
      },
    });
    for (const r of kit) check("1 #205 kit — " + r.name, r.ok, r.detail);
    const none = await dead.getHead({ tag: "latest" });
    check("1 no session → unavailable (no_session), never a value", !none.ok && none.error.code === "unavailable" && none.error.detail === "no_session", none);

    const F = chainX.finalizedNumber;
    const reqs = [["getHead", { tag: "finalized" }], ["getBlock", { block: F }], ["getBalanceAt", { address: A, block: F }], ["getNonceAt", { address: A, block: F }],
      ["callAt", { to: chainX.token.address, data: "0x70a08231" + C.slice(2).padStart(64, "0"), block: F }], ["getLogs", { fromBlock: 0, toBlock: F }]];
    let eq = 0;
    for (const [op, req] of reqs) {
      const [c, s] = [await adapterX[op](req), await truth[op](req)];
      const same = c.ok && s.ok && JSON.stringify(c.value) === JSON.stringify(s.value) && c.block.hash === s.block.hash;
      if (same) eq++;
      check(`1 parity (#215) at finalized block ${F}: ${op}`, same, { c, s });
    }
    check("1 every served read is attributed to endpoint and session (lineage)", observations.length > 0 && observations.every((o) => o.endpointId === "ep-x" && o.sessionId === cx.platform.sessionId && (o.op === "identifyNetwork" || o.block)), observations.slice(0, 2));
  }

  // ------------------------------------------------------------- 2. disconnect mid-request, reconnect, lineage
  {
    observations.length = 0;
    const N = 12, cut = 6;
    const sessionsSeen = [];
    let hold = false;
    // Re-connect with a tap that can hold requests so a disconnect lands mid-request.
    cx.disconnect();
    cx = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, ...kx, tap: ({ dir, text }) => (hold && dir === "p2c" && text.includes('"t":"request"') ? null : text) });
    currentX = cx.platform; sessionsSeen.push(cx.platform.sessionId);
    const stored = [];   // ingest store: one row per block, with its supplying session
    let didCut = false;
    for (let n = 1; n <= N; n++) {
      const cutting = n === cut && !didCut;
      if (cutting) { hold = true; didCut = true; }
      const p = adapterX.getBlock({ block: n });
      if (cutting) {
        await settle(5);
        cx.disconnect();
        const r = await p;
        check("2 a disconnect mid-request fails the in-flight read as unavailable (disconnected), not a value", !r.ok && r.error.code === "unavailable" && r.error.detail === "disconnected" && currentX.inflight === 0, r);
        const gap = await adapterX.getBlock({ block: n });
        check("2 while disconnected the adapter answers unavailable", !gap.ok && gap.error.code === "unavailable", gap);
        hold = false;
        cx = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, ...kx });
        currentX = cx.platform; sessionsSeen.push(cx.platform.sessionId);
        if (cx.platform.state !== "serving") break;
        n--; continue;   // retry the same block on the new session (once)
      }
      const r = await p;
      if (r.ok) stored.push({ block: r.block.number, sessionId: observations[observations.length - 1].sessionId });
    }
    const blocks = stored.map((s) => s.block);
    check("2 after reconnect: blocks 1..N stored exactly once, no gap or overlap", blocks.join() === Array.from({ length: N }, (_, i) => i + 1).join(), blocks);
    const s1 = stored.filter((s) => s.sessionId === sessionsSeen[0]).map((s) => s.block);
    const s2 = stored.filter((s) => s.sessionId === sessionsSeen[1]).map((s) => s.block);
    check("2 each block range names the session that supplied it (1..5 → first session, 6..12 → second)",
      sessionsSeen[0] !== sessionsSeen[1] && s1.join() === "1,2,3,4,5" && s2[0] === cut && s2[s2.length - 1] === N, { s1, s2 });
    const ends = events.filter((e) => e.type === "session_end" && e.sessionId === sessionsSeen[0]);
    check("2 the disconnect is recorded on the old session (session_end, transport_closed)", ends.length === 1 && ends[0].reason === "transport_closed", ends);
  }

  // ------------------------------------------------------------- 9 (part 1). second chain serving
  const ny = await node(chainY, { id: "y-node" });
  const ky = await enrolled("ep-y");
  const cy = await connect({ endpointId: "ep-y", ch: chainY, nodeHandle: ny, ...ky });
  const adapterY = createConnectorAdapter({ endpointId: "ep-y", session: () => cy.platform });
  const yBefore = await adapterY.getBalanceAt({ address: A, block: chainY.finalizedNumber });

  // ------------------------------------------------------------- 3. revoked while serving
  {
    let hold = true;
    cx.disconnect();
    cx = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, ...kx, tap: ({ dir, text }) => (hold && dir === "p2c" && text.includes('"t":"request"') ? null : text) });
    currentX = cx.platform;
    const p = adapterX.getHead({ tag: "latest" });
    await settle(5);
    credentials.set("ep-x", "revoked");
    cx.platform.revoke();
    const r = await p;
    check("3 revoked while serving: the in-flight read fails unavailable (revoked)", !r.ok && r.error.code === "unavailable" && r.error.detail === "revoked", r);
    check("3 revoked while serving: the session is closed in state revoked", cx.platform.state === "revoked" && !cx.isOpen(), cx.platform.state);
    hold = false;
    const again = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, ...kx });
    check("3 a reconnect with the revoked credential is refused at hello (no challenge sent)", again.platform.state === "revoked" && again.connector.state !== "serving" && !again.frames.some((f) => f.text.includes('"t":"challenge"')), again.frames.map((f) => f.dir));
    // 9. revoking X leaves Y serving with unchanged results
    const yAfter = await adapterY.getBalanceAt({ address: A, block: chainY.finalizedNumber });
    check("9 two chains, X revoked: Y's session is still serving", cy.platform.state === "serving", cy.platform.state);
    check("9 two chains, X revoked: Y's result is unchanged (value and block)", yBefore.ok && yAfter.ok && yBefore.value === yAfter.value && yBefore.block.hash === yAfter.block.hash, { yBefore, yAfter });
    // A credential scoped to Y cannot open X: Y's key is not X's enrolled key.
    credentials.set("ep-x", "active");
    const cross = await connect({ endpointId: "ep-x", ch: chainX, nodeHandle: nx, connectorKey: ky.connectorKey, enrolledPublic: kx.enrolledPublic });
    check("9 one chain's connector key cannot authenticate as another endpoint (bad_signature)", cross.platform.state === "disconnected" && events.some((e) => e.sessionId === cross.platform.sessionId && e.reason === "bad_signature"), cross.platform.state);
    credentials.set("ep-x", "revoked");
    // Revocation recorded in the credential store reaches a live session on its next request,
    // even if no explicit close was delivered (e.g. another isolate handled the revoke).
    const nz = await node(chainY, { id: "z-node" });
    const kz = await enrolled("ep-z");
    const z = await connect({ endpointId: "ep-z", ch: chainY, nodeHandle: nz, ...kz });
    const zOk = await z.platform.request("getHead", { tag: "latest" });
    credentials.set("ep-z", "revoked");
    const n0 = nz.ep.stats.requests;
    const zAfter = await z.platform.request("getHead", { tag: "latest" });
    check("3 store-only revocation: the next read is refused (revoked), the session closes, nothing reaches the node",
      zOk.ok && !zAfter.ok && zAfter.error.detail === "revoked" && z.platform.state === "revoked" && nz.ep.stats.requests === n0, { zAfter, s: z.platform.state });
  }

  // ------------------------------------------------------------- 4. wrong genesis at connect
  {
    const nw = await node(chainX, { id: "w-node", wrongNetwork: true });
    const kw = await enrolled("ep-w");
    const w = await connect({ endpointId: "ep-w", ch: chainX, nodeHandle: nw, ...kw });
    const refused = events.filter((e) => e.sessionId === w.platform.sessionId && e.type === "auth_refused");
    check("4 wrong genesis at connect: refused, session state wrong-network, never serving", w.platform.state === "wrong-network" && w.connector.state !== "serving" && refused[0]?.reason === "wrong_genesis", { s: w.platform.state, refused });
    const nb = nw.ep.stats.byOp.nativeBalance || 0;
    const ad = createConnectorAdapter({ endpointId: "ep-w", session: () => w.platform });
    const r = await ad.getBalanceAt({ address: A, block: 3 });
    check("4 wrong genesis: no data read is served or forwarded", !r.ok && (nw.ep.stats.byOp.nativeBalance || 0) === nb, r);
  }

  // ------------------------------------------------------------- 5. replayed handshake
  {
    const nr = await node(chainY, { id: "r-node" });
    const kr = await enrolled("ep-r");
    const first = await connect({ endpointId: "ep-r", ch: chainY, nodeHandle: nr, ...kr });
    const hello = first.frames.find((f) => f.dir === "c2p" && f.text.includes('"t":"hello"')).text;
    const auth = first.frames.find((f) => f.dir === "c2p" && f.text.includes('"t":"auth"')).text;
    check("5 the original handshake served", first.platform.state === "serving", first.platform.state);
    // An attacker replays the captured hello and auth on a new connection.
    const sent = [];
    const victim = createPlatformSession({
      endpoint: { id: "ep-r", chainId: "y", expected: expectedOf(chainY), publicKey: kr.enrolledPublic },
      platformKey: platformKeys.privateKey, credentialState: (id) => credentials.get(id), nonces,
      send: (s) => sent.push(s), close: () => {}, onEvent: (e) => events.push(e),
    });
    await victim.receive(hello);
    await victim.receive(auth);
    check("5 replayed hello is refused (nonce_replay) and the replayed auth cannot open a session", victim.state === "disconnected" && events.some((e) => e.sessionId === victim.sessionId && e.reason === "nonce_replay"), { state: victim.state });
    // Replay with a fresh hello: the captured auth signature binds the old platform nonce and session.
    const v2 = createPlatformSession({
      endpoint: { id: "ep-r", chainId: "y", expected: expectedOf(chainY), publicKey: kr.enrolledPublic },
      platformKey: platformKeys.privateKey, credentialState: (id) => credentials.get(id), nonces,
      send: () => {}, close: () => {}, onEvent: (e) => events.push(e),
    });
    const h2 = JSON.parse(hello); h2.connectorNonce = "cn_" + "ab".repeat(16); h2.ts = Date.now();
    await v2.receive(JSON.stringify(h2));
    const a2 = JSON.parse(auth); a2.sessionId = v2.sessionId;
    await v2.receive(JSON.stringify(a2));
    check("5 captured auth replayed after a fresh hello is refused (bad_signature)", v2.state === "disconnected" && events.some((e) => e.sessionId === v2.sessionId && e.reason === "bad_signature"), v2.state);
    // Clock skew and an impostor platform.
    const skew = await connect({ endpointId: "ep-r", ch: chainY, nodeHandle: nr, ...kr, clockOffsetMs: 10 * DEFAULT_LIMITS.clockSkewMs });
    check("5 a connector clock outside the skew window is refused (clock_skew)", skew.platform.state === "disconnected" && events.some((e) => e.sessionId === skew.platform.sessionId && e.reason === "clock_skew"), skew.platform.state);
    const impostor = await gen();
    const mitm = await connect({ endpointId: "ep-r", ch: chainY, nodeHandle: nr, ...kr, platformKey: impostor.privateKey });
    check("5 mutual auth: the connector refuses a platform that cannot prove the pinned key (no auth sent)", mitm.connector.state === "disconnected" && !mitm.frames.some((f) => f.text.includes('"t":"auth"')), mitm.frames.map((f) => JSON.parse(f.text).t));
  }

  // ------------------------------------------------------------- 6. oversized response
  {
    const no = await node(chainY, { id: "o-node" });
    const ko = await enrolled("ep-o");
    const limits = { maxMessageBytes: 900 };
    const o = await connect({ endpointId: "ep-o", ch: chainY, nodeHandle: no, ...ko, limits });
    const ad = createConnectorAdapter({ endpointId: "ep-o", session: () => o.platform });
    const small = await ad.getHead({ tag: "latest" });
    const big = await ad.getLogs({ fromBlock: 0, toBlock: chainY.head.number });
    check("6 oversized response: the connector answers malformed/oversized instead of sending it", small.ok && !big.ok && big.error.code === "malformed" && big.error.detail === "oversized", big);
    check("6 oversized response: no frame above the limit crossed the link and the session still serves",
      o.frames.every((f) => Buffer.byteLength(f.text) <= limits.maxMessageBytes) && o.platform.state === "serving" && (await ad.getHead({ tag: "latest" })).ok, o.platform.state);
    // A connector that ignores the limit is a protocol violation: the frame is dropped unparsed and the session ends.
    const ko2 = await enrolled("ep-o2");
    const o2 = await connect({ endpointId: "ep-o2", ch: chainY, nodeHandle: no, ...ko2 });
    const pend = o2.platform.request("getHead", { tag: "latest" });
    await o2.platform.receive("x".repeat(DEFAULT_LIMITS.maxMessageBytes + 1));
    const pr = await pend;
    check("6 a frame above the platform limit ends the session; the pending read fails unavailable", o2.platform.state === "disconnected" && !pr.ok && pr.error.code === "unavailable", { s: o2.platform.state, pr });
  }

  // ------------------------------------------------------------- 7. non-allowlisted operation
  {
    const nn = await node(chainY, { id: "n-node" });
    const kn = await enrolled("ep-n");
    const n = await connect({ endpointId: "ep-n", ch: chainY, nodeHandle: nn, ...kn });
    const viaPlatform = await n.platform.request("sendRawTransaction", { data: "0x00" });
    check("7 the platform cannot express a non-read operation (unsupported, nothing sent)", !viaPlatform.ok && viaPlatform.error.code === "unsupported" && !n.frames.some((f) => f.text.includes("sendRawTransaction")), viaPlatform);
    const before = nn.ep.stats.requests;
    const replies = [];
    const c = createReferenceConnector({ endpointId: "ep-n", privateKey: kn.connectorKey, platformPublicKey: platformPub, local: nn.local, send: (s) => replies.push(JSON.parse(s)), log: (l) => logs.push(l) });
    // Drive it to serving by hand, then inject forbidden requests as a compromised platform would.
    await c.receive(JSON.stringify({ t: "ready", sessionId: "s" }));
    for (const op of ["sendRawTransaction", "eth_sendTransaction", "debug_traceTransaction", "indexTransfers"]) {
      await c.receive(JSON.stringify({ t: "request", cid: op, op, request: {} }));
    }
    check("7 the reference connector refuses every non-allowlisted operation locally (unsupported)", replies.length === 4 && replies.every((r) => !r.envelope.ok && r.envelope.error.code === "unsupported"), replies);
    check("7 nothing reached the node for refused operations", nn.ep.stats.requests === before, { before, after: nn.ep.stats.requests });

    // ----------------------------------------------------------- 8. caller-supplied target
    const t1 = await n.platform.request("getHead", { tag: "latest", url: "http://127.0.0.1:1/" });
    check("8 the platform refuses a caller-supplied target before sending (malformed)", !t1.ok && t1.error.detail === "caller_target_refused" && !n.frames.some((f) => f.text.includes("127.0.0.1:1")), t1);
    for (const k of TARGET_KEYS) await c.receive(JSON.stringify({ t: "request", cid: "t-" + k, op: "getHead", request: { tag: "latest", [k]: "http://169.254.169.254/" } }));
    const tr = replies.filter((r) => String(r.cid).startsWith("t-"));
    check("8 the reference connector refuses every target key locally and forwards nothing", tr.length === TARGET_KEYS.length && tr.every((r) => r.envelope.error?.detail === "caller_target_refused") && nn.ep.stats.requests === before, tr.length);
  }

  // ------------------------------------------------------------- limits: back-pressure, timeout, drain, session duration
  {
    const nl = await node(chainY, { id: "l-node" });
    const kl = await enrolled("ep-l");
    let hold = true;
    const l = await connect({ endpointId: "ep-l", ch: chainY, nodeHandle: nl, ...kl, limits: { maxInflight: 2, requestTimeoutMs: 50 },
      tap: ({ dir, text }) => (hold && dir === "p2c" && text.includes('"t":"request"') ? null : text) });
    const p1 = l.platform.request("getHead", { tag: "latest" });
    const p2 = l.platform.request("getHead", { tag: "latest" });
    const p3 = await l.platform.request("getHead", { tag: "latest" });
    check("limits: back-pressure — above maxInflight a read is refused rate_limited (retryable) without sending", !p3.ok && p3.error.code === "rate_limited" && p3.error.detail === "max_inflight", p3);
    const [r1, r2] = await Promise.all([p1, p2]);
    check("limits: an unanswered request times out (timeout) and frees its slot", !r1.ok && r1.error.code === "timeout" && !r2.ok && l.platform.inflight === 0, { r1, r2 });
    hold = false;
    const ok = await l.platform.request("getHead", { tag: "latest" });
    check("limits: after timeouts the session still serves", ok.ok, ok);
    const pd = l.platform.request("getHead", { tag: "latest" });
    l.platform.drain("planned");
    const after = await l.platform.request("getHead", { tag: "latest" });
    const dr = await pd;
    await new Promise((r) => setTimeout(r, 40));
    check("limits: drain finishes the in-flight read, refuses new ones (draining) and then closes", dr.ok && !after.ok && after.error.detail === "draining" && l.platform.state === "disconnected", { dr, after, s: l.platform.state });
    let t = Date.now();
    const kd = await enrolled("ep-d");
    const d = await connect({ endpointId: "ep-d", ch: chainY, nodeHandle: nl, ...kd, limits: { maxSessionMs: 1000 } });
    const before = await d.platform.request("getHead", { tag: "latest" });
    // Advance only the platform's view of time by rebuilding with an offset clock is not possible
    // here, so exercise the duration check by waiting past a tiny limit.
    const ks = await enrolled("ep-s");
    const s = await connect({ endpointId: "ep-s", ch: chainY, nodeHandle: nl, ...ks, limits: { maxSessionMs: 30 } });
    await new Promise((r) => setTimeout(r, 40));
    const late = await s.platform.request("getHead", { tag: "latest" });
    await settle(10);
    check("limits: past maxSessionMs the session drains (draining) and closes; the connector must reconnect", before.ok && !late.ok && late.error.detail === "draining" && s.platform.state === "disconnected", { late, s: s.platform.state, t });
    const late2 = await d.platform.request("getHead", { tag: "latest" });
    check("limits: a session within its duration is unaffected", late2.ok, late2);
  }

  // ------------------------------------------------------------- late reply from a replaced session (S08-074)
  {
    const nl = await node(chainY, { id: "l-node" });
    const kl = await enrolled("ep-l");
    const isReply = (dir, text) => dir === "c2p" && text.includes('"t":"response"');
    const waitFor = async (arr) => { for (let i = 0; i < 400 && !arr.length; i++) await new Promise((r) => setTimeout(r, 5)); };
    const heldOld = [];
    const s1 = await connect({ endpointId: "ep-l", ch: chainY, nodeHandle: nl, ...kl, tap: ({ dir, text }) => (isReply(dir, text) ? (heldOld.push(text), null) : text) });
    const pOld = s1.platform.request("getHead", { tag: "latest" }, { timeoutMs: 3000 });
    await waitFor(heldOld);
    s1.disconnect();
    const rOld = await pOld;
    check("S08-074: the replaced session's in-flight read fails unavailable (disconnected)", !rOld.ok && rOld.error.code === "unavailable" && heldOld.length === 1, rOld);

    const heldNew = [];
    const s2 = await connect({ endpointId: "ep-l", ch: chainY, nodeHandle: nl, ...kl, tap: ({ dir, text }) => (isReply(dir, text) ? (heldNew.push(text), null) : text) });
    const pNew = s2.platform.request("getBlock", { block: 1 }, { timeoutMs: 3000 });
    await waitFor(heldNew);
    await s2.platform.receive(heldOld[0]);                      // the old session's reply arrives late, on the new session
    const late = events.filter((e) => e.type === "late_or_unknown_response" && e.sessionId === s2.platform.sessionId);
    await s2.platform.receive(heldNew[0]);                      // then the new session's own reply
    const rNew = await pNew;
    const own = JSON.parse(heldNew[0]).envelope, stale = JSON.parse(heldOld[0]).envelope;
    check("S08-074: a late reply from a replaced session is not accepted as the answer to the new session's read",
      late.length === 1 && JSON.stringify(rNew) === JSON.stringify(own) && JSON.stringify(rNew) !== JSON.stringify(stale), { late: late.length, rNew, stale });
    check("S08-074: request correlation ids are bound to their session (no id is valid on two sessions)",
      JSON.parse(heldOld[0]).cid !== JSON.parse(heldNew[0]).cid && String(JSON.parse(heldNew[0]).cid).startsWith(s2.platform.sessionId), [JSON.parse(heldOld[0]).cid, JSON.parse(heldNew[0]).cid]);
    const unasked = await (async () => { const before = events.length; await s2.platform.receive(JSON.stringify({ t: "response", cid: s2.platform.sessionId + ":999", envelope: { ok: true, value: "x" } })); return events.slice(before).map((e) => e.type); })();
    check("S08-072: the server accepts no reply it did not ask for (an unrequested id is ignored and recorded)", unasked.join() === "late_or_unknown_response" && s2.platform.inflight === 0, unasked);
    s2.disconnect();
  }

  // ------------------------------------------------------------- hostile connector envelopes
  {
    const fake = { state: "serving", sessionId: "s-h", request: async () => ({ ok: false, error: { code: "not_a_code", detail: "see https://evil.invalid/" } }) };
    const ad = createConnectorAdapter({ endpointId: "ep-h", session: () => fake });
    const r = await ad.getHead({ tag: "latest" });
    check("an unknown connector error code → malformed; free-text detail is replaced", !r.ok && r.error.code === "malformed" && r.error.detail === "connector_error", r);
    const lying = { state: "serving", sessionId: "s-l", request: async () => ({ ok: true, value: 0 }) };
    const r2 = await createConnectorAdapter({ endpointId: "ep-l2", session: () => lying }).getBalanceAt({ address: A, block: 1 });
    check("a connector value that is not pinned/typed → malformed, never 0", !r2.ok && r2.error.code === "malformed", r2);
  }

  // ------------------------------------------------------------- 10. a separate local process (#213, #207)
  // tools/connector/run-reference.mjs runs as its own Node process under the net guard,
  // dials a loopback TCP platform listener and serves one loopback simulator node.
  {
    const net = await import("node:net");
    const { spawn } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const os = await import("node:os"), path = await import("node:path");
    const np = await node(chainX, { id: "proc-node" });
    const kp = await enrolled("ep-p");
    const dir = mkdtempSync(path.join(os.tmpdir(), "connector-proc-"));
    const keyFile = path.join(dir, "connector.pkcs8.b64");
    writeFileSync(keyFile, Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.connectorKey)).toString("base64"), { mode: 0o600 });
    let session = null, sock = null;
    const server = net.createServer((socket) => {
      sock = socket; socket.setEncoding("utf8");
      let buf = "";
      session = createPlatformSession({
        endpoint: { id: "ep-p", chainId: chainX.seed, expected: expectedOf(chainX), publicKey: kp.enrolledPublic },
        platformKey: platformKeys.privateKey, credentialState: (id) => credentials.get(id) || "unknown", nonces,
        send: (t) => { if (!socket.destroyed) socket.write(t + "\n"); }, close: () => socket.end(),
        onEvent: (e) => { events.push(e); logs.push(JSON.stringify(e)); },
      });
      socket.on("data", (c) => { buf += c; for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) session.receive(l); } });
      socket.on("close", () => session.closed());
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const args = (extra = {}) => Object.entries({ "endpoint-id": "ep-p", platform: `127.0.0.1:${port}`, "node-url": np.srv.url, "key-file": keyFile,
      "platform-public": platformPubB64, "expected-network": chainX.networkId, "expected-genesis": chainX.genesisHash, ...extra }).flatMap(([k, v]) => ["--" + k, String(v)]);
    const run = (extra) => {
      const child = spawn(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", "tools/connector/run-reference.mjs", ...args(extra)],
        { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, DEFI_NET_GUARD: "enforce" }, stdio: ["ignore", "pipe", "pipe"] });
      const err = []; child.stderr.setEncoding("utf8"); child.stderr.on("data", (d) => err.push(d));
      const exited = new Promise((r) => child.on("exit", (code) => r(code)));
      return { child, err, exited };
    };
    const waitFor = async (pred, ms = 5000) => { const t0 = Date.now(); while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10)); return pred(); };
    try {
      const p1 = run();
      const up = await waitFor(() => session && session.state === "serving");
      check("10 process: a separate connector process completes the handshake over loopback TCP", up, { state: session && session.state, err: p1.err.join("") });
      const adapterP = createConnectorAdapter({ endpointId: "ep-p", session: () => session, clock: () => chainX.clock.now() * 1000 });
      const truth = createSimulator205Adapter(iface, createEndpoint(chainX, { id: "truth-p" }), { expected: expectedOf(chainX) });
      const [got, want] = [await adapterP.getBalanceAt({ address: A, block: 5 }), await truth.getBalanceAt({ address: A, block: 5 })];
      check("10 process: a read across the process boundary equals the simulator at the same block, with endpoint and block identity",
        got.ok && got.value === want.value && got.block.hash === want.block.hash && got.endpointId === "ep-p" && got.attemptId, { got, want });
      const sessionBefore = session.sessionId;
      credentials.set("ep-p", "revoked");
      session.revoke();
      const code = await Promise.race([p1.exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
      check("10 process: revocation closes the session and the connector process exits on its own", session.state === "revoked" && code === 0, { state: session.state, code });
      session = null;
      const p2 = run();
      await waitFor(() => session && session.state !== "connecting", 3000);
      const code2 = await Promise.race([p2.exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
      check("10 process: a new process with the revoked identity is refused before serving and exits", session && session.state === "revoked" && session.sessionId !== sessionBefore && code2 === 0, { state: session && session.state, code2 });
      const childLog = p1.err.join("") + p2.err.join("");
      logs.push(childLog);
      check("10 process: the connector process log names ids and reasons only (no node URL, no key file path)",
        /served=1/.test(childLog) && !childLog.includes(np.srv.url) && !childLog.includes(keyFile), childLog);
      const bad = run({ "node-url": "http://198.51.100.7:8545/" });
      const badCode = await bad.exited;
      check("10 process: a non-loopback node address is refused before any connection (exit 2)", badCode === 2 && /node_not_loopback/.test(bad.err.join("")), { badCode, err: bad.err.join("") });
    } finally {
      if (sock) sock.destroy();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ------------------------------------------------------------- secrets never logged
  {
    const privs = [];
    for (const k of [platformKeys.privateKey, kx.connectorKey, ky.connectorKey]) {
      const jwk = await crypto.subtle.exportKey("jwk", k);
      privs.push(jwk.d);
    }
    const blob = logs.join("\n") + outputs.join("\n");
    check("no private key material appears in platform or connector logs or results", privs.every((d) => d && !blob.includes(d)), null);
    check("logs carry no URL of the local node", !servers.some((s) => logs.join("\n").includes(s.url)), null);
    check("handshake events name ids and reasons only", events.every((e) => Object.keys(e).every((k) => ["type", "endpointId", "sessionId", "at", "state", "reason"].includes(k))), [...new Set(events.flatMap(Object.keys))]);
  }

  check("outbound network: nothing left loopback", outbound.length === 0, outbound);
} finally {
  for (const s of servers) await s.close();
  globalThis.fetch = realFetch;
}

// ---- a session that ends while a signature is checked stays ended ----
{
  const keys = await gen(), endpoint = { id: "ep-race", chainId: "x", expected: expectedOf(chainX), publicKey: keys.publicKey };
  const open = (cred = { s: "active" }) => {
    const sent = [], closes = [], s = createPlatformSession({ endpoint, platformKey: platformKeys.privateKey, credentialState: () => cred.s, nonces: createNonceStore(), send: (x) => sent.push(JSON.parse(x)), close: (c) => closes.push(c) });
    const hello = async () => { const connectorNonce = "cn_" + "0".repeat(20) + Math.random(); await s.receive(JSON.stringify({ t: "hello", v: PROTOCOL, endpointId: endpoint.id, connectorNonce, ts: Date.now() })); return connectorNonce; };
    const auth = async (cn) => {
      const ch = sent.find((m) => m.t === "challenge"), m = { t: "auth", sessionId: ch.sessionId, network: expectedOf(chainX), ts: Date.now() };
      m.sig = await signPayload(keys.privateKey, authPayload.auth(m, endpoint.id, cn, ch.platformNonce)); return JSON.stringify(m);
    };
    return { s, sent, cred, closes, hello, auth };
  };
  for (const [name, end, state] of [["revoked", (w) => w.s.revoke(), "revoked"], ["closed", (w) => w.s.closed(), "disconnected"]]) {
    const w = open(), a = await w.auth(await w.hello()), p = w.s.receive(a);
    end(w); await p;
    check(`session ${name} while its signature is checked: never serves, no ready sent`, w.s.state === state && !w.sent.some((m) => m.t === "ready"), { state: w.s.state, sent: w.sent.map((m) => m.t) });
  }
  {
    const w = open(), p = w.hello(); w.s.revoke(); await p;
    check("session revoked while the challenge is signed: no challenge sent", w.s.state === "revoked" && w.sent.length === 0, w.sent);
  }
  {
    const w = open(), a = await w.auth(await w.hello());
    await Promise.all([w.s.receive(a), w.s.receive(a)]);
    check("the same auth message twice at once is accepted at most once", w.sent.filter((m) => m.t === "ready").length <= 1 && w.s.state !== "authenticated", { state: w.s.state, sent: w.sent.map((m) => m.t) });
  }
  {
    const w = open(); await w.s.receive(await w.auth(await w.hello()));
    const serving = w.s.state, p = w.s.request("getHead", { tag: "latest" }), cid = w.sent.find((m) => m.t === "request").cid;
    w.cred.s = "revoked";
    await w.s.receive(JSON.stringify({ t: "response", cid, envelope: { ok: true, value: { number: 1, hash: "0x1" } } }));
    const r = await p;
    check("a credential revoked while a read is out: the answer is discarded and the session ends", serving === "serving" && !r.ok && r.error.code === "unavailable" && w.s.state === "revoked", { serving, r, state: w.s.state });
  }
}


// The design's walk-through table (§9) and this suite name the same scenarios:
// every row has a check whose name starts with its number, and every numbered
// check has a row (#207 "each walk-through scenario has an expected outcome
// that can be asserted on the simulator").
{
  const doc = (await import("node:fs")).readFileSync(new URL("../docs/architecture/node-connector.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("## 9. Walk-throughs"), doc.indexOf("## 10."));
  const rows = [...section.matchAll(/^\| (\d+) \|/gm)].map((m) => m[1]);
  const numbered = new Set(results.map((r) => (/^(\d+) /.exec(r.name) || [])[1]).filter(Boolean));
  const noCheck = rows.filter((n) => !numbered.has(n));
  const noRow = [...numbered].filter((n) => !rows.includes(n));
  check("design walk-throughs and suite agree: every §9 row has a check, and every numbered check has a row", rows.length >= 9 && noCheck.length === 0 && noRow.length === 0, { noCheck, noRow });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
