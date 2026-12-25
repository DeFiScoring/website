// Reviewer incidents (#232): the scan and the staff routes on migration 0073.
// Snapshots come from the real publication job with recorded lineage, requests
// go through the real Worker with real sessions and roles. Data is synthetic.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import worker from "../worker/index.js";
import { handleV1 } from "../worker/handlers/v1/index.js";
import { SECTIONS } from "../worker/lib/account-export.js";
import { publishedCohort, T, COHORT } from "./lib/published-cohort.mjs";
import { PARAMS } from "./fixtures/snapshot-cohort-25.mjs";
import { signSessionToken } from "../worker/lib/auth.js";
import { MATRIX, ROLES } from "../worker/lib/permissions.js";
import { attribute } from "../worker/lib/incidents.js";
import { repointCurrent } from "../worker/lib/snapshot.js";
import { scanReviewIncidents, raise, GROUP_WINDOW_MS } from "../worker/lib/review-incident-scan.js";
import { scanReviewIncidents as job, REVIEW_INCIDENT_ROUTES, PERMISSION, handleReviewIncidents } from "../worker/handlers/review-incidents.js";
import { D1IncidentStore } from "../worker/lib/review-incidents-d1.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const warned = []; console.warn = (...a) => warned.push(a.join(" "));
const KEY = "test-session-key", ORIGIN = "https://defiscoring.com", HOUR = 3600_000, DAY = 24 * HOUR;
const [A, B, C] = ["1", "2", "3"].map((x) => "ast_" + x.repeat(26));
const after = (d) => Date.parse(T(d, 15));

