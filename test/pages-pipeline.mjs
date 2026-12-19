// The Pages pipeline end to end, offline. The shell steps of
// .github/workflows/pages.yml run in order against local fixtures: a git
// checkout whose merge SHA differs from the PR head, the real Node build, the
// artifact hand-off, a stand-in `wrangler` that records what it was asked to
// upload, the deployment-record check, and scripts/verify-pages.mjs against
// the uploaded bytes served through the uploaded dist/_worker.js router, with
// the real API Worker (worker/index.js) behind its service binding.
//
// Proves: event SHA = build revision = release.json sha = Wrangler commit
// hash, and the uploaded tree's digest = the build's digest. Then the ways it
// must stop: fork and disabled previews (no upload), a missing credential, a
// wrong artifact (before upload), a record for another commit (after upload),
// an API binding where none may exist, a bound deployment whose dynamic
// routes answer a page, a redirect, an error or another Worker revision, and
// a www host that serves the site instead of redirecting to the apex.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import * as yaml from "js-yaml";
import { build } from "../scripts/build-site.mjs";
import { MATRIX, STAGES, runMatrix, apexProblem, judge, wwwExpectation } from "../scripts/pages-smoke-matrix.mjs";
import { routeFor } from "../functions-src/pages-router.js";
import { rcBranch, candidate, promoteCheck } from "../scripts/pages-promote.mjs";
import worker from "../worker/index.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const wf = yaml.load(fs.readFileSync(".github/workflows/pages.yml", "utf8"));
const step = (job, name) => {
  const s = wf.jobs[job].steps.find((x) => (x.name || "").startsWith(name) || x.id === name);
  if (!s) throw new Error(`pages.yml: no step ${job}/${name}`);
  return s.run;
};

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pages-pipeline-")));
const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
process.once("exit", cleanup);
const servers = new Set();
try {
const RUNNER_TEMP = path.join(TMP, "runner"), WS = path.join(TMP, "workspace"), LOG = path.join(TMP, "wrangler-calls.ndjson");
fs.mkdirSync(RUNNER_TEMP, { recursive: true });
fs.mkdirSync(path.join(WS, "node_modules/.bin"), { recursive: true });

// GitHub runs `bash --noprofile --norc -eo pipefail {0}`.
function runStep(script, env = {}, cwd = WS) {
  const out = path.join(TMP, "gh-output"), sum = path.join(TMP, "gh-summary");
  fs.writeFileSync(out, ""); fs.writeFileSync(sum, "");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: TMP, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, RUNNER_TEMP, GITHUB_WORKSPACE: WS,
      PAGES_PROJECT: "defiscoring-web", PAGES_PRODUCTION_BRANCH: "main", FAKE_WRANGLER_LOG: LOG, ...env },
  });
  const outputs = {};
  for (const l of fs.readFileSync(out, "utf8").split("\n").filter(Boolean)) outputs[l.slice(0, l.indexOf("="))] = l.slice(l.indexOf("=") + 1);
  return { code: r.status, outputs, log: (r.stdout || "") + (r.stderr || ""), summary: fs.readFileSync(sum, "utf8") };
}
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// Same tree digest as the workflow's `find | sort | sha256sum | sha256sum`.
function treeDigest(dir) {
  const files = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push(r);
    }
  })(dir, "");
  const lines = files.map((f) => `./${f}`).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((f) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex")}  ${f}\n`).join("");
  return crypto.createHash("sha256").update(lines).digest("hex");
}

// Stand-in for the lockfile Wrangler: refuses without a token, records the
// digest of the directory it was handed and the commit it was told, and writes
// the same `pages-deploy-detailed` record shape Wrangler 4 writes.
fs.writeFileSync(path.join(WS, "node_modules/.bin/wrangler"), `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const a = process.argv.slice(2), opt = (k) => { const i = a.indexOf(k); return i > -1 ? a[i + 1] : undefined; };
if (a[0] !== "pages" || a[1] !== "deploy") { console.error("fake wrangler: unexpected " + a.join(" ")); process.exit(3); }
if (!process.env.CLOUDFLARE_API_TOKEN) { console.error("fake wrangler: no token"); process.exit(4); }
const dir = path.resolve(a[2]), files = [];
(function walk(d, rel) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? rel + "/" + e.name : e.name;
  if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push("./" + r); } })(dir, "");
files.sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
const digest = crypto.createHash("sha256").update(files.map((f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex") + "  " + f + "\\n").join("")).digest("hex");
const project = opt("--project-name"), branch = opt("--branch"), commit = process.env.FAKE_WRANGLER_COMMIT || opt("--commit-hash");
fs.appendFileSync(process.env.FAKE_WRANGLER_LOG, JSON.stringify({ digest, project, branch, commit, noBundle: a.includes("--no-bundle"), cwd: process.cwd() }) + "\\n");
const rec = { type: "pages-deploy-detailed", version: 1, pages_project: project, deployment_id: "fake-" + digest.slice(0, 8) + "-" + branch,
  url: "https://" + digest.slice(0, 8) + "." + project + ".pages.dev", alias: branch === "main" ? null : "https://" + branch + "." + project + ".pages.dev",
  environment: branch === "main" ? "production" : "preview", production_branch: "main", deployment_trigger: { metadata: { commit_hash: commit } } };
fs.appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "wrangler-session", version: 1 }) + "\\n" + JSON.stringify(rec) + "\\n");
console.log("✨ Deployment complete! Take a peek over at " + rec.url);
`, { mode: 0o755 });

// ---- 1. checkout: PR head and GitHub's merge commit differ
const repo = path.join(TMP, "repo");
fs.mkdirSync(repo);
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
git("init", "-q"); fs.writeFileSync(path.join(repo, "f"), "head"); git("add", "f"); git("commit", "-qm", "PR head");
const HEAD = git("rev-parse", "HEAD");
fs.writeFileSync(path.join(repo, "f"), "merge"); git("commit", "-qam", "merge into base");
const MERGE = git("rev-parse", "HEAD");

const rev = runStep(step("build", "Build revision"), { EVENT_SHA: MERGE, PR_HEAD_SHA: HEAD }, repo);
check("checkout: build revision = event SHA (merge commit), PR head kept apart",
  rev.code === 0 && rev.outputs.revision === MERGE && rev.outputs.head_sha === HEAD && MERGE !== HEAD, rev);
const REVISION = rev.outputs.revision;

// ---- 2. build: the real Node build, stamped with the revision
// Built into this run's own temporary directory, not a fixed path in the
// checkout: two runs at once (or another suite's build walking the checkout)
// must not see each other's half-written tree. build() accepts an absolute
// output directory outside the checkout.
const DIST = path.join(TMP, "dist");
const OUT = DIST;
process.env.RELEASE_SHA = REVISION; process.env.RELEASE_HEAD_SHA = HEAD;
const built = await build({ out: OUT, time: "2026-12-10T00:00:00Z" });
delete process.env.RELEASE_SHA; delete process.env.RELEASE_HEAD_SHA;
check("build: written to this run's temporary directory, outside the checkout", built.out === DIST && fs.existsSync(path.join(DIST, "release.json")), { out: built.out, DIST });
fs.symlinkSync(DIST, path.join(WS, "dist"));
const rel = JSON.parse(fs.readFileSync(path.join(DIST, "release.json"), "utf8"));
check("release marker: release.json sha = build revision, head_sha = PR head", rel.sha === REVISION && rel.head_sha === HEAD, rel);
const dig = runStep(step("build", "Record artifact digest"));
const DIGEST = dig.outputs.digest;
check("artifact digest: the workflow's digest matches an independent recomputation", /^[0-9a-f]{64}$/.test(DIGEST) && DIGEST === treeDigest(DIST), { DIGEST });

