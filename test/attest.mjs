// Continuous production attestation (#133): every state from fixtures, plus
// the real worker's /health for the "deployed without RELEASE_SHA" case.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { attest, githubRelation, summaryMarkdown, exitCodeFor, observationLabel, STATES, readWorker } from "../scripts/attest.mjs";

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

// ---- a mismatch one endpoint states is kept when another check gets no answer (#573) ----
// The production stand-in above answers `release: null` for { worker: null }.
a = await run(prod({ worker: null, siteDown: true }));
check("#573 /health reports release null and /release.json times out: the state is the mismatch, exit 1",
  a.state === "unknown-release" && exitCodeFor(a.state) === 1 && /release null/.test(a.reason), a);
check("#573 …and the timeout is recorded beside it: partial, what gave no answer, and the endpoint's own reading",
  a.partial === true && /^site: no answer after 1 attempt\(s\): connect ETIMEDOUT$/.test(a.unanswered) && /connect ETIMEDOUT/.test(a.site.unreachable) && a.reason.endsWith(`; no answer from ${a.unanswered}`), a);
check("#573 …and the summary says the state comes from the part that answered", /^## ❌ Production release: `unknown-release`/.test(summaryMarkdown(a)) && /_Part of this check got no answer \(site: /.test(summaryMarkdown(a)) && !/Unreachable is not a mismatch/.test(summaryMarkdown(a)), summaryMarkdown(a));
a = await run(prod({ site: "html", healthDown: true }));
check("#573 the HTML fallback at /release.json is unknown-release whether or not /health answers",
  a.state === "unknown-release" && a.partial === true && /HTML fallback/.test(a.reason) && /^worker: /.test(a.unanswered), a);
a = await run(prod({ worker: MAIN, site: OLD }), async () => "error");
check("#573 Worker and static build report different commits and the compare API fails: mixed is kept, exit 1",
  a.state === "mixed" && exitCodeFor(a.state) === 1 && a.reason.includes(MAIN.slice(0, 12)) && a.reason.includes(OLD.slice(0, 12))
  && a.partial === true && /^GitHub compare API \(/.test(a.unanswered), a);
a = await run(prod({ worker: MAIN, site: OLD }), async (sha) => (MAIN.startsWith(sha) ? "identical" : "error"));
check("#573 mixed is kept when the compare API places only one of the two commits", a.state === "mixed" && a.partial === true && a.unanswered === `GitHub compare API (${OLD.slice(0, 12)})`, a);
a = await run(prod({ worker: BRANCH, site: OLD }), async (sha) => (BRANCH.startsWith(sha) ? "not-on-main" : "error"));
check("#573 a commit that is not on main is kept when the compare API fails for the other", a.state === "ahead/unknown-commit" && a.reason.includes(BRANCH.slice(0, 12)) && a.partial === true, a);
a = await run(prod({ worker: BRANCH, siteDown: true }));
check("#573 a Worker commit that is not on main is kept when the static endpoint gives no answer",
  a.state === "ahead/unknown-commit" && exitCodeFor(a.state) === 1 && a.partial === true && /^site: /.test(a.unanswered), a);
a = await run(prod({ worker: OLD, siteDown: true }));
check("#573 a Worker on an older commit is behind when the static endpoint gives no answer; the reason names the one endpoint that said so",
  a.state === "behind" && a.partial === true && /^the Worker reports 111111111111, an ancestor of main's head/.test(a.reason) && !/both report/.test(a.reason), a);
a = await run(prod({ site: OLD, healthDown: true }), async (sha) => (OLD.startsWith(sha) ? { relation: "behind", missing: { commits: 2, files: 1, migrations: [], newest: [{ sha: "a".repeat(12), subject: "newest" }], truncated: false } } : "error"));
check("#573 …the same for the static build alone, with its missing diff", a.state === "behind" && /^the static build reports 111111111111/.test(a.reason) && /2 commit\(s\) not deployed/.test(a.reason) && /### Not deployed: 2 commit/.test(summaryMarkdown(a)), a);
// Nothing that answered says production differs: these stay unreachable.
a = await run(prod({ siteDown: true }));
check("#573 control: main's head on the Worker and no answer from the static endpoint is unreachable, not partial", a.state === "unreachable" && a.partial === undefined && a.unanswered === undefined && exitCodeFor(a.state) === 0, a);
a = await run(prod({ healthDown: true, siteDown: true }));
check("#573 control: no answer from either endpoint is unreachable and asks GitHub nothing", a.state === "unreachable" && /^worker: .*; site: /.test(a.reason) && Object.keys(a.relation).length === 0, a);
a = await run(prod({ worker: OLD, siteDown: true }), async () => "error");
check("#573 control: one endpoint answered and the compare API did not: nothing places that commit, so unreachable", a.state === "unreachable" && /site: .*; GitHub compare API did not answer/.test(a.reason) && a.partial === undefined, a);
a = await run(prod({ worker: OLD, site: OLD }), async () => "error");
check("#573 control: both report one commit and the compare API fails: unreachable, as before", a.state === "unreachable" && /compare API/.test(a.reason) && a.partial === undefined, a);
a = await run(prod());
check("#573 control: a full match carries no partial marker", a.state === "match" && !("partial" in a) && !("unanswered" in a), a);

// The CLI on the first case, offline: a preloaded fetch answers /health with
// `release: null` and lets /release.json fail.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "attest-"));
  fs.writeFileSync(path.join(tmp, "stub.mjs"), `
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.hostname !== "site.test") throw new Error("unexpected request to " + u.hostname);
  if (u.pathname === "/health") return new Response(JSON.stringify({ ok: true, release: null }), { headers: { "content-type": "application/json" } });
  throw new Error("The operation was aborted due to timeout");
};
// Retries wait 2 s and 4 s in the CLI; the stub does not need them to.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 5), ...rest);`);
  const out = path.join(tmp, "attestation.json");
  const cli = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/attest.mjs"), "--base", "https://site.test", "--repo", "o/n", "--main", MAIN, "--json", out],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } });
  const written = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("#573 CLI: release null plus a timeout exits 1 with an error for the mismatch and a warning for the timeout, and writes both to attestation.json",
    cli.status === 1 && written?.state === "unknown-release" && written.partial === true && /^site: no answer after 3 attempt\(s\)/.test(written.unanswered)
    && /^::error::production release is unknown-release: /m.test(cli.stdout) && /^::warning::production attestation got no answer from site: /m.test(cli.stdout)
    && !/::warning::production attestation unreachable/.test(cli.stdout), { status: cli.status, out: cli.stdout.slice(-600), err: cli.stderr.slice(0, 300), written });
}

// ---- settle checks (#548): --offset-minutes and --after-run label the observation ----
check("#548 observationLabel: an offset and a run id make a +n min label",
  JSON.stringify(observationLabel({ offset: "5", afterRun: "49277670545" })) === JSON.stringify({ offset_minutes: 5, after_run_id: "49277670545", label: "+5 min check after run 49277670545" }));
check("#548 observationLabel: 0 is an offset (the check right after the deploy), and either part alone is a label; neither is none",
  observationLabel({ offset: "0" })?.label === "+0 min check" && observationLabel({ offset: 0 })?.offset_minutes === 0
  && observationLabel({ afterRun: "7" })?.label === "settle check after run 7" && observationLabel({}) === null && observationLabel() === null);
for (const [name, args] of [["a negative offset", { offset: "-5" }], ["an offset that is not a number", { offset: "abc" }], ["a fractional offset", { offset: "2.5" }],
  ["an empty offset", { offset: "" }], ["a run id that is not digits", { afterRun: "abc" }], ["an empty run id", { afterRun: "" }], ["a run id of 0", { afterRun: "0" }]]) {
  let err = null; try { observationLabel(args); } catch (e) { err = e; }
  check(`#548 observationLabel: ${name} is refused`, err instanceof TypeError, { args, err: String(err) });
}
a = await attest({ base: BASE, mainSha: MAIN, fetchImpl: prod(), relation: history, ...fast, at: "2026-12-09T23:05:00Z", observation: observationLabel({ offset: "5", afterRun: "123" }) });
check("#548 a settle check is an attestation like any other, carrying its observation label",
  a.state === "match" && exitCodeFor(a.state) === 0 && a.observation?.offset_minutes === 5 && a.observation.after_run_id === "123" && a.checked_at === "2026-12-09T23:05:00Z", a);
check("#548 …and the summary names it", /\| Observation \| \+5 min check after run 123 \|/.test(summaryMarkdown(a)), summaryMarkdown(a));
a = await attest({ base: BASE, mainSha: MAIN, fetchImpl: prod({ worker: BRANCH, site: "html" }), relation: history, ...fast, observation: observationLabel({ offset: "30", afterRun: "123" }) });
check("#548 a settle check that finds another publisher's build is the same mismatch, exit 1, with its label", a.state === "unknown-release" && exitCodeFor(a.state) === 1 && a.observation.offset_minutes === 30, a);
a = await run(prod());
check("#548 control: without a label the attestation has no observation field and no Observation row", !("observation" in a) && !/Observation/.test(summaryMarkdown(a)), a);
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "attest-settle-"));
  fs.writeFileSync(path.join(tmp, "stub.mjs"), `
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.hostname !== "site.test") throw new Error("unexpected request to " + u.hostname);
  if (u.pathname === "/health") return new Response(JSON.stringify({ ok: true, release: null }), { headers: { "content-type": "application/json" } });
  return new Response("<html>", { headers: { "content-type": "text/html" } });
};`);
  const cliRun = (...extra) => {
    const out = path.join(tmp, `attestation-${extra.join("_").replace(/[^\w-]/g, "")}.json`);
    const r = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/attest.mjs"), "--base", "https://site.test", "--repo", "o/n", "--main", MAIN, "--json", out, ...extra],
      { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } });
    return { ...r, written: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null };
  };
  let r = cliRun("--offset-minutes", "5", "--after-run", "49277670545");
  check("#548 CLI: --offset-minutes and --after-run are written to attestation.json and the summary; the exit code is the state's",
    r.status === 1 && r.written?.state === "unknown-release" && r.written.observation?.offset_minutes === 5 && r.written.observation.after_run_id === "49277670545"
    && /\| Observation \| \+5 min check after run 49277670545 \|/.test(r.stdout), { status: r.status, w: r.written, err: r.stderr.slice(0, 300) });
  for (const extra of [["--offset-minutes", "-5"], ["--offset-minutes", "abc"], ["--offset-minutes"], ["--after-run", "latest"], ["--offset-minutes", "--after-run", "5"]]) {
    r = cliRun(...extra);
    check(`#548 CLI: ${extra.join(" ")} is a usage error (exit 2) and writes nothing`, r.status === 2 && r.written === null && /usage: attest\.mjs .*--offset-minutes/.test(r.stderr), { status: r.status, err: r.stderr });
  }
}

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
const ahead = await rel(gh(200, { status: "ahead", ahead_by: 3,
  commits: [{ sha: "a".repeat(40), commit: { message: "first\n\nbody" } }, { sha: "b".repeat(40), commit: { message: "Add job state" } }, { sha: "c".repeat(40), commit: { message: "newest" } }],
  files: [{ filename: "migrations/0016_job_state.sql" }, { filename: "worker/index.js" }, { filename: "migrations/0023_rank_snapshots.sql" }] }));
