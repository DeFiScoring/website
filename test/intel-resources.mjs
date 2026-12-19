// INT-002 (#1070): the intelligence Worker's binding inventory, its separate
// Wrangler config and a local smoke test under Miniflare (workerd, offline,
// no persistence, outbound refused).
//
// Positive: the config declares exactly the inventory; the Worker boots with
// every binding; D1, the three private R2 buckets, the processing queue and
// its DLQ work locally.
// Negative: no production identifier, name, route, cron or binding type;
// placeholders only; buckets isolated from each other; the Worker reads no
// binding outside the inventory and imports nothing from worker/; an
// unprocessable message reaches the DLQ instead of looping.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc, readConfig, readBindings, configBindings, miniflareOptions, CONFIG_PATH } from "../tools/intel/lib/config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail != null ? `\n        ${JSON.stringify(detail)}` : ""}`);
}

const cfg = readConfig();
const inv = readBindings();
const prod = parseJsonc(read("wrangler.jsonc"));
const key = (b) => `${b.type}:${b.binding ?? "-"}:${b.resource ?? "-"}`;

// ---------------------------------------------------------------- inventory
console.log("binding inventory");
const got = configBindings(cfg).map(key).sort();
const want = inv.bindings.map(key).sort();
check("config declares exactly the inventory's bindings (type, name, resource)", JSON.stringify(got) === JSON.stringify(want), { got, want });
check("inventory: D1, three R2 buckets, one queue producer and its consumer", JSON.stringify(inv.bindings.map((b) => b.type).sort()) === JSON.stringify(["d1", "queue-consumer", "queue-producer", "r2", "r2", "r2"]));
const consumer = cfg.queues.consumers[0];
const invConsumer = inv.bindings.find((b) => b.type === "queue-consumer");
check("the consumer reads the producer's queue and has a distinct DLQ, bounded retries and batch",
  consumer.queue === cfg.queues.producers[0].queue && consumer.dead_letter_queue && consumer.dead_letter_queue !== consumer.queue
  && consumer.dead_letter_queue === invConsumer.dead_letter_queue && consumer.max_retries === invConsumer.max_retries && consumer.max_retries > 0 && consumer.max_retries <= 10 && consumer.max_batch_size === invConsumer.max_batch_size);
const buckets = cfg.r2_buckets.map((b) => b.bucket_name);
check("R2: quarantine, evidence and releases are three distinct buckets", new Set(buckets).size === 3 && ["quarantine", "evidence", "releases"].every((s) => buckets.some((b) => b.endsWith(`-${s}`))));
check("R2: every bucket is private in the inventory (public: false)", inv.bindings.filter((b) => b.type === "r2").every((b) => b.public === false));
check("no forbidden binding type in the config", configBindings(cfg).every((b) => !inv.forbidden_binding_types.includes(b.type)));
check("vars are exactly the inventory's (no secret-looking value)", JSON.stringify(cfg.vars) === JSON.stringify(inv.vars));
check("ingest is off (INTEL_INGEST_ENABLED = \"0\")", cfg.vars.INTEL_INGEST_ENABLED === "0");
check("D1 migrations live in the intelligence tree, never the root migrations/",
  cfg.d1_databases.every((d) => path.resolve(path.dirname(CONFIG_PATH), d.migrations_dir).startsWith(path.join(root, "tools", "intel") + path.sep)));

// ---------------------------------------------------------------- isolation basics
console.log("separation from production");
check("worker name, main, workers_dev, preview_urls match the inventory",
  cfg.name === inv.worker.name && cfg.main === inv.worker.main && cfg.workers_dev === false && cfg.preview_urls === false);
check("no routes, no custom domain, no cron", Array.isArray(cfg.routes) && cfg.routes.length === 0 && !cfg.route && (cfg.triggers?.crons || []).length === 0);
const placeholder = inv.placeholder_prefix;
const ids = [cfg.account_id, ...cfg.d1_databases.map((d) => d.database_id)];
check(`every account and resource id is an ${placeholder} placeholder (nothing provisioned)`, ids.every((i) => typeof i === "string" && i.startsWith(placeholder)), ids);
const prodTokens = [prod.name, prod.account_id, ...(prod.kv_namespaces || []).flatMap((k) => [k.id, k.binding]), ...(prod.d1_databases || []).flatMap((d) => [d.database_id, d.database_name, d.binding]), ...(prod.routes || []).map((r) => r.pattern.split("/")[0])].filter(Boolean);
const intelText = read("tools/intel/infra/wrangler.jsonc") + read("tools/intel/contracts/bindings.v1.json");
const prodHits = prodTokens.filter((t) => new RegExp(`(^|[^A-Za-z0-9_-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_-]|$)`).test(intelText));
check(`no production name, account, KV, D1 or route token appears in the intelligence config or inventory (${prodTokens.length} tokens)`, prodHits.length === 0, prodHits);
check("production wrangler.jsonc declares no intelligence binding or resource",
  !/INTEL_|defiscoring-intel/.test(read("wrangler.jsonc")));
check("no secret is declared by the intelligence config", !("secrets" in cfg) && !/secret/i.test(JSON.stringify(cfg.vars)));

