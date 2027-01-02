/* Shim semantics the suites rely on (#82, data and migration track items 28-30).
 *
 *   A. D1 batch() is all-or-nothing, as on D1: a statement failing at any
 *      position (UNIQUE, FOREIGN KEY, CHECK) rolls back every earlier
 *      statement of the batch, leaves no transaction open, and the error
 *      reaches the caller. Two batches started together do not mix.
 *   B. The shared KV shim (test/d1.mjs KV) honours `expirationTtl` and
 *      `expiration` against an injectable clock: unexpired keys read back,
 *      an expired key reads as missing and is left out of list().
 *   C. A fixture with D1 (every migration) and KV through the real
 *      worker.fetch: an expired and an unexpired KV entry side by side
 *      (the per-IP rate-limit buckets of /api/portfolio/_diag).
 *   D. Every other KV fake under test/ is classified: shared shim, local
 *      TTL-aware copy, or a fake that stores nothing. A new unclassified
 *      fake fails this suite.
 *
 * Offline: no outbound request (fetch is stubbed to 503). Synthetic data.
 * Usage: node test/shim-semantics.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const rejects = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

/* ---------- A. D1 batch() atomicity ---------- */
{
  const db = new D1(fs.mkdtempSync(path.join(os.tmpdir(), "shim-a-")));
  await db.exec(`CREATE TABLE parent (id TEXT PRIMARY KEY);
    CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE,
      qty INTEGER NOT NULL CHECK (qty >= 0), UNIQUE (parent_id, qty));`);
  await db.prepare("INSERT INTO parent (id) VALUES ('p0')").run();
  const state = async () => JSON.stringify({
    parent: (await db.prepare("SELECT id FROM parent ORDER BY id").all()).results,
    child: (await db.prepare("SELECT id, parent_id, qty FROM child ORDER BY id").all()).results,
  });
  const before = await state();
  const ins = (sql, ...b) => db.prepare(sql).bind(...b);

  const cases = [
    ["UNIQUE violation at statement 2 of 3", [ins("INSERT INTO parent (id) VALUES (?)", "p1"), ins("INSERT INTO parent (id) VALUES (?)", "p1"), ins("INSERT INTO parent (id) VALUES (?)", "p2")]],
    ["FOREIGN KEY violation at the last statement", [ins("INSERT INTO parent (id) VALUES (?)", "p3"), ins("INSERT INTO child VALUES (?, ?, ?)", "c1", "p3", 1), ins("INSERT INTO child VALUES (?, ?, ?)", "c2", "nope", 1)]],
    ["CHECK violation in the middle", [ins("INSERT INTO child VALUES (?, ?, ?)", "c3", "p0", 1), ins("INSERT INTO child VALUES (?, ?, ?)", "c4", "p0", -1), ins("INSERT INTO child VALUES (?, ?, ?)", "c5", "p0", 2)]],
    ["UPDATE and DELETE before a failing INSERT", [ins("UPDATE parent SET id = 'p0x' WHERE id = 'p0'"), ins("DELETE FROM parent"), ins("INSERT INTO nowhere VALUES (1)")]],
  ];
  for (const [name, stmts] of cases) {
    const err = await rejects(() => db.batch(stmts));
    const after = await state();
    check(`batch: ${name} → the batch throws and no statement of it is kept`, err && after === before, { err: err && err.message, after });
  }
  check("batch: a failed batch leaves no transaction open", db.db.isTransaction === false);

  const ok = await db.batch([ins("INSERT INTO parent (id) VALUES (?)", "p9"), ins("INSERT INTO child VALUES (?, ?, ?)", "c9", "p9", 0)]);
  check("batch: a following batch commits every statement and reports one result per statement",
    ok.length === 2 && ok.every((r) => r.success && r.meta.changes === 1)
      && (await db.prepare("SELECT COUNT(*) AS n FROM child WHERE parent_id = 'p9'").first("n")) === 1, ok);

  const [a, b] = await Promise.allSettled([
    db.batch([ins("INSERT INTO parent (id) VALUES (?)", "q1"), ins("INSERT INTO parent (id) VALUES (?)", "q2")]),
    db.batch([ins("INSERT INTO parent (id) VALUES (?)", "q3"), ins("INSERT INTO parent (id) VALUES (?)", "q1")]),
  ]);
  const qs = (await db.prepare("SELECT id FROM parent WHERE id LIKE 'q%' ORDER BY id").all()).results.map((r) => r.id);
  check("batch: two batches started together do not mix — the first commits whole, the conflicting one keeps nothing",
    a.status === "fulfilled" && b.status === "rejected" && JSON.stringify(qs) === JSON.stringify(["q1", "q2"]), { a: a.status, b: b.status, qs });

  await db.batch([ins("DELETE FROM parent WHERE id = 'p9'")]);
  check("batch: ON DELETE CASCADE inside a batch removes the child rows with the parent",
    (await db.prepare("SELECT COUNT(*) AS n FROM child WHERE parent_id = 'p9'").first("n")) === 0);
  check("batch: an empty batch is refused, as on D1", /No SQL statements/.test((await rejects(() => db.batch([])))?.message || ""));
}