check("compare ahead (main is ahead of it) → behind, with the missing diff",
  ahead.relation === "behind" && ahead.missing.commits === 3 && ahead.missing.files === 3 && !ahead.missing.truncated
  && ahead.missing.newest[0].subject === "newest" && ahead.missing.newest[2].subject === "first"
  && ahead.missing.migrations.join() === "migrations/0016_job_state.sql,migrations/0023_rank_snapshots.sql", ahead);
const trunc = await rel(gh(200, { status: "ahead", ahead_by: 400, commits: Array.from({ length: 250 }, (_, i) => ({ sha: String(i).padStart(40, "0"), commit: { message: `c${i}` } })), files: [] }));
check("missing diff: more commits than the compare API lists → truncated, count from ahead_by",
  trunc.missing.commits === 400 && trunc.missing.truncated && trunc.missing.newest.length === 10, trunc.missing);
check("compare diverged → not-on-main", (await rel(gh(200, { status: "diverged" }))) === "not-on-main");
check("compare behind (it is ahead of main) → not-on-main", (await rel(gh(200, { status: "behind" }))) === "not-on-main");
check("compare 404 (unknown commit) → not-on-main", (await rel(gh(404))) === "not-on-main");
check("compare 500 / network → error", (await rel(gh(500))) === "error" && (await rel(async () => { throw new Error("x"); })) === "error");

