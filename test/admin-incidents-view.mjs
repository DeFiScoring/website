// Read-only incident and rollback history (#244 section 3).
// Real migrations on the node:sqlite D1 shim; synthetic rows only; offline.
//   node test/admin-incidents-view.mjs
//
// The synthetic incident: a canary node on one chain is quarantined by the
// health guard and its allocation is rolled back by an operator, each human
// step with its audit row. Beside it: a quarantine on another chain whose
// audit row is missing (record incomplete, open), a model promoted and then
// rolled back with the real change-control library, and a restated snapshot.
// The history is rebuilt from a copy of the stored rows, inserted in shuffled
// order into a fresh database, and must come out identical.
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { D1, KV } from "./d1.mjs";
import { findOrCreateUser, createSession, signSessionToken, buildSessionCookie } from "../worker/lib/auth.js";
import { MATRIX, ROLES } from "../worker/lib/permissions.js";
import { registerFamily, registerVersion, transition } from "../worker/lib/model-registry.js";
import { recordArtifact, gateFor, ARTIFACTS } from "../worker/lib/class-gate.js";
import { reviewChange, startCanary, promote, rollback } from "../worker/lib/model-change.js";
import { buildSnapshot, persistSnapshot, restateSnapshot } from "../worker/lib/rank-snapshot.js";
import { PARAMS, GATE_ARTIFACTS, SUBJECTS } from "./fixtures/snapshot-cohort-25.mjs";
import { handleAdminIncidentsRead, incidentsReadModel, READ_ACTION } from "../worker/handlers/admin/incidents-read.js";
import { renderIncidents } from "../assets/js/admin-incidents-view.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error("network disabled"); };

const CONTROL = /<\s*(button|form|input|select|textarea)\b|\bon[a-z]+\s*=|javascript:/i;
const ORIGIN = "https://defiscoring.com";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MIN = 60000, HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-10T08:00:00Z");
const db = new D1(path.join(root, "migrations"));
const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", AUTHZ_MODE: "roles" };

// ---- empty --------------------------------------------------------------------------
{
  const m = await incidentsReadModel(db);
  check("no stored rows: empty, no incident", m.status === "empty" && m.incidents.length === 0 && m.timeline.length === 0);
  const h = renderIncidents({ success: true, ...m });
  check("empty renders 'No incident is recorded' and names the missing release records", h.includes("No incident is recorded") && h.includes("release_records (#107)"));
}

