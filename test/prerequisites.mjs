/* Register of later infrastructure prerequisites (#202).
 *
 * The committed register satisfies the rule:
 *   - no M0 or M1 issue is blocked by a register item;
 *   - an M2 issue is blocked only by an approved row, or is listed as
 *     pending before the M2 gate;
 *   - no M0-M2 issue is blocked by an owner-operated node.
 * Every row has an owner and a "without it" statement, and asserts no
 * figure. The activation path runs simulator > shadow > canary > primary,
 * with the owner deciding last. The issue's four fixtures each fail with
 * their own problem code.
 */
import fs from "node:fs";
import { validate, render, loadRegister, MD_PATH } from "../scripts/prerequisites.mjs";
import { releaseRecord, preflight, loadWrangler, bindingTypes } from "../scripts/footprint.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const reg = loadRegister();
const clone = () => JSON.parse(JSON.stringify(reg));

check("the committed register satisfies the dependency rule", validate(reg).length === 0, validate(reg));
check("prerequisites.md is rendered from the JSON (run node scripts/prerequisites.mjs)", fs.readFileSync(MD_PATH, "utf8") === render(reg));
check("each item appears once", new Set(reg.rows.map((r) => r.id)).size === reg.rows.length);
check("every row states what works without it", reg.rows.every((r) => String(r.without_it).length > 20));
const CANDIDATES = ["paid-platform-features", "isolated-environment", "market-data-licence", "owner-operated-nodes", "connector-network-path",
  "production-credentials", "indexer-capacity", "non-evm-node", "staff-step-up-authenticator", "licensed-historical-data",
  "peer-comparison-access", "device-testing-service", "operations-cover", "hosted-rpc-contract"];
check("every candidate item named in #202 and #115 has a row", CANDIDATES.every((c) => reg.rows.some((r) => r.id === c)), CANDIDATES.filter((c) => !reg.rows.some((r) => r.id === c)));
// #115 "Later infrastructure prerequisites", items 1–8, each recorded exactly once: items 1–7
// as register rows, item 8 (shadow period on real traffic) as the activation path's shadow
// gate through #214 — a gate, not a separate row, so it is not counted twice.
{
  const EPIC_115 = { 1: "owner-operated-nodes", 2: "connector-network-path", 3: "hosted-rpc-contract", 4: "production-credentials",
    5: "indexer-capacity", 6: "non-evm-node", 7: "operations-cover", 8: { gate: "shadow" } };
  const placed = Object.entries(EPIC_115).map(([n, where]) => {
    const rows = typeof where === "string" ? reg.rows.filter((r) => r.id === where).length : 0;
    const gates = typeof where === "object" ? reg.activation_path.filter((g) => g.gate === where.gate && g.issues.includes("#214")).length : 0;
    const shadowRows = reg.rows.filter((r) => /shadow/i.test(r.id)).length;
    return { n, ok: rows + gates === 1 && shadowRows === 0 };
  });
  check("#115 items 1–8 each appear exactly once: items 1–7 as rows, item 8 as the #214 shadow gate (no duplicate shadow row)",
    placed.every((p) => p.ok), placed.filter((p) => !p.ok));
}
check("owner-operated items are flagged", ["owner-operated-nodes", "connector-network-path", "non-evm-node"].every((id) => reg.rows.find((r) => r.id === id).owner_operated_node === true));
check("the activation path names evidence and an approver at every gate, and the owner decides last",
  reg.activation_path.map((g) => g.gate).join(">") === "simulator>shadow>canary>primary" && /designated owner/.test(reg.activation_path.at(-1).approver));
check("a review is planned at the M1, M2 and M3 gates", ["M1", "M2", "M3"].every((m) => reg.reviews.some((v) => v.gate === m)));

// Each row names its evidence and the gate it is approved at, and whether an outside party is involved.
check("every row names the evidence needed before approval and the gate it is approved at",
  reg.rows.every((r) => String(r.evidence).length > 20 && ["shadow", "canary", "primary", "M2 gate", "M3 gate"].includes(r.activation_gate)),
  reg.rows.filter((r) => !(String(r.evidence).length > 20)).map((r) => r.id));
check("owner-operated items are approved on the real-node activation path (shadow, canary or primary)",
  reg.rows.filter((r) => r.owner_operated_node).every((r) => ["shadow", "canary", "primary"].includes(r.activation_gate)));
check("every row is needed for live activation only, never for fixture work", reg.rows.every((r) => r.needed_for === "live activation"));
check("every row says whether it depends on an outside party (a role, never a vendor name)",
  reg.rows.every((r) => "external_party" in r) && reg.rows.some((r) => r.external_party === null) && reg.rows.some((r) => r.external_party));
