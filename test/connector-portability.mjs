// Connector portability (#207 §8/§10, #213): the protocol, the platform
// session, the connector adapter and the reference connector do not depend on
// the host platform, the transport framing or the chain family.
//   1. Static: the four modules import only repo-relative modules, touch no
//      platform binding or global socket, and hold no EVM-only literal.
//   2. Dynamic: a UTXO-profile fixture chain (bare-hex hashes, bip122 network
//      id, no finalized tag) served through the connector over two different
//      in-memory transports gives the same envelopes as reading the local
//      adapter directly.
// Offline: no fetch, no socket, no listener. Keys are Ed25519 fixtures generated at runtime.
import fs from "node:fs";
import * as iface from "../worker/lib/chain/interface.js";
import { createPlatformSession, createNonceStore } from "../worker/lib/chain/connector/protocol.js";
import { createConnectorAdapter } from "../worker/lib/chain/adapters/connector.js";
import { createReferenceConnector } from "../tools/connector/reference.mjs";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

// ---- 1. static --------------------------------------------------------------------------
export const PORTABLE_MODULES = [
  "worker/lib/chain/connector/protocol.js",
  "worker/lib/chain/adapters/connector.js",
  "tools/connector/reference.mjs",
];
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
export const HOST_SPECIFIC = [
  ["cloudflare: import", /from\s+["']cloudflare:/],
  ["node: import", /from\s+["']node:/],
  ["package import", /from\s+["'](?![./])/],
  ["Worker env binding", /\benv\s*\.\s*[A-Z_]{3,}/],
  ["Durable Object API", /\bDurableObject\b|\bstate\.storage\b|acceptWebSocket|\bctx\.waitUntil\b/],
  ["global socket or fetch", /\bnew\s+WebSocket\b|\bWebSocketPair\b|\bfetch\s*\(/],
  ["process or filesystem", /\bprocess\.|\brequire\s*\(/],
  ["EVM-only literal", /["'`]0x|eip155|\[0-9a-fA-F\]\{(40|64)\}/],
];
export function scanPortability(text) {
  const code = stripComments(text);
  return HOST_SPECIFIC.filter(([, re]) => re.test(code)).map(([name]) => name);
}
const root = new URL("../", import.meta.url);
const findings = PORTABLE_MODULES.map((p) => [p, scanPortability(fs.readFileSync(new URL(p, root), "utf8"))]).filter(([, f]) => f.length);
check("the connector modules use no host-specific API, transport or EVM-only literal", findings.length === 0, findings);
const planted = [
  `import { DurableObject } from "cloudflare:workers";`, `import fs from "node:fs";`, `import x from "ws";`,
  `const k = env.CONNECTOR_KEY;`, `this.state.storage.put(1)`, `const s = new WebSocket(u);`, `await fetch(u)`,
  `process.env.X`, `if (h.startsWith("0x")) {}`, `const net = "eip155:1";`,
];
check("the scan catches each planted host-specific line", planted.every((l) => scanPortability(l).length > 0), planted.filter((l) => !scanPortability(l).length));
check("the scan ignores comments that name the platform", scanPortability(`// a WebSocket held by a Durable Object\n/* env.X fetch( */\nconst a = 1;`).length === 0);
const protocolText = fs.readFileSync(new URL(PORTABLE_MODULES[0], root), "utf8");
check("crypto is WebCrypto Ed25519 only (available on Workers, Node and browsers)", /crypto\.subtle\.(sign|verify)\(\s*"Ed25519"/.test(protocolText) && !/createSign|createHmac|node:crypto/.test(protocolText));

// ---- 2. dynamic: UTXO chain through two transports -------------------------------------------
const u = createChain({ profile: "utxo", seed: "connector-portability", confirmations: 3 });
u.fund("addr-holder", 50_000n).advance(1);
u.pay("addr-holder", "addr-payee", 1_250n).advance(1);
u.advance(8);
const expected = { networkId: u.networkId, genesisHash: u.genesisHash };
check("fixture: the chain is UTXO-shaped (bip122 id, bare-hex hashes, no finalized tag)", u.networkId.startsWith("bip122:") && !String(u.genesisHash).startsWith("0x"), expected);
const ep = createEndpoint(u, { id: "local", capabilities: { finalized_block: false } });
const direct = createSimulator205Adapter(iface, ep, { expected });
const local = { adapter: direct, async identity() { return { ...expected }; } };

const gen = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const platformKeys = await gen();
const TRANSPORTS = {
  // Frames delivered on the next macrotask, as strings.
  macrotask: (to, text) => setImmediate(() => to.receive(text)),
  // Frames re-framed as length-prefixed bytes and decoded on a microtask, as a different wire would.
  framed_bytes: (to, text) => {
    const body = new TextEncoder().encode(text);
    const wire = new Uint8Array(4 + body.length);
    new DataView(wire.buffer).setUint32(0, body.length);
    wire.set(body, 4);
    queueMicrotask(() => {
      const n = new DataView(wire.buffer).getUint32(0);
      to.receive(new TextDecoder().decode(wire.subarray(4, 4 + n)));
    });
  },
};

async function connectOver(kind, endpointId) {
  const keys = await gen();
  const deliver = TRANSPORTS[kind];
  let platform, connector, open = true;
  const shut = () => { if (!open) return; open = false; connector.closed(); platform.closed(); };
  platform = createPlatformSession({
    endpoint: { id: endpointId, chainId: "fx-utxo", expected, publicKey: keys.publicKey },
    platformKey: platformKeys.privateKey, credentialState: () => "active", nonces: createNonceStore(),
    send: (s) => open && deliver(connector, s), close: shut,
  });
  connector = createReferenceConnector({ endpointId, privateKey: keys.privateKey, platformPublicKey: platformKeys.publicKey, local, send: (s) => open && deliver(platform, s) });
  connector.start();
  for (let i = 0; i < 400 && !(platform.state === "serving" && connector.state === "serving") && connector.state !== "disconnected"; i++) await new Promise((r) => setTimeout(r, 2));
  return { platform, connector, shut };
}

const strip = (env) => {
  if (!env || typeof env !== "object") return env;
  const { endpointId, attemptId, observedAt, ...rest } = env;
  return rest;
};
const reads = [
  ["getHead", { tag: "latest" }],
  ["getHead", { tag: "finalized" }],
  ["getBalanceAt", { address: "addr-payee", block: u.head.number - 3 }],
  ["getBalanceAt", { address: "addr-holder", block: 2 }],
  ["callAt", { to: "addr-payee", data: "00", block: u.head.number - 3 }],
];
for (const kind of Object.keys(TRANSPORTS)) {
  const c = await connectOver(kind, `ep-${kind}`);
  check(`${kind}: handshake reaches serving on both sides with a bip122 network`, c.platform.state === "serving" && c.connector.state === "serving", [c.platform.state, c.connector.state]);
  const via = createConnectorAdapter({ endpointId: `ep-${kind}`, session: () => c.platform, clock: () => u.clock.now() * 1000 });
  const diffs = []; let okReads = 0; const codes = [];
  for (const [op, args] of reads) {
    const a = strip(await direct[op](args));
    const b = strip(await via[op](args));
    const sameOk = a?.ok === b?.ok;
    const same = sameOk && (a.ok ? JSON.stringify({ v: a.value, b: a.block }, (_, x) => typeof x === "bigint" ? x.toString() : x) === JSON.stringify({ v: b.value, b: b.block }, (_, x) => typeof x === "bigint" ? x.toString() : x) : a.error?.code === b.error?.code);
    if (a?.ok) okReads++; else codes.push(a?.error?.code);
    if (!same) diffs.push({ op, args, direct: a, via: b });
  }
  check(`${kind}: every read through the connector matches the direct adapter (values, block identity, typed errors)`, diffs.length === 0, diffs);
  check(`${kind}: the comparison is not vacuous (3 served reads; the finalized tag and callAt are refused as unsupported)`, okReads === 3 && codes.every((x) => x === "unsupported") && codes.length === 2, { okReads, codes });
  const head = await via.getHead({ tag: "latest" });
  check(`${kind}: the served block identity is bare hex, as the chain reports it`, head.ok && !String(head.block?.hash ?? head.value?.hash).startsWith("0x"), head);
  check(`${kind}: the envelope names the connector endpoint, not the local adapter`, head.endpointId === `ep-${kind}`, head.endpointId);
  c.shut();
  const after = await via.getHead({ tag: "latest" });
  check(`${kind}: after disconnect the adapter reads unavailable, never a stale value`, after.ok === false && after.error?.code === "unavailable", after);
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\nconnector-portability: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