// "Upload artifact" → "Download artifact": a byte copy into runner.temp/site.
const SITE = path.join(RUNNER_TEMP, "site");
const handOff = () => { fs.rmSync(SITE, { recursive: true, force: true }); fs.cpSync(DIST, SITE, { recursive: true }); };

// ---- 3. intent
const intent = (env) => runStep(step("intent", "Decide"), { SAME_REPO: "true", LABELLED: "true", ENABLED: "true", NUMBER: "467", STATE: "open", ...env }).outputs;
const req = intent({});
check("intent: same-repo PR + label + PAGES_PREVIEWS → requested, branch pr-467", req.mode === "requested" && req.branch === "pr-467", req);
const fork = intent({ SAME_REPO: "false" }), off = intent({ LABELLED: "false" });
check("intent: fork → `fork`, unlabelled → `disabled` (the preview job's `if` admits only `requested`)",
  fork.mode === "fork" && off.mode === "disabled" && wf.jobs.preview.if === "needs.intent.outputs.mode == 'requested'", { fork, off });

// The preview job, step by step, as the runner would run it: stop at the
// first failure, and skip a step whose `if:` is false (steps.<id>.outputs.*).
const { stepRuns } = await import("./lib/workflow-step.mjs");
const stepIf = (id) => wf.jobs.preview.steps.find((x) => x.id === id)?.if;
const TOKEN = "fake-token-never-printed";
const ARTIFACT_ID = "16413978355";
function previewJob({ token = TOKEN, digest = DIGEST, revision = REVISION, artifactId = ARTIFACT_ID, branch = req.branch, mutate, wranglerCommit } = {}) {
  handOff(); if (mutate) mutate(SITE);
  fs.rmSync(LOG, { force: true }); fs.rmSync(path.join(RUNNER_TEMP, "wrangler-output.ndjson"), { force: true });
  const seq = [
    ["artifact", step("preview", "artifact"), { DIGEST: digest, REVISION: revision, ARTIFACT_ID: artifactId }],
    ["credential", step("preview", "credential"), { CLOUDFLARE_API_TOKEN: token }],
    ["upload", step("preview", "upload"), { CLOUDFLARE_API_TOKEN: token, BRANCH: branch, REVISION: revision,
      WRANGLER_OUTPUT_FILE_PATH: path.join(RUNNER_TEMP, "wrangler-output.ndjson"), ...(wranglerCommit ? { FAKE_WRANGLER_COMMIT: wranglerCommit } : {}) }],
  ];
  const ran = {};
  for (const [id, script, env] of seq) {
    const lookup = (p) => { const m = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(p); if (!m) throw new Error(`pages-pipeline: no value for ${p}`); return ran[m[1]]?.outputs[m[2]] ?? ""; };
    if (!stepRuns(stepIf(id), { failed: false, lookup })) { ran[id] = { skipped: true, outputs: {}, log: "", summary: "" }; continue; }
    const r = runStep(script, env, id === "upload" ? RUNNER_TEMP : WS);
    ran[id] = r;
    if (r.code !== 0) return { failedAt: id, ran, calls: calls() };
  }
  if (ran.upload.skipped) return { failedAt: null, ran, calls: calls(), uploaded: false };
  // verify-preview: the record check (a secretless job, PR code)
  const meta = runStep(step("verify-preview", "meta"), { DEPLOY_RECORD: ran.upload.outputs.record, BRANCH: branch, REVISION: revision },
    path.resolve("."));
  ran.meta = meta;
  return { failedAt: meta.code === 0 ? null : "post-upload", ran, calls: calls() };
}

// ---- 4. requested same-repo preview: every identity agrees
const ok = previewJob();
const call = ok.calls[0] || {};
check("preview: artifact check, preflight, upload and record check all pass", ok.failedAt === null, ok.failedAt && ok.ran[ok.failedAt]?.log);
check("upload subject: Wrangler was handed exactly the build's tree (digest equal)", ok.calls.length === 1 && call.digest === DIGEST, call);
check("upload subject: commit hash = build revision, branch pr-467, --no-bundle, outside the checkout",
  call.commit === REVISION && call.branch === "pr-467" && call.noBundle && call.project === "defiscoring-web" && fs.realpathSync(call.cwd) === fs.realpathSync(RUNNER_TEMP), call);
check("record: immutable URL and alias come from the validated record",
  /^url=https:\/\/[0-9a-f]{8}\.defiscoring-web\.pages\.dev$/m.test(Object.entries(ok.ran.meta?.outputs || {}).map(([k, v]) => `${k}=${v}`).join("\n")) &&
    ok.ran.meta.outputs.alias === "https://pr-467.defiscoring-web.pages.dev", ok.ran.meta?.outputs);
check("the token never reaches a log or summary", Object.values(ok.ran).every((r) => !r.log.includes(TOKEN) && !r.summary.includes(TOKEN)));

// ---- 5. must stop
let r = previewJob({ token: "" });
check("missing credential: not-configured (#134) — the preflight names pages-preview, the upload is skipped, Wrangler never runs",
  r.failedAt === null && r.uploaded === false && r.ran.credential.outputs.configured === "false" && /'pages-preview' environment/.test(r.ran.credential.log) &&
    r.ran.upload.skipped && r.calls.length === 0, { at: r.failedAt, calls: r.calls.length, configured: r.ran.credential?.outputs });
r = previewJob({ mutate: (d) => fs.appendFileSync(path.join(d, "index.html"), "<!-- changed after the build -->") });
check("wrong artifact (bytes changed after the build): stops pre-upload, Wrangler never runs",
  r.failedAt === "artifact" && /artifact digest/.test(r.ran.artifact.log) && r.calls.length === 0, { at: r.failedAt, calls: r.calls.length });
// A different build whose digest is self-consistent: only the marker betrays it.
handOff(); fs.writeFileSync(path.join(SITE, "release.json"), JSON.stringify({ sha: HEAD }));
const relabelled = treeDigest(SITE);
r = previewJob({ mutate: (d) => fs.writeFileSync(path.join(d, "release.json"), JSON.stringify({ sha: HEAD })), digest: relabelled });
check("wrong artifact (a build of another commit, consistent digest): stops pre-upload on the release marker",
  r.failedAt === "artifact" && /release\.json says/.test(r.ran.artifact.log) && r.calls.length === 0, { at: r.failedAt, log: r.ran.artifact?.log });
