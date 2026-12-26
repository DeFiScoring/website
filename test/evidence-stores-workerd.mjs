/* The #506 and #507 evidence stores on workerd's own D1 (migrations 0051, 0052).
 *
 * The rules of both stores rest on triggers, a deferred foreign key and
 * batch rollback. test/deployment-evidence.mjs and test/loss-events.mjs prove
 * them on the node:sqlite shim; this suite runs the same calls on workerd
 * (Miniflare, local, offline) and checks that the shim answers identically.
 *
 * Synthetic rows only; nothing leaves the machine.
 */
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { D1 } from "./d1.mjs";
import { mintId } from "../worker/lib/ids.js";
import { mintEventId, TAXONOMY_VERSION } from "../worker/lib/loss-events.js";
import { d1LossEventStore } from "../worker/lib/loss-events-d1.js";
import { d1DeploymentEvidenceStore } from "../worker/lib/deployment-evidence-d1.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

let seq = 0;
const random = () => { const b = new Uint8Array(16); b[15] = ++seq; b[12] = 0x21; return b; };
const PRT = mintId("protocol", { random }), DEP = mintId("deployment", { random }), AST = mintId("asset", { random });
const EV = mintEventId({ random }), EV2 = mintEventId({ random });
const ADDR = "0x" + "a1".repeat(20), IMPL = "0x" + "b2".repeat(20), SRC = "fixture:workerd";

const event = (over = {}) => ({
  event_id: EV, revision: 1, taxonomy_version: TAXONOMY_VERSION, event_kind: "contract_exploit", root_cause: "code_logic_error", state: "reported",
  first_seen_at: "2026-03-01T10:00:00Z", confirmed_at: "unknown", resolved_at: "not_resolved", loss_channel: "funds_taken",
  subjects: [{ subject_id: PRT, role: "origin" }, { subject_id: DEP, role: "affected" }], sources: [{ source_ref: SRC, role: "evidence" }],
  loss_estimates: [{ state: "unknown" }], timeline: [], recovery: { state: "unknown" }, remediation_status: "unknown",
  reviewer: "analyst:a", reviewed_at: "2026-03-05T00:00:00Z", review_by: "2026-09-05", recorded_at: "2026-03-06T00:00:00Z", ...over,
});
const deployment = (over = {}) => ({
  protocol_id: PRT, chain_id: "eip155:1", address: ADDR, deployment_id: null, role_label: "pool", proxy_pattern: "eip1967",
  implementation_address: IMPL, implementation_code_hash: "unknown", implementation_commit: "1a2b3c4d", implementation_changed_at: "unknown",
  source_verification: { state: "not_verified", named_source: "synthetic-explorer" }, as_of: "2026-12-01T00:00:00Z", source_ref: SRC, ...over,
});

