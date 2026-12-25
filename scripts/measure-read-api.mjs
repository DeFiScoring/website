// scripts/measure-read-api.mjs — what a public Read API v1 request costs (#157, #166, #114).
//
// Seeds 25 and 100 synthetic assets with one published ranking, runs the real
// v1 handlers against a local D1 in workerd, and prints for each route the
// response bytes, the D1 statements and the rows D1 says it read. The offline
// shim cannot give the last number: node:sqlite does not report rows read.
//
// Local only: a Miniflare D1, no account, no outbound request. Synthetic data,
// so the numbers size a design; they are not production measurements.
//
//   node scripts/measure-read-api.mjs            a Markdown table
//   node scripts/measure-read-api.mjs --json     the same as JSON
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "../test/d1.mjs";
import { OFFLINE_RUNTIME_OPTIONS } from "./workerd-harness.mjs";
import { mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { createAsset, addName } from "../worker/lib/registry.js";
import { recordDecision } from "../worker/lib/inclusion.js";
import { buildSnapshot, persistSnapshot } from "../worker/lib/rank-snapshot.js";
import { handleV1Directory } from "../worker/handlers/v1/assets.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOUR = 3600e3, T = Date.UTC(2026, 11, 1, 12), NOW = T + 2 * HOUR;
const iso = (t) => new Date(t).toISOString();

/** The synthetic catalogue: n assets, all included, all ranked in one snapshot. */
export async function seed(n) {
  const db = new D1(path.join(root, "migrations")), ids = [];
  const prov = (l) => ({ sourceRef: "steward", observedAt: T - 1000, recordedAt: T - 1000, recordedBy: "steward:fixture", evidenceLocator: "fixture://measure/" + l });
  for (let i = 0; i < n; i++) {
    const id = await mintRegistryId(db, "asset");
    ids.push(id);
    await createAsset(db, { id, status: "active", validFrom: T - HOUR }, prov("a" + i), { reason: "fixture", eventKey: "measure:a" + i });
    for (const [nameKind, value] of [["ticker", "T" + i], ["display_name", "Synthetic asset " + i]]) {
      const w = await addName(db, { subjectId: id, nameKind, value, validFrom: T - HOUR }, prov(nameKind + i), { reason: "fixture", eventKey: `measure:${nameKind}${i}` });
      if (w.status !== "applied") throw new Error(`seed: ${nameKind} name was ${w.status}`);
    }
    await recordDecision(db, { subject: { subject_type: "asset", subject_id: id }, decided_at: T - HOUR, class: "protocol_token", chains: ["eip155:1"],
      override: { decision: "included", reason: "fixture", actor: "steward:fixture", expires_at: NOW + 24 * HOUR } });
  }
  const built = await buildSnapshot({
    cohort_id: "fungible", snapshot_at: iso(T), max_observation_age_s: 86400, crawl: { complete: true },
    policies: { inclusion: "fixture/1", classification: "fixture/1", source: "fixture/1", capitalization: "fixture/1", netting: "fixture/1" },
    members: ids.map((id, i) => ({ subject_type: "asset", subject_id: id, decision: "eligible",
      price: { amount: String(i + 1), currency: "USD", observed_at: iso(T - HOUR) }, supply: { base: "1000", decimals: 0, observed_at: iso(T - HOUR) } })),
  });
  await persistSnapshot(db, built, { now: iso(T + HOUR), reconcile: false });
  return { db, ids };
}

/** Copy every table of the seeded shim into a workerd D1 binding. */
export async function copyInto(shim, target) {
  const objects = shim.db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
  const of = (type) => objects.filter((o) => o.type === type);
  await target.batch([target.prepare("PRAGMA defer_foreign_keys = ON"), ...of("table").map((o) => target.prepare(o.sql))]);
  const inserts = [];
  for (const { name } of of("table")) {
    for (const row of shim.db.prepare(`SELECT * FROM "${name}"`).all()) {
      const cols = Object.keys(row);
      inserts.push(target.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => row[c])));
    }
  }
  // One transaction, so foreign keys are checked once, at the end.
  await target.batch([target.prepare("PRAGMA defer_foreign_keys = ON"), ...inserts]);
  // Indexes decide what a query reads. Triggers guard writes and are not needed.
  await target.batch(of("index").map((o) => target.prepare(o.sql)));
}

