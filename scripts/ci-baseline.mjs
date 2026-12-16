#!/usr/bin/env node
// A lightweight CI baseline: how often suites fail, how long runs take, how
// often runs are cancelled, how often the deploy is skipped, how Pages push
// runs ended (published, superseded, not published, failed), and how many
// releases were verified. Read-only over the Actions API; every function
// takes its data injected, so test/ci-baseline.mjs runs offline.
//
//   node scripts/ci-baseline.mjs --repo o/n [--branch main] [--workflows deploy.yml,tests.yml,pages.yml]
//        [--limit 50] [--logs 20] [--records <dir of release-record.json>] [--out baseline.json]
//
// --logs N reads the logs of the last N failed test jobs to count which suite
// failed (test/run.mjs prints "── <suite>" then PASS/FAIL lines).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicationOrder, recordKey } from "./release-record.mjs";

const VERIFIED = new Set(["published-verified", "verify-rerun-passed"]);

const seconds = (a, b) => (a && b ? Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000) : null);
export function quantile(xs, q) {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = (v.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return Math.round(v[lo] + (v[hi] - v[lo]) * (i - lo));
}

// One workflow's runs → counts, rates and elapsed time (run_started_at → updated_at).
export function summarizeRuns(runs) {
  const done = runs.filter((r) => r.status === "completed");
  const by = {};
  for (const r of done) by[r.conclusion ?? "none"] = (by[r.conclusion ?? "none"] ?? 0) + 1;
  // A skipped run did no work: it is counted and rated on its own, and kept out
  // of elapsed time and of the failure rate over runs that actually ran.
  const el = done.filter((r) => r.conclusion !== "skipped").map((r) => seconds(r.run_started_at ?? r.created_at, r.updated_at));
  const rate = (n, d = done.length) => (d ? Math.round((n / d) * 1000) / 1000 : null);
  const ran = done.length - (by.skipped ?? 0) - (by.cancelled ?? 0);
  return {
    runs: runs.length, completed: done.length, in_progress: runs.length - done.length, conclusions: by,
    failed: by.failure ?? 0, skipped: by.skipped ?? 0, cancelled: by.cancelled ?? 0, ran,
    failure_rate: rate(by.failure ?? 0), cancellation_rate: rate(by.cancelled ?? 0), skip_rate: rate(by.skipped ?? 0),
    failure_rate_of_ran: rate(by.failure ?? 0, ran),
    elapsed_s: { median: quantile(el, 0.5), p90: quantile(el, 0.9), max: quantile(el, 1) },
    first: runs.map((r) => r.created_at).sort()[0] ?? null, last: runs.map((r) => r.created_at).sort().pop() ?? null,
  };
}

// test/run.mjs output in an Actions log: "<ts> ── <suite>  <description>",
// then "<ts> FAIL  <check>  →  detail". Returns failing suites and checks.
const ANSI = /\x1b\[[0-9;]*m/g;
export function parseSuiteFailures(log) {
  const out = new Map();
  let suite = null;
  for (const raw of String(log).split("\n")) {
    const line = raw.replace(ANSI, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "");
    const h = line.match(/^── (\S+)/);
    if (h) { suite = h[1]; continue; }
    const f = line.match(/^FAIL {2}(.*?)(?: {2}→ {2}.*)?$/);
    if (f) {
      const k = suite ?? "(before any suite header)";
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(f[1].trim());
    }
  }
  return [...out].map(([s, checks]) => ({ suite: s, checks }));
}

// Suite → number of runs it failed in, and its checks.
export function suiteFrequency(perRun) {
  const freq = new Map();
  for (const { run_id, failures } of perRun) {
    for (const { suite, checks } of failures) {
      const e = freq.get(suite) ?? { suite, runs: 0, run_ids: [], checks: new Set() };
      e.runs++; e.run_ids.push(run_id); checks.forEach((c) => e.checks.add(c));
      freq.set(suite, e);
    }
  }
  return [...freq.values()].sort((a, b) => b.runs - a.runs || a.suite.localeCompare(b.suite))
    .map((e) => ({ ...e, checks: [...e.checks] }));
}

// Deploy runs: was a publishing job skipped, and why. `jobs` per run as the
// Actions API lists them. A publishing job is named deploy or upload.
export function deploySkips(deployRuns, jobsByRun) {
  const rows = [];
  for (const r of deployRuns) {
    const jobs = jobsByRun[r.id];
    if (!jobs) { rows.push({ run_id: r.id, head_sha: r.head_sha, outcome: "jobs-unread" }); continue; }
    // A run cancelled by its concurrency group before any job started.
    if (!jobs.length) { rows.push({ run_id: r.id, head_sha: r.head_sha, created_at: r.created_at, outcome: "no-jobs", conclusion: r.conclusion ?? null }); continue; }
    const pub = jobs.filter((j) => /^(deploy|upload)\b/i.test(j.name));
    const gate = jobs.filter((j) => !pub.includes(j) && j.conclusion === "failure").map((j) => j.name);
    const skipped = pub.length > 0 && pub.every((j) => j.conclusion === "skipped");
    const ran = pub.some((j) => ["success", "failure", "cancelled"].includes(j.conclusion));
    rows.push({ run_id: r.id, head_sha: r.head_sha, created_at: r.created_at,
      outcome: !pub.length ? "no-publish-job" : skipped ? "skipped" : ran ? `ran-${pub.map((j) => j.conclusion).join("/")}` : "pending",
      skipped_because: skipped ? (gate.length ? `gate failed: ${gate.join(", ")}` : r.conclusion === "cancelled" ? "run cancelled" : "condition not met") : null });
  }
  const count = (o) => rows.filter((x) => x.outcome === o).length;
  return { runs: rows.length, skipped: count("skipped"), ran: rows.filter((x) => x.outcome.startsWith("ran-")).length,
           no_jobs: count("no-jobs"), unread: count("jobs-unread"), rows };
}

// Pages push runs (#582): published, superseded, not-published or failed,
// from job names, conclusions and the failing step the jobs API lists.
// Superseded has three forms: the early "Still the current main" job found
// a newer head (production skipped); the late in-job check did (production
// green, its upload step skipped); and, for runs before that split, the
// production job failing at "Pre-upload — still the current main" (legacy:
// such a run also covers a head that could not be read, which the API does
// not tell apart).
const PAGES = { build: "Build site", parity: "Parity with Jekyll output", current: "Still the current main",
  production: "Production upload (credentialed)", verify: "Verify production" };
const PAGES_UPLOAD_STEP = /^Upload to Pages \(production branch\)/;
const PAGES_LEGACY_SUPERSEDED_STEP = /^Pre-upload — still the current main/;
export function pagesOutcomes(runs, jobsByRun) {
  const rows = [];
  for (const r of runs) {
    const base = { run_id: r.id, head_sha: r.head_sha, created_at: r.created_at };
    const jobs = jobsByRun[r.id];
    const row = (outcome, why, extra = {}) => rows.push({ ...base, outcome, why, ...extra });
    if (!jobs) { row("jobs-unread", "the run's jobs could not be read"); continue; }
    if (r.status && r.status !== "completed") { row("pending", `run ${r.status}`); continue; }
    if (!jobs.length) { row("not-published", r.conclusion === "cancelled" ? "run cancelled before any job started" : "no jobs"); continue; }
    const job = (n) => jobs.find((j) => j.name === n);
    const c = (n) => job(n)?.conclusion ?? null;
    const failedStep = (n) => (job(n)?.steps || []).find((s) => s.conclusion === "failure")?.name ?? null;
    const step = (n, re) => (job(n)?.steps || []).find((s) => re.test(s.name));
    // The Jekyll parity job gates only the runs that have one: it goes with
    // Jekyll (#79), and a run without it is not "parity absent".
    const gate = [PAGES.build, ...(job(PAGES.parity) ? [PAGES.parity] : [])].find((n) => c(n) !== "success");
    if (gate) { row("not-published", `${gate} ${c(gate) ?? "absent"}`); continue; }
    if (c(PAGES.current) === "failure") { row("not-published", "main's head could not be read (early check)"); continue; }
    const prod = c(PAGES.production);
    if (prod === "skipped" || prod == null) {
      if (c(PAGES.current) === "success") row("superseded", "a newer head before pages-production (early check)");
      else row("not-published", `production ${prod ?? "absent"}`);
      continue;
    }
    if (prod === "failure") {
      const at = failedStep(PAGES.production);
      if (at && PAGES_LEGACY_SUPERSEDED_STEP.test(at)) row("superseded", `production failed at "${at}"`, { legacy: true });
      else if (at && PAGES_UPLOAD_STEP.test(at)) row("failed", `production failed at "${at}"`);
      else if (at) row("not-published", `production failed before the upload, at "${at}"`);
      else row("failed", "production failed at an unlisted step");
      continue;
    }
    if (prod !== "success") { row("failed", `production ${prod}: the upload may have started`); continue; }
    const up = step(PAGES.production, PAGES_UPLOAD_STEP);
    if (up?.conclusion === "skipped") { row("superseded", "a newer head while waiting for pages-production (late check)"); continue; }
    const v = c(PAGES.verify);
    if (v === "success") row("published", "uploaded and verified");
    else row("failed", `uploaded; Verify production ${v ?? "absent"}`);
  }
  const count = (o) => rows.filter((x) => x.outcome === o).length;
  return { runs: rows.length, published: count("published"), superseded: count("superseded"), not_published: count("not-published"),
           failed: count("failed"), pending: count("pending"), unread: count("jobs-unread"), rows };
}

export function releaseCounts(records) {
  const by = {};
  for (const r of records) by[r.end_state] = (by[r.end_state] ?? 0) + 1;
  const verified = records.filter((r) => VERIFIED.has(r.end_state));
  // Newest by publication (#553): the upload's finish time or, for a
  // verify-only dispatch, the time of its check. Never `generated_at`, which a
  // re-run of the record job writes again.
  const last = publicationOrder(verified).pop() ?? null;
  return { records: records.length, end_states: by, verified: verified.length,
           last_verified: last ? { commit: last.commit, at: recordKey(last).at ?? null } : null,
           basis: records.length ? "release-record artifacts" : "no release-record artifacts read: verified releases are unknown, not zero" };
}

export function buildBaseline({ repo, branch, workflows, deploy, pages = null, suites, records, at = new Date().toISOString() }) {
  return { schema: 1, repo, branch, generated_at: at, workflows, deploy, ...(pages ? { pages } : {}), failing_suites: suites, releases: records };
}

export function summaryMarkdown(b) {
  const lines = [`## CI baseline (${b.branch}, generated ${b.generated_at})`, "",
    "| Workflow | Runs | Failure | Cancelled | Skipped | Median s | p90 s |", "|---|---|---|---|---|---|---|"];
  for (const [name, w] of Object.entries(b.workflows)) {
    lines.push(`| ${name} | ${w.completed}/${w.runs} | ${w.failure_rate ?? "—"} | ${w.cancellation_rate ?? "—"} | ${w.skip_rate ?? "—"} | ${w.elapsed_s.median ?? "—"} | ${w.elapsed_s.p90 ?? "—"} |`);
  }
  if (b.deploy) lines.push("", `**Deploy:** ${b.deploy.skipped} of ${b.deploy.runs} run(s) skipped publishing, ${b.deploy.ran} ran${b.deploy.no_jobs ? `, ${b.deploy.no_jobs} cancelled before any job` : ""}${b.deploy.unread ? `, ${b.deploy.unread} unread` : ""}.`);
  if (b.pages) lines.push("", `**Pages (push):** ${b.pages.published} published, ${b.pages.superseded} superseded, ${b.pages.not_published} not published, ${b.pages.failed} failed of ${b.pages.runs} run(s)${b.pages.pending ? `, ${b.pages.pending} pending` : ""}${b.pages.unread ? `, ${b.pages.unread} unread` : ""}.`);
  if (b.failing_suites) lines.push("", `**Failing suites** (${b.failing_suites.logs_read} log(s) read):`,
    ...b.failing_suites.frequency.map((s) => `- \`${s.suite}\`: ${s.runs} run(s); ${s.checks.slice(0, 3).join("; ")}`));
  if (b.releases) lines.push("", `**Verified releases:** ${b.releases.verified} (${b.releases.basis}).`);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const repo = arg("--repo"), branch = arg("--branch", "main"), limit = Number(arg("--limit", "50"));
  if (!repo) { console.error("usage: ci-baseline.mjs --repo <o/n> [--branch main] [--workflows a.yml,b.yml] [--logs N] [--out f]"); process.exit(2); }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const get = async (p, text = false) => {
    const res = await fetch(`https://api.github.com${p}`, { headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
    return text ? res.text() : res.json();
  };
  const names = arg("--workflows", "deploy.yml,tests.yml,pages.yml").split(",").filter(Boolean);
  const workflows = {}, runsBy = {};
  for (const w of names) {
    runsBy[w] = (await get(`/repos/${repo}/actions/workflows/${w}/runs?branch=${branch}&per_page=${limit}`)).workflow_runs;
    workflows[w] = summarizeRuns(runsBy[w]);
  }
  let deploy = null;
  if (runsBy["deploy.yml"]) {
    const jobsByRun = {};
    for (const r of runsBy["deploy.yml"]) { try { jobsByRun[r.id] = (await get(`/repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`)).jobs; } catch { /* unread */ } }
    deploy = deploySkips(runsBy["deploy.yml"], jobsByRun);
  }
  let pages = null;
  if (runsBy["pages.yml"]) {
    const push = runsBy["pages.yml"].filter((r) => r.event === "push"), jobsByRun = {};
    for (const r of push) { try { jobsByRun[r.id] = (await get(`/repos/${repo}/actions/runs/${r.id}/jobs?per_page=100&filter=latest`)).jobs; } catch { /* unread */ } }
    pages = pagesOutcomes(push, jobsByRun);
  }
  let suites = null;
  const nLogs = Number(arg("--logs", "0"));
  if (nLogs > 0) {
    const perRun = [];
    const failedRuns = Object.values(runsBy).flat().filter((r) => r.conclusion === "failure").slice(0, nLogs);
    for (const r of failedRuns) {
      try {
        const jobs = (await get(`/repos/${repo}/actions/runs/${r.id}/jobs?per_page=100`)).jobs.filter((j) => j.conclusion === "failure");
        const failures = [];
        for (const j of jobs) failures.push(...parseSuiteFailures(await get(`/repos/${repo}/actions/jobs/${j.id}/logs`, true)));
        perRun.push({ run_id: r.id, failures });
      } catch { /* log expired or unreadable: not counted */ }
    }
    suites = { logs_read: perRun.length, frequency: suiteFrequency(perRun) };
  }
  const recDir = arg("--records");
  const recs = recDir && fs.existsSync(recDir) ? fs.readdirSync(recDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(recDir, f), "utf8"))) : [];
  const b = buildBaseline({ repo, branch, workflows, deploy, pages, suites, records: releaseCounts(recs) });
  if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(b, null, 2) + "\n");
  const md = summaryMarkdown(b);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}