async function world(ids = [A, B, C]) {
  const w = await publishedCohort(ids), { db } = w;
  let n = 0;
  w.env = { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ALLOWED_ORIGINS: ORIGIN, AUTHZ_MODE: "roles", REVIEW_INCIDENTS_ENABLED: "true" };
  w.scan = (d, opts = {}) => scanReviewIncidents(w.env, { now: after(d), evaluators: w.evaluators, ...opts });
  w.store = new D1IncidentStore(db);
  w.all = async () => Promise.all((await w.store.scanIncidents()).map((i) => w.store.getIncident(i.id)));
  w.of = async (subject) => (await w.all()).filter((i) => i.subject === subject);
  w.sql = (s, ...b) => db.db.prepare(s).all(...b);
  w.account = (name, roles = [], { admin = 0, scope = null, expires = null } = {}) => {
    const wallet = "0x" + String(++n).padStart(2, "0").repeat(20), t = Date.now();
    db.db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at, is_admin) VALUES (?, ?, 1, 1, ?)").run(name, wallet, admin);
    db.db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)").run("ses_" + name, name, wallet, t, t + DAY, t);
    for (const r of roles) db.db.prepare("INSERT INTO role_assignments (id, principal_id, role_id, scope_json, status, granted_by, granted_at, expires_at, reason) VALUES (?, ?, ?, ?, 'active', 'owner', 1, ?, 'fixture')").run(`ra_${++n}`, name, r, scope, expires);
  };
  w.request = (who, method, p, { body, version, headers = {}, raw } = {}) => new Request(ORIGIN + p, { method, headers: { origin: ORIGIN, ...(who ? { cookie: "ds_session=" + signSessionToken("ses_" + who, KEY) } : {}),
    ...(method === "POST" ? { "content-type": "application/json" } : {}), ...(version != null ? { "if-match": String(version) } : {}), ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  w.call = async (...a) => { const res = await worker.fetch(w.request(...a), w.env, { waitUntil() {} }), text = await res.text(); let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ } return { status: res.status, body: j, text, headers: res.headers }; };
  w.act = (who, id, version, body, extra) => w.call(who, "POST", `/api/v1/review/incidents/${id}/actions`, { body, version, ...extra });
  w.log = (id) => w.store.history("incident:" + id);
  return w;
}
const sums = (a) => a.model_delta + a.coverage_delta + a.input_delta === a.total_delta;

/* ---------- the scan: causes, attribution, grouping ---------- */
{
  const w = await world();
  await w.publish(1);
  let r = await w.scan(1);
  check("a cohort's first snapshot has nothing to compare with", r.ok && r.attempted === 0 && !(await w.all()).length, r);

  await w.publish(2, { [A]: { share: "0.75" }, [B]: { price: null } });
  r = await w.scan(2);
  const [a] = await w.of(A), [b] = await w.of(B);
  check("a band change and a lost rating open one incident each; an unchanged subject opens none", r.created === 2 && a && b && !(await w.of(C)).length, r);
  check("input-only change: the whole difference is input, none is model or coverage", a.kind === "rating" && a.rating_change_asserted && a.attribution.status === "complete" && a.attribution.total_delta === 65 && a.attribution.input_delta === 65 && a.attribution.model_delta === 0 && a.attribution.coverage_delta === 0, a.attribution);
  check("lost coverage asserts no rating change, carries no attribution, and says why", b.kind === "coverage" && !b.rating_change_asserted && b.attribution === null && b.events[0].reasons.includes("required_dimension_insufficient"), b);
  check("the evidence difference names the changed source", a.evidence_diff.changed.join() === "top10_share/indexer_a/top10_share", a.evidence_diff);
  check("severity: two or more bands worse is critical, lost coverage a warning", a.severity === "critical" && b.severity === "warning", [a.severity, b.severity]);
  check("raising is recorded with its cause", (await w.log(a.id)).map((e) => [e.entry.action, e.entry.actor, e.entry.event_id].join()).join() === ["create", "producer:scheduled:review-incidents", a.event_ids[0]].join(), await w.log(a.id));
  r = await w.scan(2);
  check("a second run adds nothing", r.attempted === 0 && (await w.all()).length === 2, r);
  w.db.db.exec("DELETE FROM review_incident_cursors");
  r = await w.scan(2);
  check("nor does a run that lost its place", r.known === 2 && r.created === 0 && (await w.all()).length === 2, r);

  await w.publish(3, { [A]: { share: "0.75" } });
  r = await w.scan(3);
  let [b3] = await w.of(B);
  check("restored at the same band a day later: joins the open incident, still no rating asserted", r.joined === 1 && b3.events.length === 2 && b3.kind === "coverage" && !b3.rating_change_asserted && b3.attribution === null && b3.version === 2, [r, b3]);

  await w.publish(4, { [A]: { share: "0.75" }, [C]: { price: null } }); await w.scan(4);
  await w.publish(5, { [A]: { share: "0.75" }, [C]: { share: "0.45" } });
  r = await w.scan(5);
  const [c] = await w.of(C);
  check("back in another band: the move during the gap is asserted and attributed, not hidden", r.joined === 1 && c.kind === "rating" && c.rating_change_asserted && c.attribution.total_delta === 35 && sums(c.attribution), [r, c]);

  const store = w.store, [one] = groupedPair(Date.parse(T(6, 12)));
  await raise(store, w.evaluators, one[0], after(6)); await raise(store, w.evaluators, one[1], after(6));
  const pair = (await w.of("ast_" + "9".repeat(26)));
  check("two events on one subject inside the window are one incident", pair.length === 1 && pair[0].events.length === 2, pair);
  await raise(store, w.evaluators, one[2], after(6));
  check("one after the window is another", (await w.of("ast_" + "9".repeat(26))).length === 2);
}
{
  const w = await world([A, B]);
  const first = await w.publish(1); await w.scan(1);
  const bad = await w.publish(2, { [A]: { share: "0.75" }, [B]: { share: "0.75" } }); await w.scan(2);
  const [moved] = await w.of(A);
  check("the next scheduled figure is not marked as a correction", moved.events.length === 1 && !("published_as" in moved.events[0]), moved.events);
  const fixed = await w.publish(2, { [A]: { share: "0.10" } }, { revision_of: bad, revision_reason: "indexer_a restated its count", published_at: T(2, 16) });
  let r = await scanReviewIncidents(w.env, { now: Date.parse(T(2, 17)), evaluators: w.evaluators });
  const e = (await w.of(A)).flatMap((i) => i.events).at(-1), b = await w.of(B);
  check("a restated figure is raised as a correction, with what it revises and the published reason", r.attempted === 1 && e.type === "rating_changed" && e.published_as === "restated" && e.revises === bad && e.revision_reason === "indexer_a restated its count" && e.after_snapshot_id === fixed, [r, e]);
  check("a subject that the revision did not change gets nothing", b.length === 1 && b[0].events.length === 1, b);
  await repointCurrent(w.db, COHORT, first, { reason: "rollback", actor_role: "model_owner", at: T(3, 12) });
  r = await w.scan(3);
  const back = (await w.of(B)).flatMap((i) => i.events).at(-1);
  check("an earlier snapshot made current again is marked as rolled back, not as a movement", back.published_as === "rolled_back" && back.after_snapshot_id === first && !("revises" in back), [r, back]);
  await repointCurrent(w.db, COHORT, fixed, { reason: "forward again", actor_role: "model_owner", at: T(4, 12) });
  await w.scan(4);
  const again = (await w.of(B)).flatMap((i) => i.events).at(-1);
  check("and so is a restated one that is put back", again.published_as === "rolled_back" && again.after_snapshot_id === fixed, again);
}
function groupedPair(at) {
  const e = (n, t) => ({ id: "override:ovr_" + n + ":expired", type: "override_expired", subject: "ast_" + "9".repeat(26), subject_type: "asset", at: t, severity: "info", override_id: "ovr_" + n });
  return [[e(1, at), e(2, at + GROUP_WINDOW_MS), e(3, at + 2 * GROUP_WINDOW_MS + 1)]];
}
{
  const w = await world([A, B]);
  await w.publish(1, { [A]: { share: "0.30" }, [B]: { share: "0.30" } }); await w.scan(1);
  const v2 = await w.promote({ ...PARAMS, bands: [{ key: "severe", floor: 80 }, { key: "high", floor: 60 }, { key: "elevated", floor: 25 }, { key: "moderate", floor: 20 }, { key: "low", floor: 0 }] }, 2, 1);
  await w.publish(3, { [A]: { share: "0.30" }, [B]: { share: "0.70" } });
  const r = await w.scan(3), [a] = await w.of(A), [b] = await w.of(B);
  check("a new model that only redraws the bands: an incident, with a difference of zero on the scale", r.ok && a.attribution.after.model_version === v2 && a.attribution.total_delta === 0 && a.snapshots.before.band !== a.snapshots.after.band, a?.attribution);
  check("model and input changed together: the parts add up", b.attribution.status === "complete" && b.attribution.total_delta === 40 && sums(b.attribution), b.attribution);
}
{
  const w = await world([A, B]);
  await w.publish(1, { [A]: { price: "0.9900", share: "0.25" }, [B]: { price: "0.9900", share: "0.10" } }); await w.scan(1);
  const v2 = await w.promote({ ...PARAMS, onboarding: { ...PARAMS.onboarding, min_required_assessed: 1 }, dimensions: { required: ["concentration"], optional: [] } }, 2, 1);
  await w.publish(3, { [A]: { price: "0.9900", share: "0.25" }, [B]: { price: "0.9900", share: "0.10" } });
  const r = await w.scan(3), [b] = await w.of(B);
  check("model-only change: the whole difference is the model, none is input", b?.attribution?.model_delta === b?.attribution?.total_delta && b?.attribution?.total_delta === -10 && b.attribution.input_delta === 0 && b.attribution.after.model_version === v2, [r, b]);
  const noEvaluator = await scanReviewIncidents({ ...w.env }, { now: after(3), evaluators: {} });
  w.db.db.exec("DROP TRIGGER review_incidents_no_delete; DROP TRIGGER review_incident_events_no_delete; DELETE FROM review_incident_events; DELETE FROM review_incidents; DELETE FROM review_incident_cursors");
  await w.scan(3, { evaluators: {} });
  const [x] = await w.of(B);
  check("no evaluator for the model: attribution unavailable, with a reason and no numbers", noEvaluator.ok && x.attribution.status === "unavailable" && /no evaluator/.test(x.attribution.reason) && [x.attribution.total_delta, x.attribution.model_delta, x.attribution.input_delta, x.attribution.coverage_delta].every((v) => v === null), x.attribution);
}
{
  const w = await world([A]);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.75" } });
  w.db.db.exec(`DROP TRIGGER IF EXISTS evaluation_inputs_no_delete`);
  for (const t of w.sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'evaluation_inputs'")) w.db.db.exec(`DROP TRIGGER "${t.name}"`);
  w.db.db.exec("DELETE FROM evaluation_inputs WHERE evaluation_id = (SELECT evaluation_id FROM risk_snapshot_items ORDER BY as_of LIMIT 1)");
  await w.scan(2);
  const [a] = await w.of(A);
  check("a snapshot from before lineage: cannot attribute, why, and no numbers", a.attribution.status === "unavailable" && /lineage/.test(a.attribution.reason) && a.attribution.total_delta === null && a.evidence_diff === null, a.attribution);
}
{
  const nope = () => { throw new Error("no rating"); };
  let calls = 0;
  const s = (id, v) => ({ snapshot_id: id, model_version: v, rating: 10, dimensions: {}, lineage: { inputs: { x: { status: "observed", value: 1 } } } });
  const r = attribute(s("a", "1"), s("b", "2"), () => (++calls > 2 ? nope() : { rating: 10, dimensions: {} }));
  check("a model that rates neither side's other inputs is unavailable, not an exception", r.status === "unavailable" && r.model_delta === null, r);
}
{
  const w = await world([A]);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.45" } }); await w.publish(3, { [A]: { share: "0.75" } });
  let r = await w.scan(3);
  check("switched on late: only the latest change is raised, not the history", r.created === 1 && (await w.all()).length === 1, r);
  await w.publish(4); await w.publish(5, { [A]: { share: "0.45" } });
  r = await w.scan(5);
  check("later runs miss no change in between", r.attempted === 2, r);
  await w.publish(6);
  for (const t of w.sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'risk_snapshot_items'")) w.db.db.exec(`DROP TRIGGER "${t.name}"`);
  w.db.db.exec("UPDATE risk_snapshot_items SET item_json = json_set(item_json, '$.overall.severity', 1) WHERE as_of = '" + T(6, 12) + "'");
  const before = (await w.all()).length;
  r = await w.scan(6);
  check("a snapshot that fails its hashes raises nothing and fails the run", !r.ok && r.failed === 1 && (await w.all()).length === before && /integrity/.test(r.errors[0].error), r);
}
{
  const w = await world([A]), iso = (t) => new Date(t).toISOString(), now = after(20);
  const ovr = (id, expires, revoked) => {
    w.db.db.prepare(`INSERT INTO risk_overrides (override_id, subject_type, subject_id, kind, reason_code, reason_text, evidence_refs_json, actor_role, approval_ref, starts_at, expires_at, review_by, created_at)
      VALUES (?, 'asset', ?, 'withhold', 'source_dispute', 'fixture', '["obs_1"]', 'risk_steward', 'apr_1', ?, ?, ?, ?)`).run(id, A, iso(now - 60 * DAY), iso(expires), iso(expires), iso(now - 60 * DAY));
    w.db.db.prepare("INSERT INTO risk_override_audit (override_id, record_hash, actor_role, at) VALUES (?, ?, 'risk_steward', ?)").run(id, "a".repeat(64), iso(now - 60 * DAY));
    if (revoked) w.db.db.prepare("INSERT INTO risk_override_events (override_id, event, actor_role, reason, at) VALUES (?, 'revoked', 'risk_steward', 'fixture', ?)").run(id, iso(revoked));
  };
  ovr("ovr_ran_out", now - HOUR); ovr("ovr_revoked", now - 2 * HOUR, now - DAY); ovr("ovr_active", now + DAY); ovr("ovr_long_ago", now - 30 * DAY);
  const r = await w.scan(20, { now }), [i] = await w.all();
  check("only the override that just ran out opens an incident, and it asserts no rating change", r.created === 1 && i.events[0].override_id === "ovr_ran_out" && i.kind === "override" && !i.rating_change_asserted, [r, i]);
}
{
  const w = await world([A]);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.75" } });
  check("the job refuses nothing and writes nothing without its tables", await (async () => { const x = await world([A]); x.db.db.exec("DROP TABLE review_incident_events; DROP TABLE review_incidents; DROP TABLE review_incident_cursors"); const r = await x.scan(1); return r.ok && r.skipped && r.reason === "review_incident_tables_missing"; })());
  const pending = [];
  const tick = async (env) => { await worker.scheduled({ cron: "17 3 * * *", scheduledTime: Date.now() }, env, { waitUntil: (p) => pending.push(p) }); await Promise.allSettled(pending); };
  const f = globalThis.fetch; globalThis.fetch = async () => new Response("{}", { status: 503 });
  const log = console.log; console.log = () => {};
  await tick({ ...w.env, REVIEW_INCIDENTS_ENABLED: "1" }); const off = (await w.all()).length;
  await tick(w.env); const on = (await w.all()).length;
  console.log = log; globalThis.fetch = f;
  check("the daily tick raises incidents only when the variable is exactly \"true\"", off === 0 && on === 1, [off, on]);
  check("the production job uses the published models' own evaluators", (await job({ ...w.env }, { now: after(2) })).ok);
}

/* ---------- storage rules ---------- */
{
  const w = await world([A]);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.75" } }); await w.scan(2);
  const [i] = await w.all(), refused = (s) => { try { w.db.db.exec(s); return false; } catch { return true; } };
  check("history and events refuse update, delete and replacement", ["UPDATE review_queue_history SET entry_json = '{}'", "DELETE FROM review_queue_history", "UPDATE review_incident_events SET at = 1", "DELETE FROM review_incident_events",
    "INSERT OR REPLACE INTO review_incident_events SELECT * FROM review_incident_events"].every(refused));
  check("an incident cannot be deleted, replaced, moved to another subject or changed without a new version", ["DELETE FROM review_incidents", "INSERT OR REPLACE INTO review_incidents SELECT * FROM review_incidents",
    `UPDATE review_incidents SET subject_id = '${B}', version = version + 1`, "UPDATE review_incidents SET status = 'dispositioned'"].every(refused));
  check("a coverage incident cannot be stored as a rating change", refused("UPDATE review_incidents SET kind = 'coverage', version = version + 1"));
  const real = w.db.batch.bind(w.db);
  w.db.batch = async (s) => { throw new Error("disk full"); };
  let threw = false; try { await raise(w.store, w.evaluators, { ...i.events[0], id: "pub:9:x", subject: B }, 1); } catch { threw = true; }
  w.db.batch = real;
  check("a write that fails leaves no incident, event or entry", threw && (await w.all()).length === 1 && w.sql("SELECT COUNT(*) AS n FROM review_queue_history")[0].n === 1);
}

/* ---------- routes ---------- */
const ready = async () => {
  const w = await world([A, B]);
  await w.publish(1); await w.publish(2, { [A]: { share: "0.75" }, [B]: { price: null } }); await w.scan(2);
  [w.a] = await w.of(A); [w.b] = await w.of(B);
  for (const x of ["ana", "ben"]) w.account(x, ["analyst"]);
  return w;
};
const paths = (id) => REVIEW_INCIDENT_ROUTES.map((r) => [r.method, r.path.replace("{id}", id) + (r.path.endsWith("history") ? `?ref=incident:${id}` : "")]);
const bodies = { targets: [{ id: "x", if_match: 1 }], type: "acknowledge" };
const everywhere = async (w, who, id = w.a.id) => { const out = []; for (const [m, p] of paths(id)) out.push(await w.call(who, m, p, m === "POST" ? { body: { ...bodies, targets: [{ id, if_match: 1 }] }, version: 1 } : {})); return out; };
const untouched = async (w) => (await w.all()).every((i) => i.version === 1 && i.status === "open");
{
  const w = await ready();
  for (const v of [undefined, "false", "1", "TRUE"]) {
    w.env.REVIEW_INCIDENTS_ENABLED = v;
    const r = await everywhere(w, "ana");
    check(`REVIEW_INCIDENTS_ENABLED=${v}: every route is the dispatcher's typed 404`, r.every((x) => x.status === 404 && x.body?.data?.error?.code === "not_found"), r.map((x) => [x.status, x.text.slice(0, 80)]));
  }
  w.env.REVIEW_INCIDENTS_ENABLED = "true";
  w.account("flag", [], { admin: 1 }); w.account("both", ["analyst"], { admin: 1 });
  for (const mode of [undefined, "legacy", "dual", "nonsense"]) {
    w.env.AUTHZ_MODE = mode;
    const r = [...await everywhere(w, "flag"), ...await everywhere(w, "both")];
    check(`AUTHZ_MODE ${mode}: neither the admin flag nor the role opens a route`, r.every((x) => x.status === 403 && !/inc_|ast_/.test(x.text)), r.map((x) => x.status));
  }
  w.env.AUTHZ_MODE = "roles";
  const wrong = [];
  for (const role of Object.keys(ROLES)) {
    w.account("r_" + role, [role]);
    const r = await everywhere(w, "r_" + role, w.b.id), ok = MATRIX[role].includes(PERMISSION);
    if (ok ? r.some((x) => x.status === 403) : !r.every((x) => x.status === 403 && x.body.error === "forbidden" && !/inc_|ast_/.test(x.text))) wrong.push([role, r.map((x) => x.status)]);
  }
  check("role × route: exactly the roles that hold disposition.record get in", !wrong.length, wrong);
  check("someone refused leaves no mark on the incident and no account id in the log", (await w.of(A))[0].version === 1 && w.sql("SELECT entry_json AS e FROM review_queue_history WHERE ref LIKE 'refused:%'").length === 1 && !w.sql("SELECT entry_json AS e FROM review_queue_history").some((x) => /r_auditor|flag/.test(x.e)));
}
{
  const w = await ready();
  const denied = async (name, setup, status, who = "ana") => { w.sql ? w.db.db.exec(setup) : 0; const r = await everywhere(w, who); check(`${name}: ${status} from every route, no incident data, nothing changed`, r.every((x) => x.status === status && !/inc_|ast_|snapshot/.test(x.text)) && await untouched(w), r.map((x) => [x.status, x.text.slice(0, 60)])); };
  await denied("signed out", "", 401, null);
  await denied("no role", "INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('plain', '0x" + "ef".repeat(20) + "', 1, 1); INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('ses_plain', 'plain', '0x" + "ef".repeat(20) + "', 1, " + (Date.now() + DAY) + ", 1)", 403, "plain");
  await denied("role expired", "UPDATE role_assignments SET expires_at = 1 WHERE principal_id = 'ana'", 403);
  await denied("role revoked", "UPDATE role_assignments SET status = 'revoked' WHERE principal_id = 'ana'", 403);
  await denied("suspended", "UPDATE role_assignments SET status = 'active', expires_at = NULL; UPDATE users SET suspended_at = 1 WHERE id = 'ana'", 401);
  await denied("signed out everywhere", "UPDATE users SET suspended_at = NULL; DELETE FROM sessions WHERE user_id = 'ana'", 401);
  w.db.db.exec("UPDATE sessions SET expires_at = 1 WHERE user_id = 'ben'");
  const r = await w.act("ben", w.a.id, 1, { type: "acknowledge" });
  check("session expired: 401, nothing changed", r.status === 401 && await untouched(w), r);
}
{
  const w = await ready();
  w.account("narrow", ["analyst"], { scope: JSON.stringify({ subject_id: [A] }) });
  const list = (await w.call("narrow", "GET", "/api/v1/review/incidents")).body;
  check("a grant limited to one subject lists and counts only that subject", list.matched === 1 && list.incidents[0].id === w.a.id, list);
  const missing = "inc_" + "0".repeat(24), P = "/api/v1/review/";
  for (const [n, f] of [["incident", (id) => w.call("narrow", "GET", P + "incidents/" + id)], ["history", (id) => w.call("narrow", "GET", P + "history?ref=incident:" + id)], ["replay", (id) => w.call("narrow", "POST", P + "incidents/" + id + "/attribution/replay")]]) {
    const x = await f(w.b.id), y = await f(missing);
    check(`${n}: another subject's incident reads the same as a missing one`, x.status === 404 && y.status === 404 && x.text === y.text, [x, y]);
  }
  const r = await w.act("narrow", w.b.id, 1, { type: "acknowledge" });
  check("acting outside the grant is refused and recorded", r.status === 403 && r.body.error === "out_of_scope" && (await w.log(w.b.id)).at(-1).entry.refused === "out_of_scope" && await untouched(w), r);
  const bulk = await w.call("narrow", "POST", P + "incidents/acknowledge", { body: { targets: [{ id: w.a.id, if_match: 1 }, { id: w.b.id, if_match: 1 }] } });
  check("in bulk, each incident is judged on its own", bulk.status === 207 && bulk.body.results.map((x) => x.status).join() === "200,403" && (await w.of(B))[0].version === 1, bulk.body);
  for (const ref of ["item:" + w.a.id, "report:x", "refused:no_review_role", "", "incident:"]) if ((await w.call("ana", "GET", P + "history?ref=" + ref)).status !== 404) check("history of anything but an incident is refused: " + ref, false);
  check("history answers for incidents only", true);
}
{
  const w = await ready(), act = (body, version = 1, extra) => w.act("ana", w.a.id, version, body, extra);
  let r = await w.call("ana", "GET", "/api/v1/review/incidents/" + w.a.id);
  check("detail: what the page needs, uncached", r.status === 200 && r.body.incident.attribution.total_delta === 65 && r.body.incident.events.length === 1 && r.headers.get("cache-control") === "no-store", r.body);
  for (const [name, body, code] of [["no code", { type: "disposition", reason: "x" }, "code_required"], ["an unknown code", { type: "disposition", code: "fine", reason: "x" }, "code_required"], ["no reason", { type: "disposition", code: "market_movement" }, "reason_required"], ["a blank reason", { type: "disposition", code: "market_movement", reason: "  " }, "reason_required"],
    ["a follow-up date that is no date", { type: "disposition", code: "unresolved", reason: "x", follow_up_at: "soon" }, "invalid_follow_up_at"], ["a follow-up in the past", { type: "disposition", code: "unresolved", reason: "x", follow_up_at: 5 }, "invalid_follow_up_at"], ["a reason too long", { type: "disposition", code: "unresolved", reason: "x".repeat(501) }, "invalid_reason"]]) {
    r = await act(body); check(`a disposition with ${name}: 422 ${code}, nothing changed`, r.status === 422 && r.body.error === code && await untouched(w), r);
  }
  for (const t of ["attach_report", "constructor", "__proto__", "delete", null, 5]) { r = await act({ type: t }); if (r.status !== 400) check("an action that has no route: " + t, false, r); }
  check("actions without a route are 400, prototype names too", await untouched(w));
  check("no If-Match: 428", (await act({ type: "acknowledge" }, null)).status === 428);
  check("another site's origin is refused", (await act({ type: "acknowledge" }, 1, { headers: { origin: "https://evil.example" } })).status === 403 && await untouched(w));
  const cross = { headers: { origin: "https://evil.example" } }, before = (await w.log(w.a.id)).length;
  r = [await w.call("ana", "POST", `/api/v1/review/incidents/${w.a.id}/attribution/replay`, cross), await w.call("ana", "POST", "/api/v1/review/incidents/acknowledge", { ...cross, body: { targets: [{ id: w.a.id, if_match: 1 }] } })];
  check("so are replay and bulk, and neither leaves an entry", r.every((x) => x.status === 403) && await untouched(w) && (await w.log(w.a.id)).length === before, r.map((x) => [x.status, x.text]));
  check("a form post is refused", (await act(undefined, 1, { raw: "type=acknowledge", headers: { "content-type": "text/plain" } })).status === 415);

  const real = w.db.batch.bind(w.db);
  const entries = (await w.log(w.a.id)).length;
  w.db.batch = async () => { throw new Error("disk full"); };
  r = await act({ type: "acknowledge" });
  w.db.batch = real;
  check("the record cannot be written: the action fails and nothing changed", r.status === 503 && await untouched(w) && (await w.log(w.a.id)).length === entries, r);

  r = await act({ type: "acknowledge" });
  check("acknowledge: stored with actor, role, time, before and after", r.status === 200 && r.body.incident.status === "acknowledged" && (({ actor, role, at, before, after: a }) => actor === "ana" && role === "analyst" && at > 0 && before.status === "open" && a.status === "acknowledged")((await w.log(w.a.id)).at(-1).entry), (await w.log(w.a.id)).at(-1));
  r = await act({ type: "acknowledge" });
  check("the same request again: 409 with the current version, and recorded", r.status === 409 && r.body.current_version === 2 && (await w.log(w.a.id)).at(-1).entry.refused === "stale_version", r);
  const [x, y] = await Promise.all([w.act("ana", w.a.id, 2, { type: "disposition", code: "market_movement", reason: "supply moved" }), w.act("ben", w.a.id, 2, { type: "disposition", code: "data_error", reason: "bad feed" })]);
  const now = await w.store.getIncident(w.a.id);
  check("two reviewers at once: one disposition stands, the other is told", [x.status, y.status].sort().join() === "200,409" && now.dispositions.length === 1 && now.version === 3, [x.status, y.status, now.dispositions]);
  check("the winner's record is the only one that says it happened", (await w.log(w.a.id)).filter((e) => e.entry.action === "disposition" && !e.entry.refused).length === 1);
  r = await act({ type: "disposition", code: "unresolved", reason: "again" }, 3);
  check("a dispositioned incident is reopened first", r.status === 409 && r.body.error === "invalid_transition");
  r = await act({ type: "reopen", reason: "new filing, Bearer abcdefghijklmnop1234567890" }, 3);
  check("reopen: stored, with a credential in the reason removed", r.status === 200 && r.body.incident.status === "reopened" && !/abcdefghijklmnop/.test(JSON.stringify(await w.log(w.a.id))), (await w.log(w.a.id)).at(-1));
  check("the earlier disposition is still in the record", (await w.store.getIncident(w.a.id)).dispositions.length === 1);

  r = await act({ type: "assign", assignee: "ben" }, 4);
  check("assigning someone else is refused while the policy is self-only", r.status === 403 && r.body.error === "assign_not_permitted", r);
  r = await act({ type: "assign", assignee: "ana" }, 4);
  check("taking an incident: shown in the list filter", r.status === 200 && (await w.call("ben", "GET", "/api/v1/review/incidents?assignee=ana")).body.matched === 1);
  r = await w.act("ben", w.a.id, 5, { type: "assign", assignee: null });
  check("nobody clears another reviewer's assignment", r.status === 409 && r.body.error === "assigned_to_other", r);
  const run = (s) => w.db.db.exec(s);
  run("UPDATE role_assignments SET scope_json = '{\"subjects\":[\"ast_other\"]}' WHERE principal_id = 'ana'");
  const scoped = await w.act("ben", w.a.id, 99, { type: "assign", assignee: "ben" });
  run("UPDATE role_assignments SET scope_json = NULL WHERE principal_id = 'ana'; UPDATE users SET suspended_at = 1 WHERE id = 'ana'");
  check("a stale version is refused first, also for a reviewer who lost the subject", scoped.status === 409 && scoped.body.error === "stale_version", scoped);
  r = await w.act("ben", w.a.id, 5, { type: "assign", assignee: "cat" });
  check("the assignee is suspended: still nobody is assigned by someone else", r.status === 403 && r.body.error === "assign_not_permitted", r);
  r = await w.act("ben", w.a.id, 5, { type: "assign", assignee: "ben" });
  const took = (await w.log(w.a.id)).at(-1);
  check("but another reviewer can take the incident over, and the record says why", r.status === 200 && r.body.incident.assignee === "ben" && JSON.stringify(took).includes("holder_without_access") && JSON.stringify(took).includes('"ana"'), [r, took]);
  run("UPDATE users SET suspended_at = NULL WHERE id = 'ana'");
  check("back at work, the former assignee cannot take it back from its new one", (await act({ type: "assign", assignee: "ana" }, 6)).body.error === "assigned_to_other");

  const h = await w.call("ben", "GET", "/api/v1/review/history?ref=incident:" + w.a.id);
  check("history: every entry in order, chain verified", h.status === 200 && h.body.chain.ok && h.body.entries.length === (await w.log(w.a.id)).length && h.body.entries.every((e, i, l) => !i || e.seq > l[i - 1].seq), h.body.chain);
  w.db.db.exec("DROP TRIGGER review_queue_history_no_update; UPDATE review_queue_history SET entry_json = json_set(entry_json, '$.reason', 'rewritten') WHERE seq = 3");
  check("a rewritten entry is reported as a broken chain", (await w.call("ben", "GET", "/api/v1/review/history?ref=incident:" + w.a.id)).body.chain.broken_at === 3);
}
{
  const w = await ready();
  const replay = async (opts) => { const res = await handleReviewIncidents(w.request("ana", "POST", `/api/v1/review/incidents/${w.a.id}/attribution/replay`), w.env, opts); return { status: res.status, body: await res.json() }; };
  let r = await replay({ evaluators: w.evaluators });
  check("replay reproduces the stored attribution and is recorded", r.status === 200 && r.body.matches === true && (await w.log(w.a.id)).at(-1).entry.action === "replay_attribution", r);
  r = await replay({ evaluators: {} });
  check("a model that no longer runs: unavailable, and the stored attribution stays", r.body.matches === false && r.body.replayed.status === "unavailable" && (await w.of(A))[0].attribution.total_delta === 65, r.body);
  r = await w.call("ana", "GET", "/api/v1/review/incidents?severity=critical&attribution=complete&subject_type=asset&class=stablecoin");
  check("list filters", r.body.matched === 1 && r.body.incidents[0].id === w.a.id && r.body.incidents[0].event_count === 1 && !("snapshots" in r.body.incidents[0]), r.body);
  check("an unknown filter is refused, not ignored", (await w.call("ana", "GET", "/api/v1/review/incidents?sevrity=critical")).status === 400);
  const p1 = (await w.call("ana", "GET", "/api/v1/review/incidents?limit=1")).body, p2 = (await w.call("ana", "GET", "/api/v1/review/incidents?limit=1&cursor=" + p1.next_cursor)).body;
  check("paging shows each incident once", new Set([p1.incidents[0].id, p2.incidents[0].id]).size === 2 && p2.next_cursor === null);
  w.db.db.exec("DROP TABLE review_incident_events; DROP TABLE review_incidents");
  r = await everywhere(w, "ana");
  check("before the migration: 503, not an empty queue", r.every((x) => x.status === 503), r.map((x) => x.status));
}
/* ---------- a report made from an incident (#232, #234) ---------- */
{
  const w = await world([A, B]);
  w.account("ana", ["analyst"]); w.account("ben", ["analyst"]); w.account("cat", ["analyst"], { scope: JSON.stringify({ subject_id: [B] }) }); w.account("mia");
  await w.publish(1); await w.scan(1);
  const bad = await w.publish(2, { [A]: { share: "0.75" } }); await w.scan(2);
  // Reviewers act now, and the world's own evaluators stand in for the registered ones.
  const call = async (who, method, p, opts) => { const r = await handleV1(w.request(who, method, p, opts), w.env, { evaluators: w.evaluators }), text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* a file */ } return { status: r.status, body: j, text }; };
  const [inc] = await w.of(A), P = `/api/v1/review/incidents/${inc.id}/reports`, KEY1 = "report-key-0001";
  const make = (who, version, body = { request_key: KEY1 }) => call(who, "POST", P, { version, body });
  const count = () => w.sql("SELECT COUNT(*) AS n FROM report_records")[0].n;
  const version = async () => (await w.store.getIncident(inc.id)).version;

  let r = [await make("ana", 1), (await call("ana", "GET", P)).body.can_make];
  check("reports switched off: 503, and the page is told why", r[0].status === 503 && r[0].body.error === "reports_off" && r[1] === "reports_off" && count() === 0, r);
  w.env.REPORT_RECORDS_ENABLED = "true";
  r = [await make("ana", 1), (await call("ana", "GET", P)).body.can_make];
  check("no retention set: nothing is saved", r[0].status === 503 && r[0].body.error === "retention_not_set" && r[1] === "retention_not_set" && count() === 0, r);
  w.env.REPORT_RETENTION_DAYS = "30";

  r = [await make("mia", 1), await make(null, 1), await make("cat", 1), await call("mia", "GET", P), await call("cat", "GET", P), await call(null, "GET", P)];
  check("a member, a signed-out caller and a reviewer of another subject: refused, nothing made", r.map((x) => x.status).join() === "403,401,403,403,404,401" && count() === 0 && await version() === 1, r);
  check("the reviewer's refusal is on record", (await w.log(inc.id)).at(-1).entry.refused === "out_of_scope", (await w.log(inc.id)).at(-1));
  r = [await make("ana", undefined), await make("ana", 1, {}), await make("ana", 1, { request_key: KEY1, rating: 5 }), await make("ana", 9)];
  check("no version, no key, a figure from the page, a stale version: refused by name", r.map((x) => `${x.status} ${x.body.error}`).join() === "428 if_match_required,400 invalid_request,400 unknown_field,409 stale_version" && count() === 0, r);

  await w.act("ana", inc.id, 1, { type: "disposition", code: "data_error", reason: "indexer count is wrong" });
  r = await make("ana", 2);
  const id = r.body.report?.id, made = r;
  check("made: attached, one version further, one hash on both sides", r.status === 201 && r.body.incident.version === 3 && r.body.incident.status === "dispositioned" && r.body.incident.reports[0].report_id === id && r.body.incident.reports[0].content_hash === r.body.report.content_hash, r);
  check("the stored incident has the link, and the record says who attached it", (await w.store.getIncident(inc.id)).reports[0].report_id === id && (({ action, actor, report_id }) => action === "attach_report" && actor === "ana" && report_id === id)((await w.log(inc.id)).at(-1).entry) && (await w.store.verifyChain()).ok);
  r = await make("ana", 2);
  check("the same request again: the same report, not a second one", r.status === 200 && r.body.report.id === id && r.body.report.content_hash === made.body.report.content_hash && count() === 1 && await version() === 3, r);

  const file = JSON.parse((await call("ana", "GET", `/api/v1/reports/${id}/download?format=json`)).text), snap = file.snapshot;
  check("the file has the ratings, the causes and the decision", snap.before.rating === inc.attribution.before.rating && snap.after.rating === inc.attribution.after.rating && snap.attribution.input_delta === 65 && snap.evidence_diff.changed.length === 1
    && snap.decisions[0].code === "data_error" && snap.decisions[0].reason === "indexer count is wrong" && snap.incident.status === "dispositioned", snap);
  check("and cites the incident and both snapshots", file.report.citations.includes("incident_id:" + inc.id) && snap.events[0].after_snapshot_id === bad && file.report.citations.filter((c) => c.startsWith("snapshot_ids:")).length === 2, file.report);
  check("it names no person", !/\bana\b|\bben\b/.test(JSON.stringify(file)));
  const listed = (await call("ana", "GET", "/api/v1/reports?incident=" + inc.id)).body;
  check("export history lists it with the incident id", listed.matched === 1 && listed.reports[0].id === id && listed.reports[0].incident_id === inc.id, listed);

  const verify = () => call("ana", "POST", `/api/v1/reports/${id}/verify`, { body: {} });
  r = await verify();
  check("rebuilt from its inputs: identical, in every format", r.status === 200 && r.body.matches && r.body.regenerated_hash === made.body.report.content_hash && Object.values(r.body.formats).length === 4 && Object.values(r.body.formats).every((f) => f.matches), r);
  // The incident moves on: a decision, and a correction that joins it.
  await w.act("ben", inc.id, 3, { type: "reopen", reason: "a correction is coming" });
  await w.publish(2, { [A]: { share: "0.45" } }, { revision_of: bad, revision_reason: "count restored", published_at: T(2, 12.25) });
  const j = await scanReviewIncidents(w.env, { now: Date.now() + 1000, evaluators: w.evaluators }), moved = await w.store.getIncident(inc.id);
  check("the incident has since been reopened and corrected", j.joined === 1 && moved.status === "reopened" && moved.events.length === 2 && moved.attribution.total_delta !== 65, [j, moved]);
  r = await verify();
  check("the report still rebuilds identically: it says how things stood then", r.status === 200 && r.body.matches && r.body.regenerated_hash === made.body.report.content_hash, r);
  r = await make("ben", moved.version, { request_key: "report-key-0002" });
  const second = JSON.parse((await call("ben", "GET", `/api/v1/reports/${r.body.report?.id}/download?format=json`)).text).snapshot;
  check("a new report shows the correction and why", r.status === 201 && second.events.at(-1).published_as === "restated" && second.events.at(-1).revision_reason === "count restored" && second.attribution.total_delta === moved.attribution.total_delta && second.incident.status === "reopened", [r, second]);

  r = await call("ana", "GET", P);
  check("the page's list: each checked, and which are the caller's own", r.body.reports.map((x) => `${x.status} ${x.yours}`).join() === "verified true,verified false" && r.body.can_make === "yes", r);
  r = [await call("ana", "GET", `/api/v1/reports/${r.body.reports[1].report_id}/download?format=json`), await call("ana", "POST", "/api/v1/reports", { body: { request_key: "report-key-0003", type: "incident", subject: { type: "asset", id: A } } })];
  check("another reviewer's file is not found; the members' route makes no incident report", r[0].status === 404 && r[1].status === 422 && r[1].body.error === "unsupported_type", r);

  // Two requests at once with the same version: one report is attached, the other request says so.
  const v = await version(), two = await Promise.all(["report-key-0004", "report-key-0005"].map((k) => make("ana", v, { request_key: k })));
  check("two at once: one attached, the other told", two.map((x) => x.status).sort().join() === "201,409" && await version() === v + 1, two);
  const lost = two.findIndex((x) => x.status === 409);
  r = await make("ana", v + 1, { request_key: ["report-key-0004", "report-key-0005"][lost] });
  check("sent again with the new version: attached", r.status < 300 && await version() === v + 2 && (await w.store.getIncident(inc.id)).reports.some((x) => x.report_id === r.body.report.id), r);

  // The snapshot it cites is damaged: named, never replaced.
  const row = w.sql("SELECT item_json FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_id = ?", bad, A)[0].item_json;
  w.db.db.exec("DROP TRIGGER IF EXISTS risk_snapshot_items_no_update");
  const triggers = w.sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'risk_snapshot_items'");
  for (const t of triggers) w.db.db.exec(`DROP TRIGGER ${t.name}`);
  w.db.db.prepare("UPDATE risk_snapshot_items SET item_json = ? WHERE snapshot_id = ? AND subject_id = ?").run(row.replace("75", "70"), bad, A);
  r = [await verify(), await make("ana", await version(), { request_key: "report-key-0006" })];
  check("a cited snapshot that fails its hashes: not rebuilt, and no new report", r[0].status === 409 && r[0].body.error === "inputs_not_retained" && r[1].status === 409 && r[1].body.error === "input_missing", r);
  w.db.db.prepare("UPDATE risk_snapshot_items SET item_json = ? WHERE snapshot_id = ? AND subject_id = ?").run(row, bad, A);
  const keep = w.evaluators; w.evaluators = {};
  r = await make("ana", await version(), { request_key: "report-key-0007" });
  check("a model that no longer runs: no report that contradicts the page", r.status === 409 && r.body.error === "attribution_not_reproduced", r);
  w.evaluators = keep;

  const ex = (await SECTIONS.stored_reports.read(w.db, "ana")).find((x) => x.id === id);
  check("account export lists the report without the internal record", ex.type === "incident" && ex.snapshot === null && ex.content_hash === made.body.report.content_hash, ex);
  w.db.db.exec("UPDATE role_assignments SET status = 'revoked' WHERE principal_id = 'ana'");
  r = [await call("ana", "GET", "/api/v1/reports"), await call("ana", "GET", `/api/v1/reports/${id}`), await call("ana", "GET", `/api/v1/reports/${id}/download?format=pdf`), await verify(), await call("ana", "GET", P)];
  check("a reviewer who lost the role can no longer list, open, download or rebuild it", r[0].body.matched === 0 && r.slice(1).map((x) => x.status).join() === "404,404,404,403", r);
  const mine = w.sql("SELECT id FROM report_records WHERE owner_user_id = 'ben'")[0].id;
  const [guard] = w.sql("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%a stored report cannot be changed%'");
  w.db.db.exec(`DROP TRIGGER ${guard.name}`);
  w.sql("UPDATE report_records SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", mine);
  r = [(await call("ben", "GET", P)).body.reports.find((x) => x.report_id === mine).status, await call("ben", "GET", `/api/v1/reports/${mine}/download?format=pdf`), await make("ben", await version(), { request_key: "report-key-0002" })];
  w.db.db.exec(guard.sql);
  check("past its retention date but not purged: shown as expired, and not given again", r[0] === "expired" && r[1].status === 410 && r[2].status === 410 && r[2].body.error === "expired", r);
  r = [await call("ana", "DELETE", `/api/v1/reports/${id}`), (await call("ben", "GET", P)).body.reports[0]];
  check("deleting it stays possible, and the incident says so", r[0].status === 200 && r[1].status === "deleted", r);
}
{
  const w = await world([A]); w.account("ana", ["analyst"]);
  Object.assign(w.env, { REPORT_RECORDS_ENABLED: "true", REPORT_RETENTION_DAYS: "30" });
  await raise(w.store, w.evaluators, { id: "override:o1:expired", type: "override_expired", subject: A, subject_type: "asset", at: after(1), severity: "info", override_id: "o1" }, after(1));
  const [i] = await w.all(), P = `/api/v1/review/incidents/${i.id}/reports`;
  const r = [await w.call("ana", "GET", P), await w.call("ana", "POST", P, { version: 1, body: { request_key: "report-key-0001" } })];
  check("an expired override cites no published rating: no report, and it says why", r[0].body.can_make === "no_snapshots" && r[1].status === 422 && r[1].body.error === "no_snapshots", r);
}

{
  const readers = [];
  (function walk(d) { for (const f of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/review_incident/.test(fs.readFileSync(path.join(root, p), "utf8"))) readers.push(p); } })("worker");
  check("only the staff routes and the daily job touch the incident tables", readers.sort().join() === ["worker/lib/review-incident-scan.js", "worker/lib/review-incidents-d1.js"].join(), readers);
  check("the cohort name is the fixture's", COHORT.startsWith("synthetic"));
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
