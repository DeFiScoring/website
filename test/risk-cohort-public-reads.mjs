/* Public reads trigger no provider collection (#182): with a published first-cohort snapshot and
 * stored risk evidence in the database, every public read path this work touches is driven with a
 * fail-closed fetch spy, and no outbound request may happen. Paths:
 *  - the snapshot reads (worker/handlers/snapshots.js), called directly,
 *  - every GET in V1_ROUTES through handleV1 and through worker.fetch (the deployed entry point),
 *  - the snapshot paths through worker.fetch (routed by the v1 dispatcher, #179; HEALTH_DB only),
 *  - the reviewer export and recompute (worker/lib/risk-cohort.js).
 * A static check also proves no module reachable from these paths imports a collector or provider.
 * Synthetic and offline. Standalone: `node test/risk-cohort-public-reads.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { computeAndRecord, SYNTHETIC_FIXTURE_REGISTER } from "../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext, evidenceExport, recomputeFromExport } from "../worker/lib/risk-cohort.js";
import { runPublicationJob } from "../worker/lib/snapshot.js";
import { handleSnapshots } from "../worker/handlers/snapshots.js";
import { handleV1, V1_ROUTES } from "../worker/handlers/v1/index.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "./fixtures/risk-cohort/setup.mjs";
import { collectCohort } from "./fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, AS_OF } from "./fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const M = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));

// ── a published snapshot over collected evidence (collection runs here, before the spy) ──
const db = new D1(path.join(root, "migrations"));
await setupRegistry(db, root);
const pt = MEMBERS.filter((m) => m.class === "protocol_token");
await collectCohort(db, pt.map((m) => ({ subject_id: m.subject_id, features: m.features(FRESH) })), { ingested_at: FRESH, review_by: "2027-06-01T00:00:00.000Z" });
const opts = { manifest: M, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(M.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: "evm", published_reads: ["evm"] };
const cov = {};
for (const m of pt) cov[m.subject_id] = (await computeAndRecord(db, { subject_type: "asset", subject_id: m.subject_id }, AS_OF, opts)).coverage;
const classOf = Object.fromEntries(MEMBERS.map((m) => [m.subject_id, m.class]));
const EVAL = { "protocol-token-risk": protocolTokenFeatureEvaluator };
const COHORT = "first-25-synthetic";
const pub = await runPublicationJob(db, { cohort_id: COHORT, familyFor: (c) => FAMILY[c], subjects: MEMBERS.map((m) => ({ subject_type: "asset", subject_id: m.subject_id })), as_of: AS_OF, published_at: AS_OF,
  evaluators: EVAL, contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: classOf[s.subject_id], history_days: SYNTHETIC_RUN.history_days, evaluation: { subject_state: "assessable" } }) });
check("a snapshot is published over collected evidence", pub.state === "published", pub);
const obsBefore = (await db.prepare("SELECT COUNT(*) AS n FROM observations").first()).n;
const attemptsBefore = (await db.prepare("SELECT COUNT(*) AS n FROM observation_attempts").first()).n;

// ── fail-closed fetch spy ──────────────────────────────────────────────────
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  calls.push(`${init?.method || input?.method || "GET"} ${url}`);
  throw new Error("risk-cohort-public-reads: outbound fetch on a public read path");
};
try { await fetch("https://provider.invalid/control"); } catch { /* expected */ }
check("control: the spy is live and records a call", calls.length === 1 && calls[0].includes("provider.invalid"));
calls.length = 0;

const req = (p) => new Request(`https://defiscoring.test${p}`, { method: "GET" });
const statuses = {};
const drive = async (label, fn) => {
  try { const r = await fn(); statuses[label] = r ? r.status : null; } catch (e) { statuses[label] = `threw:${e.message.slice(0, 80)}`; }
};
const env = { HEALTH_DB: db };
const sid = pub.snapshot_id;
const SNAP_PATHS = [
  `/api/v1/snapshots/latest?cohort=${COHORT}`,
  `/api/v1/snapshots/${sid}`,
  `/api/v1/snapshots/${sid}/items/asset/tok_full`,
  `/api/v1/snapshots/${sid}/items/asset/tok_missing`,
  `/api/v1/snapshots/${sid}/items/asset/stb_1`,
  `/api/v1/snapshots/${sid}/items/asset/tok_full/reconstruct`,
  `/api/v1/snapshots/${sid}/items/asset/tok_stale/reconstruct`,
  `/api/v1/snapshots/${"0".repeat(64)}`,
  `/api/v1/snapshots/not-an-id`,
];
for (const p of SNAP_PATHS) await drive(`handleSnapshots ${p}`, () => handleSnapshots(req(p), env, { evaluators: EVAL, now: () => AS_OF }));
check("snapshot reads answer from storage: rated, withheld, reconstruct and errors all respond",
  statuses[`handleSnapshots /api/v1/snapshots/${sid}/items/asset/tok_full`] === 200 && statuses[`handleSnapshots /api/v1/snapshots/${sid}/items/asset/tok_full/reconstruct`] === 200 &&
  statuses[`handleSnapshots /api/v1/snapshots/${"0".repeat(64)}`] === 404, statuses);
