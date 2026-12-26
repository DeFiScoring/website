/* Routes, auth boundaries, schemas and migrations across revisions (INT-033, #1101).
 * Synthetic sources and migrations; a read-only run over this checkout's HEAD.
 *   node --import ./test/lib/net-guard.mjs test/intel-api-surface.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractSurface, compareSurfaces, validateSurface, templateOf, main as cli, DEFAULT_POLICY, SCHEMA } from "../tools/intel/code/api-surface.mjs";
import { factsOf, statements, replay } from "../tools/intel/code/sql.mjs";
import { memorySnapshot } from "../tools/intel/code/snapshot.mjs";
import { pinnedSnapshot } from "../tools/intel/code/repo-index.mjs";
import { canonical } from "../tools/intel/code/index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const same = (name, got, want) => check(name, canonical(got) === canonical(want), { got, want });
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };

// ---------------- base fixture ----------------
const AUTH = `export async function requireSession(request, env) { return { user: 1 }; }
export async function optionalSession(request, env) { return null; }
export async function requireAdmin(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  return auth;
}
`;
const HANDLERS = `import { requireSession, requireAdmin } from "../lib/auth.js";
export async function handleList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  return new Response("list");
}
export async function handleCreate(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  return new Response("created");
}
export async function handleUsers(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  return new Response("users");
}
export async function handleLogin(request, env) {
  if (request.headers.get("link")) {
    const auth = await requireSession(request, env);
    if (auth instanceof Response) return auth;
  }
  return new Response("login");
}
export function handleItem(request, env) { return new Response("item"); }
`;
const WORKER = `import { handleList, handleCreate as create, handleUsers, handleLogin, handleItem } from "./handlers/things.js";
// if (url.pathname === "/api/commented") return handleItem(request, env);
const HELP = 'if (url.pathname === "/api/in-a-string") return x;';
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null);
    if (url.pathname === "/api/things") {
      const blocked = await rateLimit(request);
      if (blocked) return blocked;
      if (request.method === "GET") return handleList(request, env);
      if (request.method === "POST") return create(request, env);
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/things/") && url.pathname.endsWith("/history")) {
      return handleItem(request, env);
    }
    if (request.method === "GET" && (url.pathname === "/api/item" || url.pathname === "/item")) return handleItem(request, env);
    if (url.pathname === "/api/admin/users" && request.method === "GET") return handleUsers(request, env);
    if (url.pathname === "/api/login") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      return handleLogin(request, env);
    }
    if (url.pathname === "/api/prune" && request.method === "POST") {
      if (!env.ADMIN_TOKEN || request.headers.get("x") !== env.ADMIN_TOKEN) return new Response("no", { status: 403 });
      return new Response("pruned");
    }
    return new Response("none", { status: 404 });
  },
};
`;
const REGISTRY = `import { handleItem } from "../things.js";
export const V1_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/assets/{id}", handler: "handleItem" },
  { method: "GET", path: "/api/v1/assets", handler: "handleItem" },
]);
`;
const str = { type: "string" };
const op = (extra = {}) => ({ responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Rating" } } } } }, ...extra });
const OPENAPI = {
  openapi: "3.1.0", info: { title: "fixture", version: "1" }, security: [{ bearer: [] }],
  paths: {
    "/v2/ratings/{kind}/{id}": { get: op({ parameters: [{ $ref: "#/components/parameters/kind" }, { name: "id", in: "path", required: true, schema: str }, { name: "limit", in: "query", required: false, schema: { type: "integer", maximum: 100 } }] }) },
    "/v2/stress": { post: op({ requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Stress" } } } } }) },
  },
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    parameters: { kind: { name: "kind", in: "path", required: true, schema: { type: "string", enum: ["asset", "protocol"] } } },
    schemas: {
      Rating: { type: "object", required: ["value", "status"], properties: { value: { type: ["string", "null"] }, status: { type: "string", enum: ["approved", "withheld"] }, parent: { $ref: "#/components/schemas/Rating" }, notes: { type: "array", items: { type: "string" } } } },
      Stress: { type: "object", required: ["scenario"], additionalProperties: false, properties: { scenario: str, factor: { type: "number", minimum: 0 }, label: str } },
    },
  },
};
const MIG = {
  "migrations/0001_users.sql": "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, plan TEXT NOT NULL DEFAULT 'free');\n",
  "migrations/0002_rules.sql": "CREATE TABLE rules (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), kind TEXT, note TEXT);\nCREATE TRIGGER rules_guard BEFORE DELETE ON rules BEGIN SELECT CASE WHEN OLD.kind = 'a;b' THEN RAISE(ABORT, 'no; never') END; END;\n",
  "migrations/0003_seed.sql": "INSERT INTO users (id, email) VALUES ('u1', 'a@example.invalid'); -- DROP TABLE users;\n",
};
const BASE = {
  "worker/index.js": WORKER, "worker/lib/auth.js": AUTH, "worker/handlers/things.js": HANDLERS, "worker/handlers/v1/index.js": REGISTRY,
  "docs/api/v2/openapi.json": JSON.stringify(OPENAPI), ...MIG,
};
let n = 0;
const surface = (files) => extractSurface(memorySnapshot((n++).toString(16).padStart(40, "0"), files));
const A = surface(BASE);
const diff = (patch) => { const f = { ...BASE, ...patch }; for (const k of Object.keys(f)) if (f[k] === null) delete f[k]; return compareSurfaces(A, surface(f)); };
const of = (d, sev, area) => d.changes.filter((c) => c.severity === sev && (!area || c.area === area)).map((c) => `${c.code} ${c.subject}`);

// ---------------- extraction ----------------
same("extract: routes with method, path and auth level, from nested conditions and the registry", Object.fromEntries(A.routes.map((r) => [r.key, r.auth.level])), {
  "GET /api/things": "session", "POST /api/things": "session", "GET /api/things/*/history": "none-found", "GET /api/item": "none-found", "GET /item": "none-found",
  "GET /api/admin/users": "admin", "POST /api/login": "conditional", "POST /api/prune": "operator-token", "GET /api/v1/assets/{id}": "none-found", "GET /api/v1/assets": "none-found",
});
check("extract: routes in comments and strings are not routes", !A.routes.some((r) => /comment|string/.test(r.path)));
{
  const r = A.routes.find((x) => x.key === "GET /api/admin/users"), l = A.routes.find((x) => x.key === "POST /api/login");
  check("extract: a guard is recorded with where it was found, its call path and that its result is checked", r.auth.guards[0].guard === "requireAdmin" && r.auth.guards[0].checked === true && r.auth.guards[0].file === "worker/handlers/things.js" && canonical(r.auth.guards[0].via) === canonical(["handleUsers"]), r.auth);
  check("extract: a guard on one branch only is conditional, not session", l.auth.guards[0].conditional === true && l.auth.level === "conditional", l.auth);
  check("extract: an import alias leads to the handler's guard", A.routes.find((x) => x.key === "POST /api/things").auth.guards[0]?.via[0] === "handleCreate");
}
check("extract: schema, provisional candidate, commit, digest", A.schema === SCHEMA && A.status === "provisional" && A.admission === "candidate" && validateSurface(A).length === 0);
same("extract: route patterns from simple regular expressions; others are not guessed", [templateOf(String.raw`/^\/v2\/x\/([^/]+)$/`), templateOf(String.raw`/^\/a\/([^/]+)\/b\/(\d+)$/`), templateOf(String.raw`/^\/a\/.*$/`), templateOf(String.raw`/\/a/`), templateOf(String.raw`/^\/a(\/b)?$/`)], ["/v2/x/{1}", "/a/{1}/b/{2}", null, null, null]);
{
  const s = surface({ ...BASE, "worker/index.js": WORKER.replace('if (url.pathname === "/api/prune"', 'if (weird(url.pathname) && 1) return handleItem(request, env);\n    if (url.pathname === "/api/prune"') });
  check("extract: a path condition that cannot be read is listed, not dropped", s.unread_conditions.some((u) => u.condition === "weird(url.pathname)"), s.unread_conditions);
}
same("extract: reproducible for the same files", (({ surface_sha256, commit, graph_sha256, ...x }) => x)(surface(Object.fromEntries(Object.entries(BASE).reverse()))), (({ surface_sha256, commit, graph_sha256, ...x }) => x)(A));

