// Continuous production attestation (#133): every state from fixtures, plus
// the real worker's /health for the "deployed without RELEASE_SHA" case.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { attest, githubRelation, summaryMarkdown, exitCodeFor, STATES } from "../scripts/attest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const BASE = "https://defiscoring.com";
const MAIN = "0123456789abcdef0123456789abcdef01234567";
const OLD = "1111111111111111111111111111111111111111";
const BRANCH = "2222222222222222222222222222222222222222";
const HTML = "<!doctype html><title>DeFi Scoring</title>";
const fast = { retries: 0, retryDelayMs: 0, timeoutMs: 2000 };

const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
// A production stand-in: what /health and /release.json answer.
const prod = ({ worker: w = MAIN, site = MAIN, healthDown = false, siteDown = false } = {}) => async (url) => {
  const p = new URL(url).pathname;
  if (p === "/health") {
    if (healthDown) throw new Error("getaddrinfo ENOTFOUND");
    return json({ ok: true, release: w });
  }
  if (p === "/release.json") {
    if (siteDown) throw new Error("connect ETIMEDOUT");
    return site === "html" ? new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } }) : json({ sha: site });
  }
  return new Response(HTML, { headers: { "content-type": "text/html" } });
};
// main's history: MAIN is the head, OLD an ancestor, anything else unknown.
const history = async (sha) => (MAIN.startsWith(sha) ? "identical" : OLD.startsWith(sha) ? "behind" : "not-on-main");

const run = (p, relation = history) => attest({ base: BASE, mainSha: MAIN, fetchImpl: p, relation, ...fast, at: "2026-12-09T23:00:00Z" });

let a = await run(prod());
check("match: Worker and static build both report main's head", a.state === "match" && exitCodeFor(a.state) === 0, a);
a = await run(prod({ worker: OLD, site: OLD }));
check("behind: both report an older commit on main", a.state === "behind" && /ancestor/.test(a.reason) && exitCodeFor(a.state) === 1, a);
a = await run(prod({ worker: BRANCH, site: BRANCH }));
check("ahead/unknown-commit: a commit not in main's history (branch build / out-of-band publish)",
  a.state === "ahead/unknown-commit" && a.reason.includes(BRANCH.slice(0, 12)) && exitCodeFor(a.state) === 1, a);
a = await run(prod({ worker: MAIN, site: BRANCH }));
check("ahead/unknown-commit wins over mixed when one side is off main", a.state === "ahead/unknown-commit", a);
a = await run(prod({ worker: null }));
check("unknown-release: /health release null", a.state === "unknown-release" && /release null/.test(a.reason), a);
a = await run(prod({ site: "html" }));
check("unknown-release: /release.json is the HTML fallback (Git-integration build without the stamp)",
  a.state === "unknown-release" && /HTML fallback/.test(a.reason), a);
a = await run(prod({ worker: MAIN, site: OLD }));
check("mixed: Worker and static build report different commits on main",
  a.state === "mixed" && a.reason.includes(MAIN.slice(0, 12)) && a.reason.includes(OLD.slice(0, 12)) && exitCodeFor(a.state) === 1, a);
a = await run(prod({ healthDown: true }));
check("unreachable: no answer is unreachable, never a mismatch", a.state === "unreachable" && exitCodeFor(a.state) === 0, a);
a = await run(prod({ siteDown: true }));
check("unreachable: static endpoint down", a.state === "unreachable" && /site:/.test(a.reason), a);
a = await run(prod(), async () => "error");
check("unreachable: GitHub compare unavailable is not reported as a mismatch", a.state === "unreachable" && /compare API/.test(a.reason), a);
a = await run(async () => new Response("bad gateway", { status: 502 }));
check("unreachable: a 5xx answer is the platform, not the release", a.state === "unreachable", a);
a = await run(prod({ worker: MAIN.slice(0, 7), site: MAIN }));
check("a short and a full id of the same commit agree", a.state === "match", a);
a = await run(prod({ worker: "not-a-sha" }));
check("unknown-release: a release value that is not a commit id", a.state === "unknown-release", a);

// Simulated out-of-band publish: a scheduled run before and after it.
const before = await run(prod());
const after = await run(prod({ worker: BRANCH, site: "html" }));
check("simulated out-of-band publish is reported on the next scheduled run (match → unknown-release)",
  before.state === "match" && after.state === "unknown-release", { before: before.state, after: after.state });
const after2 = await run(prod({ worker: BRANCH, site: BRANCH }));
check("…or, with a stamp, as ahead/unknown-commit", after2.state === "ahead/unknown-commit");

check("six states, as #133 lists them", JSON.stringify(STATES) === JSON.stringify(["match", "behind", "ahead/unknown-commit", "unknown-release", "mixed", "unreachable"]));

// ---- the real worker's /health ----
const env = (sha) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ALLOWED_ORIGINS: BASE, RELEASE_SHA: sha,
  ASSETS: { fetch: async (req) => (new URL(req.url).pathname === "/release.json" ? json({ sha: MAIN }) : new Response(HTML, { headers: { "content-type": "text/html" } })) } });
const through = (e) => (url, init) => worker.fetch(new Request(url, init), e, { waitUntil() {} });
a = await run(through(env(MAIN)));
check("real worker: deployed with RELEASE_SHA = main → match", a.state === "match", a);
a = await run(through(env(undefined)));
check("real worker: deployed without RELEASE_SHA → unknown-release (release null)", a.state === "unknown-release" && /release null/.test(a.reason), a);

// ---- GitHub relation mapping (compare base=<production commit> head=main) ----
const gh = (status, body) => async () => new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });
const rel = (f) => githubRelation({ repo: "o/r", mainSha: MAIN, fetchImpl: f })(OLD);
check("compare identical → identical", (await rel(gh(200, { status: "identical" }))) === "identical");
check("compare ahead (main is ahead of it) → behind", (await rel(gh(200, { status: "ahead" }))) === "behind");
check("compare diverged → not-on-main", (await rel(gh(200, { status: "diverged" }))) === "not-on-main");
check("compare behind (it is ahead of main) → not-on-main", (await rel(gh(200, { status: "behind" }))) === "not-on-main");
check("compare 404 (unknown commit) → not-on-main", (await rel(gh(404))) === "not-on-main");
check("compare 500 / network → error", (await rel(gh(500))) === "error" && (await rel(async () => { throw new Error("x"); })) === "error");

// ---- summary and workflow ----
const md = summaryMarkdown(await run(prod({ worker: OLD, site: OLD })));
check("summary: one heading naming the state, both identities, main head", /^## 🟡 Production release: `behind`/.test(md) && md.includes(OLD.slice(0, 12)) && md.includes(MAIN.slice(0, 12)), md);

const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: scheduled and on demand", /schedule:\s*\n\s+- cron:/.test(wf) && /workflow_dispatch:/.test(wf));
check("attest.yml: no deploy credential or any secret", !/secrets\./.test(wf) && !/CLOUDFLARE_API_TOKEN/.test(wf));
check("attest.yml: read-only permissions", /permissions:\s*\n\s+contents: read/.test(wf) && !/: write/.test(wf));
check("attest.yml: compares against main's head", /--main/.test(wf) && /refs\/heads\/main|main/.test(wf));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
