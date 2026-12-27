#!/usr/bin/env node
// Validation evidence (#571): one immutable record of what was validated, and
// a verifier that the Worker and Pages builds run before they produce or
// upload anything.
//
// A record names
//   commit       the full 40-hex SHA of the tested checkout (git rev-parse HEAD)
//   lockfile     sha256 of package-lock.json as tested
//   runtime      Node version, platform/arch, runner OS/arch, runner image
//   run          repository, workflow, job, event, run id and run attempt
//   assertions   suite and check totals from test/run.mjs (RUN_SUMMARY_JSON)
//   prerequisites  each named step or job with its result
//   browser      each test script the browser jobs ran, with its result
//   site, shards the digest of the built site they tested, and the record of each job (#1729)
//   digest       sha256 of the canonical JSON of everything above
// It is written once (create-only: an existing file is never overwritten) and
// uploaded as an Actions artifact without `overwrite`, so a later step cannot
// replace it. The digest is also a job output, recorded by Actions.
//
// The verifier refuses, with a named reason:
//   bad-schema, missing-field, digest-mismatch, digest-not-expected,
//   sha-not-full, sha-mismatch, lockfile-mismatch, run-mismatch,
//   attempt-older, attempt-newer, prerequisite-not-success,
//   assertions-missing, assertions-failed, assertions-incomplete,
//   assertions-zero, suites-mismatch, browser-missing, browser-not-success,
//   site-mismatch. `merge` adds shard-missing, shard-unknown and script-twice.
//
//   node scripts/validation-evidence.mjs write --out <file> [--summary-json <run-summary.json>]
//        [--prereq <name>=<result> ...] [--browser-workflow <file> --browser-job <id> --job-status <status>]
//        [--site-digest <digest of the built-site artifact>]
//   node scripts/validation-evidence.mjs merge --out <file> --dir <folder with <job>.json> --workflow <file>
//        --site-digest <digest> --shard <job>=<digest> ...
//   node scripts/validation-evidence.mjs verify --evidence <file> --sha <40-hex> --lockfile <path>
//        [--digest <hex>] [--run-id <id>] [--attempt <n>] [--suites-from runner|<file>]
//        [--require-prereq a,b] [--require-browser a,b | --require-browser-from <workflow>:<job>[,<job>]]
//
// Pure functions (buildEvidence, digestOf, canonical, verifyEvidence,
// browserScripts, mergeShards) are exported for test/validation-evidence.mjs.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = "validation-evidence/1";
const FULL_SHA = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

// Sorted keys at every level, so the digest does not depend on key order.
export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}
export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export function digestOf(evidence) {
  const { digest, ...body } = evidence || {};
  return sha256(canonical(body));
}

// Test scripts a browser job runs: every `node test/<file>` in step order. A
// SITE_DIR prefix is kept as `rehearsal:`, so a run on a flag-on copy counts
// separately. `job` may be a list, as "a,b" or an array. A step with a
// condition is left out, because a deploy may skip it: test/validation-evidence.mjs
// names the few that may have one.
export function browserScripts(workflow, job) {
  const out = [];
  for (const jobId of Array.isArray(job) ? job : String(job).split(",")) {
    const j = workflow?.jobs?.[jobId];
    if (!j) throw new Error(`job ${jobId} not found`);
    for (const st of j.steps || []) {
      if (st.if !== undefined) continue;
      for (const m of String(st.run || "").matchAll(/(?:^|\n)\s*((?:[A-Z_]+=(?:"[^"]*"|[^\s"]*)\s+)*)node\s+(test\/[A-Za-z0-9_./-]+\.(?:cjs|mjs))((?:[ \t]+[^\s|&;]+)*)/g)) {
        const id = (/\bSITE_DIR="?\$/.test(m[1]) ? "rehearsal:" : "") + m[2] + m[3].replace(/\s+/g, " ");
        out.push({ id: id.trim(), job: jobId, continue_on_error: st["continue-on-error"] === true || typeof st["continue-on-error"] === "string" });
      }
    }
  }
  return out;
}

export function buildEvidence({ commit, lockSha256, runtime, run, summary, prerequisites = {}, browser = [], site = null, shards = null, createdAt }) {
  const body = {
    schema: SCHEMA,
    commit,
    lockfile: { path: "package-lock.json", sha256: lockSha256 },
    runtime,
    run,
    assertions: summary ? {
      suites: summary.suites, suites_passed: summary.suites_passed,
      failed_suites: summary.failed_suites, incomplete_suites: summary.incomplete_suites,
      checks_passed: summary.checks_passed, checks_total: summary.checks_total,
      suite_names: (summary.rows || []).map((r) => r.name),
    } : null,
    prerequisites,
    browser,
    ...(site ? { site } : {}), ...(shards ? { shards } : {}),
    created_at: createdAt,
  };
  return { ...body, digest: sha256(canonical(body)) };
}

