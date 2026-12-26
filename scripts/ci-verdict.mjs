#!/usr/bin/env node
// One CI verdict (#572). It reads the result of every prerequisite job and
// fails unless each one that applies to this event succeeded. On a merge-queue
// commit it also requires that every pull request in the group has a
// successful "Dependency review and source quality" on its head commit. It also enforces the
// migration hold (scripts/migration-hold.mjs).
//
// The rules are in .github/ci-verdict.json. A skipped prerequisite passes only
// where that file names a reason for skipping on this event.
//
// Pure functions (no I/O): validateRules, verdict, attributeCommits,
// pickCheckRun, checkWorkflowShape. collectConstituents takes an injected
// api(path) function, so tests run offline.
//
// CLI, inside the verdict job:
//   NEEDS_JSON='${{ toJSON(needs) }}' node scripts/ci-verdict.mjs
//   (reads GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY,
//    GITHUB_TOKEN, GITHUB_API_URL, GITHUB_STEP_SUMMARY)
// CLI, anywhere: node scripts/ci-verdict.mjs --shape [--root DIR]
//   checks the workflow files against the rule table.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readHold } from "./migration-hold.mjs";

export const RULES_FILE = ".github/ci-verdict.json";
const RESULTS = new Set(["success", "failure", "cancelled", "skipped"]);