/* ---------- B. KV shim honours TTL ---------- */
{
  let t = Date.parse("2026-12-16T00:00:00Z");
  const kv = new KV({ now: () => t });
  await kv.put("ttl", "a", { expirationTtl: 60 });
  await kv.put("abs", JSON.stringify({ n: 1 }), { expiration: t / 1000 + 120 });
  await kv.put("forever", "f");
  check("KV: an unexpired expirationTtl key reads back", (await kv.get("ttl")) === "a");
  t += 59_999;
  check("KV: …still there 1 ms before its expiry", (await kv.get("ttl")) === "a");
  const listed = (await kv.list()).keys;
  check("KV: list() reports live keys with their expiration (unix s)",
    JSON.stringify(listed) === JSON.stringify([{ name: "ttl", expiration: Date.parse("2026-12-16T00:01:00Z") / 1000 }, { name: "abs", expiration: Date.parse("2026-12-16T00:02:00Z") / 1000 }, { name: "forever" }]), listed);
  t += 1;
  check("KV: an expirationTtl key reads as missing at its expiry", (await kv.get("ttl")) === null);
  check("KV: an absolute `expiration` key is still there before its time (json)", (await kv.get("abs", "json"))?.n === 1);
  t += 60_000;
  check("KV: an absolute `expiration` key reads as missing at its time", (await kv.get("abs", "json")) === null);
  check("KV: a key put without a TTL never expires", (await kv.get("forever")) === "f");
  check("KV: list() leaves expired keys out", JSON.stringify((await kv.list()).keys.map((k) => k.name)) === '["forever"]');

  await kv.put("re", "1", { expirationTtl: 60 });
  await kv.put("re", "2");
  t += 3_600_000;
  check("KV: a later put without a TTL clears the earlier expiry", (await kv.get("re")) === "2");
  await kv.put("re", "3", { expirationTtl: 60 });
  t += 60_000;
  check("KV: a later put with a TTL sets a new expiry", (await kv.get("re")) === null);

  const realNow = Date.now;
  try {
    const dflt = new KV();
    let fake = realNow();
    Date.now = () => fake;
    await dflt.put("k", "v", { expirationTtl: 60 });
    const live = await dflt.get("k");
    fake += 60_000;
    check("KV: without an injected clock the shim reads Date.now() at each call (a suite's fake clock moves it)", live === "v" && (await dflt.get("k")) === null, live);
  } finally { Date.now = realNow; }
  const compat = new KV();
  await compat.put("s", 42);
  compat.m.set("seeded", "raw");
  check("KV: values stay plain strings in `.m` (suites read and seed it directly)", compat.m.get("s") === "42" && (await compat.get("seeded")) === "raw");
}