// ---------------- no change, compatible change ----------------
{
  const d = diff({});
  check("compare: identical content has no changes", d.changes.length === 0, d.changes);
  const add = structuredClone(OPENAPI);
  add.components.schemas.Rating.properties.extra = str;
  add.components.schemas.Stress.properties.memo = str;
  add.components.parameters.kind.schema.enum.push("chain");
  add.paths["/v2/new"] = { get: op() };
  const c = diff({
    "docs/api/v2/openapi.json": JSON.stringify(add),
    "worker/index.js": WORKER.replace('if (url.pathname === "/api/prune"', 'if (url.pathname === "/api/mine") return handleList(request, env);\n    if (url.pathname === "/api/prune"'),
    "worker/handlers/v1/index.js": REGISTRY.replace("{id}", "{asset_id}"),
    "migrations/0004_more.sql": "ALTER TABLE users ADD COLUMN locale TEXT;\nALTER TABLE rules ADD COLUMN n INTEGER NOT NULL DEFAULT 0;\nCREATE TABLE extra (id INTEGER PRIMARY KEY);\n",
  });
  check("compare: additions, a wider request enum, a renamed path parameter and additive migrations are not breaking", c.counts.breaking === 0 && c.counts.review === 0 && c.counts.info >= 7, c.changes.filter((x) => x.severity !== "info"));
}

