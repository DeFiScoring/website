/* Shared synthetic setup for the #182/#183 risk-cohort suites and the reviewer packet
 * (scripts/risk-cohort-packet.mjs). The protocol-token gate is signed by the
 * `synthetic_fixture_reviewer` role for the fixture only; the real gate (#400) is unsigned,
 * and the other classes stay draft, so their members are withheld as class_model_not_ready.
 */
import fs from "node:fs";
import path from "node:path";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../../../worker/lib/model-registry.js";
import { recordArtifact, gateFor, recordGateEvent, ARTIFACTS, NEGATIVE_FIXTURE_KINDS } from "../../../worker/lib/class-gate.js";
import { FIXTURE_PARAMS, DECIDE_PARAMS } from "../class-protocol-token/dossiers.mjs";

export const T0 = "2026-11-01T00:00:00.000Z";
export const FAMILY = Object.freeze({ protocol_token: "protocol-token-risk", stablecoin: "stablecoin-risk", native_crypto: "native-crypto-risk", derivative_position: "derivative-risk" });

/** Fixture-only budgets and context (#146 budgets are unset; these are NOT proposed values). */
export const SYNTHETIC_RUN = Object.freeze({
  label: "synthetic fixture parameters, not proposed limits (#146 budgets unset)",
  budget_seconds: 30 * 86400,
  chain_family: "evm",
  published_reads: Object.freeze(["evm"]),
  history_days: 60,
});

export async function setupRegistry(db, root) {
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  await registerLegacyModels(db, T0);
  const versionClass = {}, cards = {};
  for (const [cls, fam] of Object.entries(FAMILY)) {
    await registerFamily(db, { family_id: fam, quantity: "risk_severity", description: `#183 fixture ${cls}`, outside_gate: 0 }, T0);
    const card_ref = `docs/models/cards/${cls.replace("_", "-")}.md`;
    const v = await registerVersion(db, { family_id: fam, version: "0.1.0-draft", class_label: cls, subject_types: ["asset"],
      params: cls === "protocol_token" ? { ...DECIDE_PARAMS, class_params: FIXTURE_PARAMS } : DECIDE_PARAMS, author_role: "risk_research", card_ref }, T0);
    versionClass[`${fam}@0.1.0-draft`] = cls;
    cards[cls] = card_ref;
    await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "fixture", at: T0 });
    if (cls === "protocol_token") {
      const art = JSON.parse(read("docs/models/classes/protocol-token/artifacts.json"));
      const content = { model_card: { markdown: read("docs/models/cards/protocol-token.md") }, exclusions: art.exclusions, source_hierarchy: art.source_hierarchy, confidence_rules: art.confidence_rules,
        fixtures: { positive: { count: 8, passed: 8, failed: 0 }, negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])) } };
      for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, content[a], { author_role: "risk_research", reviewer_role: "synthetic_fixture_reviewer", at: T0 });
      for (const s of ["canary", "active"]) await transition(db, v.version_id, s, { actor_role: "model_owner", reason: "fixture", at: T0, gate: gateFor(db) });
      await recordGateEvent(db, cls, "passed", { version_id: v.version_id, actor_role: "synthetic_fixture_reviewer", reason: "fixture only", at: T0 });
    }
  }
  return { versionClass, cards };
}