// expect: { sha, lockSha256, digest?, runId?, attempt?, suites? (names),
//           requirePrereq? [names], requireBrowser? [ids], siteDigest?, requireAssertions? (default true when suites given) }
export function verifyEvidence(ev, expect = {}) {
  const problems = [];
  const p = (code, detail) => problems.push({ code, detail });
  if (!ev || typeof ev !== "object") return [{ code: "bad-schema", detail: "not an object" }];
  if (ev.schema !== SCHEMA) p("bad-schema", ev.schema ?? null);
  for (const k of ["commit", "lockfile", "runtime", "run", "digest", "created_at"]) if (ev[k] == null) p("missing-field", k);
  if (typeof ev.digest === "string" && ev.digest !== digestOf(ev)) p("digest-mismatch", "the record was changed after it was written");
  if (expect.digest != null && String(expect.digest).replace(/^sha256:/, "") !== ev.digest) p("digest-not-expected", { expected: expect.digest, got: ev.digest ?? null });
  const fullExpected = FULL_SHA.test(String(expect.sha || ""));
  if (!fullExpected) p("sha-not-full", { expected: expect.sha ?? null });
  if (!FULL_SHA.test(String(ev.commit || ""))) p("sha-not-full", { evidence: ev.commit ?? null });
  else if (fullExpected && ev.commit !== expect.sha) p("sha-mismatch", { expected: expect.sha, evidence: ev.commit });
  if (!HEX64.test(String(expect.lockSha256 || ""))) p("lockfile-mismatch", { expected: expect.lockSha256 ?? null, reason: "no lockfile digest to compare" });
  else if (ev.lockfile?.sha256 !== expect.lockSha256) p("lockfile-mismatch", { expected: expect.lockSha256, evidence: ev.lockfile?.sha256 ?? null });
  if (expect.runId != null && String(ev.run?.run_id) !== String(expect.runId)) p("run-mismatch", { expected: String(expect.runId), evidence: ev.run?.run_id ?? null });
  if (expect.attempt != null) {
    const want = Number(expect.attempt), got = Number(ev.run?.run_attempt);
    if (!Number.isInteger(got) || got < want) p("attempt-older", { expected: want, evidence: ev.run?.run_attempt ?? null });
    else if (got > want) p("attempt-newer", { expected: want, evidence: got });
  }
  for (const [name, result] of Object.entries(ev.prerequisites || {})) if (result !== "success") p("prerequisite-not-success", { name, result });
  for (const name of expect.requirePrereq || []) if (!(name in (ev.prerequisites || {}))) p("prerequisite-not-success", { name, result: "absent" });
  if (expect.suites || expect.requireAssertions) {
    const a = ev.assertions;
    if (!a) p("assertions-missing", null);
    else {
      if ((a.failed_suites || []).length) p("assertions-failed", { failed_suites: a.failed_suites });
      if ((a.incomplete_suites || []).length) p("assertions-incomplete", { incomplete_suites: a.incomplete_suites });
      if (!(a.checks_total > 0) || !(a.suites > 0)) p("assertions-zero", { suites: a.suites, checks_total: a.checks_total });
      else if (a.checks_passed !== a.checks_total || a.suites_passed !== a.suites) p("assertions-failed", { checks: `${a.checks_passed}/${a.checks_total}`, suites: `${a.suites_passed}/${a.suites}` });
      if (expect.suites) {
        const got = new Set(a.suite_names || []);
        const missing = expect.suites.filter((s) => !got.has(s));
        const extra = [...got].filter((s) => !expect.suites.includes(s));
        if (missing.length || extra.length) p("suites-mismatch", { missing, extra });
      }
    }
  }
  if (expect.siteDigest != null && (!expect.siteDigest || ev.site?.artifact_digest !== expect.siteDigest)) p("site-mismatch", { expected: expect.siteDigest || "(empty)", evidence: ev.site?.artifact_digest ?? null });
  const ran = new Map((ev.browser || []).map((b) => [b.id, b.result]));
  for (const id of expect.requireBrowser || []) {
    if (!ran.has(id)) p("browser-missing", id);
    else if (ran.get(id) !== "success") p("browser-not-success", { id, result: ran.get(id) });
  }
  for (const b of ev.browser || []) if (b.result !== "success" && !(expect.requireBrowser || []).includes(b.id)) p("browser-not-success", { id: b.id, result: b.result });
  return problems;
}