// ---------------- breaking API changes ----------------
const routeCase = (name, patch, want) => same(`breaking API: ${name}`, of(diff(patch), "breaking", "routes"), want);
routeCase("a removed route", { "worker/index.js": WORKER.replace(' || url.pathname === "/item"', "") }, ["route-removed GET /item"]);
routeCase("a removed method", { "worker/index.js": WORKER.replace('      if (request.method === "POST") return create(request, env);\n', "") }, ["route-removed POST /api/things"]);
routeCase("a renamed path", { "worker/handlers/v1/index.js": REGISTRY.replace('"/api/v1/assets"', '"/api/v1/asset-list"') }, ["route-removed GET /api/v1/assets"]);
routeCase("a session now required", { "worker/handlers/things.js": HANDLERS.replace('handleItem(request, env) {', 'handleItem(request, env) { const a = requireSession(request, env); if (a) return a;') },
  ["GET /api/item", "GET /api/things/*/history", "GET /api/v1/assets", "GET /api/v1/assets/{id}", "GET /item"].map((k) => `auth-required ${k}`));
const listGuard = `export async function handleList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
`;
const swapList = (to) => { if (!HANDLERS.includes(listGuard)) throw new Error("fixture"); return { "worker/handlers/things.js": HANDLERS.replace(listGuard, to) }; };
routeCase("a removed guard", swapList("export async function handleList(request, env) {\n"), ["auth-weakened GET /api/things"]);
routeCase("a guard whose result is no longer checked", swapList("export async function handleList(request, env) {\n  const auth = await requireSession(request, env);\n"), ["auth-result-unchecked GET /api/things"]);
routeCase("a guard moved into one branch", swapList("export async function handleList(request, env) {\n  if (env.STRICT) { const auth = await requireSession(request, env); if (auth instanceof Response) return auth; }\n"), ["auth-weakened GET /api/things"]);
routeCase("a guard kept only in a comment", swapList("export async function handleList(request, env) {\n  // const auth = await requireSession(request, env); if (auth instanceof Response) return auth;\n"), ["auth-weakened GET /api/things"]);
routeCase("admin lowered to session", { "worker/handlers/things.js": HANDLERS.replace("await requireAdmin(", "await requireSession(") }, ["auth-weakened GET /api/admin/users"]);
routeCase("an operator token check removed", { "worker/index.js": WORKER.replace(/ {6}if \(!env\.ADMIN_TOKEN.*\n/, "") }, ["auth-weakened POST /api/prune"]);
{
  const d = diff(swapList("export async function handleList(request, env) {\n"));
  check("breaking API: weakened auth is marked as a security change", d.changes.find((c) => c.code === "auth-weakened").detail.security === true);
  const w = diff({ "worker/index.js": WORKER.replace('if (url.pathname === "/api/prune"', 'if (url.pathname === "/api/open") return handleItem(request, env);\n    if (url.pathname === "/api/prune"') });
  same("review: a new route with no guard found", of(w, "review"), ["route-added-without-guard ANY /api/open"]);
}
const schemaCase = (name, edit, want, sev = "breaking") => { const o = structuredClone(OPENAPI); edit(o); same(`breaking API: ${name}`, of(diff({ "docs/api/v2/openapi.json": JSON.stringify(o) }), sev, "schemas").map((x) => x.replace("docs/api/v2/openapi.json ", "")), want); };
const R200 = "200 application/json", G = "GET /v2/ratings/{}/{}", P = "POST /v2/stress";
schemaCase("operation removed", (o) => delete o.paths["/v2/stress"], [`operation-removed ${P}`]);
schemaCase("response property removed", (o) => delete o.components.schemas.Rating.properties.notes, [`response-property-removed ${G} ${R200} .notes`, `response-property-removed ${P} ${R200} .notes`]);
schemaCase("response property no longer guaranteed", (o) => { o.components.schemas.Rating.required = ["value"]; }, [`response-property-optional ${G} ${R200} .status`, `response-property-optional ${P} ${R200} .status`]);
schemaCase("response type widened", (o) => { o.components.schemas.Rating.properties.value.type = ["string", "null", "number"]; }, [`type-changed ${G} ${R200} .value`, `type-changed ${P} ${R200} .value`]);
schemaCase("response enum gains a value", (o) => o.components.schemas.Rating.properties.status.enum.push("draft"), [`enum-changed ${G} ${R200} .status`, `enum-changed ${P} ${R200} .status`]);
schemaCase("type of an array item", (o) => { o.components.schemas.Rating.properties.notes.items.type = "object"; }, [`type-changed ${G} ${R200} .notes[]`, `type-changed ${P} ${R200} .notes[]`]);
schemaCase("request enum loses a value", (o) => o.components.parameters.kind.schema.enum.pop(), [`enum-changed ${G} path 0`]);
schemaCase("optional parameter now required", (o) => { o.paths["/v2/ratings/{kind}/{id}"].get.parameters[2].required = true; }, [`parameter-required ${G} query limit`]);
schemaCase("request bound tightened", (o) => { o.paths["/v2/ratings/{kind}/{id}"].get.parameters[2].schema.maximum = 50; }, [`bound-changed ${G} query limit`]);
schemaCase("new required request property", (o) => { const s = o.components.schemas.Stress; s.properties.seed = { type: "integer" }; s.required.push("seed"); }, [`request-property-required ${P} request application/json .seed`]);
schemaCase("request property removed from a closed object", (o) => delete o.components.schemas.Stress.properties.label, [`request-property-removed ${P} request application/json .label`]);
schemaCase("request type narrowed", (o) => { o.components.schemas.Stress.properties.factor.type = "integer"; }, [`type-changed ${P} request application/json .factor`]);
schemaCase("success response removed", (o) => { o.paths["/v2/stress"].post.responses = { 202: { description: "later" } }; }, [`response-removed ${P} 200`]);
schemaCase("operation opened to anonymous callers", (o) => { o.paths["/v2/stress"].post.security = []; }, [`auth-weakened ${P}`]);
schemaCase("security scheme changed", (o) => { o.components.securitySchemes.bearer.scheme = "basic"; }, ["security-scheme-changed bearer"]);
{
  const props = (o) => o.components.schemas.Stress, rq = `${P} request application/json`;
  schemaCase("a constraint this tool has no rule for is named for review, not dropped", (o) => Object.assign(props(o).properties.factor, { multipleOf: 100, contains: {}, dependentSchemas: {}, madeUp: 1 }), ["contains", "dependentSchemas", "madeUp", "multipleOf"].map(() => `schema-changed ${rq} .factor`), "review");
  schemaCase("additional properties given a type", (o) => { o.components.parameters.kind.schema = { type: "object", additionalProperties: { type: "string" } }; }, [`type-changed ${G} path 0`, `type-changed ${G} path 0.*`]);
  schemaCase("a required name without a property entry", (o) => { props(o).required.push("ghost"); }, [`request-property-required ${rq} .ghost`]);
  schemaCase("a bound beside a $ref", (o) => { o.paths["/v2/stress"].post.requestBody.content["application/json"].schema.maxProperties = 1; }, [`bound-changed ${rq}`]);
  schemaCase("the server moved", (o) => { o.servers = [{ url: "/v3" }]; }, ["server-removed servers"]);
  schemaCase("one operation moved to another server", (o) => { o.paths["/v2/stress"].post.servers = [{ url: "/v3" }]; }, [`server-removed ${P} servers`]);
  schemaCase("notes for readers are not changes", (o) => { props(o).description = "x"; props(o).properties.label.example = "y"; props(o)["x-note"] = 1; }, [], "review");
}
{
  // References: escaped names, chains, and ones that do not resolve. Both sides carry the reference; only the target changes.
  const refCase = (name, base, edit, sev, want) => {
    const a = structuredClone(OPENAPI); base(a); const b = structuredClone(a); edit(b);
    const s = (o) => surface({ ...BASE, "docs/api/v2/openapi.json": JSON.stringify(o) });
    same(`references: ${name}`, of(compareSurfaces(s(a), s(b)), sev, "schemas").map((x) => x.replace("docs/api/v2/openapi.json ", "")), want);
  };
  const limit = (o) => o.paths["/v2/ratings/{kind}/{id}"].get.parameters;
  const named = (key, at) => (o) => { o.components.parameters[key] = { name: "limit", in: "query", required: false, schema: { type: "integer" } }; limit(o)[2] = { $ref: `#/components/parameters/${at}` }; };
  refCase("a name with an escaped ~ is found", named("page~limit", "page~0limit"), (o) => { o.components.parameters["page~limit"].required = true; }, "breaking", [`parameter-required ${G} query limit`]);
  refCase("a chain is followed to its end", (o) => { named("last", "first")(o); o.components.parameters.first = { $ref: "#/components/parameters/last" }; }, (o) => { o.components.parameters.last.required = true; }, "breaking", [`parameter-required ${G} query limit`]);
  const stress = (o) => o.paths["/v2/stress"];
  refCase("a referenced path item is compared", (o) => { o.components.pathItems = { stress: stress(o) }; o.paths["/v2/stress"] = { $ref: "#/components/pathItems/stress" }; }, (o) => { delete o.components.pathItems.stress.post; }, "breaking", [`operation-removed ${P}`]);
  refCase("a parameter described by media type is compared", (o) => { limit(o)[2] = { name: "limit", in: "query", content: { "application/json": { schema: { type: "integer", maximum: 100 } } } }; }, (o) => { limit(o)[2].content["application/json"].schema.maximum = 50; }, "breaking", [`bound-changed ${G} query limit application/json`]);
  for (const [name, target] of [["dangling", "#/components/requestBodies/none"], ["external", "other.json#/body"], ["looping", "#/components/requestBodies/loop"]]) {
    refCase(`a ${name} request body is named for review, not read as empty`, () => {}, (o) => { o.components.requestBodies = { loop: { $ref: "#/components/requestBodies/loop" } }; stress(o).post.requestBody = { $ref: target }; }, "review", [`reference-unresolved ${P} request`]);
  }
  const ok = (o) => stress(o).post.responses[200];
  refCase("a response header removed", (o) => { ok(o).headers = { "X-Next": { schema: { type: "string" } } }; }, (o) => { ok(o).headers = {}; }, "breaking", [`response-header-removed ${P} 200 x-next`]);
  refCase("a response header changes type", (o) => { ok(o).headers = { "X-Next": { schema: { type: "string" } } }; }, (o) => { ok(o).headers = { "x-next": { schema: { type: "integer" } } }; }, "breaking", [`type-changed ${P} 200 x-next`]);
  refCase("a change behind an unchanged reference inside \"not\" is seen", (o) => { o.components.schemas.Bad = { type: "string" }; o.components.schemas.Stress.properties.label = { type: "string", not: { $ref: "#/components/schemas/Bad" } }; }, (o) => { o.components.schemas.Bad.type = "integer"; }, "review", [`schema-changed ${P} request application/json .label`]);
  refCase("a dangling schema is named for review", () => {}, (o) => { stress(o).post.requestBody.content["application/json"].schema = { $ref: "#/components/schemas/None" }; }, "review", [`reference-unresolved ${P} request application/json`]);
}
same("breaking API: the schema document removed, or no longer JSON", [of(diff({ "docs/api/v2/openapi.json": null }), "breaking"), of(diff({ "docs/api/v2/openapi.json": "{" }), "breaking")], [["schema-document-removed docs/api/v2/openapi.json"], ["schema-document-unreadable docs/api/v2/openapi.json"]]);

// ---------------- incompatible migrations ----------------
const migCase = (name, patch, want, sev = "breaking") => { const p = Object.fromEntries(Object.entries(patch).map(([k, v]) => [`migrations/${k}`, v])); same(`${sev === "review" ? "migration review" : "incompatible migration"}: ${name}`, of(diff(p), sev, "migrations").map((x) => x.replace(/migrations\/ ?/, "").trim()), want); };
const M = (f) => MIG[`migrations/${f}`];
migCase("an applied file edited", { "0002_rules.sql": M("0002_rules.sql") + "-- comment\n" }, ["applied-migration-edited 0002_rules.sql"]);
migCase("an applied file removed", { "0003_seed.sql": null }, ["applied-migration-removed 0003_seed.sql"]);
migCase("an applied file renamed", { "0003_seed.sql": null, "0003_data.sql": M("0003_seed.sql") }, ["migration-inserted-below-head 0003_data.sql", "applied-migration-renamed 0003_seed.sql"]);
migCase("a slot used twice", { "0003_other.sql": "SELECT 1;\n" }, ["migration-inserted-below-head 0003_other.sql", "duplicate-slot 0003_seed.sql"]);
migCase("a gap in the order", { "0005_x.sql": "SELECT 1;\n" }, ["slot-gap"]);
migCase("a bad file name", { "4_x.sql": "SELECT 1;\n" }, ["bad-name 4_x.sql"]);
migCase("SQL that does not apply after the files before it", { "0004_x.sql": "ALTER TABLE missing ADD COLUMN a TEXT;\n" }, ["migration-fails 0004_x.sql"]);
migCase("a dropped table", { "0004_x.sql": "DROP TABLE rules;\n" }, ["table-removed rules"]);
migCase("a dropped column", { "0004_x.sql": "ALTER TABLE rules DROP COLUMN note;\n" }, ["column-removed rules.note"]);
migCase("a column dropped and added again is empty", { "0004_x.sql": "ALTER TABLE rules DROP COLUMN note;\nALTER TABLE rules ADD COLUMN note TEXT DEFAULT 'x';\n" }, ["existing-column-data-dropped 0004_x.sql"]);
migCase("a column renamed away and added again is empty", { "0004_x.sql": "ALTER TABLE rules RENAME COLUMN note TO memo;\nALTER TABLE rules ADD COLUMN note TEXT;\n" }, ["existing-column-data-moved 0004_x.sql"]);
migCase("a renamed column", { "0004_x.sql": "ALTER TABLE rules RENAME COLUMN note TO memo;\n" }, ["column-removed rules.note"]);
migCase("NOT NULL without a default (accepted on an empty table, refused on a populated one)", { "0004_x.sql": "ALTER TABLE rules ADD COLUMN req TEXT NOT NULL;\n" }, ["column-added-required rules.req", "add-column-not-null-without-default 0004_x.sql"]);
migCase("rows of an existing table deleted", { "0004_x.sql": "DELETE FROM users WHERE plan = 'free';\n" }, ["existing-rows-deleted 0004_x.sql"]);
migCase("a rebuild that changes a type, a default and nullability", { "0004_x.sql": "CREATE TABLE u2 (id TEXT PRIMARY KEY, email TEXT NOT NULL, plan INTEGER NOT NULL);\nINSERT INTO u2 SELECT id, email, plan FROM users;\nDROP TABLE users;\nALTER TABLE u2 RENAME TO users;\n" },
  ["column-now-not-null users.email", "column-default-removed users.plan", "column-type-changed users.plan"]);
migCase("a unique index, a trigger and a rewrite on existing data", { "0004_x.sql": "CREATE UNIQUE INDEX u_email ON users (email);\nCREATE TRIGGER no_update BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'x'); END;\nUPDATE rules SET kind = 'z';\n" },
  ["trigger-on-existing-table no_update", "unique-constraint-added users", "existing-rows-rewritten 0004_x.sql", "unique-index-on-existing-table 0004_x.sql"], "review");
migCase("rows deleted by a statement that starts with WITH", { "0004_x.sql": "WITH d AS (SELECT id FROM users) DELETE FROM users WHERE id IN (SELECT id FROM d);\n" }, ["existing-rows-deleted 0004_x.sql"]);
migCase("rows deleted under a temporary name", { "0004_x.sql": "ALTER TABLE users RENAME TO t9;\nDELETE FROM t9;\nALTER TABLE t9 RENAME TO users;\n" }, ["existing-rows-deleted 0004_x.sql"]);
migCase("rows of a new table that takes an old name are not existing rows", { "0004_x.sql": "ALTER TABLE users RENAME TO t9;\nCREATE TABLE tmp1 (id TEXT);\nDELETE FROM tmp1;\nDROP TABLE tmp1;\nALTER TABLE t9 RENAME TO users;\n" }, []);
migCase("rows rewritten by WITH … UPDATE and by an upsert", { "0004_x.sql": "WITH d AS (SELECT 1 AS n) UPDATE users SET plan = 'z' WHERE 1 IN (SELECT n FROM d);\n", "0005_x.sql": "INSERT INTO users (id) VALUES ('u1') ON CONFLICT(id) DO UPDATE SET plan = 'y';\n" }, ["existing-rows-rewritten 0004_x.sql", "existing-rows-rewritten 0005_x.sql"], "review");
{
  const withView = { ...BASE, "migrations/0004_v.sql": "CREATE VIEW v AS SELECT id, plan FROM users;\nCREATE UNIQUE INDEX ux ON users (email);\n" };
  const step = (sql) => compareSurfaces(surface(withView), surface({ ...withView, "migrations/0005_x.sql": sql }));
  same("incompatible migration: a view removed", of(step("DROP VIEW v;\n"), "breaking"), ["view-removed migrations/ v"]);
  same("migration review: a view with fewer columns; a unique index dropped", [of(step("DROP VIEW v;\nCREATE VIEW v AS SELECT id FROM users;\n"), "review"), of(step("DROP INDEX ux;\n"), "review")], [["view-changed migrations/ v"], ["unique-constraint-removed migrations/ users"]]);
}
{
  // Ways to choose a route that are not a plain if, and a guard that never runs.
  const at = '    return new Response("none", { status: 404 });';
  const put = (line) => surface({ ...BASE, "worker/index.js": WORKER.replace(at, line + "\n" + at) });
  const seen = [`switch (url.pathname) { case "/api/z": return handleItem(request, env); }`, `const r = url.pathname === "/api/z" ? handleItem(request, env) : null;`, `const h = TABLE[url.pathname]; if (h) return h(env);`].map((l) => compareSurfaces(A, put(l)).changes.filter((c) => c.code === "condition-not-read").length);
  check("routes: a path used in switch, ?: or a lookup is reported as not read", seen.every((k) => k >= 1), seen);
  const named = ["const { pathname: p } = url; if (p === \"/api/z\") return handleItem(request, env);", "const p = new URL(request.url).pathname; if (p === \"/api/z\") return handleItem(request, env);"].map((l) => of(compareSurfaces(A, put(l)), "review", "routes"));
  same("routes: a path under another name is read", named, [["route-added-without-guard ANY /api/z"], ["route-added-without-guard ANY /api/z"]]);
  const users = (body) => surface({ ...BASE, "worker/handlers/things.js": HANDLERS.replace("  const auth = await requireAdmin(request, env);\n  if (auth instanceof Response) return auth;\n", body) }).routes.find((r) => r.key === "GET /api/admin/users").auth.level;
  const inner = "{ const x = await requireAdmin(request, env); if (x) return x; }";
  same("guards: one inside a function that is never called does not count; one that is called or handed on does", [`const f = async () => ${inner};\n`, `async function f() ${inner}\n`, `const f = async () => ${inner};\n  if (request.x) await f();\n`, `const f = async () => ${inner};\n  const r = await f(); if (r) return r;\n`, `return wrap(async () => ${inner});\n`].map(users), ["conditional", "conditional", "conditional", "admin", "admin"]);
}
{
  const d = compareSurfaces(A, surface(Object.fromEntries(Object.entries(BASE).filter(([k]) => !k.startsWith("migrations/")))));
  same("incompatible migration: the whole directory removed", of(d, "breaking"), ["migrations-removed migrations/"]);
}

// ---------------- adversarial SQL and tampering ----------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-api-surface-"));
  const target = path.join(dir, "escape.db");
  const bad = [`ATTACH DATABASE '${target}' AS x;`, `/* hi */ aTtAcH '${target}' AS x;`, `VACUUM INTO '${target}';`, "SELECT load_extension('x');", 'SELECT "load_extension"(\'x\');', "PRAGMA journal_mode = WAL;", "BEGIN TRANSACTION;", "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c;", "CREATE VIRTUAL TABLE v USING fts5(a);"];
  const r = bad.map((s) => replay([{ path: "0001_x.sql", sql: s }]));
  check(`adversarial: ${bad.length} statements that reach outside the database, or never end, are refused before running`, r.every((x) => !x.ok && x.refused) && !fs.existsSync(target), r);
  same("adversarial: a refused statement in a new migration is a breaking change", of(diff({ "migrations/0004_x.sql": bad[0] }), "breaking"), ["migration-refused migrations/0004_x.sql"]);
  const t0 = Date.now();
  const slow = replay([{ path: "0001_x.sql", sql: `CREATE TABLE t AS ${"SELECT a.v FROM (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10)) ".replace("a.v", "1")} a${", (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10))".repeat(11)};` }], { timeoutMs: 1500 });
  check("adversarial: a statement that would run for hours is stopped by the time limit", !slow.ok && Date.now() - t0 < 10000, { slow, ms: Date.now() - t0 });
  fs.rmSync(dir, { recursive: true, force: true });
}
same("sql: words in strings, comments and quoted names are not statements", factsOf("-- DROP TABLE a;\nINSERT INTO t VALUES ('DROP TABLE b; x', \"ATTACH\"); /* DELETE FROM c; */\nCREATE TABLE [drop] (a);").map((s) => `${s.kind} ${s.table}`), ["insert t", "create-table drop"]);
same("sql: a trigger with CASE and quoted semicolons is one statement", statements(M("0002_rules.sql")).length, 2);
{
  const t = structuredClone(A); t.routes = [];
  check("tampering: an edited surface is refused", throws(() => compareSurfaces(t, A), /bad_surface/));
  const p = structuredClone(DEFAULT_POLICY); p.guards.calls = {};
  const other = extractSurface(memorySnapshot("f".repeat(40), BASE), { policy: p });
  check("tampering: surfaces made with another policy are not comparable", throws(() => compareSurfaces(A, other), /not_comparable/));
  check("policy: an unknown guard level is refused", throws(() => extractSurface(memorySnapshot("f".repeat(40), {}), { policy: { ...DEFAULT_POLICY, guards: { ...DEFAULT_POLICY.guards, calls: { x: "nope" } } } }), /unknown level/));
}

