/* Our own nodes are the only RPC source, and no hosted RPC company is one.
 *
 * The owner runs the nodes. Alchemy was removed from the Worker, so these checks fail when it, or a key for
 * it, comes back anywhere in the served code. The patterns that blank out such keys in logs stay: they are
 * named here one by one. Synthetic data, no network.
 * Called from test/chain-interface.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { CHAINS } from "../../worker/lib/chains.js";
import * as providers from "../../worker/lib/providers.js";

const root = new URL("../..", import.meta.url).pathname;
const files = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
  (e.isDirectory() ? files(`${dir}/${e.name}`) : /\.(js|mjs|json)$/.test(e.name) ? [`${dir}/${e.name}`] : []));

// Files that name it only to remove such a key from a text, and how many lines do.
const REDACTION = { "worker/lib/evidence.js": 1, "worker/lib/request-identity.js": 4, "worker/lib/source-probe-results-d1.js": 1 };
export async function ownNodeChecks(check) {
{
  const found = {};
  for (const f of [...files("worker"), ...files("assets/js"), "wrangler.jsonc", "scripts/setup-worker-secrets.sh"]) {
    const n = fs.readFileSync(path.join(root, f), "utf8").split("\n").filter((l) => /alchemy/i.test(l)).length;
    if (n) found[f] = n;
  }
  check("nothing that is served or set up names the removed provider, except the patterns that blank out its keys",
    JSON.stringify(Object.entries(found).sort()) === JSON.stringify(Object.entries(REDACTION).sort()), found);
}

const chain = CHAINS.find((c) => c.id === "base"), ETHEREUM = CHAINS.find((c) => c.id === "ethereum");
const A = "0x" + "a1".repeat(20), T = "0x" + "b2".repeat(20), NODE = "https://node-8453.invalid/";
const real = globalThis.fetch;
let sent = [];
const answerWith = (fn) => { sent = []; globalThis.fetch = async (u, init) => { const body = JSON.parse(init.body); sent.push({ url: String(u), body }); return fn(body); }; };
const ok = (c) => ({ jsonrpc: "2.0", id: c.id, result: "0x" + "2a".padStart(64, "0") });

answerWith((b) => Response.json(Array.isArray(b) ? b.map(ok).reverse() : ok(b)));
const env = { RPC_URL_8453: NODE, ALCHEMY_KEY: "synthetic" };
const reads = {
  ethCall: () => providers.ethCall(chain, env, T, "0x70a08231"),
  getNativeBalance: () => providers.getNativeBalance(chain, env, A),
  getTransactionCount: () => providers.getTransactionCount(chain, env, A),
  nodeRpcBatch: () => providers.nodeRpcBatch(chain, env, [1, 2].map(() => ({ method: "eth_call", params: [{ to: T, data: "0x" }, "latest"] }))),
};
for (const [name, read] of Object.entries(reads)) {
  sent = [];
  const v = await read();
  check(`${name}: one request, to our node and nowhere else, also with an old key still set`, sent.length === 1 && sent[0].url === NODE && v != null, { sent, v });
}
sent = [];
await providers.ethCall(ETHEREUM, { ETH_RPC_URL: "https://old-name.invalid/", RPC_URL_1: "https://node-1.invalid/" }, T, "0x");
check("Ethereum: RPC_URL_1 wins over the public address in ETH_RPC_URL", sent[0]?.url === "https://node-1.invalid/", sent);

// A batch is all or nothing about being answered, and an error for one call is that call's own.
const batch = () => providers.nodeRpcBatch(chain, env, [1, 2].map(() => ({ method: "eth_call", params: [{ to: T, data: "0x" }, "latest"] }))).then((v) => v, () => "threw");
const cases = {};
for (const [name, fn] of Object.entries({
  "a call left out": (b) => Response.json(b.slice(1).map(ok)),
  "every call refused": (b) => Response.json(b.map((c) => ({ jsonrpc: "2.0", id: c.id, error: { code: -32005, message: "busy" } }))),
  "an HTTP error, even with a full answer in it": (b) => Response.json(b.map(ok), { status: 503 }),
  "no list": () => Response.json({ error: { message: "batch not allowed" } }),
})) { answerWith(fn); cases[name] = await batch(); }
check(`a batch that our node does not answer in full fails (${Object.keys(cases).join(", ")})`, Object.values(cases).every((v) => v === "threw"), cases);
answerWith((b) => Response.json(b.map((c, i) => (i ? ok(c) : { jsonrpc: "2.0", id: c.id, error: { code: 3, message: "execution reverted" } }))));
const mixed = await batch();
check("...while one refused call leaves the others", Array.isArray(mixed) && mixed[0] == null && typeof mixed[1] === "string", mixed);
sent = [];
check("without a node for the chain a batch fails and nothing is sent", (await providers.nodeRpcBatch(ETHEREUM, env, [{ method: "eth_call", params: [] }]).catch(() => "threw")) === "threw" && sent.length === 0 && !providers.canBatch(ETHEREUM, env) && providers.canBatch(chain, env), sent);
globalThis.fetch = real;
}
