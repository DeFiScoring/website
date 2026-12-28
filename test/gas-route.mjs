// #532 extraction parity: drive the real /api/gas route with synthetic RPCs.
// Golden bytes were checked on main before moving the handler. No network.
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const NOW = "2026-12-21T00:00:00.000Z";
const RealDate = globalThis.Date;
const realFetch = globalThis.fetch;
const checks = [];
function check(name, fn) {
  try { fn(); checks.push(true); console.log("PASS  " + name); }
  catch (error) { checks.push(false); console.log("FAIL  " + name + "  →  " + error.message); }
}

globalThis.Date = class FixedDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [NOW])); }
  static now() { return RealDate.parse(NOW); }
};
const urls = ["https://eth.example", "https://arb.example", "https://poly.example"];
const calls = [];
let mode = "healthy";
globalThis.fetch = async (input, init) => {
  const index = urls.indexOf(String(input));
  calls.push({ url: String(input), method: init.method, body: JSON.parse(init.body) });
  if (index < 0) throw new Error("unexpected fixture URL");
  if (mode === "failure") {
    if (index === 0) return new Response("fixture", { status: 503 });
    if (index === 1) return Response.json({ error: { message: "fixture RPC error" } });
    throw new Error("fixture timeout");
  }
  return Response.json({ result: ["0x3b9aca00", "0x59682f00", "0x9502f900"][index] });
};
const env = { ETH_RPC_URL: urls[0], ARB_RPC_URL: urls[1], POLY_RPC_URL: urls[2], ALLOWED_ORIGINS: "https://app.example" };
const read = () => worker.fetch(new Request("https://worker.example/api/gas", { headers: { Origin: "https://app.example" } }), env);
const expected = '{"success":true,"chains":[{"chain":"ethereum","gwei":1,"real":true},{"chain":"arbitrum","gwei":1.5,"real":true},{"chain":"polygon","gwei":2.5,"real":true}],"timestamp":"' + NOW + '"}';
const failed = '{"success":true,"chains":[{"chain":"ethereum","gwei":null,"real":false,"error":"HTTP 503"},{"chain":"arbitrum","gwei":null,"real":false,"error":"fixture RPC error"},{"chain":"polygon","gwei":null,"real":false,"error":"fixture timeout"}],"timestamp":"' + NOW + '"}';

try {
  const cold = await read();
  const coldText = await cold.text();
  check("cold response has exact golden bytes, status and content type", () => {
    assert.equal(coldText, expected);
    assert.equal(cold.status, 200);
    assert.equal(cold.headers.get("content-type"), "application/json");
    assert.equal(cold.headers.get("access-control-allow-origin"), "https://app.example");
  });
  check("one RPC POST per chain in its original order, with the same JSON-RPC method", () => {
    assert.deepEqual(calls, urls.map(url => ({ url, method: "POST", body: { jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] } })));
  });

  Object.assign(env, { CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "gas", CHAIN_READER_CHAINS: "ethereum,arbitrum,polygon", ENVIRONMENT: "production" });
  const flagged = await (await read()).text();
  for (const k of ["CHAIN_READER_MODE", "CHAIN_READER_FAMILIES", "CHAIN_READER_CHAINS", "ENVIRONMENT"]) delete env[k];
  check("chain reader flags on, but no source approved for gas: the same bytes and requests", () => {
    assert.equal(flagged, expected);
    assert.deepEqual(calls.splice(3).map((c) => c.url), urls);
  });

  mode = "failure";
  const down = await read();
  const downText = await down.text();
  check("HTTP, RPC-envelope and transport failures preserve exact response bytes with null gwei", () => {
    assert.equal(down.status, 200);
    assert.equal(downText, failed);
  });
  check("failed tick still calls each chain once", () => assert.equal(calls.length, 6));

  mode = "healthy";
  let stored;
  const puts = [];
  env.CACHE = {
    async get(key, type) { assert.equal(key, "gas:current"); assert.equal(type, "json"); return stored; },
    async put(key, value, opts) { puts.push({ key, value, opts }); stored = JSON.parse(value); },
  };
  const filled = await read();
  const filledText = await filled.text();
  check("cache fill uses the same response, key, bytes and 15-second expiry", () => {
    assert.equal(filledText, expected);
    assert.deepEqual(puts, [{ key: "gas:current", value: expected, opts: { expirationTtl: 15 } }]);
  });
  mode = "failure";
  const hot = await read();
  const hotText = await hot.text();
  check("cache hit returns original timestamp and cached flag without RPC or write", () => {
    assert.equal(hotText, expected.slice(0, -1) + ',"cached":true}');
    assert.equal(calls.length, 9);
    assert.equal(puts.length, 1);
  });

  mode = "healthy";
  env.CACHE = { async get() { return null; }, async put() { throw new Error("fixture KV error"); } };
  const uncached = await read();
  const uncachedText = await uncached.text();
  check("cache-write failure remains nonfatal", () => {
    assert.equal(uncached.status, 200);
    assert.equal(uncachedText, expected);
    assert.equal(calls.length, 12);
  });
} finally {
  globalThis.Date = RealDate;
  globalThis.fetch = realFetch;
}
const passed = checks.filter(Boolean).length;
console.log(passed + "/" + checks.length + " gas-route checks passed");
process.exitCode = passed === checks.length ? 0 : 1;