// ── Rule table ───────────────────────────────────────────────────────────────
export function validateRules(rules) {
  const problems = [];
  const p = (code, detail) => problems.push({ code, detail });
  if (!rules || typeof rules !== "object") return [{ code: "bad-rules", detail: "not an object" }];
  if (rules.version !== 1) p("bad-version", rules.version);
  for (const k of ["workflow", "verdict_job", "verdict_name"]) if (typeof rules[k] !== "string" || !rules[k]) p("missing-field", k);
  const events = Array.isArray(rules.events) ? rules.events : [];
  if (!events.length) p("no-events", null);
  const pre = Array.isArray(rules.prerequisites) ? rules.prerequisites : [];
  if (!pre.length) p("no-prerequisites", null);
  const ids = new Set();
  for (const r of pre) {
    if (!r || typeof r.id !== "string" || !/^[a-z][a-z0-9_-]*$/.test(r.id)) { p("bad-id", r && r.id); continue; }
    if (ids.has(r.id)) p("duplicate-id", r.id);
    ids.add(r.id);
    if (r.id === rules.verdict_job) p("verdict-is-prerequisite", r.id);
    if (typeof r.workflow !== "string" || !/^[A-Za-z0-9_.-]+\.ya?ml$/.test(r.workflow)) p("bad-workflow", r.id);
    if (!Array.isArray(r.required_on) || !r.required_on.length) p("no-required-on", r.id);
    for (const e of r.required_on || []) if (!events.includes(e)) p("unknown-event", { id: r.id, event: e });
    const skips = r.skip_allowed_on ?? {};
    if (typeof skips !== "object" || Array.isArray(skips)) { p("bad-skip-rule", r.id); continue; }
    for (const [e, reason] of Object.entries(skips)) {
      if (!events.includes(e)) p("unknown-event", { id: r.id, event: e });
      if (typeof reason !== "string" || reason.trim().length < 10) p("skip-without-reason", { id: r.id, event: e });
    }
  }
  const ev = rules.constituent_evidence;
  if (ev) {
    if (!Array.isArray(ev.on) || !ev.on.length || ev.on.some((e) => !events.includes(e))) p("bad-evidence-events", ev.on);
    if (typeof ev.check_name !== "string" || !ev.check_name) p("bad-evidence-check", ev.check_name);
  }
  for (const u of rules.uncovered || []) {
    if (!u || typeof u.workflow !== "string") { p("bad-uncovered", u); continue; }
    if (typeof u.reason !== "string" || u.reason.trim().length < 10) p("uncovered-without-reason", u.workflow);
    if (!/^#\d+$/.test(u.issue || "")) p("uncovered-without-issue", u.workflow);
  }
  return problems;
}

// ── Verdict ──────────────────────────────────────────────────────────────────
// needs: the toJSON(needs) object, { id: { result, outputs } }.
// constituents: on an evidence event, [{ pr, head_sha, conclusion }] or null
// when evidence could not be collected; problems from collection are passed
// in evidenceProblems. holdProblems: what the migration hold refuses.
export function verdict({ event, needs, rules, constituents, evidenceProblems = [], holdProblems = [] }) {
  const problems = [];
  const rows = [];
  const p = (code, id, detail) => problems.push({ code, id, detail });
  for (const v of validateRules(rules)) p("rules-" + v.code, null, v.detail);
  if (!rules.events?.includes(event)) p("unknown-event", null, event);
  const got = needs && typeof needs === "object" ? needs : {};
  const known = new Set((rules.prerequisites || []).map((r) => r.id));
  for (const id of Object.keys(got)) if (!known.has(id)) p("unlisted-prerequisite", id, "in needs but not in " + RULES_FILE);
  for (const r of rules.prerequisites || []) {
    const required = (r.required_on || []).includes(event);
    const result = got[r.id]?.result;
    let status = "ok", why = "";
    if (!(r.id in got)) { status = required ? "missing" : "not-required"; why = "not in needs"; }
    else if (!required) { status = "not-required"; why = result; }
    else if (result === "success") status = "ok";
    else if (result === "skipped") {
      const reason = r.skip_allowed_on?.[event];
      if (reason) { status = "ok"; why = "skip allowed: " + reason; }
      else { status = "unexpected-skip"; why = "skipped, and no rule allows a skip on " + event; }
    } else if (result === "failure" || result === "cancelled") { status = result; why = result; }
    else { status = "unknown-result"; why = JSON.stringify(result); }
    rows.push({ id: r.id, required, result: result ?? null, status, why });
    if (!["ok", "not-required"].includes(status)) p(status, r.id, why);
  }
  const ev = rules.constituent_evidence;
  if (ev && ev.on.includes(event)) {
    for (const e of evidenceProblems) p("evidence-" + e.code, e.pr ?? null, e.detail);
    if (!Array.isArray(constituents)) p("evidence-missing", null, "no constituent list was collected");
    else {
      if (!constituents.length) p("evidence-empty", null, "the group has no pull requests");
      for (const c of constituents) {
        if (c.conclusion !== "success") p("evidence-not-success", "#" + c.pr, `${ev.check_name} on ${c.head_sha}: ${c.conclusion ?? "absent"}`);
      }
    }
  }
  for (const h of holdProblems) p(h.code, null, h.detail);
  return { ok: problems.length === 0, problems, rows };
}

// ── merge_group evidence ─────────────────────────────────────────────────────
const MERGE_SUBJECT = /^Merge pull request #(\d+) /;
const SQUASH_SUBJECT = /\(#(\d+)\)\s*$/;
const QUEUE_REF = /gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]{7,40}$/;

// commits: [{ sha, message, pulls?: [number] }]. Returns the PR numbers and the
// commits that could not be attributed to any PR (which fail the verdict).
export function attributeCommits(commits, headRef) {
  const prs = new Set();
  const unattributed = [];
  const fromRef = QUEUE_REF.exec(headRef || "");
  if (fromRef) prs.add(Number(fromRef[1]));
  for (const c of commits) {
    const subject = String(c.message || "").split("\n")[0];
    const found = new Set(c.pulls || []);
    for (const re of [MERGE_SUBJECT, SQUASH_SUBJECT]) { const m = re.exec(subject); if (m) found.add(Number(m[1])); }
    if (!found.size) unattributed.push(c.sha);
    for (const n of found) prs.add(n);
  }
  return { prs: [...prs].sort((a, b) => a - b), unattributed };
}

// The newest check run whose name is checkName, or ends in " / checkName"
// (the prefix a reusable-workflow call adds).
export function pickCheckRun(runs, checkName) {
  const hits = (runs || []).filter((r) => r.name === checkName || String(r.name).endsWith(" / " + checkName));
  hits.sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")) || (b.id || 0) - (a.id || 0));
  return hits[0] || null;
}

// api(path) → parsed JSON for GET {GITHUB_API_URL}{path}.
export async function collectConstituents({ api, repo, baseSha, headSha, headRef, checkName }) {
  const problems = [];
  const cmp = await api(`/repos/${repo}/compare/${baseSha}...${headSha}`);
  const list = cmp.commits || [];
  if (typeof cmp.total_commits === "number" && cmp.total_commits > list.length) {
    problems.push({ code: "too-many-commits", detail: `${cmp.total_commits} commits, ${list.length} listed` });
  }
  const commits = [];
  for (const c of list) {
    const subject = String(c.commit?.message || "");
    let pulls = [];
    if (!MERGE_SUBJECT.test(subject.split("\n")[0]) && !SQUASH_SUBJECT.test(subject.split("\n")[0])) {
      const assoc = await api(`/repos/${repo}/commits/${c.sha}/pulls`);
      pulls = (assoc || []).map((pr) => pr.number);
    }
    commits.push({ sha: c.sha, message: subject, pulls });
  }
  const { prs, unattributed } = attributeCommits(commits, headRef);
  for (const sha of unattributed) problems.push({ code: "unattributed-commit", detail: sha });
  const constituents = [];
  for (const n of prs) {
    const pr = await api(`/repos/${repo}/pulls/${n}`);
    const head = pr.head?.sha;
    const runs = await api(`/repos/${repo}/commits/${head}/check-runs?per_page=100`);
    const run = pickCheckRun(runs.check_runs, checkName);
    constituents.push({ pr: n, head_sha: head, conclusion: run ? run.conclusion ?? run.status : null, check: run?.name ?? null });
  }
  return { constituents, problems };
}

// ── Workflow shape ───────────────────────────────────────────────────────────
// files: { "<name>.yml": text }, keyed by file name in the workflows directory
// (rule-table workflow names are bare file names too). Checks the verdict workflow and
// every workflow it calls against the rule table, and that every workflow the
// verdict does not call is listed under `uncovered` with a reason. load is a
// YAML parser (js-yaml's load); the verdict job itself needs no dependencies.
export function checkWorkflowShape({ files, rules, load }) {
  const problems = [];
  const p = (code, detail) => problems.push({ code, detail });
  const parse = (f) => { try { return load(files[f]); } catch (e) { p("yaml-error", { file: f, error: e.message }); return null; } };
  const triggers = (w) => (w && typeof w.on === "object" && w.on !== null ? w.on : typeof w?.on === "string" ? { [w.on]: null } : {});
  if (!(rules.workflow in files)) { p("verdict-workflow-missing", rules.workflow); return problems; }
  const ci = parse(rules.workflow);
  if (!ci) return problems;
  const on = triggers(ci);
  for (const e of rules.events) if (!(e in on)) p("verdict-trigger-missing", e);
  for (const e of rules.events) if (on[e] && (on[e].paths || on[e]["paths-ignore"])) p("verdict-path-filtered", e);
  if ("pull_request_target" in on) p("verdict-on-pull_request_target", null);
  const job = ci.jobs?.[rules.verdict_job];
  if (!job) { p("verdict-job-missing", rules.verdict_job); return problems; }
  if (job.name !== rules.verdict_name) p("verdict-name", job.name);
  if (!/^\$\{\{\s*always\(\)\s*\}\}$|^always\(\)$/.test(String(job.if ?? ""))) p("verdict-not-always", job.if ?? null);
  const needs = [].concat(job.needs || []).sort();
  const ids = rules.prerequisites.map((r) => r.id).sort();
  if (JSON.stringify(needs) !== JSON.stringify(ids)) p("needs-mismatch", { needs, rules: ids });
  for (const [scope, perms] of [["workflow", ci.permissions], ["verdict", job.permissions]]) {
    if (perms && typeof perms === "object") for (const [k, v] of Object.entries(perms)) if (v === "write") p("write-permission", { scope, k });
    if (perms === "write-all") p("write-permission", { scope });
  }
  const called = new Set();
  for (const r of rules.prerequisites) {
    const j = ci.jobs?.[r.id];
    if (!j) { p("prerequisite-job-missing", r.id); continue; }
    const want = "./.github/workflows/" + r.workflow;
    if (j.uses !== want) { p("prerequisite-not-called", { id: r.id, uses: j.uses ?? null, want }); continue; }
    called.add(r.workflow);
    // Credential-free (#131): fork and Dependabot pull requests run the same
    // calls, so no secret is handed to a called workflow.
    if (j.secrets !== undefined) p("secrets-passed", { id: r.id, secrets: j.secrets });
    if (!(r.workflow in files)) { p("called-workflow-missing", r.workflow); continue; }
    const w = parse(r.workflow);
    const ton = triggers(w);
    if (!("workflow_call" in ton)) p("called-without-workflow_call", r.workflow);
    for (const [e, cfg] of Object.entries(ton)) if (cfg && (cfg.paths || cfg["paths-ignore"])) p("called-path-filtered", { workflow: r.workflow, event: e });
    // Reached through ci.yml on pull_request; its own pull_request trigger would run it twice.
    if ("pull_request" in ton) p("called-also-on-pull_request", r.workflow);
    const cc = w?.concurrency;
    const group = typeof cc === "string" ? cc : cc?.group;
    const ciGroup = typeof ci.concurrency === "string" ? ci.concurrency : ci.concurrency?.group;
    if (group && ciGroup && group === ciGroup) p("concurrency-deadlock", { workflow: r.workflow, group });
  }
  const uncovered = new Map((rules.uncovered || []).map((u) => [u.workflow, u]));
  for (const f of Object.keys(files)) {
    if (f === rules.workflow || called.has(f)) { if (uncovered.has(f)) p("uncovered-but-called", f); continue; }
    const ton = triggers(parse(f));
    const runsOnPrOrQueue = "pull_request" in ton || "pull_request_target" in ton || "merge_group" in ton;
    if (runsOnPrOrQueue && !uncovered.has(f)) p("workflow-not-covered", f);
  }
  for (const f of uncovered.keys()) if (!(f in files)) p("uncovered-stale", f);
  return problems;
}

export function readWorkflows(root) {
  const dir = path.join(root, ".github/workflows");
  const files = {};
  for (const f of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) files[f] = fs.readFileSync(path.join(dir, f), "utf8");
  return files;
}

export function readRules(root) {
  return JSON.parse(fs.readFileSync(path.join(root, RULES_FILE), "utf8"));
}

export function renderSummary(event, out) {
  const lines = [`### ${out.ok ? "✅" : "❌"} CI verdict (${event})`, "", "| Prerequisite | Required | Result | Verdict |", "|---|---|---|---|"];
  for (const r of out.rows) lines.push(`| ${r.id} | ${r.required ? "yes" : "no"} | ${r.result ?? "—"} | ${r.status}${r.why ? ": " + r.why : ""} |`);
  if (out.problems.length) { lines.push("", "**Problems**", ""); for (const q of out.problems) lines.push(`- \`${q.code}\`${q.id ? " " + q.id : ""}: ${typeof q.detail === "string" ? q.detail : JSON.stringify(q.detail)}`); }
  return lines.join("\n") + "\n";
}

// ── CLI ──────────────────────────────────────────────────────────────────────
async function main(argv) {
  const rootArg = argv.indexOf("--root");
  const root = rootArg >= 0 ? argv[rootArg + 1] : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const rules = readRules(root);
  if (argv.includes("--shape")) {
    const { load } = await import("js-yaml");
    const problems = [...validateRules(rules), ...checkWorkflowShape({ files: readWorkflows(root), rules, load })];
    if (argv.includes("--json")) console.log(JSON.stringify(problems, null, 2));
    else if (!problems.length) console.log("ci-verdict shape: ok");
    else for (const q of problems) console.log(`${q.code}: ${JSON.stringify(q.detail)}`);
    return problems.length ? 1 : 0;
  }
  const event = process.env.GITHUB_EVENT_NAME;
  let needs;
  try { needs = JSON.parse(process.env.NEEDS_JSON || ""); } catch { console.log("::error title=CI verdict::NEEDS_JSON is not JSON"); return 1; }
  const base = process.env.GITHUB_API_URL || "https://api.github.com";
  const api = async (p) => {
    const res = await fetch(base + p, { headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
    if (!res.ok) throw new Error(`GET ${p}: HTTP ${res.status}`);
    return res.json();
  };
  const payload = () => JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  let constituents = null, evidenceProblems = [];
  if (rules.constituent_evidence?.on.includes(event)) {
    try {
      const mg = payload().merge_group || {};
      ({ constituents, problems: evidenceProblems } = await collectConstituents({ api, repo: process.env.GITHUB_REPOSITORY, baseSha: mg.base_sha, headSha: mg.head_sha, headRef: mg.head_ref, checkName: rules.constituent_evidence.check_name }));
    } catch (e) { evidenceProblems = [{ code: "collection-failed", detail: e.message }]; }
  }
  // A push to main is past the point where the hold can stop anything.
  let holdProblems = [];
  if (event === "pull_request" || event === "merge_group") {
    let head;
    try { const e = payload(); head = e.pull_request?.head?.sha ?? e.merge_group?.head_sha; } catch { /* readHold reports it */ }
    holdProblems = await readHold({ api, repo: process.env.GITHUB_REPOSITORY, head, root });
  }
  const out = verdict({ event, needs, rules, constituents, evidenceProblems, holdProblems });
  const md = renderSummary(event, out);
  process.stdout.write(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  for (const q of out.problems) console.log(`::error title=CI verdict ${q.code}::${q.id ? q.id + ": " : ""}${typeof q.detail === "string" ? q.detail : JSON.stringify(q.detail)}`);
  return out.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 1; });
}