async function scenario(db) {
  const out = {};
  const t = async (k, fn) => { try { out[k] = await fn(); } catch (e) { out[k] = "throws: " + (e.cause?.message || e.message); } };
  const count = async (sql) => (await db.prepare(sql).first()).n;
  const refused = async (sql) => { try { await db.prepare(sql).run(); return false; } catch { return true; } };
  const loss = d1LossEventStore(db), dep = d1DeploymentEvidenceStore(db), by = { recorded_by: "steward:t" };

  await t("event", async () => { const r = await loss.recordEvent(event(), by); return [r.action ?? r, (await loss.recordEvent(event(), by)).action]; });
  await t("event_rows", async () => [await count("SELECT COUNT(*) AS n FROM external_loss_events"), await count("SELECT COUNT(*) AS n FROM external_loss_event_subjects")]);
  await t("orphans", () => refused(`INSERT INTO external_loss_event_subjects (event_id, revision, subject_id, role) VALUES ('${EV2}', 1, '${AST}', 'affected')`));
  await t("sealed", () => refused(`INSERT INTO external_loss_event_subjects (event_id, revision, subject_id, role) VALUES ('${EV}', 1, '${AST}', 'affected')`));
  await t("append_only", async () => [await refused("UPDATE external_loss_events SET state = 'retracted'"), await refused("DELETE FROM external_loss_event_sources"),
    await refused("INSERT OR REPLACE INTO external_loss_events SELECT * FROM external_loss_events")]);
  await t("event_race", async () => {
    const r = await Promise.all(["a", "b"].map((x) => loss.recordEvent(event({ event_id: EV2, reviewer: `analyst:${x}` }), by)));
    return [r.filter((x) => x.ok).length, r.filter((x) => x.reason === "revision_exists").length, await count(`SELECT COUNT(*) AS n FROM external_loss_event_subjects WHERE event_id = '${EV2}'`)];
  });
  await t("reclassify", async () => [(await loss.recordEvent(event({ revision: 2, root_cause: "oracle_design" }), by)).reason,
    (await loss.recordEvent(event({ revision: 2, root_cause: "oracle_design", change_reason: "post-mortem", recorded_at: "2026-04-01T00:00:00Z" }), by)).action]);
  await t("status", async () => [(await loss.statusOf(DEP, { as_of: "2026-12-01" })).state, (await loss.statusOf(AST, { as_of: "2026-12-01" })).state]);

  const P = (at) => ({ recorded_at: at, recorded_by: "steward:t", evidence_locator: "fixture:x" });
  const key = { protocol_id: PRT, chain_id: "eip155:1", address: ADDR };
  await t("deployment", async () => { const r = await dep.recordDeployment(deployment(), P("2026-12-01T01:00:00Z")); return r.action ?? r; });
  await t("deployment_race", async () => {
    const r = await Promise.all(["a", "b"].map((x) => dep.recordDeployment(deployment({ role_label: x, as_of: "2026-12-02T00:00:00Z", source_ref: `fixture:${x}` }), P("2026-12-02T01:00:00Z"))));
    return [r.filter((x) => x.ok).length, r.filter((x) => x.reason === "raced").length, await count("SELECT COUNT(*) AS n FROM protocol_deployments WHERE valid_to IS NULL")];
  });
  await t("deployment_as_of", async () => [(await dep.deploymentAsOf(key, { as_of: "2026-12-01T12:00:00Z" })).role_label, await dep.deploymentAsOf(key, { as_of: "2026-11-01T00:00:00Z" })]);
  await t("deployment_edit", async () => [await refused("UPDATE protocol_deployments SET implementation_commit = 'ffffffff' WHERE valid_to IS NULL"), await refused("DELETE FROM protocol_deployments"),
    await refused("INSERT OR REPLACE INTO protocol_deployments SELECT * FROM protocol_deployments WHERE valid_to IS NULL")]);
  const obs = { ...key, facet: "timelock_delay", value_state: "value", value: 172800, observed_at: "2026-11-01T00:00:00Z", recorded_at: "2026-11-02T00:00:00Z", source_class: "chain_state", source_ref: SRC };
  await t("control", async () => { const r = await Promise.all([dep.recordControlObservation(obs, P()), dep.recordControlObservation(obs, P())]);
    return [r.map((x) => x.action).sort().join(), (await dep.controlStateAsOf(key, "timelock_delay", { as_of: "2026-12-01T00:00:00Z" })).value, (await dep.controlStateAsOf(key, "pause_power", { as_of: "2026-12-01T00:00:00Z" })).state]; });
  return out;
}

const want = {
  event: ["recorded", "unchanged"], event_rows: [1, 2], orphans: true, sealed: true, append_only: [true, true, true], event_race: [1, 1, 2],
  reclassify: ["revision_problem", "recorded"], status: ["events_found", "not_reviewed"],
  deployment: "opened", deployment_race: [1, 1, 1], deployment_as_of: ["pool", null], deployment_edit: [true, true, true], control: ["recorded,unchanged", 172800, "unknown"],
};

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false, name: "evidence-stores-workerd", modules: true,
  script: "export default { fetch() { return new Response('evidence-stores-workerd'); } };",
  compatibilityDate: H.readProdConfig().compatibility_date,
  d1Databases: { HEALTH_DB: "evidence-stores-workerd" },
  outboundService: () => new Response("outbound disabled", { status: 503 }),
}));
let workerd;
try {
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB");
  const m = await H.applyMigrations(db, H.migrationFiles());
  check(`every migration applies on workerd D1 (${m.applied.length})`, !m.failedAt, m);
  workerd = await scenario(db);
} finally {
  await mf.dispose();
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const k of Object.keys(want)) check(`workerd: ${k}`, same(workerd[k], want[k]), workerd[k]);
const shim = await scenario(new D1(path.join(H.ROOT, "migrations")));
check("the node:sqlite shim answers every call exactly as workerd does", same(shim, workerd), { shim, workerd });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
