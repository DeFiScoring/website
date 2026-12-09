#!/usr/bin/env node
// Capacity and cost baseline driver (#203).
//
//   node scripts/loadtest/driver.mjs --mode replay-baseline [--out FILE] [--cohorts 25,100,400]
//
// Only one mode exists in this version: `replay-baseline`. It runs the five
// workloads in-process against the pure data-plane libraries, with every
// upstream served by #199 replay datasets and storage by fakes. It counts
// operations (subrequests, rows, KV and D1 reads and writes, cohort
// promotions), which are exact and reproducible, rather than timings, which
// are not. A live isolated-environment mode (#80) is deliberately absent: it
// needs an isolated Cloudflare environment that does not exist yet, and
// owner approval. The guard below already refuses production targets, so it
// is in place before that mode is written.
//
// Methodology: docs/architecture/load-test.md.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generateScenario, AS_OF } from "../gen-dataset.mjs";
import { createReplayFetch } from "../../test/lib/replay.mjs";
import { createFakeObservationStore } from "../../test/lib/fake-observation-store.mjs";
import { applyBatch } from "../../worker/lib/ingest-contract.js";
import {
  newCohort, addItem, finalize, emptyPointer, promote, selectServed, serializeCohort, deserializeCohort,
} from "../../worker/lib/cohorts.js";
import { safeLocator } from "../../worker/lib/evidence.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DRIVER_VERSION = "1";
export const RUN_STATE = Object.freeze({ PLANNED: "planned", RUNNING: "running", COMPLETED: "completed", ABORTED: "aborted", INVALID: "invalid" });
export const LIMIT_STATUS = Object.freeze({ MEASURED: "measured", REACHED: "limit_reached", MODELLED: "modelled_offline", NOT_EXERCISED: "not_exercised" });

// ---------- guard: never production ----------

