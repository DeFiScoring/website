#!/usr/bin/env node
// The proposed protection policy for main (docs/branch-policy.json, #549):
// check it against the workflows, and compare it offline with what the GitHub
// API reports. Read-only: it changes no setting and calls no API itself.
//
//   node scripts/branch-policy.mjs shape
//       every required check is a job `name` in its workflow that runs on
//       pull_request and merge_group, unfiltered, with if: always(), and is
//       produced by GitHub Actions; no check listed as not_required is required.
//   node scripts/branch-policy.mjs compare --branch <branch.json> --rules <rules.json> [--protection <protection.json>] [--json] [--strict]
//       compares the API's view of main with the policy. Inputs are saved
//       responses of these read-only calls (a file holding an error body, for
//       example a 403, is reported as unknown, never as matching):
//         gh api repos/{owner}/{repo}/branches/main               > branch.json
//         gh api repos/{owner}/{repo}/rules/branches/main         > rules.json
//         gh api repos/{owner}/{repo}/branches/main/protection    > protection.json   (often 403)
//       Findings (attention): main-unprotected, pull-request-not-required,
//       required-check-missing:<name>, required-check-wrong-producer:<name>,
//       not-up-to-date-and-no-queue, up-to-date-on-but-not-agreed, force-push-allowed, deletion-allowed,
//       not-required-is-required:<name>. Findings (unknown): <source>-unreadable.
//       Exit 0 unless --strict and a finding exists (then 1).
//
// Pure functions are exported for test/branch-policy.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const POLICY_FILE = "docs/branch-policy.json";
export const ACTIONS_APP_ID = 15368;

export function validatePolicy(pol) {
  const problems = [];
  const p = (code, detail) => problems.push({ code, detail });
  if (!pol || pol.schema !== 1) return [{ code: "bad-schema", detail: pol?.schema ?? null }];
  if (typeof pol.branch !== "string" || !pol.branch) p("missing-field", "branch");
  if (pol.require_pull_request !== true) p("pull-request-not-required", null);
  const checks = Array.isArray(pol.required_checks) ? pol.required_checks : [];
  if (!checks.length) p("no-required-checks", null);
  const seen = new Set();
  for (const c of checks) {
    if (!c || typeof c.name !== "string" || !c.name) { p("bad-check", c); continue; }
    if (seen.has(c.name)) p("duplicate-check", c.name);
    seen.add(c.name);
    if (c.producer !== "github-actions" || c.integration_id !== ACTIONS_APP_ID) p("check-not-pinned-to-actions", c.name);
    if (typeof c.workflow !== "string" || typeof c.job !== "string") p("check-without-source", c.name);
  }
  for (const n of pol.not_required || []) {
    if (!n?.name || typeof n.reason !== "string" || n.reason.length < 10) p("not-required-without-reason", n?.name ?? null);
    if (seen.has(n?.name)) p("required-and-not-required", n.name);
  }
  for (const k of ["required_approvals", "strict_up_to_date"]) {
    const v = pol[k];
    if (!v || (v.value === null && v.decision !== "owner")) p("undecided-without-owner", k);
  }
  if (!Array.isArray(pol.bypass)) p("missing-field", "bypass");
  for (const e of pol.exceptions || []) if (!e?.reason) p("exception-without-reason", e);
  if (!Array.isArray(pol.readiness?.counted_workflows) || !pol.readiness.counted_workflows.length) p("no-counted-workflows", null);
  return problems;
}

// Every required check must be a job that always reports on a pull request
// and on a queue commit; otherwise a required check would wait forever or be
// satisfied by a skip. files: { "ci.yml": text }, load: js-yaml's load.
export function checkPolicyShape({ policy, files, load }) {
  const problems = [];
  const p = (code, detail) => problems.push({ code, detail });
  for (const c of policy.required_checks || []) {
    const text = files[c.workflow];
    if (text == null) { p("check-workflow-missing", c); continue; }
    let w;
    try { w = load(text); } catch (e) { p("yaml-error", { workflow: c.workflow, error: e.message }); continue; }
    const on = w && typeof w.on === "object" && w.on ? w.on : typeof w?.on === "string" ? { [w.on]: null } : {};
    for (const e of ["pull_request", "merge_group"]) {
      if (!(e in on)) p("check-not-on-event", { name: c.name, event: e });
      else if (on[e] && (on[e].paths || on[e]["paths-ignore"] || on[e].branches || on[e]["branches-ignore"])) p("check-event-filtered", { name: c.name, event: e });
    }
    const job = w?.jobs?.[c.job];
    if (!job) { p("check-job-missing", c); continue; }
    if (job.name !== c.name) p("check-name-mismatch", { expected: c.name, job: job.name ?? null });
    if (!/^\$\{\{\s*always\(\)\s*\}\}$|^always\(\)$/.test(String(job.if ?? ""))) p("check-not-always", { name: c.name, if: job.if ?? null });
    if (job["continue-on-error"] !== undefined) p("check-continue-on-error", c.name);
  }
  // A not_required name must not be the name of a required check.
  const req = new Set((policy.required_checks || []).map((c) => c.name));
  for (const n of policy.not_required || []) if (req.has(n.name)) p("required-and-not-required", n.name);
  return problems;
}

