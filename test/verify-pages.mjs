// scripts/verify-pages.mjs against a local stand-in for a Pages deployment:
// what it refuses to run against, what it must fail, and the transient
// answers it must ride out within its deadline. The fixture is healthy by
// default, unbound or (faults.bound) bound; each negative case bends one
// answer and must produce exactly one FAIL line, on the check named.
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";

const SCRIPT = path.resolve("scripts/verify-pages.mjs");
const SHA = "6c2e24ecf3b82cd2a3cf7a70086ef6ab56523730", OLD = "b6a874afcfdc4b2be0c8520fe13187e0efc528f9";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// A healthy deployment; `faults` bends one behaviour per scenario.
let faults = {}, hits = {}, BASE;
const JSON_T = "application/json", NO_STORE = { "cache-control": "no-store" };
const SEC = { "strict-transport-security": "max-age=1", "content-security-policy": "default-src 'self'",
  "x-frame-options": "DENY", "x-content-type-options": "nosniff" };
const ZERO = "0x0000000000000000000000000000000000000000";
const BADGE = `/badge/${ZERO}.svg`, ONCHAIN = "/onchain/verify-pages", CARD = "/card/verify-pages", SHARE = `/share/${ZERO}`;
const HOME_HTML = "<!doctype html><html><head><title>DeFi Scoring</title></head><body>home</body></html>";
const SVG = (label) => `<svg xmlns="http://www.w3.org/2000/svg" role="img"${label ? ` aria-label="${label}"` : ""}><title>x</title></svg>`;
// What the API Worker answers on each read-only route verify-pages reads when
// bound (worker/handlers/badge.js, share-card.js, handleOnchain), and the ways
// a deployment can answer something else there with a plausible status.
const ROUTE_FAULTS = {
  home: (send) => send(200, "text/html", HOME_HTML),
  html500: (send) => send(500, "text/html", "<html>internal error</html>"),
  redirect: (send) => send(301, "text/html", "", { location: "https://www.example/" }),
  notFound: (send) => send(404, "text/plain", "Not found"),
  svgTypedHtml: (send, status) => send(status, "image/svg+xml; charset=utf-8", HOME_HTML),
  svgNoLabel: (send) => send(200, "image/svg+xml; charset=utf-8", SVG(null)),
  otherError: (send) => send(400, JSON_T, JSON.stringify({ success: false, error: "Something else" })),
  okJson: (send) => send(200, JSON_T, JSON.stringify({ ok: true })),
  shareNoCard: (send) => send(200, "text/html; charset=utf-8", "<!doctype html><html><head><title>DeFi credit score</title></head></html>"),
};
function workerRoute(req, p, send) {
  const f = faults.route && faults.route.path === p && (!faults.route.method || faults.route.method === req.method) ? faults.route : null;
  const status = p === CARD ? 400 : 200;
  if (f) return ROUTE_FAULTS[f.kind](send, status);
  if (p === BADGE) return send(200, "image/svg+xml; charset=utf-8", SVG("DeFi Score — no scan yet"), { "cache-control": "public, max-age=60" });
  if (p === ONCHAIN) return send(400, "application/json; charset=utf-8", JSON.stringify({ success: false, error: "Invalid wallet address" }));
  if (p === CARD) return send(400, "image/svg+xml; charset=utf-8", SVG("DeFi Scoring card"));
  if (p === SHARE) return send(200, "text/html; charset=utf-8", `<!doctype html><html><head><title>DeFi credit score</title><meta property="og:image" content="${BASE}/card/${ZERO}.svg"></head></html>`);
  // What the Worker answers for a path it does not route (no assets binding).
  return send(404, "text/plain", "Not found");
}
const server = http.createServer((req, res) => {
  const p = req.url; hits[p] = (hits[p] || 0) + 1;
  const send = (status, type, body, h = {}) => { res.writeHead(status, { "content-type": type, ...SEC, ...h }); res.end(req.method === "HEAD" ? "" : body); };
  if (faults.flaky && hits[p] <= faults.flaky) return send(502, "text/html", "<html>bad gateway</html>");
  // The host's own 404 page, without the router's headers, on every path.
  if (faults.unrouted && Object.values(hits).reduce((a, n) => a + n, 0) <= faults.unrouted) {
    res.writeHead(404, { "content-type": "text/html" }); return res.end(req.method === "HEAD" ? "" : "<!DOCTYPE html><html>nothing is here yet</html>");
  }
  if (faults.unroutedPath && p === faults.unroutedPath && hits[p] <= 2) { res.writeHead(404, { "content-type": "text/html" }); return res.end("<html>nothing</html>"); }
  if (p === "/release.json" && faults.releaseMissing && hits[p] <= faults.releaseMissing) return send(404, "text/html", "<html>404</html>");
  if (p === "/release.json") {
    const sha = faults.wrongSha ? OLD : faults.staleFor && hits[p] <= faults.staleFor ? OLD : SHA;
    return send(200, "application/json", JSON.stringify({ sha, head_sha: OLD }));
  }
  const dynamic = p === "/health" || (/^\/(api|onchain|badge|card|share)\//.test(p) && p !== "/badge/");
  if (dynamic && faults.bound) {
    // The API Worker behind the service binding.
    if (p === "/health") {
      const release = "release" in faults ? faults.release : faults.workerStaleFor && hits[p] <= faults.workerStaleFor ? OLD : SHA;
      return send(200, faults.healthType || JSON_T, JSON.stringify({ ok: true, release }));
    }
    if (p === "/api/auth/methods") {
      if (faults.methods === "html404") return send(404, "text/html", "<html><title>Page not found</title></html>");
      if (faults.methods === "json404") return send(404, JSON_T, JSON.stringify({ wallet: true, email: false, google: false }), NO_STORE);
      if (faults.methods === "html200") return send(200, "text/html", "<html><title>DeFi Scoring</title></html>");
      if (faults.methods === "walletFalse") return send(200, JSON_T, JSON.stringify({ wallet: false, email: false, google: false }), NO_STORE);
      if (faults.methods === "noKeys") return send(200, JSON_T, JSON.stringify({ ok: true }), NO_STORE);
      if (faults.methods === "wrongType") return send(200, JSON_T, JSON.stringify({ wallet: true, email: "no", google: false }), NO_STORE);
      if (faults.methods === "cacheable") return send(200, JSON_T, JSON.stringify({ wallet: true, email: false, google: false }), { "cache-control": "public, max-age=60" });
      return send(200, JSON_T, JSON.stringify({ wallet: true, email: false, google: false }), NO_STORE);
    }
    return workerRoute(req, p, send);
  }
  if (dynamic) {
    // The Pages router with no binding: 503 api_not_bound, no-store.
    if (faults.edge503 && hits[p] <= faults.edge503) return send(503, "text/html", "<html>edge</html>");
    if (faults.head && req.method === "HEAD") {
      if (faults.head === "bare503") return send(503, "text/html", "<html>edge</html>");
      if (faults.head === "cacheable503") return send(503, JSON_T, "");
      if (faults.head === "htmlNoStore503") return send(503, "text/html", "<html>edge</html>", NO_STORE);
    }
    if (faults.head === "unpaired" && req.method === "GET" && p === "/card/verify-pages") return send(200, "image/svg+xml", "<svg/>");
    if (faults.getRefusal && req.method === "GET" && p === "/onchain/verify-pages") {
      if (faults.getRefusal === "html") return send(503, "text/html", JSON.stringify({ error: "api_not_bound" }), NO_STORE);
      if (faults.getRefusal === "cacheable") return send(503, JSON_T, JSON.stringify({ error: "api_not_bound" }), { "cache-control": "public, max-age=60" });
    }
    return send(503, JSON_T, JSON.stringify({ error: "api_not_bound" }), NO_STORE);
  }
  if (p === "/") return send(200, "text/html", "<html><title>DeFi Scoring</title></html>");
  if (p === "/pricing/") {
    if (faults.pricing === "404") return send(404, "text/html", "<html><title>Page not found</title></html>");
    if (faults.pricing === "home") return send(200, "text/html", "<html><title>DeFi Scoring</title></html>");
    if (faults.pricing === "json") return send(200, JSON_T, JSON.stringify({ title: "<title>Pricing</title>" }));
    return send(200, "text/html", "<html><title>Pricing — DeFi Scoring</title></html>");
  }
  if (p === "/badge/") return send(200, "text/html", "<html>page</html>");
  if (p === "/dashboard/score/") return send(200, faults.dashboardType || "text/html", '<meta name="robots" content="noindex, nofollow">');
  if (faults.notFoundType && p === "/this-page-does-not-exist/") return send(404, faults.notFoundType, JSON.stringify({ error: "not found" }));
  if (faults.workerServed && p === "/_worker.js") return send(200, "text/javascript", "export default { fetch() {} }");
  if (faults.spaFallback && p === "/SECRETS.md") return send(200, "text/html", "<html>home</html>");
  return send(404, "text/html", "<html>404</html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
BASE = `http://127.0.0.1:${server.address().port}`;

function run(args, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, GITHUB_STEP_SUMMARY: "", ...env } });
    let out = "";
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out }));
  });
}
const go = async (f, extra = [], args = null) => {
  faults = f; hits = {};
  return run(args ?? ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "6", ...extra]);
};