// first() carries no row count, so it is read through all(), which runs the same statement.
export function meter(db, c) {
  const wrap = (st) => new Proxy(st, { get(t, p) {
    if (p === "bind") return (...a) => wrap(t.bind(...a));
    if (p === "all") return async () => { const r = await t.all(); c.statements++; if (!Number.isFinite(r.meta?.rows_read)) c.unreported++; c.rows_read += r.meta?.rows_read || 0; return r; };
    if (p === "first") return async (col) => { const r = await wrap(t).all(); const row = r.results[0]; return row === undefined ? null : col ? row[col] : row; };
    const v = t[p]; return typeof v === "function" ? () => { throw new Error("measure: a read route used " + String(p) + "()"); } : v;
  } });
  return { prepare: (sql) => wrap(db.prepare(sql)), batch: () => { throw new Error("measure: a read route used batch()"); } };
}

export async function measure(n, binding) {
  const { db, ids } = await seed(n);
  await copyInto(db, binding);
  const snap = (await binding.prepare("SELECT snapshot_id FROM rank_snapshots LIMIT 1").first())?.snapshot_id;
  const mid = ids[Math.floor(n / 2)];
  const routes = [
    [`/api/v1/assets?limit=${n}`, handleV1Directory, "Asset list, whole catalogue"],
    ["/api/v1/assets?limit=10", handleV1Directory, "Asset list, 10 per page"],
    ["/api/v1/assets?q=T1", handleV1Directory, "Asset search"],
    [`/api/v1/assets/${mid}`, handleV1Directory, "One asset"],
    [`/api/v1/rankings/fungible?limit=${n}`, handleV1Rankings, "Ranking, whole cohort"],
    ["/api/v1/rankings/fungible?limit=10", handleV1Rankings, "Ranking, 10 per page"],
    [`/api/v1/rankings/fungible?snapshot=${snap}&limit=${n}`, handleV1Rankings, "Ranking by snapshot id"],
    [`/api/v1/assets/${mid}/capitalization`, handleV1Rankings, "One capitalization"],
    [`/api/v1/assets/${mid}/capitalization/history`, handleV1Rankings, "Capitalization history"],
  ];
  const out = [];
  for (const [url, handler, label] of routes) {
    const c = { statements: 0, rows_read: 0, unreported: 0 };
    const res = await handler(new Request("https://defiscoring.test" + url), { HEALTH_DB: meter(binding, c) }, { now: () => NOW });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`${url} answered ${res.status}: ${text.slice(0, 200)}`);
    if (c.unreported) throw new Error(`${url}: ${c.unreported} statements reported no rows_read`);
    out.push({ route: label, assets: n, bytes: Buffer.byteLength(text), statements: c.statements, rows_read: c.rows_read });
  }
  return out;
}

export async function measureAll(sizes = [25, 100]) {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const rows = [];
  for (const n of sizes) {
    const mf = new Miniflare(convertV4MiniflareOptions({ ...OFFLINE_RUNTIME_OPTIONS, name: "measure", modules: true, compatibilityDate: "2025-01-01", script: "export default { fetch: () => new Response() }", d1Databases: { DB: "measure-" + n } }));
    try { rows.push(...await measure(n, await mf.getD1Database("DB"))); } finally { await mf.dispose(); }
  }
  return rows;
}

export function table(rows) {
  const sizes = [...new Set(rows.map((r) => r.assets))], names = [...new Set(rows.map((r) => r.route))];
  const at = (name, n) => rows.find((r) => r.route === name && r.assets === n);
  return [`| Request | ${sizes.map((n) => `Bytes, ${n} | Statements, ${n} | Rows read, ${n}`).join(" | ")} |`, `|---|${sizes.map(() => "---:|---:|---:|").join("")}`,
    ...names.map((name) => `| ${name} | ${sizes.map((n) => { const r = at(name, n); return `${r.bytes} | ${r.statements} | ${r.rows_read}`; }).join(" | ")} |`)].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = await measureAll();
  console.log(process.argv.includes("--json") ? JSON.stringify(rows, null, 1) : table(rows));
}