// ---------------------------------------------------------------- the Worker source
console.log("worker source");
const src = read("tools/intel/worker/index.js");
const code = src.replace(/\/\/.*$/gm, "");
const envReads = [...new Set([...code.matchAll(/\benv\??\.([A-Za-z_]\w*)/g)].map((m) => m[1]))].sort();
const allowedEnv = [...inv.bindings.map((b) => b.binding).filter(Boolean), ...Object.keys(inv.vars)];
check("the Worker reads only inventory bindings and vars", envReads.every((n) => allowedEnv.includes(n)), envReads);
const imports = [...code.matchAll(/\bimport\b[^'"]*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1] || m[2]);
check("the Worker imports nothing (in particular nothing from worker/)", imports.length === 0, imports);
const libSrc = read("tools/intel/lib/config.mjs").replace(/\/\/.*$/gm, "");
const libImports = [...libSrc.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
check("tools/intel/lib/config.mjs imports node built-ins only", libImports.every((s) => s.startsWith("node:")), libImports);

// ---------------------------------------------------------------- local smoke (Miniflare)
console.log("local smoke (Miniflare, offline)");
const { Miniflare, convertV4MiniflareOptions } = await import(path.join(root, "node_modules/miniflare/dist/src/index.js"));
const opts = miniflareOptions(cfg);
check("Miniflare options are derived from the config: same D1, R2 and queue names",
  JSON.stringify(Object.keys(opts.d1Databases)) === '["INTEL_DB"]' && Object.values(opts.r2Buckets).join() === buckets.join()
  && opts.queueProducers.INTEL_PROCESSING.queueName === consumer.queue && opts.queueConsumers[consumer.queue].deadLetterQueue === consumer.dead_letter_queue);
// A test-only observer drains the DLQ into a sink bucket, so the DLQ wiring is
// exercised end to end. It is not part of the intelligence config.
const observer = {
  name: "dlq-observer", modules: true, compatibilityDate: cfg.compatibility_date,
  script: "export default { async queue(b, env) { for (const m of b.messages) { await env.SINK.put('dlq/' + m.body.id, JSON.stringify(m.body)); m.ack(); } } };",
  r2Buckets: { SINK: "test-dlq-sink" },
  queueConsumers: { [consumer.dead_letter_queue]: { maxBatchTimeout: 0 } },
};
const mf = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [{ ...opts }, observer] }));
const waitFor = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await new Promise((r) => setTimeout(r, 100)); } };
try {
  await mf.ready;
  const res = await mf.dispatchFetch("http://intel.local/healthz");
  const body = await res.json();
  check("GET /healthz: 200 with all five bindings present and environment intel",
    res.status === 200 && body.ok === true && body.environment === "intel" && Object.keys(body.bindings).length === 5 && Object.values(body.bindings).every(Boolean), body);
  const r404 = await mf.dispatchFetch("http://intel.local/api/score");
  check("an unknown path is 404 (no production route is served)", r404.status === 404);
  const ing = await mf.dispatchFetch("http://intel.local/ingest", { method: "POST", body: "{}" });
  check("POST /ingest is 503 ingest_not_implemented until INT-013", ing.status === 503 && (await ing.json()).error === "ingest_not_implemented");

  const db = await mf.getD1Database("INTEL_DB", cfg.name);
  const one = await db.prepare("SELECT 1 AS one").first();
  await db.exec("CREATE TABLE smoke (id TEXT PRIMARY KEY)");
  await db.prepare("INSERT INTO smoke (id) VALUES (?)").bind("a").run();
  const n = await db.prepare("SELECT count(*) AS n FROM smoke").first();
  check("D1 INTEL_DB: query, DDL and a bound insert work locally", one?.one === 1 && n?.n === 1);

  const q = await mf.getR2Bucket("INTEL_QUARANTINE", cfg.name);
  const e = await mf.getR2Bucket("INTEL_EVIDENCE", cfg.name);
  const r = await mf.getR2Bucket("INTEL_RELEASES", cfg.name);
  await q.put("probe/x", "quarantine-bytes");
  const qGet = await (await q.get("probe/x"))?.text();
  check("R2 quarantine: put and get round-trip", qGet === "quarantine-bytes");
  check("R2 buckets are isolated: an object in quarantine is absent from evidence and releases", (await e.get("probe/x")) === null && (await r.get("probe/x")) === null);
  const again = await q.put("probe/x", "overwrite", { onlyIf: { etagDoesNotMatch: "*" } });
  check("R2 create-only put (etagDoesNotMatch *) refuses an overwrite", again === null && (await (await q.get("probe/x")).text()) === "quarantine-bytes");

  const prodQ = await mf.getQueueProducer("INTEL_PROCESSING", cfg.name);
  await prodQ.send({ kind: "smoke", id: "s1" });
  const marked = await waitFor(async () => (await q.head("smoke/s1")) !== null);
  check("queue: a smoke message is consumed by the intelligence Worker and acknowledged (smoke/s1 marked)", marked);
  await prodQ.send({ kind: "unknown", id: "u1" });
  const sink = await mf.getR2Bucket("SINK", "dlq-observer");
  const dead = await waitFor(async () => (await sink.head("dlq/u1")) !== null);
  check(`queue: an unprocessable message is retried ${consumer.max_retries} times, then lands in ${consumer.dead_letter_queue}`, dead);
  check("queue: the unprocessable message was never marked as processed", (await q.head("smoke/u1")) === null);
} finally {
  await mf.dispose();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
