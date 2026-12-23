/* source_probe_results (#201): migration 0062 and the D1 writer/reader.
 * Run from test/source-monitor.mjs, which passes its check(), the result rows
 * its replay scenarios produced, the aggregate() config and safeLocator. D1
 * is test/d1.mjs over node:sqlite built from the real migrations/.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { aggregate, probeOnce, PROBE_ERROR } from "../../worker/lib/source-monitor.js";
import {
  PROBE_RESULTS_SCHEMA, PROBE_RESULTS_TABLE, RESULT_PROBLEM, resultProblem, recordProbeResults, readProbeResults, pruneProbeResults,
} from "../../worker/lib/source-probe-results-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(root, "migrations");
const FILE = path.join(MIGRATIONS, "0062_source_probe_results.sql");
const WRITER = path.join(root, "worker/lib/source-probe-results-d1.js");
const clock = () => "2026-12-19T00:00:00.000Z";

export async function probeResultsChecks(check, { runs, cfg, safeLocator, key }) {
  /* ---------- migration 0062 is PROBE_RESULTS_SCHEMA, unchanged ---------- */
  const objects = (sql) => {
    const x = new DatabaseSync(":memory:");
    x.exec(sql);
    return x.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r }));
  };
  const text = readFileSync(FILE, "utf8");
  const a = objects(text), b = objects(PROBE_RESULTS_SCHEMA);
  check("0062: the migration creates exactly PROBE_RESULTS_SCHEMA's objects (1 table, 2 indexes)",
    JSON.stringify(a) === JSON.stringify(b) && b.length === 3, { a, b });
  check("0062: the file body, comments removed, is PROBE_RESULTS_SCHEMA byte for byte",
    text.replace(/--[^\n]*\n/g, "").trim() === PROBE_RESULTS_SCHEMA.trim());

  /* ---------- the writer is kept apart from product tables ---------- */
  const src = readFileSync(WRITER, "utf8");
  const imports = [...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  check("writer: imports only the monitor's vocabulary", JSON.stringify(imports) === JSON.stringify(["./source-monitor.js"]), imports);
  const named = [...src.matchAll(/\b(?:FROM|INTO|UPDATE|TABLE(?: IF NOT EXISTS)?|ON)\s+([a-z_][a-z0-9_]*)/g)].map((m) => m[1]);
  check("writer: every table its SQL names is source_probe_results", named.length > 0 && named.every((t) => t === PROBE_RESULTS_TABLE), [...new Set(named)]);
  check("writer: touches no binding", !/env\.\w+/.test(src));

  /* ---------- round trip: every scenario's rows, written and read back ---------- */
  const db = new D1(MIGRATIONS);
  // Scenarios reuse the same source ids and times; suffix them per run so
  // each run's rows are distinct, as they would be in production.
  // A refused (not_read_only) probe carries the extra `refused` field; no
  // replay scenario produces one, so add it here. It is refused before any fetch.
  const notRead = await probeOnce(() => { throw new Error("must not fetch"); },
    { source_id: "write_attempt", probe_id: "send", request: { method: "POST", url: "https://rpc.example.test/", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [] }) }, shape: {} },
    { clock: () => Date.parse("2026-12-01T00:00:00Z") });
  const tagged = [...runs, [notRead]].map((rows, k) => rows.map((r) => ({ ...r, source_id: `${r.source_id}@run${k}` })));
  const all = tagged.flat();
  const kinds = new Set(all.map((r) => r.error ?? "ok"));
  check("samples: the scenarios cover success, not_read_only and at least five other error kinds",
    kinds.has("ok") && kinds.has(PROBE_ERROR.NOT_READ_ONLY) && notRead.refused && kinds.size >= 7, [...kinds]);
  const w = await recordProbeResults(db, all, { now: clock });
  check("write: every scenario row is stored, none refused", w.ok && w.written === all.length && w.refused.length === 0, { ...w, n: all.length });
  const since = all.reduce((m, r) => (r.at < m ? r.at : m), all[0].at);
  const back = await readProbeResults(db, { since });
  const order = (rows) => rows.map((r, i) => [r, i]).sort(([x, i], [y, j]) => (x.at < y.at ? -1 : x.at > y.at ? 1 : i - j)).map(([r]) => r);
  check("read: rows come back in the exact probeOnce() shape, field for field", isDeepStrictEqual(back, order(all)),
    back.findIndex((r, i) => !isDeepStrictEqual(r, order(all)[i])));
  let same = true;
  for (const rows of tagged) {
    const ids = [...new Set(rows.map((r) => r.source_id))];
    const sources = ids.map((source_id) => ({ source_id, configured: true, licence_class: "synthetic" }));
    const fromD1 = await readProbeResults(db, { since, source_ids: ids });
    if (!isDeepStrictEqual(aggregate(sources, fromD1, cfg), aggregate(sources, rows, cfg))) same = false;
  }
  check("read: aggregate() over D1 rows equals aggregate() over the in-memory rows, for every scenario", same);

  const again = await recordProbeResults(db, all, { now: clock });
  const count = db.db.prepare("SELECT COUNT(*) AS n FROM source_probe_results").get().n;
  const sameInstant = await recordProbeResults(db, [{ ...all[0], at: all[0].at.replace(".000Z", "Z") }], { now: clock });
  check("write: the same instant written without fractional seconds is still a replay", all[0].at.endsWith(".000Z") && sameInstant.written === 0, sameInstant);
  check("write: a replayed batch is ignored (idempotent on source, probe and time)", again.written === 0 && again.duplicates === all.length && count === all.length, { again, count });
  const stored = JSON.stringify(db.db.prepare("SELECT * FROM source_probe_results").all());
  check("secrecy: no URL scheme and no credential in any stored row", !stored.includes("://") && !stored.includes(key));

  /* ---------- refusals ---------- */
  const base = { ...all.find((r) => r.ok), source_id: "refusal-fixture", at: "2026-12-19T01:00:00Z" };
  const cases = [
    [{ ...base, request: "GET https://api.example.test/x" }, RESULT_PROBLEM.URL_IN_REQUEST],
    [{ ...base, request: "GET user:pw@api.example.test/x" }, RESULT_PROBLEM.URL_IN_REQUEST],
    [{ ...base, request: "api.example.test/x" }, RESULT_PROBLEM.URL_IN_REQUEST],
    [{ ...base, request: `GET api.example.test/x?apikey=${key}` }, RESULT_PROBLEM.CREDENTIAL_IN_REQUEST],
    [{ ...base, request: `GET api.example.test/x?access_token=${key}` }, RESULT_PROBLEM.CREDENTIAL_IN_REQUEST],
    [{ ...base, request: "GET eth-mainnet.example.test/v2/abcdefghijklmnopqrstuv" }, RESULT_PROBLEM.CREDENTIAL_IN_REQUEST],
    [{ ...base, source_id: "" }, RESULT_PROBLEM.BAD_IDS],
    [{ ...base, at: "yesterday" }, RESULT_PROBLEM.BAD_TIME],
    [{ ...base, ok: true, error: PROBE_ERROR.TIMEOUT }, RESULT_PROBLEM.BAD_OUTCOME],
    [{ ...base, ok: false, error: "invented" }, RESULT_PROBLEM.BAD_OUTCOME],
    [{ ...base, latency_ms: Number.NaN }, RESULT_PROBLEM.BAD_NUMBER],
    [{ ...base, attempts: -1 }, RESULT_PROBLEM.BAD_NUMBER],
  ];
  const got = cases.map(([r]) => resultProblem(r));
  check("refuse: URLs, user info, key parameters and key path segments, bad ids, times, outcomes and numbers are each named",
    got.every((g, i) => g === cases[i][1]), got);
  check("refuse: what safeLocator builds from a keyed URL is accepted",
    resultProblem({ ...base, request: safeLocator("GET", `https://api.example.test/x?module=proxy&apikey=${key}`) }) === null
    && resultProblem({ ...base, request: safeLocator("POST", `https://eth-mainnet.example.test/v2/${"k".repeat(32)}`) }) === null);
  const mixed = await recordProbeResults(db, [cases[0][0], { ...base, at: "2026-12-19T02:00:00Z" }], { now: clock });
  check("refuse: a refused row is reported by index and not written; the good row is written",
    mixed.ok === false && mixed.written === 1 && mixed.refused.length === 1 && mixed.refused[0].index === 0 && mixed.refused[0].reason === RESULT_PROBLEM.URL_IN_REQUEST, mixed);
  let schemaRefused = false;
  try {
    db.db.prepare("INSERT INTO source_probe_results (source_id, probe_id, request, at, ok, attempts, recorded_at) VALUES ('s','p','GET https://x','2026-12-19T00:00:00Z',1,1,'x')").run();
  } catch { schemaRefused = true; }
  check("schema: the table itself refuses a request containing ://", schemaRefused);
  let outcomeRefused = false;
  try {
    db.db.prepare("INSERT INTO source_probe_results (source_id, probe_id, request, at, ok, attempts, error, recorded_at) VALUES ('s','p','GET x/y','2026-12-19T00:00:00Z',1,1,'timeout','x')").run();
  } catch { outcomeRefused = true; }
  check("schema: the table refuses ok = 1 with an error", outcomeRefused);

  /* ---------- D1 failures, limits, pruning ---------- */
  const broken = { prepare: (q) => db.prepare(q), batch: async () => { throw new Error("D1_ERROR: simulated"); } };
  const failed = await recordProbeResults(broken, [{ ...base, at: "2026-12-19T03:00:00Z" }], { now: clock });
  check("write: a D1 error is reported (d1_error), never thrown", failed.ok === false && failed.error === "d1_error" && failed.written === 0, failed);
  const many = Array.from({ length: 40 }, (_, i) => ({ ...base, source_id: `bulk-${i % 3}`, at: new Date(Date.parse("2026-12-20T00:00:00Z") + i * 1000).toISOString() }));
  const wm = await recordProbeResults(db, many, { now: clock });
  check("write: a large batch is split under D1's 100-parameter limit and fully stored", wm.written === 40, wm);
  const capped = await readProbeResults(db, { since: "2026-12-20T00:00:00Z", limit: 5 });
  check("read: past the limit the newest rows are kept, returned oldest first",
    capped.length === 5 && capped[4].at === many[39].at && capped[0].at === many[35].at, capped.map((r) => r.at));
  const wide = Array.from({ length: 120 }, (_, i) => ({ ...base, source_id: `wide-${i}`, at: new Date(Date.parse("2026-12-21T00:00:00Z") + i * 1000).toISOString() }));
  await recordProbeResults(db, wide, { now: clock });
  const wideRead = await readProbeResults(db, { since: "2026-12-21T00:00:00Z", source_ids: wide.map((r) => r.source_id), limit: 4 });
  check("read: over 90 source_ids (several queries), the limit still keeps the newest rows overall",
    wideRead.length === 4 && wideRead[3].at === wide[119].at && wideRead[0].at === wide[116].at, wideRead.map((r) => r.source_id));
  const narrowed = await readProbeResults(db, { since: "2026-12-20T00:00:00Z", source_ids: ["bulk-1"] });
  check("read: source_ids narrows the read", narrowed.length > 0 && narrowed.every((r) => r.source_id === "bulk-1"));
  const fromPlain = await readProbeResults(db, { since: "2026-12-20T00:00:00Z" });
  check("read: a since without fractional seconds includes the row at that exact instant (.000Z)",
    many[0].at.endsWith(".000Z") && fromPlain.some((r) => r.at === many[0].at));
  const pr = await pruneProbeResults(db, { before: "2026-12-20T00:00:00Z" });
  const left = db.db.prepare("SELECT COUNT(*) AS n FROM source_probe_results").get().n;
  check("prune: rows older than `before` are deleted, newer ones kept", pr.deleted > 0 && left === 40 + wide.length, { pr, left });
  let threw = 0;
  for (const f of [() => readProbeResults(db, { since: "soon" }), () => pruneProbeResults(db, { before: null })]) {
    try { await f(); } catch { threw++; }
  }
  check("read and prune refuse a missing or non-ISO time", threw === 2);

  /* ---------- the contract names the store ---------- */
  const doc = readFileSync(path.join(root, "docs/data-contracts/source-monitor.md"), "utf8");
  for (const r of Object.values(RESULT_PROBLEM)) check(`doc defines result problem ${r}`, doc.includes("`" + r + "`"), r);
  check("doc names migrations/0062_source_probe_results.sql and worker/lib/source-probe-results-d1.js",
    doc.includes("migrations/0062_source_probe_results.sql") && doc.includes("worker/lib/source-probe-results-d1.js"));
}