r = previewJob({ digest: "" });
check("missing digest output: stops pre-upload", r.failedAt === "artifact" && r.calls.length === 0, r.failedAt);
r = previewJob({ artifactId: "" });
check("no artifact id from the build → refused at the artifact check, Wrangler never called", r.failedAt === "artifact" && r.calls.length === 0, { failedAt: r.failedAt, calls: r.calls.length });
check("the artifact check names revision, artifact id and digest before the upload step runs",
  ok.ran.artifact.log.includes(`source revision ${REVISION} · Actions artifact ${ARTIFACT_ID} · digest ${DIGEST}`) && ok.ran.artifact.summary.includes(ARTIFACT_ID), ok.ran.artifact.log);
r = previewJob({ branch: "main" });
check("a preview aimed at the production branch: refused before Wrangler runs", r.failedAt === "upload" && r.calls.length === 0, { at: r.failedAt, calls: r.calls.length });
r = previewJob({ wranglerCommit: HEAD });
check("an upload recorded against another commit (the PR head): rejected post-upload, nothing smoke-tested",
  r.failedAt === "post-upload" && /expected the build revision/.test(r.ran.meta.log) && !("url" in r.ran.meta.outputs), r.ran.meta?.log);

// ---- 6. serve the uploaded bytes through the uploaded router; verify
handOff();
const router = (await import(path.join(SITE, "_worker.js"))).default;
const TYPES = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".xml": "application/xml", ".txt": "text/plain",
  ".css": "text/css", ".js": "application/javascript", ".svg": "image/svg+xml" };
function asset(req) {
  const p = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, "");
  const cands = p === "" ? ["index.html"] : p.endsWith("/") ? [p + "index.html"] : [p, p + "/index.html"];
  // Pages never serves the advanced-mode worker itself.
  const hit = cands.find((c) => c !== "_worker.js" && fs.existsSync(path.join(SITE, c)) && fs.statSync(path.join(SITE, c)).isFile());
  const f = hit || "404.html";
  return new Response(req.method === "HEAD" ? null : fs.readFileSync(path.join(SITE, f)),
    { status: hit ? 200 : 404, headers: { "content-type": TYPES[path.extname(f)] || "application/octet-stream" } });
}
// The API binding is the real Worker, deployed from the build revision. Its
// own assets binding is the single-page fallback production has today, and
// counts its calls: a probe that lands there was not routed by the Worker.
// `apiFault` replaces the Worker's answer for one scenario.
let workerFallbacks = 0, apiFault = null, workerRelease = REVISION;
const workerAssets = { fetch: async (req) => { workerFallbacks++; return new Response(req.method === "HEAD" ? null : fs.readFileSync(path.join(SITE, "index.html")),
  { headers: { "content-type": "text/html; charset=utf-8" } }); } };
