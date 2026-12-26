// The routes of the read-only console sections (#244, #241), through the real
// Worker with real sessions and roles: who gets in, that nothing writes, and
// that a failure says nothing. The read models have their own suites.
import { consoleWorld, SECRET } from "./lib/console-world.mjs";
import { CONSOLE_READ_ROUTES } from "../worker/handlers/admin/console-read.js";
import { incidentsReadModel } from "../worker/handlers/admin/incidents-read.js";
import { renderIncidents } from "../assets/js/admin-incidents-view.js";
import { PERMISSIONS as ACTIONS, MATRIX, ROLES } from "../worker/lib/permissions.js";

const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
console.warn = () => {};
const paths = Object.entries(CONSOLE_READ_ROUTES).map(([p, r]) => [p.replace("{id}", "ep_fx_eth"), r.action]);
const leak = /ep_fx|fx-sim|FIXTURE_NODE|u_fx|al1/;
const snapshot = (w) => w.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => [t.name, w.db.db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get().n]).filter(([n]) => n !== "sessions").join(";");
const all = (w, who, opts) => Promise.all(paths.map(([p]) => w.call(who, p, opts)));

{
  const w = consoleWorld();
  const unknown = await w.call("owner", "/api/admin/no-such-path");
  for (const v of [undefined, "false", "1", "TRUE"]) {
    w.env.ADMIN_CONSOLE_READS_ENABLED = v;
    const r = await all(w, "owner");
    check(`switch ${v}: every path answers as an unknown one, to the owner too`, r.every((x) => x.status === unknown.status && !leak.test(x.text)), r.map((x) => [x.status, x.text.slice(0, 60)]));
  }
}
{
  const w = consoleWorld(), before = snapshot(w), wrong = [];
  let cells = 0;
  for (const role of Object.keys(ROLES)) for (const [p, action] of paths) {
    const r = await w.call(role, p), ok = MATRIX[role].includes(action);
    cells++;
    if (ok ? r.status !== 200 || r.body.success !== true || r.headers.get("cache-control") !== "no-store" : r.status !== 403 || leak.test(r.text)) wrong.push([role, p, r.status, r.text.slice(0, 80)]);
  }
  check(`role × route: ${cells} cells answer as the permission matrix says, refusals without data`, cells === Object.keys(ROLES).length * 5 && !wrong.length, wrong);
  check("every route's permission is a read", paths.every(([, a]) => ACTIONS[a] && !ACTIONS[a].mutates));
  check("the auditor reads all sections", (await all(w, "auditor")).every((x) => x.status === 200));
  check("no answer holds where a node's credential is kept", (await all(w, "owner")).every((x) => !x.text.includes(SECRET)));
  check("signed out: 401 everywhere", (await all(w, null)).every((x) => x.status === 401 && !leak.test(x.text)));
  check("no role: 403 everywhere", (await all(w, "plain")).every((x) => x.status === 403 && !leak.test(x.text)));
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const r = await all(w, "owner", { method, headers: { "content-type": "application/json" }, body: "{\"reason\":\"x\"}" });
    check(`${method}: 405 for the owner on every path`, r.every((x) => x.status === 405 && x.headers.get("allow") === "GET"), r.map((x) => x.status));
  }
  const t = await w.call("owner", "/api/admin/nodes/ep_fx_eth/retire", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"reason\":\"x\"}" });
  check("a node transition has no route", t.status === (await w.call("owner", "/api/admin/no-such-path", { method: "POST" })).status && w.db.db.prepare("SELECT enrollment_state AS s FROM provider_endpoints WHERE id = 'ep_fx_eth'").get().s === "quarantined", t);
  check("an unknown node is 404, not a server error", (await w.call("owner", "/api/admin/nodes/none")).status === 404);
  // The page writes the id with encodeURIComponent, so "alchemy:ethereum" arrives as alchemy%3Aethereum.
  const listed = (await w.call("auditor", "/api/admin/nodes")).body.endpoints.map((e) => e.id);
  const opened = await Promise.all(listed.map((id) => w.call("auditor", "/api/admin/nodes/" + encodeURIComponent(id))));
  check(`every listed node opens at the page's address: ${listed.length}, seeded ids with a colon included`, listed.some((id) => id.includes(":")) && opened.every((x, i) => x.status === 200 && x.body.endpoint.id === listed[i]), opened.map((x, i) => [listed[i], x.status]).filter((x) => x[1] !== 200).slice(0, 4));
  const no = (await w.call("owner", "/api/admin/no-such-path")).status;
  check("an id with an encoded slash, a space or a broken escape has no route", (await Promise.all(["a%2Fb", "a%20b", "a%", "a%253Ab"].map((id) => w.call("owner", "/api/admin/nodes/" + id)))).every((x) => x.status === no));
  check("nothing was written by any of these", snapshot(w) === before);
  w.run("UPDATE role_assignments SET expires_at = 1 WHERE principal_id = 'auditor'");
  check("role expired: 403 everywhere", (await all(w, "auditor")).every((x) => x.status === 403));
  w.run("UPDATE role_assignments SET status = 'revoked' WHERE principal_id = 'infra_operator'");
  check("role revoked: 403 everywhere", (await all(w, "infra_operator")).every((x) => x.status === 403));
  w.run("UPDATE users SET suspended_at = 1 WHERE id = 'model_publisher'");
  check("suspended: refused everywhere", (await all(w, "model_publisher")).every((x) => x.status === 401 || x.status === 403));
  w.run("UPDATE sessions SET expires_at = 1 WHERE user_id = 'data_steward'");
  check("session expired: 401 everywhere", (await all(w, "data_steward")).every((x) => x.status === 401));
}
{
  const w = consoleWorld();
  for (const t of ["provider_endpoints", "model_versions"]) w.db.db.exec(`ALTER TABLE ${t} RENAME TO gone_${t}`);
  const r = await Promise.all(["nodes", "nodes/ep_fx_eth", "models", "incidents"].map((p) => w.call("auditor", "/api/admin/" + p)));
  check("a table is missing: 503 without the reason, not an empty list", r.every((x) => x.status === 503 && !/no such table|provider_endpoints|model_versions/.test(x.text)), r.map((x) => [x.status, x.text.slice(0, 80)]));
}
{
  const w = consoleWorld();
  for (let i = 0; i < 12; i++) w.audit("al_n" + i, w.T + (10 + i) * w.HOUR);
  w.run("INSERT INTO endpoint_transitions (id, endpoint_version, endpoint_id, from_state, to_state, from_bps, to_bps, actor_id, kind, reason, created_at) VALUES ('et_old', 2, 'ep_fx_base', 'canary', 'quarantined', 100, 0, 'u_fx', 'quarantine', 'x', ?), ('et_new', 3, 'ep_fx_base', 'canary', 'quarantined', 100, 0, 'u_fx', 'quarantine', 'x', ?)", w.T + 2 * w.HOUR, w.T + 20 * w.HOUR);
  const m = await incidentsReadModel(w.db, { audit_max: 5 }), at = (id) => m.timeline.find((t) => t.id === "endpoint_transition:" + id);
  check("a long audit log is cut to the newest rows, and says from when", m.timeline.filter((t) => t.source === "admin_audit_log").length === 5 && m.sources.audit_rows_from === new Date(w.T + 17 * w.HOUR).toISOString(), m.sources);
  check("a step older than the cut is not called incomplete; a newer one without its row still is", at("et_old").missing.length === 0 && at("et_new").missing.length === 1, [at("et_old"), at("et_new")]);
  check("the page says that older entries are left out", /Audit entries before .* are not included/.test(renderIncidents({ success: true, ...m })));
  const full = await incidentsReadModel(w.db);
  check("with room for all rows nothing is cut or said", full.sources.audit_rows_from === null && full.timeline.filter((t) => t.source === "admin_audit_log").length === 13 && !/not included/.test(renderIncidents({ success: true, ...full })));
}
{
  const w = consoleWorld(), open = async () => (await all(w, "plain")).map((x) => x.status === 200);
  w.run("UPDATE users SET is_admin = 1 WHERE id = 'plain'");
  w.env.AUTHZ_MODE = "legacy";
  check("AUTHZ_MODE legacy: the admin flag opens only what is in force today", (await open()).every((yes, i) => yes === (ACTIONS[paths[i][1]].status === "existing")), await open());
  w.env.AUTHZ_MODE = "dual";
  check("AUTHZ_MODE dual: the flag without a role opens nothing", (await open()).every((yes) => !yes), await open());
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