// One record out of the records of several browser jobs. `shards` is
// [{ job, digest, evidence }]; `scripts` is the workflow's list per job. Each
// record must stand on its own first: same commit, lockfile, run and built
// site, its own digest, its own job green, every script of its job passed. A
// job may be older than this one, because GitHub re-runs only failed jobs.
export function mergeShards({ shards, scripts, expect }) {
  const problems = [], seen = new Map();
  if (!shards.length) problems.push({ code: "shard-missing", detail: "no shard" });
  for (const { job, digest, evidence } of shards) {
    const add = (q) => problems.push({ code: q.code, detail: { job, detail: q.detail } });
    if (!evidence) { add({ code: "shard-missing", detail: "no record" }); continue; }
    const mine = scripts.filter((b) => b.job === job).map((b) => b.id);
    if (!mine.length) add({ code: "shard-unknown", detail: "the workflow lists no script for this job" });
    verifyEvidence(evidence, { ...expect, digest: digest || "(empty)", requirePrereq: ["job"], requireBrowser: mine }).forEach(add);
    if (evidence.run?.job !== job) add({ code: "shard-unknown", detail: `written by ${evidence.run?.job ?? "no job"}` });
    if (Number(evidence.run?.run_attempt) > Number(expect.maxAttempt)) add({ code: "attempt-newer", detail: evidence.run.run_attempt });
    for (const b of evidence.browser || []) { if (seen.has(b.id)) add({ code: "script-twice", detail: `${b.id}, also in ${seen.get(b.id)}` }); seen.set(b.id, job); }
  }
  return {
    problems,
    prerequisites: Object.fromEntries(shards.map((x) => [x.job, x.evidence?.prerequisites?.job ?? "absent"])),
    browser: shards.flatMap((x) => (x.evidence?.browser || []).map((b) => ({ ...b, job: x.job }))),
    shards: shards.map((x) => ({ job: x.job, digest: x.evidence?.digest ?? null, attempt: x.evidence?.run?.run_attempt ?? null })),
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────
function args(argv) {
  const o = { _: [], prereq: [], shard: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const k = a.slice(2), v = argv[i + 1];
    if (k === "prereq" || k === "shard") { o[k].push(v); i++; continue; }
    o[k] = v; i++;
  }
  return o;
}
const lockDigest = (file) => sha256(fs.readFileSync(file));
async function loadYaml(file) { const { load } = await import("js-yaml"); return load(fs.readFileSync(file, "utf8")); }
async function runnerSuiteNames(file) {
  const { runnerSuites } = await import("./test-manifest.mjs");
  return runnerSuites(fs.readFileSync(file, "utf8"));
}

async function write(o, env = process.env, merged = null) {
  if (!o.out) throw new Error("--out is required");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const summary = o["summary-json"] && fs.existsSync(o["summary-json"]) ? JSON.parse(fs.readFileSync(o["summary-json"], "utf8")) : null;
  const prerequisites = {};
  for (const kv of o.prereq) { const i = kv.indexOf("="); prerequisites[kv.slice(0, i)] = kv.slice(i + 1) || "absent"; }
  if (o["summary-json"] && !summary) prerequisites["run-summary"] = "absent";
  let browser = merged?.browser ?? [];
  if (merged) Object.assign(prerequisites, merged.prerequisites);
  if (o["browser-workflow"]) {
    const status = o["job-status"] || "unknown";
    // A step with continue-on-error could fail without failing the job, so its
    // result cannot be inferred from the job status; it is recorded as unknown.
    browser = browserScripts(await loadYaml(o["browser-workflow"]), o["browser-job"]).map((b) => ({ id: b.id, result: b.continue_on_error ? "unknown" : status }));
  }
  const ev = buildEvidence({
    commit,
    lockSha256: lockDigest(o.lockfile || "package-lock.json"),
    runtime: {
      node: process.version, platform: process.platform, arch: process.arch,
      runner_os: env.RUNNER_OS || null, runner_arch: env.RUNNER_ARCH || null,
      image_os: env.ImageOS || null, image_version: env.ImageVersion || null,
    },
    run: {
      repository: env.GITHUB_REPOSITORY || null, workflow: env.GITHUB_WORKFLOW || null, job: env.GITHUB_JOB || null,
      event: env.GITHUB_EVENT_NAME || null, event_sha: env.GITHUB_SHA || null,
      head_sha: env.PR_HEAD_SHA || null, base_sha: env.PR_BASE_SHA || null,
      run_id: env.GITHUB_RUN_ID || null, run_attempt: env.GITHUB_RUN_ATTEMPT || null,
    },
    summary, prerequisites, browser, site: "site-digest" in o ? { artifact_digest: o["site-digest"] || null } : null, shards: merged?.shards, createdAt: new Date().toISOString(),
  });
  // Create-only: a record that exists is never replaced.
  fs.writeFileSync(o.out, JSON.stringify(ev, null, 2) + "\n", { flag: "wx" });
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `digest=${ev.digest}\nattempt=${ev.run.run_attempt ?? ""}\ncommit=${ev.commit}\n`);
  const a = ev.assertions;
  const md = [`### Validation evidence \`sha256:${ev.digest}\``, "",
    `| Commit | Lockfile sha256 | Node | Image | Run / attempt | Checks | Suites |`, `|---|---|---|---|---|---|---|`,
    `| \`${ev.commit}\` | \`${ev.lockfile.sha256.slice(0, 16)}…\` | ${ev.runtime.node} | ${ev.runtime.image_os ?? "—"} ${ev.runtime.image_version ?? ""} | ${ev.run.run_id ?? "—"} / ${ev.run.run_attempt ?? "—"} | ${a ? `${a.checks_passed}/${a.checks_total}` : "—"} | ${a ? `${a.suites_passed}/${a.suites}` : "—"} |`, ""].join("\n");
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, md + "\n");
  console.log(md);
  return 0;
}

