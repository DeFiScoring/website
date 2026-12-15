// The production router (worker/index.js) hands every /api/v1 path to the one
// dispatcher (#455, worker/handlers/v1/index.js), and nothing else (#200).
// Offline: no bindings, no network. A typed JSON body from the dispatcher —
// never the router's plain-text "Not found" or the site's HTML — proves the
// branch is wired; what each handler answers with data is covered by
// read-api-v1, read-api-v1-caps, v1-dispatch and v1-payloads.
import worker from "../worker/index.js";
import { V1_ROUTES } from "../worker/handlers/v1/index.js";

const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)));
}
const env = { ASSETS: { async fetch() { return new Response("ASSETS_MARKER", { headers: { "content-type": "text/html" } }); } } };
const ctx = { waitUntil() {} };
async function get(path, method = "GET") {
  const r = await worker.fetch(new Request("https://defiscoring.example.test" + path, { method }), env, ctx);
  const type = r.headers.get("content-type") || "";
  let body = null;
  try { body = await r.clone().json(); } catch { body = await r.text(); }
  return { status: r.status, type, body };
}
const isJson = (r) => /application\/json/.test(r.type) && typeof r.body === "object" && r.body !== null;

let r = await get("/api/v1/no-such-route");
check("an unowned /api/v1 path is the dispatcher's typed JSON 404, not the router's text 404", r.status === 404 && isJson(r), r);

const concrete = (p) => p.replace("{id}", "test-asset").replace("{cohort}", "test-cohort");
for (const { method, path } of V1_ROUTES.filter((x) => x.method === "GET")) {
  r = await get(concrete(path));
  check(`GET ${path} reaches the dispatcher (JSON, not the text fallback)`, isJson(r) && r.body !== "Not found", { status: r.status, type: r.type });
}

r = await get("/api/v1/corrections", "POST");
check("POST /api/v1/corrections without a limiter store is refused, never accepted", r.status >= 400 && isJson(r), r);

r = await get("/api/v1");
check("/api/v1 namespace root is a typed JSON 404", r.status === 404 && isJson(r) && r.body.data?.error?.code === "not_found", r);
for (const path of ["/api", "/api/no-such-legacy-route"]) {
  r = await get(path);
  check(`${path} is a JSON 404 even with the assets binding`, r.status === 404 && isJson(r) && r.body.error === "not_found", r);
}
r = await get("/api/", "POST");
check("POST /api/ does not serve the documentation page", r.status === 404 && isJson(r), r);
r = await get("/api/");
check("GET /api/ still serves the documentation page", r.status === 200 && r.body === "ASSETS_MARKER", r);

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
