#!/usr/bin/env node
// Reference connector as a separate local process (#213, rehearsal only).
//
// Dials the platform over one outbound TCP connection (newline-delimited JSON
// frames) and serves reads from exactly one local node through the #212 HTTPS
// RPC adapter. Both addresses must be loopback: this runner exists to rehearse
// the protocol against the simulator, not to reach real infrastructure.
//
//   node tools/connector/run-reference.mjs \
//     --endpoint-id ep-x --platform 127.0.0.1:PORT --node-url http://127.0.0.1:PORT/ \
//     --key-file /path/connector.pkcs8.b64 --platform-public <base64 raw Ed25519> \
//     --expected-network eip155:31337 --expected-genesis 0x…
//
// The private key is read from a file, never from argv or the environment, and
// is never logged. Operator log lines go to stderr: ids and reasons only.
// Exit codes: 0 after the platform closes the session, 2 for a refused option.
import net from "node:net";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createReferenceConnector } from "./reference.mjs";
import { importPublicKey } from "../../worker/lib/chain/connector/protocol.js";
import { createHttpsRpcAdapter } from "../../worker/lib/chain/adapters/https-rpc.js";

const LOOPBACK = /^(127(?:\.\d{1,3}){3}|::1|localhost)$/i;
const log = (line) => process.stderr.write(line + "\n");
const refuse = (why) => { log("refused option: " + why); process.exit(2); };

let opts;
try {
  opts = parseArgs({
    options: {
      "endpoint-id": { type: "string" }, platform: { type: "string" }, "node-url": { type: "string" },
      "key-file": { type: "string" }, "platform-public": { type: "string" },
      "expected-network": { type: "string" }, "expected-genesis": { type: "string" },
    },
    strict: true,
  }).values;
} catch (e) { refuse(e.code || "bad_arguments"); }

for (const k of ["endpoint-id", "platform", "node-url", "key-file", "platform-public", "expected-network", "expected-genesis"]) {
  if (!opts[k]) refuse("missing --" + k);
}
const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(opts.platform);
if (!m || !LOOPBACK.test(m[1])) refuse("platform_not_loopback");
let nodeUrl;
try { nodeUrl = new URL(opts["node-url"]); } catch { refuse("node_url_invalid"); }
if (nodeUrl.protocol !== "http:" && nodeUrl.protocol !== "https:") refuse("node_url_scheme");
if (!LOOPBACK.test(nodeUrl.hostname.replace(/^\[|\]$/g, ""))) refuse("node_not_loopback");

const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.from(readFileSync(opts["key-file"], "utf8").trim(), "base64"), { name: "Ed25519" }, false, ["sign"]);
const platformPublicKey = await importPublicKey(opts["platform-public"]);
const expected = { networkId: opts["expected-network"], genesisHash: opts["expected-genesis"] };

let seq = 0;
const post = async (body) => (await fetch(nodeUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const rpc = async (method, params = []) => (await post({ jsonrpc: "2.0", id: ++seq, method, params })).result;
const { adapter } = createHttpsRpcAdapter({ endpointId: "local", expected, transport: { send: post }, readClass: "interactive" });
const local = {
  adapter,
  async identity() {
    const id = await rpc("eth_chainId");
    const g = await rpc("eth_getBlockByNumber", ["0x0", false]);
    return { networkId: "eip155:" + Number(BigInt(id)), genesisHash: g.hash };
  },
};

const socket = net.connect({ host: m[1], port: Number(m[2]) });
const connector = createReferenceConnector({
  endpointId: opts["endpoint-id"], privateKey, platformPublicKey, local, log,
  send: (text) => { if (!socket.destroyed) socket.write(text + "\n"); },
});
let buf = "";
let queue = Promise.resolve();
socket.setEncoding("utf8");
socket.on("connect", () => { log(`connected endpoint=${opts["endpoint-id"]}`); connector.start(); });
socket.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line) queue = queue.then(() => connector.receive(line));   // frames handled in order
  }
});
socket.on("error", (e) => log(`connection error code=${e.code || "unknown"}`));
socket.on("close", () => { connector.closed(); log(`closed state=${connector.state} served=${connector.stats.served} refused=${connector.stats.refused}`); process.exit(0); });
process.on("SIGTERM", () => socket.end());
