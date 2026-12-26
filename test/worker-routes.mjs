/* Every route of the public Worker has exactly one owning module (#532).
 *
 * docs/worker-routes.json lists each route with a sample path, the handler
 * that answers it and the module that defines the handler. This suite takes
 * dispatch() from worker/index.js, replaces every name it uses from outside
 * with a recorder, and sends each sample through it. So it checks where a
 * request goes, not how the source is written. No handler runs.
 *
 *   node test/worker-routes.mjs
 *
 * Paths under /api/v1 and /api/v2/reports are owned by one dispatcher each;
 * their own routes are listed in docs/contract-index.json and reports-v2.md.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}

const ENTRY = "worker/index.js";
const HANDLER = /\b(?:handle[A-Z0-9]\w*)\b/g;

// Handler name → the module it is imported from. A handler defined in the
// entry file itself belongs to the entry file.
function owners(src) {
  const map = new Map();
  for (const m of src.matchAll(/^import\s*\{([^}]*)\}\s*from\s*"\.\/([^"]+)";/gm)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) map.set(name, [...(map.get(name) || []), "worker/" + m[2]]);
    }
  }
  for (const m of src.matchAll(/^(?:async )?function (\w+)/gm)) map.set(m[1], [...(map.get(m[1]) || []), ENTRY]);
  return map;
}
function dispatchSource(src) {
  const start = src.indexOf("async function dispatch(");
  const end = src.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error("dispatch() not found in " + ENTRY);
  return src.slice(start, end + 2);
}
const strip = (s) => s.replace(/^\s*\/\/.*$/gm, "").replace(/([;{}),])\s*\/\/ .*$/gm, "$1");

// The path tests written in dispatch(): exact paths, prefixes and suffixes.
function pathTests(body) {
  return {
    exact: [...new Set([...body.matchAll(/url\.pathname === "([^"]+)"/g)].map((m) => m[1]))],
    prefix: [...new Set([...body.matchAll(/url\.pathname\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]))],
    suffix: [...new Set([...body.matchAll(/url\.pathname\.endsWith\("([^"]+)"\)/g)].map((m) => m[1]))],
  };
}

async function drive(body, method, sample, bindings = {}) {
  const called = [];
  const env = { RELEASE_SHA: null, ...bindings };
  const known = {
    // Guards that let the request through, and helpers whose result is used.
    csrfBlocked: () => null, rateLimit: async () => null, rateLimitByAddress: async () => null,
    authenticateApiKey: async () => null, corsHeadersFor: () => ({}), isInternalPath: () => false,
    json: (data, status = 200) => ({ inline: true, status, data }),
    authOrigins: () => null, emailConfigured: () => false, googleConfigured: () => false,
    serveLegacyProtocol: (r) => r, currentCondition: async () => null, applySecurityHeaders: (r) => r, withAssetCaching: (r) => r,
    runRetentionPrune: async () => ({ ok: true }), CORS_HEADERS: {}, requireSession: null,
  };
  const scope = new Proxy({}, {
    has: (_, k) => typeof k === "string" && k !== "dispatch" && !(k in globalThis) && !["request", "env", "peekedAddr"].includes(k),
    get(_, k) {
      if (typeof k !== "string") return undefined;
      if (k in known) return known[k];
      if (/^handle[A-Z0-9]/.test(k)) return (...a) => { called.push(k); return new Response("{}", { headers: { "x-handler": k } }); };
      throw new Error(`dispatch() uses ${k}, which this suite does not know: add it to the recorder`);
    },
  });
  const dispatch = new Function("scope", `with (scope) { return (${body}); }`)(scope);
  const init = { method };
  if (!["GET", "HEAD"].includes(method)) init.body = "{}";
  const res = await dispatch(new Request("https://defiscoring.com" + sample, init), env, null);
  return { called, res };
}

const src = read(ENTRY);
const body = strip(dispatchSource(src));
const table = JSON.parse(read("docs/worker-routes.json"));
const own = owners(src);

// ---- the table itself ----
const keys = table.routes.map((r) => `${r.method} ${r.route}`);
check("every route is listed once", new Set(keys).size === keys.length, keys.filter((k, i) => keys.indexOf(k) !== i));
check("every route names one module, and that file exists",
  table.routes.every((r) => typeof r.module === "string" && fs.existsSync(path.join(root, r.module))), table.routes.filter((r) => !r.module || !fs.existsSync(path.join(root, r.module))));

// ---- each sample reaches the handler the table names ----
const wrong = [];
for (const r of table.routes) {
  const { called, res } = await drive(body, r.method, r.sample);
  const status = res && res.status;
  if (r.handler) {
    if (called.length !== 1 || called[0] !== r.handler) wrong.push({ route: `${r.method} ${r.route}`, expected: r.handler, called });
  } else if (called.length || r.module !== ENTRY || (status === 404)) wrong.push({ route: `${r.method} ${r.route}`, expected: "answered in the entry file", called, status });
}
check(`each of the ${table.routes.length} samples reaches exactly the handler the table names`, wrong.length === 0, wrong);

const moduleWrong = table.routes.filter((r) => r.handler && JSON.stringify(own.get(r.handler)) !== JSON.stringify([r.module]))
  .map((r) => ({ handler: r.handler, table: r.module, code: own.get(r.handler) }));
check("each handler is defined in the one module the table names", moduleWrong.length === 0, moduleWrong);
const absent = table.routes.filter((r) => r.handler && r.module !== ENTRY && !new RegExp(`export (?:async )?function ${r.handler}\\b|export \\{[^}]*\\b${r.handler}\\b|export const ${r.handler}\\b`).test(read(r.module))).map((r) => r.handler);
check("each module exports its handler itself", absent.length === 0, absent);

// ---- nothing in dispatch() is missing from the table ----
const inCode = [...new Set(body.match(HANDLER))].sort();
const inTable = [...new Set(table.routes.map((r) => r.handler).filter(Boolean))].sort();
check("the table and dispatch() name the same handlers", JSON.stringify(inCode) === JSON.stringify(inTable),
  { only_in_code: inCode.filter((h) => !inTable.includes(h)), only_in_table: inTable.filter((h) => !inCode.includes(h)) });
const tests = pathTests(body), ignore = new Set(table.not_routes.map((n) => n.path));
const samples = table.routes.map((r) => r.sample.split("?")[0]);
const uncovered = [
  ...tests.exact.filter((p) => !samples.includes(p)),
  ...tests.prefix.filter((p) => !samples.some((s) => s.startsWith(p) && s !== p)),
  ...tests.suffix.filter((p) => !samples.some((s) => s.endsWith(p))),
].filter((p) => !ignore.has(p));
check("every path tested in dispatch() is covered by a sample", uncovered.length === 0, uncovered);

// ---- fallthrough ----
const miss = await drive(body, "GET", "/api/no-such-route");
check("an unlisted /api path is the entry file's 404", miss.called.length === 0 && miss.res.status === 404, miss);
// Pages built under /api/ and /badge/ go to the static site; any other method, and any
// path beside them, stays with the API.
const fall = [];
for (const [method, p, want] of [["GET", "/api/", "page"], ["HEAD", "/api/", "page"], ["GET", "/api/migration/", "page"], ["HEAD", "/api/migration/", "page"],
  ["GET", "/badge/", "page"], ["HEAD", "/badge/", "page"],
  ["POST", "/api/", 404], ["POST", "/api/migration/", 404], ["GET", "/api/migration", 404], ["GET", "/api/migration/x", 404], ["GET", "/api/migration.md", 404]]) {
  const { called, res } = await drive(body, method, p, { ASSETS: { fetch: async () => new Response("page", { headers: { "x-static": "1" } }) } });
  const got = res.headers && res.headers.get("x-static") ? "page" : res.status;
  if (called.length || got !== want) fall.push({ method, p, want, got, called });
}
check("the API reference, the migration notes and the badge page are served as pages, for GET and HEAD only", fall.length === 0, fall);

// ---- what is still in the entry file (end state of #532: none) ----
const left = [...new Set(table.routes.filter((r) => r.handler && r.module === ENTRY).map((r) => r.handler))].sort();
check("the handlers still defined in the entry file are the ones recorded in still_in_entry",
  JSON.stringify(left) === JSON.stringify([...table.still_in_entry].sort()), { now: left, recorded: table.still_in_entry });

// ---- the suite notices mistakes ----
{
  const at = body.lastIndexOf("url.pathname === \"/api/gas\"");
  const stolen = body.replace("if (url.pathname === \"/api/gas\" && request.method === \"GET\") {", "if (url.pathname === \"/api/gas\") return handleNfts(request, env);\n    if (url.pathname === \"/api/gas\" && request.method === \"GET\") {");
  const r = await drive(stolen, "GET", "/api/gas");
  check("fixture: an earlier branch that takes a route is seen", at > 0 && stolen !== body && r.called[0] === "handleNfts", r.called);
  const twice = owners(src + "\nasync function handleGas() {}\n").get("handleGas");
  check("fixture: a handler defined in two places has two owners", twice.length === 2, twice);
  const extra = pathTests(body + '\nif (url.pathname === "/api/new") return 1;').exact.filter((p) => !samples.includes(p) && !ignore.has(p));
  check("fixture: a new path without a table row is seen", extra.join() === "/api/new", extra);
}

const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} worker-routes checks passed`);
if (passed !== results.length) process.exit(1);
