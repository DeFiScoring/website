// The credit ledger of the Chain History API in its Durable Object, in a local workerd (#1882).
//
//   node test/history-ledger-do.mjs
//
// True concurrent requests, a restart, and figures for size and speed. Nothing is deployed.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ask, buy, sha, tariff } from "./fixtures/history-ledger/support.mjs";

const results = [];
function check(name, cond, detail) { results.push(!!cond); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`); }
const dir = mkdtempSync(path.join(tmpdir(), "history-ledger-")), out = path.join(dir, "worker.js");
await build({ entryPoints: [new URL("./fixtures/history-ledger/entry.js", import.meta.url).pathname], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
const start = () => new Miniflare({ ...convertV4MiniflareOptions({ modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01",
  durableObjects: { LEDGER: { className: "HistoryLedgerDO", useSQLite: true }, RACY: { className: "RacyCreditsDO" } } }), cf: false, resourcePersistencePath: path.join(dir, "state") });
let mf = start();
const call = async (where, op, args = {}, org = "org_1") => (await mf.dispatchFetch(`http://ledger.invalid/${where}?org=${org}`, { method: "POST", body: JSON.stringify({ op, args }) })).json();
const written = async (org) => Number((await mf.dispatchFetch(`http://ledger.invalid/control?org=${org}`, { method: "POST", body: JSON.stringify({ op: "state" }) })).headers.get("x-rows-written"));
const open = async (org, credits, cap = 1e6) => {
  await call("control", "open", { payer: org, mode: "test" }, org); await call("control", "set_tariff", tariff(), org);
  for (const project of [null, "p1"]) await call("control", "set_cap", { project, credits: cap }, org);
  return call("control", "fund", buy(org, credits), org);
};
const answer = async (key, org) => { const h = await call("use", "reserve", ask(key), org); return h.ok && !h.replay ? call("use", "capture", { key, attempt: h.attempt, result: sha(2) }, org) : h; };
try {
  await open("org_1", 10);
  const r = await Promise.all(Array.from({ length: 100 }, (_, i) => answer(`k${i}`, "org_1")));
  const st = (await call("control", "state")).account;
  check("100 calls at once with 10 credits: exactly 10 are charged", r.filter((x) => x.ok).length === 10 && st.captured === 10 && st.available === 0 && st.held === 0, st);
  check("the other 90 are refused and not charged", r.filter((x) => x.code === "insufficient_credits" && x.charged === false).length === 90);
  check("the books agree after that", (await call("control", "audit", { full: true })).ok);

  const racy = await Promise.all(Array.from({ length: 100 }, () => mf.dispatchFetch("http://ledger.invalid/racy", { method: "POST" }).then((x) => x.json())));
  check("control: a ledger that waits between check and write does oversell here", racy.filter((x) => x.ok).length > 10, racy.filter((x) => x.ok).length);

  await open("org_2", 1000, 7);
  const capped = await Promise.all(Array.from({ length: 40 }, (_, i) => answer(`k${i}`, "org_2")));
  check("40 at once with a cap of 7: exactly 7", capped.filter((x) => x.ok).length === 7 && capped.filter((x) => x.code === "over_organization_cap").length === 33);

  await open("org_3", 1000);
  const same = await Promise.all(Array.from({ length: 30 }, () => call("use", "reserve", ask("same"), "org_3")));
  check("30 times the same key at once: one hold", same.filter((x) => x.ok).length === 1 && same.filter((x) => x.code === "in_progress").length === 29);
  const caps = await Promise.all(Array.from({ length: 30 }, () => call("use", "capture", { key: "same", attempt: 1, result: sha(2) }, "org_3")));
  check("30 captures of it at once: one charge, 29 repeats", caps.every((x) => x.ok) && caps.filter((x) => x.replay).length === 29 && (await call("control", "state", {}, "org_3")).account.captured === 1);
  const paid = await Promise.all(Array.from({ length: 20 }, () => call("control", "fund", buy("again", 500), "org_3")));
  check("20 payment events for one purchase at once: credited once", paid.every((x) => x.ok) && paid.filter((x) => !x.replay).length === 1 && (await call("control", "state", {}, "org_3")).account.funded === 1500);
  check("a customer's path has no control operation", (await Promise.all(["fund", "set_cap", "set_tariff", "clear_stop", "constructor"].map((op) => call("use", op, {}, "org_3")))).every((x) => x.code === "unknown_op"));
  check("a request cannot choose the time", (await call("use", "reserve", { ...ask("t"), now: 0 }, "org_3")).expires_at > Date.now());

  await call("use", "reserve", ask("open"), "org_3");
  await mf.dispose(); mf = start();
  const after = (await call("control", "state", {}, "org_3")).account;
  check("after a restart: balance, hold and receipt are still there", after.captured === 1 && after.held === 2 && (await call("use", "reserve", ask("same"), "org_3")).receipt?.credits === 1, after);
  check("the open hold can still be charged, once", (await call("use", "capture", { key: "open", attempt: 1, result: sha(2) }, "org_3")).ok && (await call("use", "capture", { key: "open", attempt: 1, result: sha(2) }, "org_3")).replay === true);

  // ---- size and speed on this machine; not a service level ----
  await open("org_4", 1e6);
  const before = (await call("control", "state", {}, "org_4")).database_bytes, w0 = await written("org_4"), N = 3000, t0 = performance.now();
  for (let i = 0; i < N; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) => answer(`request-${String(i + j).padStart(12, "0")}`, "org_4")));
  const s = (performance.now() - t0) / 1000, end = await call("control", "state", {}, "org_4"), t1 = performance.now(), audit = await call("control", "audit", { full: true }, "org_4");
  check(`${N} paid answers of one payer, all charged, books agree`, end.account.captured === N && audit.ok, end.account);
  const bytes = Math.round((end.database_bytes - before) / N);
  check("one paid answer stays under 1,500 bytes in the ledger", bytes > 0 && bytes < 1500, bytes);
  console.log(`\nmeasured here: ${bytes} bytes and ${((await written("org_4") - w0) / N).toFixed(1)} written rows per paid answer; ${Math.round(N / s)} paid answers a second for one payer over local HTTP; full audit of ${end.account.seq} rows in ${Math.round(performance.now() - t1)} ms`);
} finally { await mf.dispose(); rmSync(dir, { recursive: true, force: true }); }
const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