/* ---------- C. D1 + KV fixture through worker.fetch: expired and unexpired ---------- */
{
  const { default: worker } = await import("../worker/index.js");
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let t = Date.parse("2026-12-16T12:00:00Z");
  Date.now = () => t;
  globalThis.fetch = async () => new Response("offline fixture", { status: 503 });
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  try {
    const env = { HEALTH_DB: new D1(path.join(ROOT, "migrations")), DEFI_CACHE: new KV({ now: () => t }) };
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const hit = async (ip) => {
      console.log = console.warn = console.error = () => {};
      try { return (await worker.fetch(new Request("https://fixture.invalid/api/portfolio/_diag", { headers: { "cf-connecting-ip": ip } }), env, ctx)).status; }
      finally { Object.assign(console, quiet); }
    };
    const burst = async (ip, n) => { const s = []; for (let i = 0; i < n; i++) s.push(await hit(ip)); return s; };
    const a = await burst("203.0.113.10", 7);                 // bucket A written at t0, ttl 60 s
    t += 30_000;
    const b = await burst("203.0.113.11", 7);                 // bucket B written at t0 + 30 s
    check("fixture: both IPs are limited after six requests (KV buckets live)", a.slice(0, 6).every((s) => s !== 429) && a[6] === 429 && b[6] === 429, { a, b });
    t += 31_000;                                              // t0 + 61 s: A expired, B has 29 s left
    const keys = (await env.DEFI_CACHE.list()).keys.map((k) => k.name).sort();
    check("fixture: the expired bucket is gone and the unexpired one is still listed",
      JSON.stringify(keys) === JSON.stringify(["rl:/api/portfolio/_diag:ip:203.0.113.11"]), keys);
    const aAfter = await hit("203.0.113.10"), bAfter = await hit("203.0.113.11");
    check("fixture: after its window the expired IP is served again; the unexpired IP is still 429", aAfter !== 429 && bAfter === 429, { aAfter, bAfter });
    const tables = Number((await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'job_runs'").first("n")));
    check("fixture: the same env carries D1 with every migration applied", tables === 1);
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
}

/* ---------- D. every KV fake under test/ is classified ---------- */
{
  // shared:   uses the shared shim (nothing to classify; listed for the inventory)
  // ttl:      a local KV that stores { v, exp } and honours expirationTtl
  // nostore:  put stores nothing, so there is nothing to expire
  // untimed:  stores without TTL, but the case never moves the clock
  // fails:    put always throws (an injected outage), so nothing is stored
  // other:    not a KV (an R2 or evidence-store fake with a put)
  const KNOWN = {
    "test/ai-narrative.mjs": "untimed",
    "test/causal-outage.mjs": "ttl", "test/cohorts.mjs": "ttl", "test/legacy-row-carryover.mjs": "ttl",
    "test/nft-status-matrix.mjs": "ttl", "test/nft-status.mjs": "ttl", "test/protocol-score-status.mjs": "ttl",
    "test/status-matrix.mjs": "ttl", "test/unavailable-inputs.mjs": "ttl", "test/wallet-score-inputs.mjs": "ttl",
    "test/score-boundaries.mjs": "nostore", "test/live-scores-oracle.mjs": "nostore", "test/v1-dispatch.mjs": "nostore", "test/coverage-inventory.mjs": "nostore",
    "test/v1-payloads.mjs": "nostore", "test/lib/provider-faults.mjs": "nostore",
    "test/validation-ops-adapter.mjs": "untimed", "test/release-candidates.mjs": "untimed",
    "test/ingest-market-sink.mjs": "other", "test/ingest-market.mjs": "other", "test/source-trace.mjs": "other",
    "test/pro-acceptance.mjs": "other", "test/release-gate.mjs": "other", "test/pro-review.mjs": "other", "test/pro-storage.mjs": "other", "test/client-books.mjs": "other", "test/client-book-matrix.mjs": "other", "test/client-reports.cjs": "other", "test/issue-queue.mjs": "other",
    "test/provider-matrix.mjs": "untimed",
    "test/evidence-store.mjs": "other", "test/workerd-evidence.mjs": "other", "test/evidence-runtime.mjs": "other", "test/lib/replay.mjs": "other", "test/lib/fake-r2.mjs": "other",
    "test/gas-route.mjs": "untimed", "test/lib/chain-reader-lending-checks.mjs": "untimed", "test/lib/cohorts-d1-checks.mjs": "fails",
    "test/intel-channel-store.mjs": "other", "test/intel-collector.mjs": "other", "test/intel-ingest.mjs": "other", "test/intel-pipeline.mjs": "other", "test/intel-quarantine.mjs": "other", "test/intel-r2-cas.mjs": "other",
    "test/pro-revocation-restore.mjs": "other", "test/revocation-ledger.mjs": "other", "test/security-authz-sharing.mjs": "other",
    "test/commercial-history-rights.mjs": "other",
    "test/history-ledger.mjs": "other",
    "test/d1.mjs": "shared",
  };
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (!["datasets", "fixtures", "node_modules"].includes(e.name)) walk(p); }
    else if (/\.(mjs|cjs|js)$/.test(e.name)) files.push(p);
  } };
  walk(path.join(ROOT, "test"));
  const PUT = /(?:\basync\s+put\s*\(|\bput\s*:\s*async\b)/;
  const found = files.filter((f) => PUT.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f).split(path.sep).join("/"));
  const self = "test/shim-semantics.mjs";
  const unclassified = found.filter((f) => f !== self && !(f in KNOWN));
  check(`every KV-like fake under test/ is classified (${found.length - 1} files)`, unclassified.length === 0, unclassified);
  const stale = Object.keys(KNOWN).filter((f) => !found.includes(f));
  check("…and every classified file still defines one", stale.length === 0, stale);
  const ttlBad = Object.entries(KNOWN).filter(([, k]) => k === "ttl").map(([f]) => f).filter((f) => {
    const s = fs.readFileSync(path.join(ROOT, f), "utf8");
    return !(/expirationTtl/.test(s) && /\bexp\b/.test(s) && /(clock|now)[^\n]*>=\s*[a-z.]*exp|>=\s*e\.exp|exp\s*<=/.test(s));
  });
  check("…the local TTL-aware copies all compare stored expiry against their clock", ttlBad.length === 0, ttlBad);
  const nostoreBad = Object.entries(KNOWN).filter(([, k]) => k === "nostore").map(([f]) => f)
    .filter((f) => !/put\s*:\s*async\s*\(\)\s*=>\s*\{\s*\}/.test(fs.readFileSync(path.join(ROOT, f), "utf8")));
  check("…the no-store fakes really store nothing", nostoreBad.length === 0, nostoreBad);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} shim-semantics checks passed`);
process.exitCode = failed.length ? 1 : 0;