check("snapshot reads (latest, by id, items, reconstruct, unknown and bad ids) make no outbound request", calls.length === 0, calls);

const fill = (p) => p.replace("{cohort}", "fungible").replace("{id}", "ast_3gz8gnk3xz002k4pzy32kvt4dy");
const V1_GETS = V1_ROUTES.filter((r) => r.method === "GET").map((r) => fill(r.path));
for (const p of V1_GETS) await drive(`handleV1 ${p}`, () => handleV1(req(p), env, { now: () => Date.parse(AS_OF) }));
check(`every GET in V1_ROUTES (${V1_GETS.length}) through handleV1 makes no outbound request`, V1_GETS.length >= 10 && calls.length === 0, { calls, statuses });

const worker = (await import("../worker/index.js")).default;
const ctx = { waitUntil() {}, passThroughOnException() {} };
for (const p of [...V1_GETS, ...SNAP_PATHS]) await drive(`worker.fetch ${p}`, () => worker.fetch(req(p), env, ctx));
check("the same paths through worker.fetch (the deployed entry point) make no outbound request", calls.length === 0, calls);
check("snapshot paths through worker.fetch answer as the handler does (routed, #179)",
  SNAP_PATHS.every((p) => statuses[`worker.fetch ${p}`] === statuses[`handleSnapshots ${p}`]),
  SNAP_PATHS.map((p) => [p, statuses[`handleSnapshots ${p}`], statuses[`worker.fetch ${p}`]]));
check("…every one answered (no path fell through to a provider call)", [...V1_GETS, ...SNAP_PATHS].every((p) => typeof statuses[`worker.fetch ${p}`] === "number"), statuses);

for (const m of MEMBERS) {
  const exp = await evidenceExport(db, sid, "asset", m.subject_id);
  recomputeFromExport(JSON.parse(JSON.stringify(exp)), protocolTokenFeatureEvaluator);
}
check("the reviewer export and recompute for every member make no outbound request", calls.length === 0, calls);
check("no read wrote an observation or an attempt (no collection was triggered)",
  (await db.prepare("SELECT COUNT(*) AS n FROM observations").first()).n === obsBefore && (await db.prepare("SELECT COUNT(*) AS n FROM observation_attempts").first()).n === attemptsBefore);
globalThis.fetch = realFetch;

// ── static: no collector or adapter module is reachable from the public read paths ──
// worker/lib/providers.js is reachable on main through model-registry.js → score.js (legacy
// wallet constants, S04), so it is not listed; the runtime spy above is the proof that no read
// path calls it.
const FORBIDDEN = [/worker\/lib\/ingest-adapters\.js$/, /worker\/handlers\/ingest[^/]*\.js$/, /worker\/lib\/sources\//, /worker\/lib\/https-rpc[^/]*\.js$/];
function reach(entry) {
  const seen = new Set(), stack = [path.join(root, entry)];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || !fs.existsSync(f)) continue;
    seen.add(f);
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) stack.push(path.resolve(path.dirname(f), m[1] || m[2]));
  }
  return [...seen].map((f) => path.relative(root, f));
}
for (const entry of ["worker/handlers/snapshots.js", "worker/handlers/v1/index.js", "worker/lib/risk-cohort.js", "worker/lib/snapshot.js"]) {
  const bad = reach(entry).filter((f) => FORBIDDEN.some((r) => r.test(f)));
  check(`static: nothing reachable from ${entry} is a collector or adapter module`, bad.length === 0, bad);
}
check("static: the collector module itself holds no fetch call (collection is pages handed in by scheduled work)",
  !/\bfetch\s*\(/.test(fs.readFileSync(path.join(root, "worker/lib/risk-features.js"), "utf8")));

const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