let r = await go({});
check("a healthy unbound deployment verifies (exit 0)", r.code === 0, r.out);
check("…checking every representative dynamic route", /6 routes 503 api_not_bound/.test(r.out), r.out);
check("…and naming the PR head beside the build revision", /PR head b6a874a/.test(r.out), r.out);

r = await go({ wrongSha: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("a deployment reporting another revision fails (exit 1)", r.code === 1 && /FAIL  release: release\.json reports b6a874a/.test(r.out), r.out);

r = await go({ staleFor: 2 });
check("a release.json that catches up within the deadline passes", r.code === 0, r.out);

r = await go({ flaky: 1 }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "60"]);
check("one transient 502 on every path is ridden out", r.code === 0, r.out);

// Run 51437847411: a new deployment answered the host's 404 page on every path.
r = await go({ unrouted: 3 });
check("a deployment that is not routed yet is polled until it answers, then verifies", r.code === 0 && hits["/release.json"] === 4, { out: r.out, hits });
r = await go({ unrouted: Infinity }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "2"]);
check("a deployment that is never routed fails every check: a 404 that is not the site's passes nothing",
  r.code === 1 && !/^PASS/m.test(r.out) && /FAIL  release: .*not routed yet/.test(r.out), r.out);
r = await go({ unroutedPath: "/SECRETS.md" });
check("an internal path is not accepted on the host's 404 page: it is read again", r.code === 0 && hits["/SECRETS.md"] === 3, { out: r.out, hits: hits["/SECRETS.md"] });
r = await go({ releaseMissing: 2 });
check("a release.json that answers the site's 404 at first and then appears passes", r.code === 0 && hits["/release.json"] === 3, { out: r.out, hits: hits["/release.json"] });
r = await go({ releaseMissing: Infinity }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "4"]);
check("a release.json that stays missing fails that check alone, with time left for the others",
  r.code === 1 && r.out.split("\n").filter((l) => l.startsWith("FAIL")).length === 1 && /FAIL  release: expected 200 JSON, got 404 text\/html/.test(r.out), r.out);