const workerFetch = (req) => worker.fetch(req, { RELEASE_SHA: workerRelease, ASSETS: workerAssets }, { waitUntil() {} });
const realApi = { fetch: async (req) => (apiFault ? apiFault(req) : workerFetch(req)) };
async function serveWith(env) {
  const s = http.createServer(async (req, res) => {
    const r = await router.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method }), { ASSETS: { fetch: async (q) => asset(q) }, ...env });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await r.arrayBuffer()));
  });
  servers.add(s);
  await new Promise((ok, reject) => { s.once("error", reject); s.listen(0, "127.0.0.1", ok); });
  return s;
}
// A CLI run beside the fixture server (async: the server shares this process).
function cli(script, args) {
  return new Promise((ok) => {
    const c = spawn(process.execPath, [script, ...args], { env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
    let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => ok({ code, out }));
  });
}
const verify = (port, api, sha = REVISION, extra = []) =>
  cli("scripts/verify-pages.mjs", ["--base", `http://127.0.0.1:${port}`, "--sha", sha, "--api", api, "--local", "--deadline", "8", ...extra]);
let srv = await serveWith({});
const port = srv.address().port;
let v = await verify(port, "unbound");
check("unbound preview: the uploaded bytes + router verify (release, pages, headers, 404s, 503 api_not_bound)", v.code === 0, v.out);
v = await verify(port, "bound");
check("unbound deployment checked as `bound`: fails on api_not_bound", v.code === 1 && /api_not_bound/.test(v.out), v.out);
let m = await runMatrix(`http://127.0.0.1:${port}`, "pages_unbound", { tries: 1 });
check("smoke matrix, pages_unbound: every row as expected on the uploaded bytes", m.every((x) => x.ok), m.filter((x) => !x.ok));
m = await runMatrix(`http://127.0.0.1:${port}`, "pages_bound", { tries: 1 });
check("smoke matrix, pages_bound against an unbound deployment: exactly the Worker-owned rows fail",
  JSON.stringify(m.filter((x) => !x.ok).map((x) => x.id)) === JSON.stringify(MATRIX.rows.filter((r) => r.owner === "worker").map((r) => r.id)), m.filter((x) => !x.ok));
v = await verify(port, "unbound", HEAD);
check("verifying against the PR head instead of the build revision fails the release check", v.code === 1 && /FAIL  release/.test(v.out), v.out);
srv.close();
srv = await serveWith({ API: realApi });
const bound = srv.address().port, boundBase = `http://127.0.0.1:${bound}`;
v = await verify(bound, "unbound");
check("a preview that has an API binding fails the isolation check", v.code === 1 && /may be reaching an API/.test(v.out), v.out);
v = await verify(bound, "bound");
check("with the service binding, `bound` verification passes (the production target state)",
  v.code === 0 && /PASS  api: API Worker [0-9a-f]{12} answers \/health and \/api\/auth\/methods, and 5 badge, onchain, card and share reads/.test(v.out), v.out);
m = await runMatrix(boundBase, "pages_bound", { tries: 1 });
check("smoke matrix, pages_bound: every row as expected with the service binding", m.every((x) => x.ok), m.filter((x) => !x.ok));
let c = await cli("scripts/pages-smoke-matrix.mjs", ["--stage", "pages_bound", "--base", boundBase, "--local"]);
check("smoke matrix CLI, pages_bound with the service binding: exit 0", c.code === 0 && !/^FAIL/m.test(c.out), c.out);
// Everything above reached the Worker through the binding: the verifier's
// six unbound probes, its two bound probes and every Worker-owned matrix row.
check("no verifier probe and no matrix row lands on the Worker's static fallback (each is a route the Worker has)", workerFallbacks === 0, workerFallbacks);
const unknown = await fetch(`${boundBase}/api/definitely-not-a-route`);
check("an unknown API route returns JSON 404 without reaching the Worker's assets",
  unknown.status === 404 && unknown.headers.get("content-type")?.startsWith("application/json") &&
  (await unknown.json()).error === "not_found" && workerFallbacks === 0, [unknown.status, workerFallbacks]);

// The matrix states what the Worker answers, for the apex today as for Pages.
const WORKER_ROWS = MATRIX.rows.filter((x) => x.owner === "worker");
const direct = [], fellBack = [];
const answer = async (res, row) => [res.status, (res.headers.get("content-type") || "").split(";")[0], row.method === "HEAD" ? "" : await res.text()];
for (const row of WORKER_ROWS) {
  const before = workerFallbacks;
  const res = await workerFetch(new Request(`https://${MATRIX.hosts.apex}${row.path}`, { method: row.method }));
  const problem = judge(row.worker_today, ...await answer(res, row));
  if (problem) direct.push(`${row.id}: ${problem}`);
  if (workerFallbacks > before) fellBack.push(row.id);
}
check("smoke matrix, worker_today: each Worker-owned row is what worker/index.js answers", direct.length === 0, direct);
// Asked of the Worker directly, with no router in front: production routes
// only GET for /badge/*.svg, so the HEAD row is the home page from its assets.
// The matrix states that answer; no other row may be one.
check("smoke matrix, worker_today: the HEAD row, and only it, is answered by the Worker's static fallback (the stated production deviation)",
  JSON.stringify(fellBack) === JSON.stringify(["badge-svg-head"]) && fellBack.length === WORKER_ROWS.filter((x) => x.method === "HEAD").length, fellBack);
// What the Worker answers for a path it does not route: the home page while
// it has its assets binding, 404 text/plain "Not found" once that is removed
// (retirement step R2). No row may state either as its expected answer.
const unrouted = [];
for (const [binding, env] of [["with its assets binding", { RELEASE_SHA: REVISION, ASSETS: workerAssets }], ["without it", { RELEASE_SHA: REVISION }]]) {
  for (const row of WORKER_ROWS) {
    const res = await worker.fetch(new Request(`https://${MATRIX.hosts.apex}/no-such-route/smoke`, { method: row.method }), env, { waitUntil() {} });
    const got = await answer(res, row);
    for (const stage of ["worker_today", "pages_bound"]) {
      if (stage === "worker_today" && fellBack.includes(row.id) && env.ASSETS) continue;   // the stated deviation above
      if (judge(row[stage], ...got) === null) unrouted.push(`${row.id} ${stage} ${binding}: passes on ${got[0]} ${got[1]}`);
    }
  }
}
check("smoke matrix: no Worker-owned row passes on the Worker's answer for an unrouted path, with its assets binding or without", unrouted.length === 0, unrouted);

// ---- 6b. a bound deployment that does not answer as the API Worker
const page = (status, headers = {}) => async () => new Response(status === 301 ? null : "<html><title>DeFi Scoring</title></html>", { status, headers: { "content-type": "text/html", ...headers } });
const FAULTS = [["a 404 page", page(404)], ["a 200 page", page(200)], ["a 301 redirect", page(301, { location: "https://www.example/" })], ["a 500 page", page(500)]];
const failedIds = (rows) => JSON.stringify(rows.filter((x) => !x.ok).map((x) => x.id));
const workerIds = JSON.stringify(WORKER_ROWS.map((x) => x.id));
for (const [what, fault] of FAULTS) {
  apiFault = fault;
  m = await runMatrix(boundBase, "pages_bound", { tries: 1 });
  check(`smoke matrix, pages_bound: Worker-owned rows answering ${what} fail, Pages-owned rows pass`, failedIds(m) === workerIds, m.filter((x) => !x.ok));
}
// The CLI retries a 5xx three times per row; the three quick faults show its exit code.
for (const [what, fault] of FAULTS.slice(0, 3)) {
  apiFault = fault;
  c = await cli("scripts/pages-smoke-matrix.mjs", ["--stage", "pages_bound", "--base", boundBase, "--local"]);
  check(`smoke matrix CLI, pages_bound: exit 1 when the Worker-owned rows answer ${what}`,
    c.code === 1 && WORKER_ROWS.every((x) => new RegExp(`^FAIL  ${x.id} `, "m").test(c.out)) && (c.out.match(/^FAIL/gm) || []).length === WORKER_ROWS.length, c.out);
}
// The Worker itself, with only its unrouted-path fallback in place of one
// route: what `GET /api/v1/status` was, a home page with a 200.
apiFault = async (req) => (new URL(req.url).pathname === "/api/auth/methods" ? workerAssets.fetch(req) : workerFetch(req));
v = await verify(bound, "bound");
check("bound verification fails when the API probe is answered by the Worker's static fallback",
  v.code === 1 && /FAIL  api: expected \/api\/auth\/methods 200 JSON, got 200 text\/html/.test(v.out), v.out);
// The same for the other Worker routes the bound verifier reads (#552): the
// real Worker, with its static fallback answering the badge, or a 500 page
// answering the share page.
apiFault = async (req) => (new URL(req.url).pathname.startsWith("/badge/") ? workerAssets.fetch(req) : workerFetch(req));
v = await verify(bound, "bound");
check("bound verification fails when the badge is answered by the Worker's static fallback (GET and HEAD named)",
  v.code === 1 && /FAIL  api: not the API Worker's answer: GET \/badge\/0x0{40}\.svg → 200 text\/html, expected 200 image\/svg\+xml; HEAD \/badge\/0x0{40}\.svg → 200 text\/html/.test(v.out), v.out);
apiFault = async (req) => (new URL(req.url).pathname.startsWith("/share/") ? page(500)() : workerFetch(req));
v = await cli("scripts/verify-pages.mjs", ["--base", boundBase, "--sha", REVISION, "--api", "bound", "--local", "--deadline", "3"]);
check("bound verification fails when the share page answers a 500 page", v.code === 1 && /FAIL  api: .*GET \/share\/0x0{40}: no settled answer .*HTTP 500 text\/html/.test(v.out), v.out);
apiFault = null;
workerRelease = HEAD;
v = await cli("scripts/verify-pages.mjs", ["--base", boundBase, "--sha", REVISION, "--api", "bound", "--local", "--deadline", "2"]);
check("bound verification fails when the Worker was deployed from another commit",
  v.code === 1 && new RegExp(`FAIL  api: /health reports Worker release ${HEAD}, expected ${REVISION}`).test(v.out), v.out);
v = await verify(bound, "bound", REVISION, ["--worker-sha", HEAD]);
check("…and passes when that commit is the stated --worker-sha", v.code === 0, v.out);
workerRelease = REVISION;
srv.close();

// ---- 6c. the www host: not a stage. Every row is one 301 to the same path
// and query on the apex, from the uploaded router as from the Worker today.
const WWW = `https://${MATRIX.hosts.www}`, APEX = `https://${MATRIX.hosts.apex}`;
const pagesAssets = { fetch: async (q) => asset(q) };
const viaRouter = (env) => (url, init) => router.fetch(new Request(url, { method: init.method }), { ASSETS: pagesAssets, ...env });
const viaWorker = (url, init) => workerFetch(new Request(url, { method: init.method }));
const www = (stage, fetchImpl) => runMatrix(WWW, stage, { tries: 1, fetchImpl });
m = await www("pages_bound", viaRouter({ API: realApi }));
check("smoke matrix on www, uploaded router with the service binding: every row is a 301 to the apex, same path and query",
  m.length === MATRIX.rows.length && m.every((x) => x.ok && x.status === 301 && x.req.endsWith("?" + MATRIX.www.query)), m.filter((x) => !x.ok));
m = await www("pages_unbound", viaRouter({}));
check("smoke matrix on www, uploaded router with no binding: every row passes the same rule", m.every((x) => x.ok && x.status === 301), m.filter((x) => !x.ok));
m = await www("worker_today", viaWorker);
check("smoke matrix on www, worker_today: the same rule is what worker/index.js answers on its www route", m.every((x) => x.ok && x.status === 301), m.filter((x) => !x.ok));
// A router with no host check: static paths go to the assets, the rest to
// the Worker, which still redirects. Pages-owned rows are a second copy.
const noHostCheck = (url, init) => {
  const req = new Request(url, { method: init.method });
  return routeFor(req.method, new URL(url).pathname) === "api" ? realApi.fetch(req) : asset(req);
};
m = await www("pages_bound", noHostCheck);
const copied = m.filter((x) => !x.ok);
check("smoke matrix on www: a router that serves static paths on www fails every Pages-owned row, naming the redirect it expected",
  JSON.stringify(copied.map((x) => x.id)) === JSON.stringify(MATRIX.rows.filter((x) => x.owner === "pages").map((x) => x.id)) &&
    copied[0].problem === `expected 301 → ${APEX}/?${MATRIX.www.query}, got 200 text/html`, copied.map((x) => [x.id, x.problem]));
// www answering exactly as the apex does: right for a stage, wrong for www.
m = await www("pages_bound", (url, init) => viaRouter({ API: realApi })(url.replace(WWW, APEX), init));
check("smoke matrix on www: a www host that answers as the apex does (every stage answer correct) fails every row",
  m.length === MATRIX.rows.length && m.every((x) => !x.ok), m.filter((x) => x.ok).map((x) => x.id));
const pricing = MATRIX.rows.find((x) => x.id === "pricing"), rule = wwwExpectation(WWW, pricing);
const wwwVerdicts = [
  ["the stated redirect", judge(rule.expect, 301, "", "", `${APEX}/pricing/?${MATRIX.www.query}`) === null],
  ["a redirect that drops the query", judge(rule.expect, 301, "", "", `${APEX}/pricing/`) !== null],
  ["a redirect to the apex home page", judge(rule.expect, 301, "", "", `${APEX}/`) !== null],
  ["a redirect to another host", judge(rule.expect, 301, "", "", `https://example.com/pricing/?${MATRIX.www.query}`) !== null],
  ["a redirect back to www", judge(rule.expect, 301, "", "", `${WWW}/pricing/?${MATRIX.www.query}`) !== null],
  ["a 301 with no Location", judge(rule.expect, 301, "", "", null) !== null],
  ["a temporary redirect", judge(rule.expect, 302, "", "", `${APEX}/pricing/?${MATRIX.www.query}`) !== null],
  ["the page itself", judge(rule.expect, 200, "text/html", "<html>", null) !== null],
];
check("smoke matrix www rule: only a 301 with the exact apex Location passes", rule.path === `/pricing/?${MATRIX.www.query}` && wwwVerdicts.every(([, ok]) => ok),
  wwwVerdicts.filter(([, ok]) => !ok).map(([n]) => n));
check("smoke matrix www rule: applies to the www host only (apex, pages.dev, a preview alias and localhost keep their stage)",
  MATRIX.www.status === 301 && /^[a-z0-9=&]+$/.test(MATRIX.www.query) &&
    [APEX, "https://defiscoring-web.pages.dev", "https://pr-467.defiscoring-web.pages.dev", "http://127.0.0.1:8788"].every((b) => wwwExpectation(b, pricing) === null));

// #552: a HEAD refusal requires the same-path GET proof and no-store on both.
const unboundFetch = viaRouter({});
for (const fault of ["cacheable-head", "unpaired-get", "cacheable-get"]) {
  const rows = await runMatrix(APEX, "pages_unbound", { tries: 1, fetchImpl: async (url, init) => {
    if (new URL(url).pathname === "/badge/0x0000000000000000000000000000000000000000.svg") {
      if (fault === "cacheable-head" && init.method === "HEAD") return new Response(null, { status: 503, headers: { "content-type": "application/json" } });
      if (fault === "unpaired-get" && init.method === "GET") return new Response("{}", { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      if (fault === "cacheable-get" && init.method === "GET") return new Response('{"error":"api_not_bound"}', { status: 503, headers: { "content-type": "application/json" } });
    }
    return unboundFetch(url, init);
  } });
  check(`matrix rejects ${fault} on the HEAD isolation row`, rows.find((x) => x.id === "badge-svg-head")?.ok === false, rows.filter((x) => !x.ok));
}
let headAttempts = 0;
const settled = await runMatrix(APEX, "pages_unbound", { tries: 2, fetchImpl: async (url, init) => {
  if (init.method === "HEAD" && ++headAttempts === 1) return new Response(null, { status: 503, headers: { "content-type": "text/html" } });
  return unboundFetch(url, init);
} });
check("matrix retries an unidentified HEAD edge 503 before requiring paired GET proof", headAttempts === 2 && settled.every((x) => x.ok), settled.filter((x) => !x.ok));
const methodsExpectation = MATRIX.rows.find((x) => x.id === "auth-methods").pages_bound;
check("matrix requires wallet:true and no-store on authentication methods",
  judge(methodsExpectation, 200, "application/json", '{"wallet":false,"email":false,"google":false}', null, new Headers({"cache-control":"no-store"})) !== null &&
  judge(methodsExpectation, 200, "application/json", '{"wallet":true,"email":false,"google":false}') !== null);

// ---- 7. the matrix itself: read-only, ownership derived from the router
check("smoke matrix: every row is GET or HEAD (read-only)", MATRIX.rows.every((r) => ["GET", "HEAD"].includes(r.method)));
check("smoke matrix: ids are unique and every row states all three stages",
  new Set(MATRIX.rows.map((r) => r.id)).size === MATRIX.rows.length && MATRIX.rows.every((r) => STAGES.every((st) => r[st])));
const misowned = MATRIX.rows.filter((r) => (routeFor(r.method, r.path) === "api" ? "worker" : "pages") !== r.owner);
check("smoke matrix: each row's owner is what pages-router routeFor() decides", misowned.length === 0, misowned.map((r) => r.id));
check("smoke matrix: every API prefix and /health has a Worker-owned row",
  ["/health", "/api/", "/onchain/", "/badge/0x", "/card/", "/share/"].every((p) => MATRIX.rows.some((r) => r.owner === "worker" && r.path.startsWith(p))));
// A Worker-owned row never passes on "some answer": where the Worker is
// reached it states one status and one content type, and neither a redirect
// nor just a page. A row for a Worker-rendered page also states a body
// marker; a HEAD answer has no body, so a marker is only for GET, and the
// HEAD row's worker_today answer is the stated deviation (the fallback page).
const exact = (e) => Number.isInteger(e.status) && typeof e.type === "string" && !(e.status >= 300 && e.status < 400);
const marked = (e) => e.type !== "text/html" || (typeof e.contains === "string" && e.contains.length >= 16);
const loose = MATRIX.rows.filter((r) => r.owner === "worker" &&
  !(exact(r.pages_bound) && marked(r.pages_bound) && exact(r.worker_today) && (r.method === "HEAD" || marked(r.worker_today))));
check("smoke matrix: every Worker-owned row states an exact status and content type where the Worker answers, and a body marker where that is a page", loose.length === 0, loose.map((r) => r.id));
check("smoke matrix: a body marker, an error name or a json form is only stated for GET (a HEAD answer has no body)",
  MATRIX.rows.every((r) => r.method === "GET" || STAGES.every((st) => !("contains" in r[st]) && !("error" in r[st]) && !("json" in r[st]))),
  MATRIX.rows.filter((r) => r.method !== "GET").map((r) => r.id));
const J = { status: 200, type: "application/json" };
const verdicts = [
  ["the stated answer", judge(J, 200, "application/json", "{}") === null],
  ["a 404 page", judge(J, 404, "text/html", "<html>") !== null],
  ["a 200 page", judge(J, 200, "text/html", "<html>") !== null],
  ["a 301", judge(J, 301, "", "") !== null],
  ["a 500 page", judge(J, 500, "text/html", "<html>") !== null],
  ["503 api_not_bound", judge(J, 503, "application/json", '{"error":"api_not_bound"}') !== null],
  ["the right status and type with another error", judge({ status: 400, type: "application/json", error: "Invalid wallet address" }, 400, "application/json", '{"error":"other"}') !== null],
  ["a HEAD answer of another type", judge({ status: 200, type: "image/svg+xml" }, 200, "text/html", "") !== null],
  ["a page holding the stated marker", judge({ status: 200, type: "text/html", contains: "/card/x.svg" }, 200, "text/html", '<meta content="https://h/card/x.svg">') === null],
  ["another page of the same status and type", judge({ status: 200, type: "text/html", contains: "/card/x.svg" }, 200, "text/html", "<html><title>DeFi Scoring</title></html>") !== null],
  ["the retired {api: true} form, whatever answers", judge({ api: true }, 200, "application/json", "{}") !== null && judge({ api: true }, 404, "text/html", "") !== null],
];
check("smoke matrix judge: only the stated status and content type pass", verdicts.every(([, ok]) => ok), verdicts.filter(([, ok]) => !ok).map(([n]) => n));
// Bodies (#552): the right status and content type are not enough where the
// body can tell the Worker's answer from another one.
const ROW = Object.fromEntries(MATRIX.rows.map((r) => [r.id, r]));
const bodyForm = (e) => typeof e.contains === "string" || typeof e.error === "string" || (e.json && Object.keys(e.json).length > 0);
check("smoke matrix, pages_bound: every Worker-owned GET row states a body form (json, contains or error)",
  WORKER_ROWS.every((r) => r.method !== "GET" || bodyForm(r.pages_bound)), WORKER_ROWS.filter((r) => r.method === "GET" && !bodyForm(r.pages_bound)).map((r) => r.id));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="DeFi Score — no scan yet"></svg>';
const NO_STORE_HEADERS = new Headers({ "cache-control": "no-store" });
const bodyVerdicts = [
  ["bound health: the Worker's answer", judge(ROW.health.pages_bound, 200, "application/json", JSON.stringify({ ok: true, release: REVISION })) === null],
  ["bound health: {}", judge(ROW.health.pages_bound, 200, "application/json", "{}") !== null],
  ["bound health: ok:false", judge(ROW.health.pages_bound, 200, "application/json", '{"ok":false,"release":null}') !== null],
  ["bound health: ok:true, no release", judge(ROW.health.pages_bound, 200, "application/json", '{"ok":true}') !== null],
  ["bound health: ok:true, an abbreviated release", judge(ROW.health.pages_bound, 200, "application/json", JSON.stringify({ ok: true, release: REVISION.slice(0, 7) })) !== null],
  ["bound health: ok:\"true\" (a string)", judge(ROW.health.pages_bound, 200, "application/json", JSON.stringify({ ok: "true", release: REVISION })) !== null],
  ["bound health: a JSON array", judge(ROW.health.pages_bound, 200, "application/json", "[]") !== null],
  ["bound health: not JSON", judge(ROW.health.pages_bound, 200, "application/json", "ok") !== null],
  ["bound auth-methods: the Worker's answer", judge(ROW["auth-methods"].pages_bound, 200, "application/json", '{"wallet":true,"email":false,"google":false}', null, NO_STORE_HEADERS) === null],
  ["bound auth-methods: {\"error\"}", judge(ROW["auth-methods"].pages_bound, 200, "application/json", '{"error":"x"}') !== null],
  ["bound auth-methods: a key that is not a boolean", judge(ROW["auth-methods"].pages_bound, 200, "application/json", '{"wallet":"yes","email":false,"google":false}') !== null],
  ["bound badge-svg: an SVG", judge(ROW["badge-svg"].pages_bound, 200, "image/svg+xml", SVG) === null],
  ["bound badge-svg: an SVG-typed HTML body", judge(ROW["badge-svg"].pages_bound, 200, "image/svg+xml", "<!doctype html><html><title>DeFi Scoring</title></html>") !== null],
  ["bound card: an SVG-typed HTML body", judge(ROW.card.pages_bound, 400, "image/svg+xml", "<html>bad request</html>") !== null],
  ["bound card: an empty SVG-typed body", judge(ROW.card.pages_bound, 400, "image/svg+xml", "") !== null],
  ["unbound health: the router's 503 JSON refusal", judge(ROW.health.pages_unbound, 503, "application/json", '{"error":"api_not_bound"}', null, NO_STORE_HEADERS) === null],
  ["unbound health: a 503 page (text/html) carrying api_not_bound", judge(ROW.health.pages_unbound, 503, "text/html", '{"error":"api_not_bound"}') !== null],
  ...WORKER_ROWS.filter((r) => r.method === "GET").map((r) => [`unbound ${r.id}: a 503 text/html refusal body`, judge(r.pages_unbound, 503, "text/html", '{"error":"api_not_bound"}') !== null]),
  ["an unknown json form fails rather than passing", judge({ status: 200, type: "application/json", json: { ok: { exists: true } } }, 200, "application/json", '{"ok":true}') !== null],
];
check("smoke matrix judge: a body the Worker would not answer fails even with the stated status and type",
  bodyVerdicts.every(([, ok]) => ok), bodyVerdicts.filter(([, ok]) => !ok).map(([n]) => n));

// Unbound, a 503 alone is any edge error. A GET row names the router's
// api_not_bound; a HEAD row has no body, so it states the router's JSON type.
const isolated = (r) => r.pages_unbound.status === 503 &&
  r.pages_unbound.type === "application/json" && (r.method === "HEAD" || r.pages_unbound.error === "api_not_bound");
check("smoke matrix: every Worker-owned row is isolated when unbound (503 application/json, and api_not_bound for GET)",
  WORKER_ROWS.every(isolated), WORKER_ROWS.filter((r) => !isolated(r)).map((r) => r.id));
const headRow = WORKER_ROWS.find((r) => r.method === "HEAD");
check("smoke matrix, pages_unbound: the HEAD row passes on the router's 503 JSON and fails on a 503 page",
  judge(headRow.pages_unbound, 503, "application/json", "", null, NO_STORE_HEADERS) === null && judge(headRow.pages_unbound, 503, "text/html", "") !== null, headRow.pages_unbound);
check("smoke matrix: --apex accepts only the apex/www over https",
  apexProblem("https://defiscoring.com") === null && apexProblem("https://www.defiscoring.com") === null &&
    apexProblem("http://defiscoring.com") && apexProblem("https://defiscoring.com.evil.example") && apexProblem("https://defiscoring.com/x"));
const refusedCli = spawnSync(process.execPath, ["scripts/pages-smoke-matrix.mjs", "--stage", "pages_bound", "--base", "https://example.com", "--apex"], { encoding: "utf8" });
check("smoke matrix CLI refuses a host outside the matrix (exit 2)", refusedCli.status === 2 && /refusing target/.test(refusedCli.stderr), refusedCli.stderr);

// ---- 8. verify-then-promote (#81): scripts/pages-promote.mjs on this build
// On a push to main the artifact goes first to the release-candidate branch
// rc-<sha12>, is verified there, and only then is the SAME artifact uploaded
// to the production branch. Here: the rules, with the real build, the
// stand-in Wrangler and the real record check and verifier.
{
  const node = (args, env = {}) => spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  const RC = rcBranch(REVISION);
  let b = node(["scripts/pages-promote.mjs", "branch", "--revision", REVISION]);
  check("promote: the candidate branch is rc-<first 12 hex of the build revision>", b.status === 0 && b.stdout.trim() === `branch=rc-${REVISION.slice(0, 12)}` && RC === `rc-${REVISION.slice(0, 12)}`, b);
  b = node(["scripts/pages-promote.mjs", "branch", "--revision", REVISION.slice(0, 12)]);
  check("promote: an abbreviated revision gets no candidate branch (exit 2)", b.status === 2 && !b.stdout.includes("branch="), b);
  const deploy = (branch, mutate) => {
    handOff(); if (mutate) mutate(SITE);
    const out = path.join(RUNNER_TEMP, `wrangler-${branch}.ndjson`); fs.rmSync(out, { force: true }); fs.rmSync(LOG, { force: true });
    const w = spawnSync(path.join(WS, "node_modules/.bin/wrangler"), ["pages", "deploy", "site", "--project-name", "defiscoring-web", "--branch", branch, "--no-bundle", "--commit-hash", REVISION],
      { cwd: RUNNER_TEMP, encoding: "utf8", env: { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: TOKEN, WRANGLER_OUTPUT_FILE_PATH: out, FAKE_WRANGLER_LOG: LOG } });
    const record = fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.type === "pages-deploy-detailed").pop() : null;
    return { code: w.status, record, call: calls()[0] };
  };
  // 1. candidate upload + its record (verify-rc's first step)
  const up = deploy(RC);
  const meta = node(["scripts/pages-deploy-meta.mjs", "--project", "defiscoring-web", "--environment", "preview", "--branch", RC, "--revision", REVISION], { DEPLOY_RECORD: JSON.stringify(up.record) });
  const M = Object.fromEntries(meta.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  check("promote: the candidate upload is a preview deployment on rc-<sha12> of the build's exact tree, and its record passes",
    up.code === 0 && up.call.branch === RC && up.call.digest === DIGEST && meta.status === 0 && /^https:\/\/[0-9a-f]{8}\.defiscoring-web\.pages\.dev$/.test(M.url) &&
      M.alias === `https://${RC}.defiscoring-web.pages.dev` && M.deployment_id === up.record.deployment_id, { up: up.call, meta: meta.stdout + meta.stderr });
  const wrongRc = node(["scripts/pages-deploy-meta.mjs", "--project", "defiscoring-web", "--environment", "preview", "--branch", rcBranch(HEAD), "--revision", REVISION], { DEPLOY_RECORD: JSON.stringify(up.record) });
  check("promote: a candidate record checked against another revision's rc branch is a post-upload error", wrongRc.status === 1 && /release-candidate branch/.test(wrongRc.stderr), wrongRc.stderr);
  // 2. the candidate's bytes verify unbound (a preview has no bindings)
  const s2 = await serveWith({});
  const rv = await verify(s2.address().port, "unbound");
  s2.close();
  check("promote: the candidate's bytes pass verify-pages unbound", rv.code === 0, rv.out);
  // 3. verify-rc hands the verified identity over
  const ver = node(["scripts/pages-promote.mjs", "verified", "--revision", REVISION, "--branch", RC, "--digest", DIGEST, "--deployment-id", M.deployment_id]);
  const V = Object.fromEntries(ver.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  check("promote: verify-rc prints revision, branch, digest, deployment id and evidence <branch>/<deployment id>",
    ver.status === 0 && V.revision === REVISION && V.branch === RC && V.digest === DIGEST && V.deployment_id === M.deployment_id && V.evidence === `${RC}/${M.deployment_id}`, ver);
  for (const [what, args] of [["no deployment id", ["--deployment-id", ""]], ["a deployment id with a newline", ["--deployment-id", "a\nb"]], ["no digest", ["--digest", ""]], ["another revision's branch", ["--branch", rcBranch(HEAD)]]]) {
    const base = { "--revision": REVISION, "--branch": RC, "--digest": DIGEST, "--deployment-id": M.deployment_id, [args[0]]: args[1] };
    const r = node(["scripts/pages-promote.mjs", "verified", ...Object.entries(base).flat()]);
    check(`promote: verify-rc refuses ${what} (exit 1, ::error, no outputs)`, r.status === 1 && /::error title=verification::/.test(r.stdout) && !/^digest=/m.test(r.stdout), r.stdout);
  }
  // 4. production: the verified candidate is this artifact → the same bytes go to main
  const chk = (o = {}) => node(["scripts/pages-promote.mjs", "check", ...Object.entries({ "--revision": REVISION, "--digest": DIGEST, "--rc-revision": V.revision,
    "--rc-branch": V.branch, "--rc-digest": V.digest, "--rc-deployment-id": V.deployment_id, ...o }).flat()]);
  const pass = chk();
  const prod = deploy("main");
  check("promote: production's check passes for the verified candidate, then the production upload carries the same digest as the candidate",
    pass.status === 0 && /verified as rc-/.test(pass.stdout) && prod.code === 0 && prod.call.branch === "main" && prod.call.digest === up.call.digest && prod.call.digest === DIGEST, { pass: pass.stdout, prod: prod.call });
  check("promote: candidate and production are two deployments (two ids), one tree",
    prod.record.environment === "production" && prod.record.deployment_id !== up.record.deployment_id, [prod.record.deployment_id, up.record.deployment_id]);
  // A different tree verified as the candidate: its digest is not this artifact's.
  handOff(); fs.appendFileSync(path.join(SITE, "index.html"), "<!-- candidate differs -->");
  const otherDigest = treeDigest(SITE);
  const stops = [
    ["a candidate verified with another digest", chk({ "--rc-digest": otherDigest }), /digest/],
    ["a candidate of another revision", chk({ "--rc-revision": HEAD, "--rc-branch": rcBranch(HEAD) }), /not the build revision/],
    ["a candidate on another revision's branch", chk({ "--rc-branch": rcBranch(HEAD) }), /is not rc-/],
    ["no candidate at all (verify-rc did not run)", chk({ "--rc-revision": "", "--rc-branch": "", "--rc-digest": "", "--rc-deployment-id": "" }), /no verified release candidate/],
    ["a candidate with no deployment id", chk({ "--rc-deployment-id": "" }), /deployment id/],
    ["a build digest that is not the candidate's", chk({ "--digest": otherDigest }), /digest/],
  ];
  for (const [what, r, why] of stops)
    check(`promote: production refuses ${what} — exit 1, ::error title=pre-upload::, nothing promoted`, r.status === 1 && /::error title=pre-upload::/.test(r.stdout) && why.test(r.stdout), r.stdout);
  // The rules as functions.
  check("promote: candidate() and promoteCheck() agree with the CLI",
    candidate({ revision: REVISION, branch: RC, digest: DIGEST, deploymentId: "x1" }).outputs?.evidence === `${RC}/x1` &&
    promoteCheck({ revision: REVISION, digest: DIGEST, rc: { revision: REVISION, branch: RC, digest: DIGEST, deploymentId: "x1" } }).problems.length === 0 &&
    promoteCheck({ revision: REVISION, digest: DIGEST, rc: { revision: REVISION, branch: RC, digest: otherDigest, deploymentId: "x1" } }).problems.length === 1 &&
    promoteCheck({ revision: REVISION, digest: DIGEST }).problems.length === 1);
  const usage = node(["scripts/pages-promote.mjs", "promote-anyway"]);
  check("promote: an unknown subcommand is a usage error (exit 2)", usage.status === 2, usage);
}

// ---- 8b. the workflow's promote lane, step by step (#81): rc upload, the
// candidate's record and identity, production's checks and upload. Two
// Wrangler calls, one tree.
{
  const WOUT = path.join(RUNNER_TEMP, "wrangler-output.ndjson");
  const lane = ({ mutateBeforeProduction, rcDigest } = {}) => {
    handOff(); fs.rmSync(LOG, { force: true }); fs.rmSync(WOUT, { force: true });
    const ran = {};
    const go = (id, script, env, cwd = WS) => (ran[id] = runStep(script, env, cwd)).code === 0;
    const steps = [
      ["rc/artifact", () => go("rc/artifact", step("rc", "artifact"), { DIGEST, REVISION, ARTIFACT_ID })],
      ["rc/branch", () => go("rc/branch", step("rc", "branch"), { REVISION }, path.resolve("."))],
      ["rc/credential", () => go("rc/credential", step("rc", "credential"), { CLOUDFLARE_API_TOKEN: TOKEN })],
      ["rc/upload", () => go("rc/upload", step("rc", "upload"), { CLOUDFLARE_API_TOKEN: TOKEN, BRANCH: ran["rc/branch"].outputs.branch, REVISION, DIGEST, WRANGLER_OUTPUT_FILE_PATH: WOUT }, RUNNER_TEMP)],
      ["verify-rc/meta", () => go("verify-rc/meta", step("verify-rc", "meta"), { DEPLOY_RECORD: ran["rc/upload"].outputs.record, BRANCH: ran["rc/branch"].outputs.branch, REVISION }, path.resolve("."))],
      ["verify-rc/verified", () => go("verify-rc/verified", step("verify-rc", "verified"), { REVISION, BRANCH: ran["rc/branch"].outputs.branch,
        DIGEST: rcDigest ?? ran["rc/upload"].outputs.digest, DEPLOYMENT_ID: ran["verify-rc/meta"].outputs.deployment_id }, path.resolve("."))],
      ["handoff", () => { handOff(); if (mutateBeforeProduction) mutateBeforeProduction(SITE); fs.rmSync(WOUT, { force: true }); return true; }],
      ["production/artifact", () => go("production/artifact", step("production", "artifact"), { DIGEST, REVISION, ARTIFACT_ID })],
      ["production/promote", () => { const o = ran["verify-rc/verified"].outputs; return go("production/promote", step("production", "promote"), { REVISION, DIGEST,
        RC_REVISION: o.revision, RC_BRANCH: o.branch, RC_DIGEST: o.digest, RC_DEPLOYMENT_ID: o.deployment_id }, path.resolve(".")); }],
      ["production/credential", () => go("production/credential", step("production", "credential"), { CLOUDFLARE_API_TOKEN: TOKEN })],
      ["production/upload", () => go("production/upload", step("production", "upload"), { CLOUDFLARE_API_TOKEN: TOKEN, REVISION,
        RC_EVIDENCE: ran["verify-rc/verified"].outputs.evidence, WRANGLER_OUTPUT_FILE_PATH: WOUT }, RUNNER_TEMP)],
    ];
    for (const [id, f] of steps) if (!f()) return { failedAt: id, ran, calls: calls() };
    return { failedAt: null, ran, calls: calls() };
  };
  let L = lane();
  check("promote lane (workflow steps): rc upload, record, verified identity, promote check and production upload all pass",
    L.failedAt === null, L.failedAt && L.ran[L.failedAt]?.log);
  check("promote lane: two Wrangler calls — rc-<sha12> then main — carrying the same tree digest, the build's",
    L.calls.length === 2 && L.calls[0].branch === `rc-${REVISION.slice(0, 12)}` && L.calls[1].branch === "main" &&
      L.calls[0].digest === DIGEST && L.calls[1].digest === DIGEST && L.calls.every((c) => c.commit === REVISION && c.noBundle), L.calls);
  check("promote lane: production's summary names the verified candidate it promoted",
    /Promoting the verified candidate `rc-[0-9a-f]{12}`/.test(L.ran["production/promote"]?.summary || ""), L.ran["production/promote"]?.summary);
  check("promote lane: the token never reaches a log or summary", Object.values(L.ran).every((x) => !x.log.includes(TOKEN) && !x.summary.includes(TOKEN)));
  L = lane({ mutateBeforeProduction: (d) => fs.appendFileSync(path.join(d, "index.html"), "<!-- changed between candidate and production -->") });
  check("promote lane: bytes changed between the candidate and production → production stops pre-upload; only the candidate was uploaded",
    L.failedAt === "production/artifact" && /artifact digest/.test(L.ran["production/artifact"].log) && L.calls.length === 1 && L.calls[0].branch.startsWith("rc-"), { at: L.failedAt, calls: L.calls.length });
  L = lane({ rcDigest: "0".repeat(64) });
  check("promote lane: a candidate verified under another digest → production stops at the promote check; main never uploaded",
    L.failedAt === "production/promote" && /::error title=pre-upload::/.test(L.ran["production/promote"].log) && L.calls.length === 1, { at: L.failedAt, calls: L.calls.length });
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
} catch (e) { console.error("HARNESS ERROR", e); process.exitCode = 2; }
finally {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  cleanup();
}