const isError = (x) => x == null || (typeof x === "object" && !Array.isArray(x) && (typeof x.status === "string" || typeof x.status === "number") && typeof x.message === "string");

// branch: GET branches/{b}; rules: GET rules/branches/{b} (array);
// protection: GET branches/{b}/protection (optional, often 403).
export function compare({ policy, branch, rules, protection }) {
  const findings = [];
  const f = (level, code, detail = null) => findings.push({ level, code, detail });
  const branchOk = !isError(branch) && typeof branch?.protected === "boolean";
  const rulesOk = Array.isArray(rules);
  if (!branchOk) f("unknown", "branch-unreadable", branch?.message ?? null);
  if (!rulesOk) f("unknown", "rules-unreadable", rules?.message ?? null);
  if (protection !== undefined && isError(protection)) f("unknown", "protection-unreadable", `${protection?.status ?? ""} ${protection?.message ?? ""}`.trim());
  if (!branchOk && !rulesOk) return findings;

  const rule = (type) => (rulesOk ? rules.filter((r) => r?.type === type) : []);
  const prot = branchOk ? branch.protection || {} : {};
  const classic = prot.enabled ? prot.required_status_checks || {} : {};
  // Required checks from rulesets (with their integration) and from classic protection.
  const required = new Map();
  for (const r of rule("required_status_checks")) {
    for (const c of r.parameters?.required_status_checks || []) required.set(c.context, c.integration_id ?? null);
  }
  for (const c of classic.checks || []) if (!required.has(c.context)) required.set(c.context, c.app_id ?? null);
  for (const ctx of classic.contexts || []) if (!required.has(ctx)) required.set(ctx, null);

  if (branchOk && !branch.protected && !rule("pull_request").length && !required.size) f("attention", "main-unprotected");
  if (policy.require_pull_request && !rule("pull_request").length && !(protection && !isError(protection) && protection.required_pull_request_reviews)) f("attention", "pull-request-not-required");
  for (const c of policy.required_checks || []) {
    if (!required.has(c.name)) f("attention", `required-check-missing:${c.name}`);
    else if (required.get(c.name) !== c.integration_id) f("attention", `required-check-wrong-producer:${c.name}`, { expected: c.integration_id, got: required.get(c.name) });
  }
  for (const n of policy.not_required || []) if (required.has(n.name)) f("attention", `not-required-is-required:${n.name}`, n.reason);
  const strict = rule("required_status_checks").some((r) => r.parameters?.strict_required_status_checks_policy === true) || classic.strict === true;
  const queue = rule("merge_queue").length > 0;
  // `false` is the owner's recorded choice: a base may be behind. Then turning
  // the setting on is the drift, not leaving it off. Undecided stays a finding.
  if (required.size && policy.strict_up_to_date?.value === false) { if (strict) f("attention", "up-to-date-on-but-not-agreed"); }
  else if (required.size && !strict && !queue) f("attention", "not-up-to-date-and-no-queue");
  if (policy.block_force_pushes && rulesOk && !rule("non_fast_forward").length && !(protection && !isError(protection) && protection.allow_force_pushes?.enabled === false)) f("attention", "force-push-allowed");
  if (policy.restrict_deletions && rulesOk && !rule("deletion").length && !(protection && !isError(protection) && protection.allow_deletions?.enabled === false)) f("attention", "deletion-allowed");
  if (queue && !policy.merge_queue?.enabled) f("attention", "merge-queue-on-but-not-agreed");
  return findings;
}

export function readPolicy(root) { return JSON.parse(fs.readFileSync(path.join(root, POLICY_FILE), "utf8")); }

async function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const policy = readPolicy(root);
  const cmd = argv[0];
  if (cmd === "shape") {
    const { load } = await import("js-yaml");
    const dir = path.join(root, ".github/workflows");
    const files = Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
    const problems = [...validatePolicy(policy), ...checkPolicyShape({ policy, files, load })];
    if (!problems.length) console.log(`branch policy: ok (${policy.required_checks.map((c) => c.name).join(", ")})`);
    for (const q of problems) console.log(`${q.code}: ${JSON.stringify(q.detail)}`);
    return problems.length ? 1 : 0;
  }
  if (cmd === "compare") {
    const read = (f) => { if (!f) return undefined; try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return { status: "unreadable", message: e.message }; } };
    const findings = compare({ policy, branch: read(arg("--branch")), rules: read(arg("--rules")), protection: read(arg("--protection")) });
    if (argv.includes("--json")) console.log(JSON.stringify(findings, null, 2));
    else if (!findings.length) console.log("branch policy: the API's view of " + policy.branch + " matches " + POLICY_FILE);
    else for (const x of findings) console.log(`${x.level.toUpperCase().padEnd(9)} ${x.code}${x.detail == null ? "" : "  " + JSON.stringify(x.detail)}`);
    return argv.includes("--strict") && findings.length ? 1 : 0;
  }
  console.error("usage: branch-policy.mjs shape | compare --branch <f> --rules <f> [--protection <f>] [--json] [--strict]");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e); process.exitCode = 2; });
}
