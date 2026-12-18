// Production-path helpers for the #215 acceptance suite.
//
// They build #205 adapters (worker/lib/chain/interface.js) of three kinds over
// one fixture endpoint (#206), so that the real #208 checkpointer
// (worker/lib/chain/checkpoint.js) can follow them:
//
//   simulator_205  in-process simulator behind defineAdapter (test/sim/adapter-205.mjs)
//   https_rpc      the #212 adapter (worker/lib/chain/adapters/https-rpc.js)
//                  over a loopback transport to the JSON-RPC shim
//   connector      the #213 platform session and connector adapter
//                  (worker/lib/chain/connector/protocol.js, adapters/connector.js)
//                  talking to the reference connector (tools/connector/reference.mjs)
//                  over an in-memory duplex; the reference connector reads the
//                  node through the same loopback shim
//
// Everything is synthetic and offline. Keys are Ed25519 pairs generated at run
// time; nothing is written to disk. `register(srv)` lets the caller's outbound
// guard admit the loopback shim it starts, and `onSession` lets the caller
// close sessions at the end of a run.
import * as iface from "../../worker/lib/chain/interface.js";
import { createHttpsRpcAdapter } from "../../worker/lib/chain/adapters/https-rpc.js";
import { createConnectorAdapter } from "../../worker/lib/chain/adapters/connector.js";
import { createPlatformSession, createNonceStore } from "../../worker/lib/chain/connector/protocol.js";
import { createReferenceConnector } from "../../tools/connector/reference.mjs";
import { validatePolicy } from "../../worker/lib/chain/finality.js";
import { createSimulator205Adapter } from "./adapter-205.mjs";
import { serve } from "./rpc-shim.mjs";

export const PRODUCTION_KINDS = Object.freeze(["simulator_205", "https_rpc", "connector"]);

/** An approved finalized-tag policy for one fixture chain. Fixture values, not a real chain's policy. */
export function fixturePolicy(chainId, { maxReorgDepth = 4 } = {}) {
  return validatePolicy({
    chain_id: chainId, method: "finalized_tag", max_reorg_depth: maxReorgDepth,
    source_ref: "fixture: finalized tag of the #206 fixture chain", status: "approved", approved_by: "u_fixture", approved_at: 1,
  });
}

const loopbackTransport = (url) => ({
  async send(body) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return r.json();
  },
});

const gen = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const platformKeys = gen();
const nonces = createNonceStore();

/**
 * build205({ kind, endpoint, expected, endpointId, readClass, register, onSession })
 *   → { adapter, close() }
 * `endpointId` is the id the adapter puts on its result envelopes; by default
 * the fixture endpoint's id. `readClass` applies to the https_rpc adapter.
 */
export async function build205({ kind, endpoint, expected, endpointId = endpoint.id, readClass = "published", register = () => {}, onSession = () => {} }) {
  const clock = () => endpoint.chain.clock.now() * 1000;
  if (kind === "simulator_205") {
    return { adapter: createSimulator205Adapter(iface, endpoint, { endpointId, expected }), close: async () => {} };
  }
  const srv = await serve(endpoint);
  register(srv);
  if (kind === "https_rpc") {
    const { adapter } = createHttpsRpcAdapter({ endpointId, expected, transport: loopbackTransport(srv.url), readClass, clock });
    return { adapter, close: () => srv.close() };
  }
  if (kind !== "connector") throw new Error("unknown production adapter kind " + kind);

  // The node side: the reference connector reads the node through a local
  // adapter fixed to the one loopback address.
  const { adapter: localAdapter } = createHttpsRpcAdapter({ endpointId: "local", expected, transport: loopbackTransport(srv.url), readClass: "interactive", clock });
  let seq = 0;
  const rpc = async (method, params = []) => (await loopbackTransport(srv.url).send({ jsonrpc: "2.0", id: ++seq, method, params })).result;
  const local = {
    adapter: localAdapter,
    async identity() {
      const id = await rpc("eth_chainId");
      const g = await rpc("eth_getBlockByNumber", ["0x0", false]);
      return { networkId: "eip155:" + Number(BigInt(id)), genesisHash: g.hash };
    },
  };
  const pk = await platformKeys;
  const ck = await gen();
  let open = true, platform, connector;
  // Resolved by the session's own events: serving, or the end of the session.
  let settled;
  const handshake = new Promise((r) => { settled = r; });
  const deliver = (text, to) => { if (open) setImmediate(() => { if (open) to.receive(text); }); };
  const shut = () => { if (!open) return; open = false; connector.closed(); platform.closed(); };
  platform = createPlatformSession({
    endpoint: { id: endpointId, chainId: endpoint.chain.seed, expected, publicKey: ck.publicKey },
    platformKey: pk.privateKey, credentialState: () => "active", nonces,
    send: (s) => deliver(s, connector), close: () => shut(),
    onEvent: (e) => { if (e.type === "session_serving" || e.type === "session_end") settled(e.type); },
  });
  connector = createReferenceConnector({
    endpointId, privateKey: ck.privateKey, platformPublicKey: pk.publicKey, local,
    send: (s) => deliver(s, platform),
  });
  connector.start();
  // The handshake includes a loopback read of the node identity; the
  // platform session's own handshake timeout ends it if the node never answers.
  await handshake;
  if (platform.state !== "serving") { shut(); await srv.close(); throw new Error("connector session did not reach serving: " + platform.state); }
  onSession({ platform, connector });
  const adapter = createConnectorAdapter({ endpointId, session: () => platform, clock });
  return { adapter, close: async () => { shut(); await srv.close(); } };
}

/**
 * A dataset for the checkpointer that also records which endpoint each
 * envelope says it came from, so lineage can be cross-checked against the
 * adapter's own attribution (the checkpointer attributes by configured source).
 */
export function attributedLogDataset({ address }) {
  const reported = new Map(); // `${blockNumber}:${blockHash}` -> endpointId on the envelope
  const dataset = async (adapter, block) => {
    const r = await adapter.getLogs({ fromBlock: block.number, toBlock: block.number, address });
    if (!r.ok) return { ok: false, error: r.error };
    if (r.value.some((l) => l.blockHash !== block.hash)) return { ok: false, error: { code: "malformed", detail: "log from another block" } };
    reported.set(block.number + ":" + block.hash, r.endpointId);
    return {
      ok: true, attemptId: r.attemptId,
      observations: r.value.map((l) => {
        const { blockHash, blockNumber, logIndex, ...rest } = l;
        return { index: logIndex, data: rest };
      }),
    };
  };
  return { dataset, reported };
}
