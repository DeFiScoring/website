// scripts/verify-pages.mjs against a local stand-in for a Pages deployment:
// what it refuses to run against, what it must fail, and the transient
// answers it must ride out within its deadline.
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

// A healthy unbound deployment; `faults` bends one behaviour per scenario.
let faults = {}, hits = {};
const SEC = { "strict-transport-security": "max-age=1", "content-security-policy": "default-src 'self'",
  "x-frame-options": "DENY", "x-content-type-options": "nosniff" };
const server = http.createServer((req, res) => {
  const p = req.url; hits[p] = (hits[p] || 0) + 1;
  const send = (status, type, body, h = {}) => { res.writeHead(status, { "content-type": type, ...SEC, ...h }); res.end(req.method === "HEAD" ? "" : body); };
  if (faults.flaky && hits[p] <= faults.flaky) return send(502, "text/html", "<html>bad gateway</html>");
  if (p === "/release.json") {
    const sha = faults.wrongSha ? OLD : faults.staleFor && hits[p] <= faults.staleFor ? OLD : SHA;
    return send(200, "application/json", JSON.stringify({ sha, head_sha: OLD }));
  }
  const dynamic = p === "/health" || (/^\/(api|onchain|badge|card|share)\//.test(p) && p !== "/badge/");
  if (dynamic) {
    if (faults.bound) return send(200, "application/json", JSON.stringify({ ok: true }));
    if (faults.edge503 && hits[p] <= faults.edge503) return send(503, "text/html", "<html>edge</html>");
    return send(503, "application/json", JSON.stringify({ error: "api_not_bound" }));
  }
  if (p === "/") return send(200, "text/html", "<html><title>DeFi Scoring</title></html>");
  if (p === "/pricing/" || p === "/badge/") return send(200, "text/html", "<html>page</html>");
  if (p === "/dashboard/score/") return send(200, "text/html", '<meta name="robots" content="noindex, nofollow">');
  if (faults.workerServed && p === "/_worker.js") return send(200, "text/javascript", "export default { fetch() {} }");
  if (faults.spaFallback && p === "/SECRETS.md") return send(200, "text/html", "<html>home</html>");
  return send(404, "text/html", "<html>404</html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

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

r = await go({ edge503: 1 });
check("an edge 503 that is not api_not_bound is retried, not accepted", r.code === 0 && hits["/health"] >= 2, { code: r.code, hits: hits["/health"] });

r = await go({ spaFallback: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("an internal path answered 200 HTML (SPA fallback) fails: 404 is required", r.code === 1 && /SECRETS\.md → 200/.test(r.out), r.out);

r = await go({ bound: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("an 'unbound' preview whose dynamic routes answer fails", r.code === 1 && /may be reaching an API/.test(r.out), r.out);

r = await go({}, [], ["--base", BASE, "--sha", SHA, "--api", "bound", "--local", "--deadline", "3"]);
check("--api bound against an unbound deployment fails, naming api_not_bound", r.code === 1 && /FAIL  api: \/health answered 503 api_not_bound/.test(r.out), r.out);

r = await go({ workerServed: true }, [], ["--base", BASE, "--sha", SHA, "--api", "unbound", "--local", "--deadline", "3"]);
check("a deployment serving the _worker.js source fails", r.code === 1 && /_worker\.js → 200/.test(r.out), r.out);

// ---- refused before any request (exit 2)
const refused = async (name, args) => { const x = await go({}, [], args); check(name, x.code === 2 && Object.keys(hits).length === 0, x); };
await refused("no --sha is refused", ["--base", BASE, "--api", "unbound", "--local"]);
await refused("an abbreviated --sha is refused", ["--base", BASE, "--sha", SHA.slice(0, 7), "--api", "unbound", "--local"]);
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
