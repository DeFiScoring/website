// #858 true concurrent reservations against one SQLite-backed Durable Object in
// a local workerd (Miniflare). Nothing is deployed and no AI binding exists.
// A deliberately racy control object shows the harness can detect a race.
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const dir = mkdtempSync(path.join(tmpdir(), "ledger-do-"));
const out = path.join(dir, "worker.js");
await build({ entryPoints: [new URL("./fixtures/usage-do/entry.js", import.meta.url).pathname], bundle: true, format: "esm", outfile: out, platform: "neutral", logLevel: "silent" });
const persist = path.join(dir, "do-state");
const start = () => new Miniflare({ ...convertV4MiniflareOptions({ modules: true, modulesRoot: dir, scriptPath: out, compatibilityDate: "2026-01-01",
  durableObjects: { LEDGER: { className: "PayerLedgerDO", useSQLite: true }, RACY: { className: "RacyLedgerDO" } } }), resourcePersistencePath: persist });
const NOW = Date.parse("2026-12-15T12:00:00Z");
const M = 1_000_000n;
const init = { payer_id: "payer-fixture", period: "2026-12", policy_version: "pol-1", caps: { payer: 100n * M, members: { m1: 100n * M, m2: 100n * M }, books: { b1: 100n * M } } };
const enc = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? { $n: x.toString() } : x));
const scope0 = (o = {}) => ({ member_id: "m1", book_id: "b1", tariff_revision: "t1", rate_revision: "synthetic-2026-12-15", max_nano: 10n * M, plan_hash: "p",
  policy_version: "pol-1", membership_version: 1, current_membership_version: 1, permission: true, quote_expires_at: NOW + 600_000, period: "2026-12", ...o });
const scope = (o = {}) => accepted(scope0(o));
// Explicit price acceptance (price-acceptance.js): fixtures accept exactly the scope they reserve,
// unless a test passes its own `acceptance` (null for none).
const accepted = (s) => ("acceptance" in s ? s : { ...s, acceptance: { kind: "quote", ref: "fixture-quote", member_id: s.member_id, book_id: s.book_id,
  max_nano: String(s.max_nano), rate_revision: s.rate_revision, tariff_revision: s.tariff_revision, accepted_at: 0, expires_at: Number.MAX_SAFE_INTEGER } });


let mf = start();
try {
  const call = async (op, args, payer = "payer-fixture") => (await mf.dispatchFetch(`http://ledger.invalid/?payer=${payer}`, { method: "POST", body: enc({ op, args, init }) })).json();

  console.log("true concurrent reserves (one object, many in-flight requests)");
  const t0 = Date.now();
  const res = await Promise.all(Array.from({ length: 40 }, (_, i) => call("reserve", { key: "k" + i, scope: scope({ member_id: i % 2 ? "m1" : "m2" }), now: NOW })));
  const okN = res.filter((r) => r.ok).length;
  check("40 concurrent 10M reserves against a 100M payer cap: exactly 10 succeed", okN === 10 && res.filter((r) => r.code === "over_payer_cap").length === 30, { okN, codes: [...new Set(res.map((r) => r.code))] });
  const st = await call("state", {});
  check("committed total equals the cap, never above", st.committed && BigInt(st.committed.$n) === 100n * M, st);
  check("journal reconciles after the burst", st.reconcile.ok, st.reconcile);

  const two = await Promise.all([call("reserve", { key: "a", scope: scope({ max_nano: 60n * M }), now: NOW }, "payer-two"), call("reserve", { key: "b", scope: scope({ max_nano: 60n * M }), now: NOW }, "payer-two")]);
  check("two competing runs over the combined limit: only one reserves", two.filter((r) => r.ok).length === 1, two);

  const same = await Promise.all(Array.from({ length: 20 }, () => call("reserve", { key: "same", scope: scope({ max_nano: 5n * M }), now: NOW }, "payer-idem")));
  check("20 concurrent requests with one idempotency key: one job, the rest are replays", same.every((r) => r.ok) && new Set(same.map((r) => r.job.job_id)).size === 1 && same.filter((r) => r.replay).length === 19, same.slice(0, 3));
  const conflict = await call("reserve", { key: "same", scope: scope({ max_nano: 6n * M }), now: NOW }, "payer-idem");
  check("same key with a changed maximum conflicts", conflict.code === "idempotency_conflict", conflict);

  const alloc = await call("allocate", { key: "k0", tasks: [{ task: "a", max_nano: 6n * M }, { task: "b", max_nano: 5n * M }] });
  check("allocations above the signed maximum are refused in the object", alloc.code === "allocations_exceed_maximum", alloc);
  const okAlloc = res[0].ok ? "k0" : res.findIndex((r) => r.ok) >= 0 ? "k" + res.findIndex((r) => r.ok) : null;
  await call("allocate", { key: okAlloc, tasks: [{ task: "a", max_nano: 10n * M }] });
  const disp = await Promise.all(Array.from({ length: 10 }, () => call("dispatch", { key: okAlloc })));
  check("10 concurrent dispatches of one job: exactly one starts inference", disp.filter((d) => d.ok).length === 1, disp.map((d) => d.code || "ok"));
  console.log(`  – burst wall time ${Date.now() - t0} ms in local workerd`);

  console.log("persistence across a runtime restart");
  await mf.dispose();
  mf = start();
  const after = await call("state", {});
  check("after restarting workerd the object restores its holds from SQLite", BigInt(after.committed.$n) === 100n * M && after.reconcile.ok, after);
  const more = await call("reserve", { key: "late", scope: scope(), now: NOW });
  check("and still refuses over-cap work", more.code === "over_payer_cap", more);

  console.log("control: a racy object (await between read and write)");
  const racy = await Promise.all(Array.from({ length: 40 }, () => mf.dispatchFetch("http://ledger.invalid/racy?payer=racy", { method: "POST", body: JSON.stringify({ max: 10, cap: 100 }) }).then((r) => r.json())));
  const racyOk = racy.filter((r) => r.ok).length;
  check(`the harness detects a race in the control (${racyOk} of 40 holds against a cap of 10)`, racyOk > 10, racyOk);
} finally {
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
}
console.log("  – scope: one object in one local workerd process. Cross-colo routing and object migration are not exercised.");
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