r = await go({ edge503: 1 });
check("an edge 503 that is not api_not_bound is retried, not accepted", r.code === 0 && hits["/health"] >= 2, { code: r.code, hits: hits["/health"] });
check("…on the HEAD row too: one HEAD retried, then its GET pair", hits["/card/verify-pages"] === 3, hits["/card/verify-pages"]);

r = await go({ spaFallback: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("an internal path answered 200 HTML (SPA fallback) fails: 404 is required", r.code === 1 && /SECRETS\.md → 200/.test(r.out), r.out);

r = await go({ bound: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("an 'unbound' preview whose dynamic routes answer fails", r.code === 1 && /may be reaching an API/.test(r.out), r.out);

r = await go({}, [], ["--base", BASE, "--sha", SHA, "--api", "bound", "--local", "--deadline", "3"]);
check("--api bound against an unbound deployment fails, naming api_not_bound", r.code === 1 && /FAIL  api: \/health answered 503 api_not_bound/.test(r.out), r.out);

r = await go({ workerServed: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("a deployment serving the _worker.js source fails", r.code === 1 && /_worker\.js → 200/.test(r.out), r.out);

// ---- unsuitable answers that carry the right status or the right headers
const UNBOUND = ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "2"];
const BOUND = ["--base", BASE, "--sha", SHA, "--api", "bound", "--local", "--deadline", "2"];
const fails = (x) => x.out.split("\n").filter((l) => l.startsWith("FAIL"));
// Exit 1, with the one FAIL line on the named check and matching `re`.
const onlyFails = (x, name, re) => x.code === 1 && fails(x).length === 1 && fails(x)[0].startsWith(`FAIL  ${name}: `) && re.test(fails(x)[0]);

r = await go({ bound: true }, [], BOUND);
check("a healthy bound deployment verifies (exit 0)", r.code === 0 && fails(r).length === 0, r.out);
check("…naming the Worker revision and both API probes", /PASS  api: API Worker 6c2e24ecf3b8 answers \/health and \/api\/auth\/methods/.test(r.out), r.out);
check("…with one read of each probe", hits["/health"] === 1 && hits["/api/auth/methods"] === 1, hits);
check("…and the Worker's own answer on the badge (GET and HEAD), onchain, card and share routes",
  /and 5 badge, onchain, card and share reads/.test(r.out) && hits[BADGE] === 2 && hits[ONCHAIN] === 1 && hits[CARD] === 1 && hits[SHARE] === 1, { out: r.out, hits });

// #552: a bound deployment whose Worker routes answer a page, an error or a
// redirect in place of the Worker passed on /health and /api/auth/methods
// alone. Each fault must fail the api check, naming the route.
const ROUTES = [["GET", BADGE], ["HEAD", BADGE], ["GET", ONCHAIN], ["GET", CARD], ["GET", SHARE]];
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
for (const [method, p] of ROUTES) {
  for (const kind of ["home", "html500", "redirect"]) {
    r = await go({ bound: true, route: { method, path: p, kind } }, [], BOUND);
    // The share route is itself a page: the home page has its status and type, and fails on the card link.
    const want = kind === "html500" ? new RegExp(`${method} ${esc(p)}: no settled answer .*last: HTTP 500 text/html`)
      : kind === "home" && p === SHARE ? new RegExp(`GET ${esc(p)} → 200 text/html, but the page does not link the card`)
      : new RegExp(`not the API Worker's answer: ${method} ${esc(p)} → ${kind === "home" ? "200 text/html" : "301 text/html"}, expected`);
    check(`bound: ${method} ${p} answering ${kind === "home" ? "the home page (200 HTML)" : kind === "html500" ? "a 500 page" : "a 301"} fails the api check, naming the route`,
      onlyFails(r, "api", want), r.out);
  }
}
const routeCase = async (name, route, re) => { r = await go({ bound: true, route }, [], BOUND); check(name, onlyFails(r, "api", re), r.out); };
await routeCase("bound: the badge as an SVG-typed HTML page fails (root is not <svg>)", { method: "GET", path: BADGE, kind: "svgTypedHtml" },
  new RegExp(`GET ${esc(BADGE)} → 200 image/svg\\+xml, but the root element is not <svg>`));
await routeCase("bound: a badge SVG with no aria-label fails", { method: "GET", path: BADGE, kind: "svgNoLabel" }, /the svg has no aria-label/);
await routeCase("bound: HEAD on the badge as the HTML fallback fails (the router answers HEAD as a body-less GET)", { method: "HEAD", path: BADGE, kind: "home" },
  new RegExp(`HEAD ${esc(BADGE)} → 200 text/html, expected 200 image/svg\\+xml`));
await routeCase("bound: onchain answering {\"ok\":true} (the old fixture's answer) fails", { method: "GET", path: ONCHAIN, kind: "okJson" },
  new RegExp(`GET ${esc(ONCHAIN)} → 200 application/json, expected 400 application/json`));
await routeCase("bound: onchain with another 400 error fails", { method: "GET", path: ONCHAIN, kind: "otherError" }, /error is not "Invalid wallet address"/);
await routeCase("bound: the card as an SVG-typed HTML page fails", { method: "GET", path: CARD, kind: "svgTypedHtml" },
  new RegExp(`GET ${esc(CARD)} → 400 image/svg\\+xml, but the root element is not <svg>`));
await routeCase("bound: the share page answering 404 Not found fails", { method: "GET", path: SHARE, kind: "notFound" },
  new RegExp(`GET ${esc(SHARE)} → 404 text/plain, expected 200 text/html`));
await routeCase("bound: a share page that does not link the card fails", { method: "GET", path: SHARE, kind: "shareNoCard" },
  /the page does not link the card \/card\/0x0{40}\.svg/);

for (const mode of ["unbound", "bound"]) {
  const base = mode === "bound" ? BOUND : UNBOUND, f = mode === "bound" ? { bound: true } : {};
  r = await go({ ...f, pricing: "404" }, [], base);
  check(`${mode}: /pricing/ answering 404 with the security headers fails the headers check`, onlyFails(r, "headers", /expected \/pricing\/ 200 HTML, got 404 text\/html/), r.out);
}
r = await go({ pricing: "home" }, [], UNBOUND);
check("/pricing/ answered by another page (200 HTML, the home title) fails the headers check", onlyFails(r, "headers", /does not name Pricing/), r.out);
r = await go({ pricing: "json" }, [], UNBOUND);
check("/pricing/ answered 200 with a non-HTML type fails the headers check", onlyFails(r, "headers", /got 200 application\/json/), r.out);

r = await go({ bound: true, methods: "html404" }, [], BOUND);
check("bound: /api/auth/methods as 404 HTML fails the api check", onlyFails(r, "api", /expected \/api\/auth\/methods 200 JSON, got 404 text\/html/), r.out);
// Everything of the Worker's answer but the status: only the 200 is missing.
r = await go({ bound: true, methods: "json404" }, [], BOUND);
check("bound: /api/auth/methods as 404 JSON, no-store, with the three booleans fails the api check on the status alone",
  onlyFails(r, "api", /expected \/api\/auth\/methods 200 JSON, got 404 application\/json$/), r.out);
r = await go({ bound: true, methods: "html200" }, [], BOUND);
check("bound: /api/auth/methods as 200 HTML (a page in place of the API) fails the api check", onlyFails(r, "api", /expected \/api\/auth\/methods 200 JSON, got 200 text\/html/), r.out);
r = await go({ bound: true, methods: "noKeys" }, [], BOUND);
check("bound: /api/auth/methods as JSON without the expected keys fails the api check", onlyFails(r, "api", /no boolean wallet, email, google/), r.out);
r = await go({ bound: true, methods: "wrongType" }, [], BOUND);
check("bound: /api/auth/methods with a non-boolean key fails the api check", onlyFails(r, "api", /no boolean email:/), r.out);
r = await go({ bound: true, methods: "walletFalse" }, [], BOUND);
check("bound: wallet:false fails even when every method is boolean", onlyFails(r, "api", /wallet must be true/), r.out);
r = await go({ bound: true, methods: "cacheable" }, [], BOUND);
check("bound: /api/auth/methods without no-store fails the api check", onlyFails(r, "api", /not no-store \(cache-control: public, max-age=60\)/), r.out);

r = await go({ bound: true, release: OLD }, [], BOUND);
check("bound: /health reporting another Worker revision fails the api check, naming both",
  onlyFails(r, "api", new RegExp(`/health reports Worker release ${OLD}, expected ${SHA}`)) && hits["/health"] >= 2, r.out);
r = await go({ bound: true, release: null }, [], BOUND);
check("bound: /health reporting no release fails the api check", onlyFails(r, "api", /\/health reports Worker release null/), r.out);
r = await go({ bound: true, release: OLD }, [], [...BOUND, "--worker-sha", OLD]);
check("bound: --worker-sha names a Worker revision other than the site's", r.code === 0 && /PASS  api: API Worker b6a874afcfdc/.test(r.out), r.out);
r = await go({ bound: true }, [], [...BOUND, "--worker-sha", OLD]);
check("…and the site's own revision then fails", onlyFails(r, "api", new RegExp(`reports Worker release ${SHA}, expected ${OLD}`)), r.out);
r = await go({ bound: true, workerStaleFor: 2 }, [], ["--base", BASE, "--sha", SHA, "--api", "bound", "--local", "--deadline", "6"]);
check("bound: a Worker release that catches up within the deadline passes", r.code === 0 && hits["/health"] === 3, { code: r.code, hits: hits["/health"], out: r.out });
r = await go({ bound: true, healthType: "text/html" }, [], BOUND);
check("bound: /health ok:true served as text/html fails the api check", onlyFails(r, "api", /expected \/health 200 JSON ok:true, got 200 text\/html/), r.out);

r = await go({ head: "bare503" }, [], UNBOUND);
check("unbound: a HEAD 503 that is not the router's refusal is retried to the deadline, then fails the api check",
  onlyFails(r, "api", /HEAD \/card\/verify-pages: no settled answer .*last: HTTP 503 text\/html/) && hits["/card/verify-pages"] >= 2, { out: r.out, hits: hits["/card/verify-pages"] });
r = await go({ head: "cacheable503" }, [], UNBOUND);
check("unbound: a HEAD 503 JSON without no-store is not the router's refusal either", onlyFails(r, "api", /HEAD \/card\/verify-pages: no settled answer/), r.out);
// The other half of the rule: no-store, but a page rather than the router's JSON.
r = await go({ head: "htmlNoStore503" }, [], UNBOUND);
check("unbound: a HEAD 503 page that carries no-store is not the router's refusal either",
  onlyFails(r, "api", /HEAD \/card\/verify-pages: no settled answer .*last: HTTP 503 text\/html/) && hits["/card/verify-pages"] >= 2, { out: r.out, hits: hits["/card/verify-pages"] });
r = await go({ getRefusal: "html" }, [], UNBOUND);
check("unbound: a GET 503 whose body says api_not_bound but is served as text/html is not the router's refusal",
  onlyFails(r, "api", /GET \/onchain\/verify-pages → 503 api_not_bound as text\/html/), r.out);
r = await go({ getRefusal: "cacheable" }, [], UNBOUND);
check("unbound: a GET 503 api_not_bound JSON without no-store is not the router's refusal either",
  onlyFails(r, "api", /GET \/onchain\/verify-pages → 503 api_not_bound as application\/json, cache-control: public, max-age=60/), r.out);
r = await go({ notFoundType: JSON_T }, [], UNBOUND);
check("an unknown page answering 404 JSON (not the site's 404 page) fails the not-found check", onlyFails(r, "not-found", /expected 404 HTML, got 404 application\/json/), r.out);
r = await go({ dashboardType: "text/plain" }, [], UNBOUND);
check("a dashboard page served as text/plain fails the dashboard-noindex check", onlyFails(r, "dashboard-noindex", /expected 200 HTML, got 200 text\/plain/), r.out);
r = await go({ head: "unpaired" }, [], UNBOUND);
check("unbound: a HEAD 503 whose GET of the same path is not api_not_bound fails the api check",
  onlyFails(r, "api", /may be reaching an API: GET \/card\/verify-pages → 200/), r.out);

// ---- refused before any request (exit 2)
const refused = async (name, args) => { const x = await go({}, [], args); check(name, x.code === 2 && Object.keys(hits).length === 0, x); };
await refused("no --sha is refused", ["--base", BASE, "--api", "unbound", "--local"]);
await refused("an abbreviated --sha is refused", ["--base", BASE, "--sha", SHA.slice(0, 7), "--api", "unbound", "--local"]);
await refused("an abbreviated --worker-sha is refused", ["--base", BASE, "--sha", SHA, "--worker-sha", OLD.slice(0, 7), "--api", "bound", "--local"]);
await refused("neither --project nor --local is refused", ["--base", BASE, "--sha", SHA, "--api", "unbound"]);
await refused("a local URL with --project is refused", ["--base", BASE, "--sha", SHA, "--api", "unbound", "--project", "defiscoring-web"]);

const { targetProblem } = await import("../scripts/verify-pages-target.mjs");
const P = { project: "defiscoring-web" };
for (const ok of ["https://defiscoring-web.pages.dev", "https://3f2a9c1b.defiscoring-web.pages.dev", "https://pr-86.defiscoring-web.pages.dev"])
  check(`accepted target: ${ok}`, targetProblem(ok, P) === null, targetProblem(ok, P));
for (const bad of ["https://evil.example", "https://defiscoring-web.pages.dev.evil.example", "http://defiscoring-web.pages.dev",
  "https://other.pages.dev", "https://x.y.defiscoring-web.pages.dev", "https://main.defiscoring-web.pages.dev",
  "https://defiscoring-web.pages.dev/path", "https://user:pw@defiscoring-web.pages.dev", "https://defiscoring-web.pages.dev:8443",
  "https://pr-86.defiscoring-web.pages.dev?x=1"])
  check(`refused target: ${bad}`, targetProblem(bad, P) !== null, bad);
check("--local accepts only loopback http", targetProblem("http://127.0.0.1:8788", { local: true }) === null &&
  targetProblem("http://10.0.0.1:8788", { local: true }) !== null && targetProblem("https://127.0.0.1", { local: true }) !== null);

server.close();
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