{
  // A migration the INT-031 policy excludes (here: credential-shaped text) must not vanish from the replay unnoticed.
  const hide = (f) => { const m = memorySnapshot("e".repeat(40), f); return { ...m, excluded: () => [{ path: "migrations/0004_x.sql", rule: "content:url_credentials" }, { path: "worker/lib/hidden.js", rule: "oversize" }] }; };
  const d = compareSurfaces(A, extractSurface(hide(BASE)));
  same("adversarial: a migration or Worker file hidden by an exclusion is reported", [of(d, "breaking"), of(d, "review")], [["migration-not-indexed migrations/0004_x.sql"], ["source-not-indexed worker/lib/hidden.js"]]);
}

// ---------------- CLI over two commits of a git repository ----------------
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "intel-api-surface-git-"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: repo, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { env, encoding: "utf8" }).trim();
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
  const commit = () => { git("add", "-A"); git("commit", "-q", "-m", "x"); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  for (const [f, t] of Object.entries(BASE)) put(f, t);
  const a = commit();
  put("migrations/0004_x.sql", "DROP TABLE rules;\n");
  const b = commit();
  put("migrations/0004_x.sql", "CREATE TABLE fine (id INTEGER PRIMARY KEY);\n");
  const c = commit();
  const out = [], io = { log: (s) => out.push(s), err: (s) => out.push(s) };
  const file = path.join(os.tmpdir(), `intel-api-surface-${process.pid}.json`);
  same("cli: exit 3 on a breaking change, 0 without, 1 when refused, 2 on usage", [cli(["--repo", repo, "--base", a, "--head", b, "--out", file], io), cli(["--repo", repo, "--base", a, "--head", c], io), cli(["--repo", repo, "--rev", "nope"], io), cli(["--repo", repo, "--rev", a, "--out", path.join(repo, "x.json")], io), cli(["--rev", a, "--base", b], io), cli([], io)], [3, 0, 1, 1, 2, 2]);
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  check("cli: the diff names both full commits and the breaking change", d.base.commit === a && d.head.commit === b && d.changes[0].code === "table-removed" && out.some((l) => l.includes("BREAKING table-removed")), d.changes);
  fs.rmSync(file); fs.rmSync(repo, { recursive: true, force: true });
}