// ---- summary and workflow ----
const md = summaryMarkdown(await run(prod({ worker: OLD, site: OLD })));
check("summary: one heading naming the state, both identities, main head", /^## 🟡 Production release: `behind`/.test(md) && md.includes(OLD.slice(0, 12)) && md.includes(MAIN.slice(0, 12)), md);
check("summary: a bare relation (no missing diff) adds no 'Not deployed' section", !/Not deployed/.test(md), md);
const withMissing = async (sha) => (OLD.startsWith(sha) ? { relation: "behind", missing: ahead.missing } : history(sha));
const behindM = await run(prod({ worker: OLD, site: OLD }), withMissing);
check("behind + missing diff: state unchanged, reason counts commits and names migrations",
  behindM.state === "behind" && /3 commit\(s\) not deployed, including migration\(s\) migrations\/0016_job_state\.sql/.test(behindM.reason), behindM.reason);
const mdM = summaryMarkdown(behindM);
check("summary: 'Not deployed' lists the commits newest first and flags pending migrations",
  /### Not deployed: 3 commit\(s\), 3 file\(s\)/.test(mdM) && mdM.indexOf("newest") < mdM.indexOf("first") && /Migrations on main but not/.test(mdM), mdM);

const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: scheduled and on demand", /schedule:\s*\n\s+- cron:/.test(wf) && /workflow_dispatch:/.test(wf));
check("attest.yml: only the external heartbeat secret, no deploy credential",
  [...wf.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).join() === "ATTEST_HEARTBEAT_URL" && !/CLOUDFLARE_API_TOKEN/.test(wf));
check("attest.yml: read-only permissions", /permissions:\s*\n\s+contents: read/.test(wf) && !/: write/.test(wf));
check("attest.yml: compares against main's head", /--main/.test(wf) && /refs\/heads\/main|main/.test(wf));

// #585 decision A: /health may name the Worker's version id as `version`.
{
  const h = (body) => readWorker({ status: 200, type: "application/json", body: JSON.stringify(body) });
  const S = "a".repeat(40), VID = "22222222-0000-4000-8000-000000000000";
  check("#585 A: /health version is read as version_id (lower-cased)", h({ release: S, version: VID.toUpperCase() }).version_id === VID);
  check("#585 A: no version (binding not deployed) → no version_id, the commit still read", h({ release: S }).sha === S && !("version_id" in h({ release: S })) && !("version_id" in h({ release: S, version: null })));
  check("#585 A: a version that is not a version id is kept as version_invalid, never used", h({ release: S, version: "v2" }).version_invalid === '"v2"' && !("version_id" in h({ release: S, version: "v2" })));
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
