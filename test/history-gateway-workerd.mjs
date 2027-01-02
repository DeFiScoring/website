// The Chain History gateway in a local workerd, with the real ledger object (#1881).
//
//   node test/history-gateway-workerd.mjs
//
// Shows that it runs in the Workers runtime and that requests at the same time
// cannot overspend. Nothing is deployed.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { METHODS } from "../tools/history/gateway/request.js";
import { ALICE } from "./fixtures/chain-history/service.mjs";
import { KEYS } from "./fixtures/history-gateway/parts.mjs";
import { buy, tariff } from "./fixtures/history-ledger/support.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${name}${ok ? "" : "  → " + JSON.stringify(detail)?.slice(0, 600)}`); };
const dir = mkdtempSync(path.join(tmpdir(), "history-gateway-")), out = path.join(dir, "worker.js");
await build({ entryPoints: [new URL("./fixtures/history-gateway/entry.js", import.meta.url).pathname], bundle: true, format: "esm", outfile: out, platform: "neutral", external: ["node:*"], logLevel: "silent" });
const start = (gateway) => new Miniflare({ ...convertV4MiniflareOptions({ modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"], bindings: { GATEWAY: gateway }, durableObjects: { LEDGER: { className: "HistoryLedgerDO", useSQLite: true } } }), cf: false });
const mf = start("on"), off = start("off");
const control = async (op, args, org) => (await mf.dispatchFetch(`http://history.invalid/control?org=org_${org}`, { method: "POST", body: JSON.stringify({ op, args }) })).json();
const ask = async (p, { key = KEYS.a, body, headers = {}, on = mf } = {}) => { const r = await on.dispatchFetch("http://history.invalid" + p, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: "Bearer " + key, ...headers } }); return { status: r.status, body: await r.json(), units: r.headers.get("x-history-units") }; };
try {
  for (const org of ["a", "b"]) {
    await control("open", { payer: "org_" + org, mode: "test" }, org); await control("set_tariff", tariff({ methods: Object.fromEntries(METHODS.map((m) => [m, { units: 1, credits_per_unit: 1 }])) }), org);
    for (const project of [null, "prj_" + org]) await control("set_cap", { project, credits: 1000 }, org);
    await control("fund", buy(org, org === "a" ? 10 : 20), org);
  }
  const block = "/v1/chains/1/blocks/250", first = await ask(block, { key: KEYS.b }), list = `/v1/chains/1/addresses/${ALICE}/transfers?limit=2`;
  check("a paid answer", first.status === 200 && first.body.data.number === "250" && first.body.meta.usage.charged, first);
  const p1 = await ask(list, { key: KEYS.b }), p2 = await ask(`${list}&cursor=${p1.body.page.next_cursor}`, { key: KEYS.b });
  check("a signed cursor works in a later request", p1.status === 200 && p2.status === 200 && p2.body.data[0].id !== p1.body.data[0].id, p2);
  check("and not for the other organization", (await ask(`${list}&cursor=${p1.body.page.next_cursor}`)).status === 422);
  const many = await Promise.all(Array.from({ length: 60 }, () => ask(block))), st = (await control("state", {}, "a")).account;
  check("60 requests at once with 10 credits: 10 answers and 50 refusals, nothing left on hold", many.filter((r) => r.status === 200).length === 10 && many.filter((r) => r.status === 402).length === 50 && st.captured === 10 && st.held === 0, [many.map((r) => r.status), st]);
  check("the books agree", (await control("audit", { full: true }, "a")).ok);
  const batch = await ask("/rpc/v1/1", { key: KEYS.b, body: [1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "eth_getBlockByNumber", params: ["0x" + id, false] })), headers: { "idempotency-key": "b" } });
  check("a batch is charged by member", batch.units === "1,1,1" && batch.body.length === 3, batch);
  check("with its switch off it serves nobody", (await ask(block, { on: off })).status === 503);
} finally { await Promise.all([mf.dispose(), off.dispose()]); rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
