// The public API behind the live research pages, for test/research-live.mjs and
// test/research-live-a11y.cjs: the real /api/v1 handlers over the real
// migrations, seeded with the synthetic world of v1-world.mjs.
//
// That world publishes a ranking and no ratings. The rated case comes from the
// synthetic risk cohort (test/fixtures/risk-cohort), whose subjects have short
// names ("tok_full"): `rated: true` answers the evidence read of the first
// ranked asset with that subject's published snapshots, its identifier
// replaced and nothing else. Synthetic and offline.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { buildV1World, NOW } from "./v1-world.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { handleV1Evidence } from "../../worker/handlers/v1/evidence.js";
import { computeAndRecord, SYNTHETIC_FIXTURE_REGISTER } from "../../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext } from "../../worker/lib/risk-cohort.js";
import { runPublicationJob } from "../../worker/lib/snapshot.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "../fixtures/risk-cohort/setup.mjs";
import { collectCohort } from "../fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, FRESH_2, AS_OF, AS_OF_2 } from "../fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RATED = "tok_full";
const allowed = (licence) => ({ redistribution: "allowed", licence });
export const REGISTER = { register_version: "test-217", sources: {
  synthetic_indexer_a: allowed("Synthetic open terms"), synthetic_indexer_b: allowed("Synthetic open terms"), synthetic_curated: allowed("Synthetic research"),
  synthetic_market: { redistribution: "forbidden", licence: "Synthetic vendor terms (display only)" } } };

async function ratingsWorld() {
  const db = new D1(path.join(root, "migrations"));
  db.db.exec(fs.readFileSync(path.join(root, "test/fixtures/evidence-items/proposed-evidence-items.sql"), "utf8"));
  await setupRegistry(db, root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
  const opts = { manifest, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(manifest.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: "evm", published_reads: ["evm"] };
  const classOf = Object.fromEntries(MEMBERS.map((m) => [m.subject_id, m.class]));
  const tokens = MEMBERS.filter((m) => m.class === "protocol_token");
  const ids = [];
  for (const [fresh, asOf] of [[FRESH, AS_OF], [FRESH_2, AS_OF_2]]) {
    await collectCohort(db, tokens.map((m) => ({ subject_id: m.subject_id, features: m.features(fresh) })), { ingested_at: fresh, review_by: "2027-06-01T00:00:00.000Z" });
    const cov = {};
    for (const m of tokens) cov[m.subject_id] = (await computeAndRecord(db, { subject_type: "asset", subject_id: m.subject_id }, asOf, opts)).coverage;
    const p = await runPublicationJob(db, { cohort_id: "first-25-synthetic", familyFor: (c) => FAMILY[c], subjects: MEMBERS.map((m) => ({ subject_type: "asset", subject_id: m.subject_id })),
      as_of: asOf, published_at: asOf, evaluators: { "protocol-token-risk": protocolTokenFeatureEvaluator },
      contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: classOf[s.subject_id], history_days: SYNTHETIC_RUN.history_days }) });
    if (p.state !== "published") throw new Error("risk fixture not published: " + JSON.stringify(p));
    ids.push(p.snapshot_id);
  }
  return { db, ids };
}

export async function buildResearchLive() {
  const world = await buildV1World(), risk = await ratingsWorld();
  const now = Math.max(NOW, Date.parse(AS_OF_2)) + 3600000;
  const calls = [];
  // One answer: { status, headers, text }. `path` is path + query.
  async function answer(pathAndQuery, { rated = false, staleAfterSeconds } = {}) {
    calls.push(pathAndQuery);
    const url = "https://research.example" + pathAndQuery;
    const evidence = new RegExp(`^/api/v1/assets/${world.ranked}/evidence`).test(pathAndQuery);
    const res = rated && evidence
      ? await handleV1Evidence(new Request(url.replace(world.ranked, RATED)), { HEALTH_DB: risk.db }, { now: () => now, register: REGISTER })
      : await handleV1(new Request(url), { HEALTH_DB: world.db }, { now: () => now, staleAfterSeconds });
    if (!res) return { status: 404, headers: { "content-type": "text/plain" }, text: "not found" };
    const text = await res.text();
    return { status: res.status, headers: Object.fromEntries(res.headers), text: rated && evidence ? text.split(RATED).join(world.ranked) : text };
  }
  return { ...world, ratingSnapshots: risk.ids, answer, calls, now };
}