// ---- node rows -------------------------------------------------------------------------
const ep = (id, provider, chain) => db.db.prepare("INSERT INTO provider_endpoints (id, provider_id, chain_id, enrollment_state, traffic_bps, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run(id, provider, chain, "registered", 0, T0, T0);
db.db.prepare("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES ('fx-sim', 'Fixture simulator', 'simulator', 'designated_owner', 'active', ?, ?)").run(T0, T0);
ep("ep_fx_eth", "fx-sim", "ethereum");
ep("ep_fx_base", "fx-sim", "base");
let seq = 0;
function nodeStep({ endpoint, kind, from, to, fromBps = 0, toBps = 0, actor, at, reason, evidence = null, audit = true, role = "infra_operator" }) {
  const id = `et_fx_${++seq}`;
  db.db.prepare("INSERT INTO endpoint_transitions (id, endpoint_id, from_state, to_state, from_bps, to_bps, endpoint_version, actor_id, kind, reason, evidence_ref, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, endpoint, from, to, fromBps, toBps, seq, actor, kind, reason, evidence, at);
  let aid = null;
  if (audit) {
    aid = `al_fx_${seq}`;
    db.db.prepare("INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, before_json, after_json, created_at, reason, actor_role, outcome, criticality) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(aid, actor, "0xfixture", "node.transition", "provider_endpoint", endpoint, JSON.stringify({ from_state: from }), JSON.stringify({ to_state: to, kind }), at, reason, role, "succeeded", "critical");
  }
  return { t: `endpoint_transition:${id}`, a: aid && `audit:${aid}` };
}
const s1 = nodeStep({ endpoint: "ep_fx_eth", kind: "register", from: null, to: "registered", actor: "u_fx_op", at: T0, reason: "fixture register" });
const s2 = nodeStep({ endpoint: "ep_fx_eth", kind: "approve_canary", from: "shadow", to: "canary", toBps: 500, actor: "u_fx_op2", at: T0 + 10 * MIN, reason: "shadow passed" });
const s3 = nodeStep({ endpoint: "ep_fx_eth", kind: "guard_quarantine", from: "canary", to: "quarantined", fromBps: 500, actor: "system:guard", at: T0 + 2 * HOUR, reason: "lag over limit", evidence: "health:fx-lag", audit: false });
const s4 = nodeStep({ endpoint: "ep_fx_eth", kind: "roll_back", from: "quarantined", to: "quarantined", fromBps: 500, toBps: 0, actor: "u_fx_op", at: T0 + 2 * HOUR + 30 * MIN, reason: "allocation back to managed source" });
// Another chain: an operator quarantine whose audit row is missing.
const s5 = nodeStep({ endpoint: "ep_fx_base", kind: "quarantine", from: "canary", to: "quarantined", actor: "u_fx_op", at: T0 + 3 * HOUR, reason: "diverging at finalized block", audit: false });
// An audit row that names an endpoint that is not there.
db.db.prepare("INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, after_json, created_at, reason, actor_role) VALUES (?,?,?,?,?,?,?,?,?,?)")
  .run("al_fx_ghost", "u_fx_op", "0xfixture", "node.transition", "provider_endpoint", "ep_fx_ghost", JSON.stringify({ kind: "retire" }), T0 + 4 * HOUR, "retire", "infra_operator");

// ---- model rows: promote, then roll back (real library) ------------------------------------
const FAM = "stablecoin-risk", CLS = "stablecoin";
const iso = (t) => new Date(t).toISOString();
await registerFamily(db, { family_id: FAM, quantity: "risk_severity", description: "synthetic", outside_gate: 0 }, iso(T0 - 48 * HOUR));
async function newVersion(version, params, at) {
  const v = await registerVersion(db, { family_id: FAM, version, class_label: CLS, subject_types: ["asset"], params, author_role: "risk_research", card_ref: "docs/models/cards/stablecoin.md" }, at);
  const card = { markdown: `${GATE_ARTIFACTS.model_card.markdown}\n\nVersion ${version}.\n` };
  for (const a of ARTIFACTS) await recordArtifact(db, v.version_id, a, a === "model_card" ? card : GATE_ARTIFACTS[a], { author_role: "risk_research", reviewer_role: "model_reviewer", at });
  return v.version_id;
}
const v1 = await newVersion("1.0.0", PARAMS, iso(T0 - 48 * HOUR));
for (const s of ["shadow", "canary", "active"]) await transition(db, v1, s, { actor_role: "model_publisher", reason: "first version", at: iso(T0 - 48 * HOUR), gate: gateFor(db) });
const v2 = await newVersion("1.1.0", { ...PARAMS, bands: PARAMS.bands.map((b) => (b.key === "high" ? { ...b, floor: 55 } : { ...b })) }, iso(T0 - 30 * HOUR));
await reviewChange(db, { version_id: v2, previous_version_id: v1, fixtures: { positive: 1 }, decision: "approved", reviewer_role: "model_reviewer", reason: "reviewed", at: iso(T0 - 30 * HOUR) });
await transition(db, v2, "shadow", { actor_role: "model_publisher", reason: "shadow", at: iso(T0 - 29 * HOUR) });
db.db.prepare("INSERT INTO model_shadow_runs (version_id, active_version_id, cycles_json, cycles, replay_ref, impact_json, impact_hash, completed_at) VALUES (?,?,?,?,?,?,?,?)")
  .run(v2, v1, "[]", 1, "validation:fx", "{}", "0".repeat(64), iso(T0 - 28 * HOUR));
await startCanary(db, { version_id: v2, subjects: SUBJECTS, fraction: 0.5, entry_criteria: { a: 1 }, exit_criteria: { a: 1 }, guardrails: { max_band_change_share: 1, max_abstention_rate: 1, max_evaluation_failures: 1 }, actor_role: "model_publisher", at: iso(T0 - 27 * HOUR) });
await promote(db, { version_id: v2, changelog: { what: "high floor 55", why: "fixture", expected_effect: "more high" }, actor_role: "model_publisher", at: iso(T0 + 5 * HOUR) });
await rollback(db, { family_id: FAM, class_label: CLS, actor_role: "model_publisher", reason: "canary metrics regressed after promotion", at: iso(T0 + 7 * HOUR) });

// ---- snapshot restatement ---------------------------------------------------------------
{
  const sid = (i) => "ast_" + ("0".repeat(23) + String(i).padStart(3, "0")).slice(-26);
  const mk = (price) => buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T0), max_observation_age_s: 86400, policies: { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" }, crawl: { complete: true },
    members: [1, 2, 3].map((i) => ({ subject_type: "asset", subject_id: sid(i), decision: "eligible", inputs: null, price: { amount: String(i * price), currency: "USD", observed_at: iso(T0) }, supply: { base: "1000", decimals: 0, observed_at: iso(T0) } })) });
  const p = await persistSnapshot(db, await mk(1), { now: iso(T0 + HOUR), reconcile: false });
  await restateSnapshot(db, p.snapshot_id, await mk(2), { note: "price feed corrected", now: iso(T0 + 9 * HOUR), reconcile: false });
}

// ---- reconstruct -------------------------------------------------------------------------
const m = await incidentsReadModel(db);
const byScope = (s) => m.incidents.filter((i) => i.scope === s);
{
  const [eth] = byScope("chain:ethereum");
  const want = [s1.a, s1.t, s2.a, s2.t, s3.t, s4.a, s4.t];
  check("the synthetic node incident holds its stored rows in order (audit row, then the transition it records)", eth && JSON.stringify(eth.event_ids) === JSON.stringify(want), eth?.event_ids);
  check("it opens at the guard quarantine and closes at the operator roll back", eth.trigger === "endpoint.guard_quarantine" && eth.opened_at === iso(T0 + 2 * HOUR) && eth.status === "closed" && eth.closed_at === iso(T0 + 2 * HOUR + 30 * MIN), eth);
  check("its rollback target is the endpoint allocation back to 0 bps", eth.rollback_target.kind === "endpoint_allocation" && eth.rollback_target.id === "ep_fx_eth" && eth.rollback_target.to_bps === 0);
  check("the guard's own transition needs no audit row; every human step has one: record complete", eth.record === "complete" && eth.missing.length === 0, eth.missing);
  check("no post-incident note and no release record are stored: both null", eth.note_ref === null && eth.release_record === null);
  const [base] = byScope("chain:base");
  check("a quarantine with no audit row is open and record incomplete, naming the missing row", base && base.status === "open" && base.closed_at === null && base.record === "incomplete" && base.missing.join() === `audit row for endpoint transition et_fx_5`, base);
  check("the other chain's incident shares no event with the first (scopes stay separate)", !base.event_ids.some((id) => eth.event_ids.includes(id)));
  const ghost = m.timeline.find((t) => t.id === "audit:al_fx_ghost");
  check("an audit row naming a missing endpoint stays in the history and names what is missing", ghost && ghost.missing.join() === "endpoint ep_fx_ghost", ghost);
  const [model] = byScope(`model:${FAM}/${CLS}`);
  check("the model promote → rollback is one incident, closed, with the restored version as its target",
    model && model.status === "closed" && model.rollback_target.kind === "model_version" && model.rollback_target.id === v1, model);
  const mtl = m.timeline.filter((t) => model.event_ids.includes(t.id));
  const promo = mtl.find((t) => t.type === "model.promotion"), rb = mtl.find((t) => t.type === "model.rollback");
  check("promotion and rollback each carry actor role, reason and time, promotion first", promo && rb && promo.at_iso < rb.at_iso && [promo, rb].every((t) => t.actor_role === "model_publisher" && t.reason), [promo, rb]);
  const [snap] = byScope("cohort:fungible");
  check("a restated snapshot is a closed incident whose target is the new revision and the one it replaces", snap && snap.status === "closed" && snap.rollback_target.kind === "snapshot" && snap.rollback_target.supersedes, snap);
  check("sources: release records are named as missing", m.sources.missing.join() === "release_records (#107)");
  check("the timeline is in time order", m.timeline.every((t, i) => i === 0 || m.timeline[i - 1].at_iso <= t.at_iso));
}

// ---- stored rows alone: a shuffled copy rebuilds the same history ------------------------------
{
  const TABLES = ["admin_audit_log", "provider_endpoints", "endpoint_transitions", "model_versions", "model_transitions", "model_promotions", "model_rollbacks", "model_guardrail_events", "rank_snapshots"];
  const copy = new D1(path.join(root, "migrations"));
  copy.db.exec("PRAGMA foreign_keys = OFF;");
  for (const t of copy.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) copy.db.exec(`DROP TRIGGER "${t.name}"`);
  copy.db.exec("DELETE FROM provider_endpoints;");
  for (const t of TABLES) {
    const rows = db.db.prepare(`SELECT * FROM "${t}"`).all();
    rows.sort(() => (crypto.randomInt(2) ? 1 : -1)); // insertion order must not matter
    for (const r of rows) {
      const k = Object.keys(r);
      copy.db.prepare(`INSERT OR REPLACE INTO "${t}" (${k.map((x) => `"${x}"`).join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...k.map((x) => r[x]));
    }
  }
  const again = await incidentsReadModel(copy);
  check("a fresh database holding only the stored rows, inserted in shuffled order, rebuilds an identical history", JSON.stringify(again) === JSON.stringify(m));
}

// ---- permission and method gate ---------------------------------------------------------
let n = 0;
async function cookieFor(role) {
  const addr = "0x" + (0xfc000 + ++n).toString(16).padStart(40, "0");
  const user = await findOrCreateUser(env, addr);
  if (role) db.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, status, granted_by, granted_at, reason) VALUES (?,?,?,?,?,?,?)").run(`ra_fx_${n}`, user.id, role, "active", "fixture", NOW - 86400000, "fixture");
  const s = await createSession(env, { userId: user.id, walletAddress: addr });
  return buildSessionCookie(signSessionToken(s.id, env.SESSION_HMAC_KEY)).split(";")[0];
}
const req = (method, cookie) => new Request(ORIGIN + "/api/admin/incidents", { method, headers: { ...(cookie ? { cookie } : {}), origin: ORIGIN }, body: method === "GET" ? undefined : "{}" });
const cookies = {};
for (const role of Object.keys(ROLES)) cookies[role] = await cookieFor(role);
cookies.none = await cookieFor(null);
const auditCount = () => db.db.prepare("SELECT COUNT(*) n FROM admin_audit_log").get().n + db.db.prepare("SELECT COUNT(*) n FROM endpoint_transitions").get().n;
const before = auditCount();
{
  check("no session: 401", (await handleAdminIncidentsRead(req("GET", null), env)).status === 401);
  const r = await handleAdminIncidentsRead(req("GET", cookies.none), env);
  check("no role: 403 with no history", r.status === 403 && !/timeline|incidents/.test(await r.text()));
  const cells = [];
  for (const role of Object.keys(ROLES)) cells.push([role, (await handleAdminIncidentsRead(req("GET", cookies[role]), env)).status, MATRIX[role].includes(READ_ACTION) ? 200 : 403]);
  check("each role gets 200 exactly when the matrix gives it audit.read, else 403", cells.every(([, g, w]) => g === w), cells);
  check("the auditor has read access", cells.find((c) => c[0] === "auditor")[1] === 200);
  const w = [];
  for (const role of [...Object.keys(ROLES), "none"]) for (const mth of ["POST", "PUT", "PATCH", "DELETE"]) w.push([role, mth, (await handleAdminIncidentsRead(req(mth, cookies[role]), env)).status]);
  check("every non-GET method is 405 for every role", w.every((x) => x[2] === 405), w.filter((x) => x[2] !== 405));
}
const res = await handleAdminIncidentsRead(req("GET", cookies.auditor), env);
const body = await res.json();
check("no request wrote an audit or transition row", auditCount() === before);
check("200 read: contract 1.0.0, read_only, same history as the read model", res.status === 200 && body.contract_version === "1.0.0" && body.read_only === true && JSON.stringify(body.incidents) === JSON.stringify(m.incidents));
check("no actor wallet is returned", !JSON.stringify(body).includes("0xfixture"));

// ---- rendering --------------------------------------------------------------------------
{
  const html = renderIncidents(body);
  check("no control, form or inline handler is rendered", !CONTROL.test(html));
  check("tables have column headers", (html.match(/<table class="dt ds-admin__table /g) || []).length === 2 && (html.match(/<\/caption><thead><tr><th scope="col"/g) || []).length === 2);
  const baseRow = html.slice(html.indexOf('data-incident="' + byScope("chain:base")[0].id)); const br = baseRow.slice(0, baseRow.indexOf("</tr>"));
  check("the incomplete incident reads 'Record incomplete' with the missing row, and 'Open' with no closed time", br.includes("Record incomplete") && br.includes("Missing: audit row for endpoint transition et_fx_5") && br.includes(">Open<"), br);
  check("post-incident note and release record read 'Not recorded'", (html.match(/<td [^>]*data-col="note">Not recorded<\/td><td [^>]*data-col="release_record">Not recorded<\/td>/g) || []).length === body.incidents.length);
  const seqs = [...html.matchAll(/data-event="([^"]+)" data-seq="(\d+)"/g)].map((x) => x[1]);
  check("rendered history keeps the stored order", JSON.stringify(seqs) === JSON.stringify(body.timeline.map((t) => t.id)));
  check("the closed node incident shows its rollback target", html.includes("Endpoint ep_fx_eth to 0 bps") && html.includes(`Model version ${v1}`));
  const evil = structuredClone(body); evil.timeline[0].reason = "<img src=x onerror=1>";
  check("all text is escaped", !renderIncidents(evil).includes("<img"));
  const LEAK = "fx-" + crypto.randomBytes(6).toString("hex");
  check("401/403/5xx gates echo no server text", /<h2>Sign in required<.*or your session has ended.*href="\/account\/\?next=%2Fadmin%2F"/.test(renderIncidents({ message: LEAK }, { httpStatus: 401 })) && renderIncidents({ message: LEAK }, { httpStatus: 403 }).includes("Not found")
    && !renderIncidents({ message: LEAK }, { httpStatus: 500 }).includes(LEAK));
  const r = await handleAdminIncidentsRead(req("GET", cookies.auditor), { ...env, HEALTH_DB: new Proxy(db, { get: (t, k) => (k === "prepare" ? (sql) => (/FROM endpoint_transitions/.test(sql) ? { all: async () => { throw new Error(LEAK); } } : t.prepare(sql)) : t[k]) }) });
  const txt = await r.text();
  check("a failed read is 503 unavailable with no server text", r.status === 503 && !txt.includes(LEAK));
}
{
  const src = fs.readFileSync(path.join(root, "worker/handlers/admin/incidents-read.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("the handler holds no INSERT, UPDATE, DELETE, batch or run call", !/\b(INSERT|UPDATE|DELETE)\b|\.batch\(|\.run\(/.test(src));
}

check("no network request was attempted", fetched === 0, fetched);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
