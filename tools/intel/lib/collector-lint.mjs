// Lint of the trusted collector's workflow file (INT-011, #1079, NT-T04-a).
// It is a check for tests and review, apart from collector.mjs, so that the
// collector job itself needs no installed package.
import { load } from "js-yaml";
import { CONTRACT } from "./collector.mjs";

// An allow-list over the parsed workflow file: a trigger, key, action, command
// or permission that is not on it is a problem, and so is a file that cannot
// be read. Nothing passes because the lint did not understand it.
const LINT = {
  top: ["name", "run-name", "on", "permissions", "concurrency", "jobs"],
  trigger: ["workflows", "types", "branches"],
  job: ["name", "runs-on", "needs", "if", "timeout-minutes", "environment", "permissions", "concurrency", "env", "steps"],
  step: ["name", "id", "if", "timeout-minutes", "uses", "with", "env", "run"],
  actions: { "actions/checkout": ["persist-credentials", "fetch-depth"], "actions/setup-node": ["node-version-file"] },
  env: /^(?:GH_TOKEN|RUN_ID|RUN_ATTEMPT|INTEL_[A-Z0-9_]+)$/,
  expression: /^(?:github\.token|github\.repository|github\.event\.workflow_run\.[a-z_]+|secrets\.[A-Z0-9_]+|vars\.INTEL_INGEST_URL|vars\.INTEL_COLLECTOR_KEY_ID)$/,
  // One command: a script of this repository, or a quoted echo without a substitution.
  run: /^(?:node (?:--no-warnings )?tools\/intel\/(?!\S*\.\.)[A-Za-z0-9_./-]+\.mjs(?: (?:[A-Za-z0-9_./=:,-]+|"\$[A-Z_]+"))*|echo "(?:[^"`\\$]|\$[A-Z_])*")\n?$/,
};
const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function lintCollectorWorkflow(text, { policy = CONTRACT.collector_context } = {}) {
  try { return [...new Set(lintProblems(load(String(text)), policy))]; }
  catch { return ["cannot be read as a workflow file"]; }
}

function lintProblems(wf, policy) {
  if (!isMap(wf)) return ["is not a workflow file"];
  const out = [];
  const only = (o, keys, where) => { for (const k of Object.keys(o)) if (!keys.includes(k)) out.push(`${where}: ${k} is not on the allow-list`); };
  const permissions = (p, where) => {
    if (!isMap(p)) { out.push(`${where} grants ${p}`); return; }
    for (const [k, v] of Object.entries(p)) if (v !== "read" && v !== "none") out.push(`${where} grants ${k}: ${v}`);
  };
  const env = (e, where) => {
    if (!isMap(e)) { out.push(`${where}: env is not a map`); return; }
    for (const [k, v] of Object.entries(e)) {
      if (!LINT.env.test(k)) out.push(`${where}: env ${k} is not on the allow-list`);
      for (const [, x] of String(v).matchAll(/\$\{\{\s*([\s\S]*?)\s*\}\}/g)) if (!LINT.expression.test(x)) out.push(`${where}: env ${k} uses an expression that is not on the allow-list`);
    }
  };
  const { jobs, ...rest } = wf;
  only(wf, LINT.top, "workflow");

  const triggers = isMap(wf.on) ? Object.keys(wf.on) : [wf.on ?? []].flat();
  for (const t of triggers) if (t !== "workflow_run") out.push(`runs on ${t}`);
  if (!triggers.includes("workflow_run")) out.push("not triggered by workflow_run");
  else if (!isMap(wf.on.workflow_run)) out.push("workflow_run names no workflows and branches");
  else {
    only(wf.on.workflow_run, LINT.trigger, "workflow_run");
    const branches = [wf.on.workflow_run.branches ?? []].flat();
    if (!branches.length || !branches.every((x) => policy.refs.includes(`refs/heads/${x}`))) out.push(`workflow_run is not limited to ${policy.refs.join(" or ")}`);
  }

  if (wf.permissions === undefined) out.push("no top-level permissions block");
  else permissions(wf.permissions, "workflow");
  // A secret is read by its plain name, and only these two.
  const known = new RegExp(`\\$\\{\\{\\s*secrets\\.(?:${policy.signing_secret}|GITHUB_TOKEN)\\s*\\}\\}`, "g");
  if (/\bsecrets\b/i.test(JSON.stringify(wf).replace(known, ""))) out.push("reads a secret that is not on the allow-list");
  if (JSON.stringify(rest).includes(policy.signing_secret)) out.push(`uses ${policy.signing_secret} outside the ${policy.environment} environment`);

  if (!isMap(jobs) || !Object.keys(jobs).length) return [...out, "no jobs"];
  for (const [id, job] of Object.entries(jobs)) {
    const at = `job ${id}`;
    if (!isMap(job)) { out.push(`${at} is not a map`); continue; }
    only(job, LINT.job, at);
    if (job.secrets === "inherit") out.push("passes secrets: inherit");
    if (!/^ubuntu-[a-z0-9.-]+$/.test(String(job["runs-on"]))) out.push(`${at} does not run on a hosted runner`);
    if (job.permissions !== undefined) permissions(job.permissions, at);
    if (job.env !== undefined) env(job.env, at);
    const environment = isMap(job.environment) ? job.environment.name : job.environment;
    if (JSON.stringify(job).includes(policy.signing_secret) && environment !== policy.environment) out.push(`${at} uses ${policy.signing_secret} outside the ${policy.environment} environment`);
    if (!Array.isArray(job.steps)) { out.push(`${at} has no steps`); continue; }
    for (const [i, step] of job.steps.entries()) {
      const where = `${at} step ${i + 1}`;
      if (!isMap(step)) { out.push(`${where} is not a map`); continue; }
      only(step, LINT.step, where);
      if (step.env !== undefined) env(step.env, where);
      if (step.run !== undefined && !LINT.run.test(String(step.run))) out.push(`${where}: the command is not on the allow-list`);
      if (step.uses === undefined) continue;
      const [action, rev] = String(step.uses).split("@"), inputs = Object.hasOwn(LINT.actions, action) ? LINT.actions[action] : null;
      if (!inputs || !/^[0-9a-f]{40}$/.test(rev ?? "")) { out.push(`${where}: ${step.uses} is not an allowed action pinned to a commit`); continue; }
      const given = step.with ?? {};
      if (!isMap(given)) { out.push(`${where}: with is not a map`); continue; }
      only(given, inputs, where);
      if (action !== "actions/checkout") continue;
      if (given.ref !== undefined) out.push("checks out the head of the run or another ref");
      if (given.repository !== undefined) out.push("checks out the head repository or another one");
      if (given["persist-credentials"] !== false) out.push("checkout without persist-credentials: false");
    }
  }
  return out;
}
