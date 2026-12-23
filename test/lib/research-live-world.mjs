/* The world the live research pages are tested on: test/lib/v1-world.mjs (a published
 * ranking over the repository migrations) plus one synthetic risk rating published for
 * its first ranked asset. Shared by test/research-live.mjs and research-live-a11y.cjs.
 * Synthetic only; never published (#195).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildV1World, NOW } from "./v1-world.mjs";
import { computeAndRecord, SYNTHETIC_FIXTURE_REGISTER } from "../../worker/lib/risk-features.js";
import { protocolTokenFeatureEvaluator, coverageContext } from "../../worker/lib/risk-cohort.js";
import { runPublicationJob } from "../../worker/lib/snapshot.js";
import { setupRegistry, FAMILY, SYNTHETIC_RUN } from "../fixtures/risk-cohort/setup.mjs";
import { collectCohort } from "../fixtures/risk-evidence/pages.mjs";
import { MEMBERS, FRESH, AS_OF } from "../fixtures/risk-cohort/cohort.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export async function researchLiveWorld() {
  const w = await buildV1World();
  await setupRegistry(w.db, root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
  const subject = { subject_type: "asset", subject_id: w.ranked };
  const features = MEMBERS.find((m) => m.subject_id === "tok_full").features(FRESH);
  await collectCohort(w.db, [{ subject_id: w.ranked, features }], { ingested_at: FRESH, review_by: "2027-06-01T00:00:00.000Z" });
  const { coverage } = await computeAndRecord(w.db, subject, AS_OF, { manifest, register: SYNTHETIC_FIXTURE_REGISTER,
    budgets: Object.fromEntries(manifest.entries.map((e) => [e.id, SYNTHETIC_RUN.budget_seconds])), chain_family: "evm", published_reads: ["evm"] });
  const pub = await runPublicationJob(w.db, { cohort_id: "synthetic", class_label: "protocol_token", familyFor: () => FAMILY.protocol_token,
    subjects: [subject], as_of: AS_OF, published_at: AS_OF, evaluators: { "protocol-token-risk": protocolTokenFeatureEvaluator },
    contextFor: async () => coverageContext(coverage, { class_label: "protocol_token", history_days: SYNTHETIC_RUN.history_days }) });
  return { w, pub, CLOCK: Math.max(NOW, Date.parse(AS_OF) + 3600e3) };
}