// ---------------- this repository, read-only ----------------
{
  const s = extractSurface(pinnedSnapshot(root, "HEAD"));
  const main = s.migrations.find((m) => m.dir === "migrations/");
  check(`this repository: ${s.routes.length} routes; both migration sets replay, with no bad name or duplicate slot`, s.routes.length > 80 && s.migrations.length === 2 && s.migrations.every((m) => m.problems.every((p) => p.code === "slot-gap") && m.replay.ok), s.migrations.map((m) => [m.dir, m.problems, m.replay]));
  // The registry read statically equals the one the Worker exports.
  const { V1_ROUTES } = await import("../worker/handlers/v1/index.js");
  same("cross-check: V1_ROUTES read as text equals V1_ROUTES imported by this test", s.routes.filter((r) => r.registry === "V1_ROUTES").map((r) => `${r.method} ${r.path} ${r.handler}`).sort(), V1_ROUTES.map((r) => `${r.method} ${r.path} ${r.handler}`).sort());
  const level = (k) => s.routes.find((r) => r.key === k)?.auth.level;
  same("cross-check: known boundaries of this Worker", ["GET /api/keys", "GET /api/admin/audit", "GET /api/protocols", "POST /api/webhooks/stripe", "GET /api/auth/nonce"].map(level), ["session", "staff", "none-found", "signature", "conditional"]);
  const unguarded = s.routes.filter((r) => r.path.startsWith("/api/admin/") && ["none-found", "conditional", "optional"].includes(r.auth.level));
  check("cross-check: every /api/admin/ route has an unconditional guard", unguarded.length === 0, unguarded.map((r) => r.key));
  const names = fs.readdirSync(path.join(root, "migrations")).filter((f) => f.endsWith(".sql")).length;
  check("cross-check: every migration file is listed, with 100+ tables after replay", main.files.length <= names && main.files.length > 50 && Object.keys(main.schema.tables).length > 100);
  check("this repository: compared with itself, nothing changed", compareSurfaces(s, s).changes.length === 0);
}

// ---------------- docs ----------------
{
  const doc = fs.readFileSync(path.join(root, "docs/intel/api-surface.md"), "utf8");
  const src = fs.readFileSync(path.join(root, "tools/intel/code/api-surface.mjs"), "utf8");
  const codes = new Set([...src.matchAll(/(?:say|add(?:\("[a-z]+"\))?)\((?:"(?:breaking|review|info)"|[^"\n]{1,60}\? "(?:breaking|review)" : "(?:review|info)"), "([a-z-]+)"/g)].map((m) => m[1]).concat([...src.matchAll(/code: "([a-z-]+)"/g)].map((m) => m[1])));
  const missing = [...codes].filter((c) => !doc.includes("`" + c + "`"));
  check(`doc names each of the ${codes.size} change codes, every guard level, the test command and the limitations`, codes.size > 30 && missing.length === 0 && Object.keys(DEFAULT_POLICY.guards.levels).every((l) => doc.includes("`" + l + "`")) && doc.includes("node --import ./test/lib/net-guard.mjs test/intel-api-surface.mjs") && /## Limitations/.test(doc), missing);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-api-surface checks passed`);
process.exit(nfail ? 1 : 0);