check("fixture-work prerequisites are repository deliverables, not register rows",
  reg.fixture_prerequisites.length > 0 && reg.fixture_prerequisites.every((f) => !reg.rows.some((r) => r.id === f.issue)));
{
  const missing = reg.fixture_prerequisites.filter((f) => f.on_main && !fs.existsSync(new URL("../" + f.evidence, import.meta.url)));
  const stale = reg.fixture_prerequisites.filter((f) => !f.on_main && fs.existsSync(new URL("../" + f.evidence, import.meta.url)));
  check("each fixture deliverable marked on main has its evidence suite here; one marked elsewhere does not (update on_main when it lands)",
    missing.length === 0 && stale.length === 0, { missing, stale });
}
{
  const r = clone(); r.rows[0].needed_for = "fixture work";
  check("fixture: a row needed for fixture work fails", validate(r).includes("paid-platform-features:needed_for_fixture_work"), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "owner-operated-nodes").activation_gate = "M3 gate";
  check("fixture: an owner-operated node approved outside the activation path fails", validate(r).includes("owner-operated-nodes:owner_node_outside_activation_path"), validate(r));
}
{
  const r = clone(); delete r.rows[0].evidence;
  check("fixture: a row without evidence fails", validate(r).includes("paid-platform-features:missing_evidence"), validate(r));
}

// The issue's fixtures.
{
  const r = clone(); delete r.rows[0].owner;
  check("fixture: a row without an owner fails", validate(r).includes("paid-platform-features:missing_owner"), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "market-data-licence").consumers.push({ issue: "#182", milestone: "M1", relation: "blocked_by" });
  check("fixture: an M1 issue blocked by a register item fails", validate(r).includes("market-data-licence:blocks_M1:#182"), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "device-testing-service").consumers[0].relation = "blocked_by";
  check("fixture: an M2 issue blocked by an undecided row fails", validate(r).includes("device-testing-service:undecided_blocks_M2:#140"), validate(r));
}
{
  const r = clone(); r.rows[2].status = "approved";
  check("fixture: a row marked approved without a recorded decision fails", validate(r).includes("market-data-licence:approved_without_decision"), validate(r));
  r.rows[2].decision = { date: "2026-12-09", scope: "synthetic test scope", by: "designated owner" };
  check("…and passes once the decision is recorded", !validate(r).some((p) => p.startsWith("market-data-licence:")), validate(r));
}
{
  const r = clone(); r.rows.find((x) => x.id === "owner-operated-nodes").consumers.push({ issue: "#170", milestone: "M2", relation: "blocked_by" });
  r.rows.find((x) => x.id === "owner-operated-nodes").status = "approved";
  r.rows.find((x) => x.id === "owner-operated-nodes").decision = { date: "2026-12-09", scope: "x", by: "designated owner" };
  check("an owner-operated node blocking M2 fails even when approved", validate(r).includes("owner-operated-nodes:owner_node_blocks_M2:#170"), validate(r));
}
{
  const r = clone(); r.rows[0].without_it += " at a cost of $500 per month";
  check("a row that asserts a price fails", validate(r).includes("paid-platform-features:asserts_a_figure"), validate(r));
}
{
  const r = clone(); r.pending_before_gate.push({ issue: "#999", milestone: "M2", row: "isolated-environment", note: "x" });
  check("a pending entry that no longer matches a blocker is reported stale", validate(r).includes("pending:#999:isolated-environment:stale"));
}

/* ---------- release footprint (#202 acceptance: bindings used vs the register) ---------- */
{
  const w = loadWrangler();
  const rec = releaseRecord(w, reg);
  check("release record: today's wrangler.jsonc uses only phase-one binding types, none gated by an undecided row",
    rec.ok && rec.beyond_phase_one.length === 0 && rec.bindings_used.includes("d1_databases") && rec.crons.length >= 3, rec);
  const withR2 = { ...w, r2_buckets: [{ binding: "EVIDENCE_BUCKET", bucket_name: "evidence" }] };
  const r2 = releaseRecord(withR2, reg);
  check("release record: adding an R2 bucket while paid-platform-features is undecided fails",
    !r2.ok && r2.findings.some((f) => f.type === "r2_buckets" && f.problem === "register_row_undecided"), r2.findings);
  const approved = clone();
  const row = approved.rows.find((r) => r.id === "paid-platform-features");
  row.status = "approved"; row.decision = { date: "2027-01-01", scope: "fixture", by: "designated owner" };
  check("release record: the same R2 bucket passes once that row is approved with a decision", releaseRecord(withR2, approved).ok);
  check("release record: a second wrangler environment is gated by isolated-environment",
    releaseRecord({ ...w, env: { staging: {} } }, reg).findings.some((f) => f.row === "isolated-environment"));
  check("release record: an unclassified binding type fails rather than passing silently",
    releaseRecord({ ...w, mtls_certificates: [{ binding: "X" }] }, reg).findings.some((f) => f.problem === "unclassified_binding_type"));
  check("binding types: empty arrays are not counted as used", !bindingTypes({ name: "x", queues: [], r2_buckets: [] }).length);
}