/** JSONC to JSON: drops comments outside strings and trailing commas. */
export function stripJsonc(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") { out += n ?? ""; i += 2; continue; }
      if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Production identifiers read from wrangler.jsonc: hosts, worker name, binding ids. */
export function productionIdentifiers(wranglerText = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")) {
  const w = JSON.parse(stripJsonc(wranglerText));
  const hosts = new Set();
  for (const r of w.routes || []) {
    const pat = typeof r === "string" ? r : r.pattern;
    if (pat) hosts.add(pat.split("/")[0].replace(/^\*\.?/, "").toLowerCase());
    if (r.zone_name) hosts.add(r.zone_name.toLowerCase());
  }
  const ids = new Set();
  for (const kv of w.kv_namespaces || []) if (kv.id) ids.add(kv.id);
  for (const db of w.d1_databases || []) { if (db.database_id) ids.add(db.database_id); if (db.database_name) ids.add(db.database_name); }
  for (const b of w.r2_buckets || []) if (b.bucket_name) ids.add(b.bucket_name);
  return { worker: w.name, hosts: [...hosts], ids: [...ids] };
}

/**
 * Refuse a target that is, or shares bindings with, production. target:
 * { mode, base_url?, bindings?: [ids] }. Returns { ok } or { ok:false, reason }.
 */
export function guardTarget(target, prod = productionIdentifiers()) {
  if (target.mode === "replay-baseline" && !target.base_url && !(target.bindings || []).length) return { ok: true };
  if (target.base_url) {
    let host;
    try { host = new URL(target.base_url).hostname.toLowerCase(); } catch { return { ok: false, reason: "bad_base_url" }; }
    if (prod.hosts.some((h) => host === h || host.endsWith("." + h))) return { ok: false, reason: `production_host:${host}` };
    if (host.endsWith(".workers.dev") && host.split(".")[0] === prod.worker) return { ok: false, reason: `production_workers_dev:${host}` };
    if (!["localhost", "127.0.0.1", "::1"].includes(host)) return { ok: false, reason: "live_mode_not_available: isolated environment (#80) not provisioned" };
  }
  for (const id of target.bindings || []) if (prod.ids.includes(id)) return { ok: false, reason: `production_binding:${id}` };
  return { ok: true };
}

// ---------- counters ----------

function countingKv() {
  const m = new Map();
  const c = { reads: 0, writes: 0 };
  return { c, m, async get(k) { c.reads++; return m.has(k) ? m.get(k) : null; }, async put(k, v) { c.writes++; m.set(k, v); }, clear() { m.clear(); } };
}

function cohortFromStore(store, dataset, cohortId, asOf, subjects) {
  let c = newCohort({ dataset, cohort_id: cohortId, as_of: asOf, started_at: asOf });
  const bySubject = new Map(store.rows.filter((r) => r.state === "current").map((r) => [r.envelope.subject_id, r]));
  for (const s of subjects) {
    const r = bySubject.get(s);
    const item = r ? { subject_id: s, status: "observed", value: r.envelope.value } : { subject_id: s, status: "unavailable", reason: "not_ingested" };
    c = addItem(c, item).cohort;
  }
  return c;
}

const ENV_BASE = { licence_id: "synthetic-v1", raw_ref: null, evidence_type: "market_feed", sub_kind: "spot_price", dataset: "price_usd", unit: "USD", status: "observed" };

/** Ingest one generated scenario through the replay fetch; returns counters and the store. */
async function ingest(scenario, { cohort, seed = 199, store = createFakeObservationStore(), run_id, ingested_at = AS_OF, log }) {
  const built = generateScenario(scenario, { cohort, seed });
  const ds = { entries: JSON.parse(built.files["responses.json"]).entries };
  const rf = createReplayFetch(ds);
  const subjects = JSON.parse(built.files["expect.json"]).subjects;
  const items = [];
  let failures = 0;
  for (const s of subjects) {
    const url = `https://feed-a.synthetic.invalid/v1/price?asset=${s}&apikey=BASELINE`;
    log.push(url.replace(/apikey=[^&]+/, "apikey=[redacted]"));
    try {
      const r = await rf.fetch(url);
      if (!r.ok) { failures++; continue; }
      const j = await r.json();
      items.push({ envelope: { ...ENV_BASE, source_id: "synthetic_feed_a", subject_id: s, observed_at: j.observed_at, value: j.price_usd,
        locator: safeLocator("GET", url) } });
    } catch { failures++; }
  }
  const res = await applyBatch(store, items, { run_id, attempt_id: `${run_id}/1`, ingested_at });
  return { store, subjects, dataset_hash: built.manifest.dataset_hash, counters: {
    subrequests: rf.stats.subrequests, unmatched: rf.stats.unmatched.length, failures,
    rows_written: res.counts.new + res.counts.revision, duplicates: res.counts.duplicate, dead_letters: res.counts.dead_letter,
  } };
}

// ---------- workloads ----------

export async function runReplayBaseline({ cohorts = [25, 100, 400], reads = 1000 } = {}) {
  const requestLog = [];
  const datasetHashes = {};
  const workloads = {};
  const evalAt = (nowIso) => (asOf) => {
    const age = Date.parse(nowIso) - Date.parse(asOf);
    const f = age < 3_600_000 ? "fresh" : age < 86_400_000 ? "stale" : "expired";
    return { freshness: f, usable: f !== "expired", age_ms: age };
  };

  // (b) ingestion at each cohort size
  workloads.ingestion = [];
  let promotedState = null;
  for (const n of cohorts) {
    const r = await ingest("clean", { cohort: n, run_id: `ingest-${n}`, log: requestLog });
    datasetHashes[`clean@${n}`] = r.dataset_hash;
    const c = finalize(cohortFromStore(r.store, "price_usd", `c-${n}`, AS_OF, r.subjects), r.subjects).cohort;
    const p = promote(emptyPointer("price_usd"), c, { expectedVersion: 0 });
    const d1Bytes = serializeCohort(p.promoted).length;
    workloads.ingestion.push({ cohort: n, ...r.counters, subrequests_per_subject: r.counters.subrequests / n, cohort_promoted: p.ok, cohort_row_bytes: d1Bytes,
      evidence_writes: "not_exercised (#196 store not in this stack)" });
    if (n === cohorts[0]) promotedState = { pointer: p.pointer, cohort: p.promoted, subjects: r.subjects, store: r.store };
  }

  // (a) public read mix over the promoted cohort, KV-first with D1 fallback
  {
    const kv = countingKv();
    let d1Reads = 0;
    const d1 = new Map([[promotedState.cohort.cohort_id, serializeCohort(promotedState.cohort)]]);
    let served = 0;
    for (let i = 0; i < reads; i++) {
      let text = await kv.get("cohort:price_usd:current");
      if (!text) { d1Reads++; text = d1.get(promotedState.pointer.current); await kv.put("cohort:price_usd:current", text); }
      const c = deserializeCohort(text);
      const s = selectServed({ pointer: promotedState.pointer, getCohort: () => c, evaluate: evalAt("2026-11-30T12:05:00Z") });
      if (s.view === "fresh") served++;
    }
    workloads.public_reads = { reads, served_fresh: served, kv_reads: kv.c.reads, kv_writes: kv.c.writes, d1_reads: d1Reads, kv_reads_per_1000: kv.c.reads / reads * 1000, d1_reads_per_1000: d1Reads / reads * 1000 };

    // (e) cache-cold start: KV emptied, rebuilt from D1 with identical bytes
    const before = kv.m.get("cohort:price_usd:current");
    kv.clear();
    const d1Before = d1Reads;
    const text = (await kv.get("cohort:price_usd:current")) || (d1Reads++, d1.get(promotedState.pointer.current));
    await kv.put("cohort:price_usd:current", text);
    workloads.cache_cold = { d1_reads_to_rebuild: d1Reads - d1Before, rebuilt_identical: text === before };
  }

  // (c) backfill of a fixed 7-day window, then a full re-run (must write nothing)
  {
    const store = createFakeObservationStore();
    let rows = 0, subrequests = 0;
    for (let d = 0; d < 7; d++) {
      const r = await ingest("clean", { cohort: cohorts[0], seed: 1000 + d, store, run_id: `backfill-d${d}`, ingested_at: new Date(Date.parse(AS_OF) + d * 86_400_000).toISOString().replace(".000Z", "Z"), log: requestLog });
      datasetHashes[`clean@${cohorts[0]}#seed${1000 + d}`] = r.dataset_hash;
      rows += r.counters.rows_written; subrequests += r.counters.subrequests;
    }
    let rerunRows = 0;
    for (let d = 0; d < 7; d++) {
      const r = await ingest("clean", { cohort: cohorts[0], seed: 1000 + d, store, run_id: `backfill-rerun-d${d}`, ingested_at: "2026-12-08T00:00:00Z", log: requestLog });
      rerunRows += r.counters.rows_written;
    }
    workloads.backfill = { days: 7, cohort: cohorts[0], rows_written: rows, subrequests, rerun_rows_written: rerunRows };
  }

  // (d) outage runs (#193 load plan: provider-timeout and partial). Each crawl
  // must not replace the promoted cohort, and no value may be fabricated.
  async function outage(scenario, run_id) {
    const r = await ingest(scenario, { cohort: cohorts[0], run_id, log: requestLog });
    datasetHashes[`${scenario}@${cohorts[0]}`] = r.dataset_hash;
    const attempt = finalize(cohortFromStore(r.store, "price_usd", `c-${run_id}`, "2026-11-30T13:00:00Z", r.subjects), r.subjects).cohort;
    const unavailable = Object.values(attempt.items).filter((i) => i.status !== "observed");
    const fabricated = unavailable.filter((i) => i.value !== null).length;
    // A crawl with gaps completes only with explicit exceptions; a policy
    // requiring full observation abandons it, and the pointer must not move.
    const strict = finalize(cohortFromStore(r.store, "price_usd", `c-${run_id}-strict`, "2026-11-30T13:00:00Z", r.subjects), r.subjects, { policy: { minCoverage: 1 } });
    const servedAfter = selectServed({ pointer: promotedState.pointer, getCohort: () => promotedState.cohort, evaluate: evalAt("2026-11-30T13:05:00Z"), latest: strict.cohort });
    return { ...r.counters, unavailable_subjects: unavailable.length, fabricated_values: fabricated,
      strict_crawl_state: strict.cohort.state, strict_crawl_reason: strict.cohort.reason,
      served_cohort: servedAfter.cohort_id, served_view: servedAfter.view, served_unchanged: servedAfter.cohort_id === promotedState.cohort.cohort_id };
  }
  workloads.failure = await outage("timeout", "failure");
  workloads.outage_partial = await outage("partial", "outage-partial");

  return { requestLog, datasetHashes, workloads };
}

// ---------- limits and cost ----------

// data_plane_id: the limit's id in docs/architecture/data-plane.json (#193,
// PR #341), where its confirmed value, plan, docs link and date live.
export const LIMITS = Object.freeze([
  { id: "subrequests_per_invocation", data_plane_id: "workers.subrequests", source: "Workers platform limit (#193)" },
  { id: "cpu_ms_per_invocation", data_plane_id: "workers.cpu.cron", source: "Workers platform limit (#193)" },
  { id: "d1_rows_read_written", data_plane_id: "d1.queries", source: "D1 limits (#193)" },
  { id: "d1_database_size", data_plane_id: "d1.size", source: "D1 limits (#193)" },
  { id: "kv_reads_writes", data_plane_id: "kv.write_rate", source: "KV limits (#193)" },
  { id: "r2_class_a_b_operations", data_plane_id: "r2.classes", source: "R2 limits (#193)" },
  { id: "queue_depth_and_age", data_plane_id: "queues.delivery", source: "Queues limits (#193)" },
  { id: "log_volume", data_plane_id: null, source: "Workers Logs (#193)" },
]);

function limitTable(w) {
  const modelled = {
    subrequests_per_invocation: `per subject ${w.ingestion[0].subrequests_per_subject}; per ${w.ingestion.at(-1).cohort}-subject crawl ${w.ingestion.at(-1).subrequests}`,
    d1_rows_read_written: `rows written per ${w.ingestion.at(-1).cohort}-subject crawl ${w.ingestion.at(-1).rows_written}; D1 reads per 1000 public reads ${w.public_reads.d1_reads_per_1000}`,
    kv_reads_writes: `KV reads per 1000 public reads ${w.public_reads.kv_reads_per_1000}`,
    d1_database_size: `cohort row bytes per ${w.ingestion.at(-1).cohort}-subject crawl ${w.ingestion.at(-1).cohort_row_bytes}; daily growth = that x crawls per day (crawl frequency follows the #146 budgets, not set here)`,
  };
  return LIMITS.map((l) => ({ ...l, status: modelled[l.id] ? LIMIT_STATUS.MODELLED : LIMIT_STATUS.NOT_EXERCISED, value: modelled[l.id] || null, run: "replay-baseline" }));
}

/**
 * Cost model. prices: { [unit]: { usd_per_million|null, source_url, read_on|null } }.
 * Unpriced units are reported as such; nothing is guessed. Returns
 * { status: "priced"|"unpriced", per_1000_assets, per_1000_reads, missing }.
 */
export function costModel(w, prices) {
  const n = w.ingestion.at(-1).cohort;
  const usagePer1000Assets = {
    worker_requests: 1000 / n,                     // one crawl invocation per cohort, scaled
    subrequests: w.ingestion.at(-1).subrequests_per_subject * 1000,
    d1_rows_written: (w.ingestion.at(-1).rows_written / n) * 1000,
  };
  const usagePer1000Reads = { worker_requests: 1000, kv_reads: w.public_reads.kv_reads_per_1000, d1_rows_read: w.public_reads.d1_reads_per_1000 };
  const missing = [];
  const price = (usage) => Object.entries(usage).reduce((sum, [unit, qty]) => {
    const p = prices[unit];
    if (!p || p.usd_per_million == null || !p.read_on) { missing.push(unit); return sum; }
    return sum + (qty / 1e6) * p.usd_per_million;
  }, 0);
  const a = price(usagePer1000Assets), r = price(usagePer1000Reads);
  const uniq = [...new Set(missing)].sort();
  return { status: uniq.length ? "unpriced" : "priced", per_1000_assets: uniq.length ? null : a, per_1000_reads: uniq.length ? null : r,
    usage_per_1000_assets: usagePer1000Assets, usage_per_1000_reads: usagePer1000Reads, missing: uniq };
}

// ---------- run ----------

function gitHead() {
  try { return execSync("git rev-parse HEAD", { cwd: root, encoding: "utf8" }).trim(); } catch { return "unknown"; }
}

export async function run(target, { cohorts, reads, prices } = {}) {
  const g = guardTarget(target);
  if (!g.ok) return { state: RUN_STATE.INVALID, reason: g.reason, driver: DRIVER_VERSION };
  const { requestLog, datasetHashes, workloads } = await runReplayBaseline({ cohorts, reads });
  const thirdParty = requestLog.filter((u) => !new URL(u).hostname.endsWith(".invalid"));
  return {
    state: thirdParty.length ? RUN_STATE.ABORTED : RUN_STATE.COMPLETED,
    driver: DRIVER_VERSION, mode: target.mode, commit: gitHead(),
    config: { cohorts: cohorts ?? [25, 100, 400], reads: reads ?? 1000 },
    dataset_hashes: datasetHashes,
    requests: { total: requestLog.length, third_party: thirdParty.length },
    workloads, limits: limitTable(workloads),
    cost: costModel(workloads, prices || JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/load-prices.json"), "utf8")).units),
  };
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = { mode: arg("--mode", "replay-baseline"), base_url: arg("--base-url"), bindings: (arg("--bindings", "") || "").split(",").filter(Boolean) };
  const cohorts = arg("--cohorts") ? arg("--cohorts").split(",").map(Number) : undefined;
  const result = await run(target, { cohorts });
  const text = JSON.stringify(result, null, 2) + "\n";
  const out = arg("--out");
  if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
  process.exit(result.state === RUN_STATE.COMPLETED ? 0 : 1);
}