async function merge(o, env = process.env) {
  if (!o.dir || !o.workflow) throw new Error("--dir and --workflow are required");
  const read = (job) => { try { return JSON.parse(fs.readFileSync(path.join(o.dir, `${job}.json`), "utf8")); } catch { return null; } };
  const shards = o.shard.map((x) => { const i = x.indexOf("="); return { job: x.slice(0, i), digest: x.slice(i + 1), evidence: read(x.slice(0, i)) }; });
  const m = mergeShards({
    shards, scripts: browserScripts(await loadYaml(o.workflow), shards.map((x) => x.job)),
    expect: {
      sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), lockSha256: lockDigest(o.lockfile || "package-lock.json"),
      runId: env.GITHUB_RUN_ID || "(none)", maxAttempt: env.GITHUB_RUN_ATTEMPT, siteDigest: o["site-digest"] || "",
    },
  });
  if (m.problems.length) {
    for (const q of m.problems) console.log(`::error title=browser evidence ${q.code}::${JSON.stringify(q.detail)}`);
    return 1;
  }
  return write(o, env, m);
}

async function verify(o, env = process.env) {
  if (!o.evidence) throw new Error("--evidence is required");
  let ev;
  try { ev = JSON.parse(fs.readFileSync(o.evidence, "utf8")); } catch (e) { ev = null; console.log(`::error title=validation evidence::cannot read ${o.evidence}: ${e.message}`); }
  const list = (s) => (s ? String(s).split(",").map((x) => x.trim()).filter(Boolean) : undefined);
  let requireBrowser = list(o["require-browser"]);
  if (o["require-browser-from"]) {
    const [wf, jobs] = o["require-browser-from"].split(":");
    requireBrowser = browserScripts(await loadYaml(wf), jobs).map((b) => b.id);
  }
  const problems = ev ? verifyEvidence(ev, {
    sha: o.sha, lockSha256: o.lockfile ? lockDigest(o.lockfile) : undefined,
    // An empty --digest is a job output that got lost: compared, so refused,
    // never treated as "nothing to compare".
    digest: "digest" in o ? o.digest || "(empty)" : undefined,
    runId: o["run-id"], attempt: o.attempt, requirePrereq: list(o["require-prereq"]), requireBrowser,
    // "runner" is the SUITES list of test/run.mjs at this checkout.
    suites: o["suites-from"] ? await runnerSuiteNames(o["suites-from"] === "runner" ? "test/run.mjs" : o["suites-from"]) : undefined,
  }) : [{ code: "bad-schema", detail: "unreadable" }];
  const head = `validation evidence ${ev?.digest ? "sha256:" + ev.digest : "(none)"} for ${o.sha}`;
  if (!problems.length) {
    console.log(`${head}: accepted`);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Validation evidence accepted: \`sha256:${ev.digest}\` for \`${o.sha}\`\n`);
    return 0;
  }
  console.log(`${head}: refused`);
  for (const q of problems) console.log(`::error title=validation evidence ${q.code}::${typeof q.detail === "string" ? q.detail : JSON.stringify(q.detail)}`);
  return 1;
}

async function main(argv) {
  const o = args(argv);
  const cmd = o._[0];
  if (cmd === "write") return write(o);
  if (cmd === "merge") return merge(o);
  if (cmd === "verify") return verify(o);
  console.error("usage: validation-evidence.mjs write|merge|verify …");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message || e); process.exitCode = 2; });
}