/* ---------- non-production preflight (isolated-environment row, #80/#203) ---------- */
{
  const w = loadWrangler();
  check("preflight: no isolated env is configured today (not ready: env_missing)", preflight(w, "loadtest").reasons.join() === "env_missing");
  const good = {
    vars: { ENVIRONMENT: "loadtest" },
    kv_namespaces: w.kv_namespaces.map((k, i) => ({ binding: k.binding, id: "isolated-kv-" + i })),
    d1_databases: w.d1_databases.map((d) => ({ binding: d.binding, database_name: "isolated-db", database_id: "isolated-d1" })),
    routes: [{ pattern: "loadtest.example-isolated.dev/*" }],
  };
  const pf = (e) => preflight({ ...w, env: { loadtest: e } }, "loadtest");
  check("preflight: an env with its own ids, a non-production name and no production route is ready", pf(good).ready, pf(good));
  check("preflight: reusing the production D1 id is refused",
    pf({ ...good, d1_databases: [{ ...good.d1_databases[0], database_id: w.d1_databases[0].database_id }] }).reasons.some((r) => r.startsWith("shares_production_binding:d1")));
  check("preflight: reusing a production KV namespace id is refused",
    pf({ ...good, kv_namespaces: [{ ...good.kv_namespaces[0], id: w.kv_namespaces[0].id }, ...good.kv_namespaces.slice(1)] }).reasons.some((r) => r.startsWith("shares_production_binding:kv")));
  check("preflight: an env that omits a binding (so it would not be isolated) is refused",
    pf({ ...good, kv_namespaces: good.kv_namespaces.slice(1) }).reasons.some((r) => r.startsWith("binding_not_declared:kv")));
  check("preflight: ENVIRONMENT=production or missing is refused",
    !pf({ ...good, vars: { ENVIRONMENT: "production" } }).ready && pf({ ...good, vars: {} }).reasons.includes("environment_var_missing"));
  check("preflight: a route on the production zone is refused",
    pf({ ...good, routes: [{ pattern: "staging.defiscoring.com/*" }] }).reasons.some((r) => r.startsWith("production_route:")));
  {
    // #196: preview and test must not write to the production evidence bucket.
    // Production declares no R2 bucket today, so the case is built on a
    // synthetic production config that does.
    const wr2 = { ...w, r2_buckets: [{ binding: "EVIDENCE", bucket_name: "defi-evidence" }] };
    const pr2 = (e) => preflight({ ...wr2, env: { loadtest: e } }, "loadtest");
    check("preflight: reusing the production R2 bucket name is refused (#196)",
      pr2({ ...good, r2_buckets: [{ binding: "EVIDENCE", bucket_name: "defi-evidence" }] }).reasons.includes("shares_production_binding:r2:EVIDENCE"),
      pr2({ ...good, r2_buckets: [{ binding: "EVIDENCE", bucket_name: "defi-evidence" }] }));
    check("preflight: the same production bucket under another binding name is refused too",
      pr2({ ...good, r2_buckets: [{ binding: "TEST_EVIDENCE", bucket_name: "defi-evidence" }] }).reasons.some((r) => r.startsWith("shares_production_binding:r2")));
    check("preflight: an isolated R2 bucket is accepted",
      !pr2({ ...good, r2_buckets: [{ binding: "EVIDENCE", bucket_name: "defi-evidence-loadtest" }] }).reasons.some((r) => r.startsWith("shares_production_binding:r2")));
  }
  check("preflight: ingestion enabled without INGEST_ALLOW_NON_PRODUCTION is refused",
    pf({ ...good, vars: { ENVIRONMENT: "loadtest", INGEST_ENABLED: "1" } }).reasons.includes("ingest_enabled_without_non_production_allowance") &&
    pf({ ...good, vars: { ENVIRONMENT: "loadtest", INGEST_ENABLED: "1", INGEST_ALLOW_NON_PRODUCTION: "1" } }).ready);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} prerequisites checks passed`);
process.exit(failed.length ? 1 : 0);
