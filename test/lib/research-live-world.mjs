// One synthetic database for the live research pages (#217): the read-API
// payload world (test/lib/v1-world.mjs) plus a published risk snapshot whose
// subjects are two of its ranked assets. Every figure is invented.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildV1World } from "./v1-world.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { handleV1Evidence } from "../../worker/handlers/v1/evidence.js";
import { computeAndRecord, SYNTHETIC_FIXTURE_REGISTER } from "../../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext } from "../../worker/lib/risk-cohort.js";
import { runPublicationJob } from "../../worker/lib/snapshot.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "../fixtures/risk-cohort/setup.mjs";
import { collectCohort } from "../fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, AS_OF } from "../fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const NOW = Date.parse(AS_OF) + 3600000;
export { AS_OF };

export async function buildLiveWorld() {
  const w = await buildV1World();
  const ranks = await (await handleV1(new Request("https://defiscoring.test/api/v1/rankings/fungible"), { HEALTH_DB: w.db }, { now: () => NOW })).json();
  const ids = ranks.data.filter((r) => r.rank != null).map((r) => r.subject.subject_id);
  const rated = ids[0], stale = ids[1], unrated = ids[2];
  await setupRegistry(w.db, root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
  const pick = (from, id) => ({ id, features: MEMBERS.find((m) => m.subject_id === from).features(FRESH) });
  const members = [pick("tok_full", rated), pick("tok_stale", stale)];
  await collectCohort(w.db, members.map((m) => ({ subject_id: m.id, features: m.features })), { ingested_at: FRESH, review_by: "2027-06-01T00:00:00.000Z" });
  const opts = { manifest, register: SYNTHETIC_FIXTURE_REGISTER, budgets: Object.fromEntries(manifest.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: "evm", published_reads: ["evm"] };
  const cov = {};
  for (const m of members) cov[m.id] = (await computeAndRecord(w.db, { subject_type: "asset", subject_id: m.id }, AS_OF, opts)).coverage;
  const pub = await runPublicationJob(w.db, { cohort_id: "live-pages-synthetic", familyFor: (c) => FAMILY[c], subjects: members.map((m) => ({ subject_type: "asset", subject_id: m.id })),
    as_of: AS_OF, published_at: AS_OF, evaluators: { "protocol-token-risk": protocolTokenFeatureEvaluator },
    contextFor: async (s) => coverageContext(cov[s.subject_id] || null, { class_label: "protocol_token", history_days: SYNTHETIC_RUN.history_days, evaluation: { subject_state: "assessable" } }) });
  if (pub.state !== "published") throw new Error("risk snapshot not published: " + JSON.stringify(pub));
  return { ...w, rated, stale, unrated, riskSnapshot: pub.snapshot_id, riskDay: AS_OF.slice(0, 10), ranks: ranks.data };
}

// A synthetic register that clears the fixture sources, so values are visible.
// `cleared: false` uses the Worker's own channel register, as deployed.
const CLEARED = { register_version: "synthetic", sources: Object.fromEntries(["synthetic_indexer_a", "synthetic_indexer_b", "synthetic_market", "synthetic_curated"]
  .map((s) => [s, { redistribution: "allowed", licence: "synthetic fixture licence" }])) };
export async function answer(world, pathAndQuery, { cleared = true } = {}) {
  const req = new Request("https://defiscoring.test" + pathAndQuery), env = { HEALTH_DB: world.db }, opts = { now: () => NOW };
  if (cleared) { const r = await handleV1Evidence(req, env, { ...opts, register: CLEARED }); if (r) return r; }
  return handleV1(req, env, opts);
}
