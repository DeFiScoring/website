// Guards across every workflow in .github/workflows (#78, #134, #569, #582).
//
// Static, on the parsed workflows:
//   - every third-party `uses:` is pinned to a 40-hex commit SHA;
//   - no pull_request_target / workflow_run trigger, no write permission;
//   - exactly four publisher jobs hold a secret (deploy.yml upload; pages.yml
//     preview, rc and production), each in its environment, and no
//     other job names an environment; production jobs are main-only (their
//     `if:` conditions are evaluated, not pattern-matched);
//   - in each credentialed job every guard step precedes every token step;
//   - the aggregate checks "Tests result" and "Pages result" need every other
//     job of their workflow.
// Executed (test/lib/workflow-step.mjs, stand-in gh / wrangler / npx):
//   - the head guards of deploy.yml (candidate/head, upload/current) and
//     pages.yml: same head, newer head (superseded, zero uploads), unreadable
//     and `null` heads (fail closed, zero uploads);
//   - late approval: the head moves while the job waits for its environment;
//   - verify-then-promote (#81): the Pages release candidate uploads only to
//     rc-<sha12>; production uploads only the verified candidate's digest;
//   - the Pages preview consent re-check and the not-configured end state.
//
// KNOWN_GAPS lists what does not hold on main yet. Each entry is a strict
// expected failure (the mechanism of test/legacy-row-carryover.mjs): it prints
// XFAIL while the gap is there and FAILS once the gap is closed, until the
// entry is removed. The S03 workflow patch (s03-p4-guards.diff) closes every
// one of them and empties the list in the same change.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { loadWorkflow, findStep, standIns, runStep, runJob, evaluate, stepRuns } from "./lib/workflow-step.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

// Listed 2026-12-14 against main df2de95d; every entry closed by the S03
// workflow patch. id → owning issue.
const KNOWN_GAPS = {};
const gaps = { xfail: 0, xpass: 0 };
async function knownGap(id, name, fn) {
  let cond, detail;
  try { [cond, detail] = [].concat(await fn()); } catch (e) { cond = false; detail = String(e?.message || e); }
  const issue = KNOWN_GAPS[id];
  if (!issue) return check(name, cond, detail);
  if (cond) { gaps.xpass++; check(`${name} — listed as expected failure ${id} (${issue}) but now passes; remove it from KNOWN_GAPS`, false, detail); }
  else { gaps.xfail++; console.log(`XFAIL ${name}  [${id} ${issue}]  →  ${String(JSON.stringify(detail)).slice(0, 200)}`); }
}
const safe = (fn) => { try { return fn(); } catch (e) { return { error: String(e?.message || e) }; } };

const DIR = ".github/workflows";
const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
const W = Object.fromEntries(files.map((f) => [f, loadWorkflow(path.join(DIR, f))]));
const TEXT = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(DIR, f), "utf8")]));
const jobsOf = (f) => Object.entries(W[f].jobs || {});
const steps = (f, j) => W[f].jobs[j]?.steps || [];
const has = (o, s) => JSON.stringify(o ?? null).includes(s);
check("the workflows this suite guards are all present", ["attest.yml", "deploy.yml", "pages.yml", "security-quality.yml", "tests.yml"].every((f) => W[f]), files);

// ---------------------------------------------------------------- 1. pins
const refs = [];
for (const f of files) for (const [j, job] of jobsOf(f)) {
  if (job.uses) refs.push({ f, j, uses: job.uses });
  for (const s of job.steps || []) if (s.uses) refs.push({ f, j, uses: s.uses });
}
const pinned = (u) => /^\.\//.test(u) || /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/.test(u) || /^[^@\s./][^@\s]*@[0-9a-f]{40}$/.test(u);
const unpinned = refs.filter((r) => !pinned(r.uses));
const pinGap = (r) => `pin:${r.f}:${r.uses}`;
check("every third-party `uses:` is pinned to a 40-hex commit SHA (outside KNOWN_GAPS)",
  refs.length > 20 && unpinned.filter((r) => !KNOWN_GAPS[pinGap(r)]).length === 0, unpinned.map((r) => `${r.f}/${r.j}: ${r.uses}`));
for (const id of Object.keys(KNOWN_GAPS).filter((k) => k.startsWith("pin:")))
  await knownGap(id, `${id.slice(4)} is pinned to a commit SHA`, () => [!unpinned.some((r) => pinGap(r) === id), unpinned.map(pinGap)]);
const pinLines = files.flatMap((f) => TEXT[f].split("\n").filter((l) => /^\s*(-\s*)?uses:\s*[^.\s]/.test(l) && /@[0-9a-f]{40}/.test(l)).map((l) => [f, l.trim()]));
check("every SHA-pinned `uses:` line names its version in a comment", pinLines.every(([, l]) => /@[0-9a-f]{40}\s+#\s*v?\d/.test(l)), pinLines.filter(([, l]) => !/#\s*v?\d/.test(l)));

const checkouts = files.flatMap((f) => jobsOf(f).flatMap(([j, x]) => (x.steps || []).filter((st) => /actions\/checkout@/.test(st.uses || "")).map((st) => ({ at: `${f}/${j}`, drops: st.with?.["persist-credentials"] === false }))));
check("every checkout in every workflow drops its credentials (#1726)", checkouts.length > 20 && checkouts.every((c) => c.drops), checkouts.filter((c) => !c.drops).map((c) => c.at));

// ---------------------------------------------------------------- 2. triggers, permissions
const triggers = (f) => { const on = W[f].on; return typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on || {}); };
check("no workflow runs on pull_request_target (no secrets for untrusted code)",
  files.every((f) => !triggers(f).includes("pull_request_target")), Object.fromEntries(files.map((f) => [f, triggers(f)])));
// workflow_run runs in the default branch's context, with its secrets. It is
// allowed only for a read-only observer of the deploy workflow on main (the
// #548 settle checks in attest.yml): no secret, every token permission read,
// default-branch checkouts only, and no event field interpolated into a shell.
const chained = files.filter((f) => triggers(f).includes("workflow_run"));
// A job is off the workflow_run path only when its `if:` is nothing but a list
// of event-name equalities, none of them workflow_run; any other condition
// (none, always(), a mixed expression) counts as reachable from the deploy run.
const EVENT_GATE = /^github\.event_name == '[a-z_]+'(?: \|\| github\.event_name == '[a-z_]+')*$/;
const onWorkflowRunPath = (x) => {
  const c = String(x.if ?? "").trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
  return !EVENT_GATE.test(c) || [...c.matchAll(/'([a-z_]+)'/g)].some((m) => m[1] === "workflow_run");
};
const readOnlyObserver = (f) => {
  const wr = W[f].on.workflow_run ?? {};
  const permsOf = [W[f].permissions, ...jobsOf(f).map(([, x]) => x.permissions)].filter((p) => p !== undefined);
  const allRead = permsOf.every((p) => p && typeof p === "object" && Object.values(p).every((v) => v === "read" || v === "none"));
  const checkoutRefs = jobsOf(f).flatMap(([, x]) => (x.steps || []).filter((s) => /actions\/checkout@/.test(s.uses || "")).map((s) => s.with?.ref ?? null));
  const runs = jobsOf(f).flatMap(([, x]) => (x.steps || []).map((s) => String(s.run ?? "")));
  return JSON.stringify(wr.workflows) === JSON.stringify(["Deploy to Cloudflare"]) && JSON.stringify(wr.branches) === JSON.stringify(["main"])
    && !has({ env: W[f].env, defaults: W[f].defaults, on: W[f].on }, "secrets.")
    && jobsOf(f).every(([, x]) => !onWorkflowRunPath(x) || !has(x, "secrets.")) && allRead && checkoutRefs.every((r) => r == null)
    && runs.every((r) => !/\$\{\{\s*github\.event\.workflow_run\./.test(r));
};
check("workflow_run only in read-only observers of the deploy workflow on main (no secret, read permissions, default-branch checkout, no event field in a shell)",
  chained.every(readOnlyObserver), Object.fromEntries(chained.map((f) => [f, readOnlyObserver(f)])));
{
  // The rule refuses what it should: an observer that interpolates the event
  // into a shell, holds a secret, or checks out the triggering run's head.
  const base = { on: { workflow_run: { workflows: ["Deploy to Cloudflare"], types: ["completed"], branches: ["main"] } }, permissions: { contents: "read" },
    jobs: { a: { permissions: { actions: "read" }, steps: [{ uses: "actions/checkout@" + "0".repeat(40) }, { run: "echo ok", env: { RUN: "${{ github.event.workflow_run.id }}" } }] } } };
  const probe = (wf, text = JSON.stringify(wf)) => { W["zz-probe.yml"] = wf; TEXT["zz-probe.yml"] = text; try { return readOnlyObserver("zz-probe.yml"); } finally { delete W["zz-probe.yml"]; delete TEXT["zz-probe.yml"]; } };
  const clone = () => JSON.parse(JSON.stringify(base));
  const shell = clone(); shell.jobs.a.steps[1].run = "echo ${{ github.event.workflow_run.head_branch }}";
  const secret = clone(); secret.jobs.a.steps[1].env.T = "${{ secrets.CLOUDFLARE_API_TOKEN }}";
  const head = clone(); head.jobs.a.steps[0].with = { ref: "${{ github.event.workflow_run.head_sha }}" };
  const write = clone(); write.jobs.a.permissions = { contents: "write" };
  const other = clone(); other.on.workflow_run.workflows = ["Tests"];
  // A secret is allowed only in a job gated to other events (the #573 heartbeat).
  const gated = (cond) => { const w = clone(); w.jobs.b = { if: cond, permissions: { contents: "read" }, steps: [{ run: "node x.mjs", env: { U: "${{ secrets.ATTEST_HEARTBEAT_URL }}" } }] }; return w; };
  const gatedOk = gated("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
  const gatedRun = gated("github.event_name == 'schedule' || github.event_name == 'workflow_run'");
  const gatedMixed = gated("always() && github.event_name == 'schedule'");
  const gatedNone = gated(undefined); delete gatedNone.jobs.b.if;
  const topEnv = clone(); topEnv.env = { T: "${{ secrets.X }}" };
  check("the workflow_run rule accepts the read-only observer shape and refuses a shell interpolation, a secret, a head checkout, a write permission and another workflow",
    probe(base) && !probe(shell) && !probe(secret) && !probe(head) && !probe(write) && !probe(other),
    { base: probe(base), shell: probe(shell), secret: probe(secret), head: probe(head), write: probe(write), other: probe(other) });
  check("a secret passes the rule only in a job whose `if:` is event-name equalities without workflow_run; not in a workflow_run-reachable, mixed, ungated or workflow-level position",
    probe(gatedOk) && !probe(gatedRun) && !probe(gatedMixed) && !probe(gatedNone) && !probe(topEnv),
    { gatedOk: probe(gatedOk), gatedRun: probe(gatedRun), gatedMixed: probe(gatedMixed), gatedNone: probe(gatedNone), topEnv: probe(topEnv) });
}
const perms = files.flatMap((f) => [[`${f}`, W[f].permissions], ...jobsOf(f).map(([j, x]) => [`${f}/${j}`, x.permissions])]).filter(([, p]) => p !== undefined);
check("every workflow sets a top-level token permission block", files.every((f) => W[f].permissions && typeof W[f].permissions === "object"), files.filter((f) => !W[f].permissions));
check("no workflow or job grants a write permission (write-all, read-all or any `: write`)",
  perms.every(([, p]) => typeof p === "object" && Object.values(p).every((v) => v === "read" || v === "none")), perms);

// ---------------------------------------------------------------- 3. secrets and environments
// intel-infrastructure.yml:deploy is the isolated internal intelligence
// system's deploy (#1073): its own environment and its own INTEL_ credential,
// held to the same rules as the production publishers below.
const CRED = { "deploy.yml:upload": "production", "pages.yml:preview": "pages-preview", "pages.yml:rc": "pages-production", "pages.yml:production": "pages-production",
  "intel-infrastructure.yml:deploy": "intel-production" };
const secretJobs = files.flatMap((f) => jobsOf(f).filter(([, x]) => has(x, "secrets.")).map(([j]) => `${f}:${j}`)).sort();
check("only publisher jobs and the external attestation heartbeat reference secrets", JSON.stringify(secretJobs) === JSON.stringify([...Object.keys(CRED), "attest.yml:attest"].sort()), secretJobs);
const envName = (x) => (typeof x.environment === "string" ? x.environment : x.environment?.name);
for (const [k, env] of Object.entries(CRED)) {
  const [f, j] = k.split(":"), x = W[f].jobs[j];
  check(`${k}: runs in environment \`${env}\``, envName(x) === env, x.environment);
  check(`${k}: secrets appear only in step env, never in job env, \`with:\` or a run script`,
    !has(x.env, "secrets.") && !has(x.outputs, "secrets.") && (x.steps || []).every((s) => !has(s.with, "secrets.") && !String(s.run || "").includes("secrets.") && !String(s.if || "").includes("secrets.")));
  check(`${k}: every checkout drops its credentials`, (x.steps || []).filter((s) => /actions\/checkout@/.test(s.uses || "")).every((s) => s.with?.["persist-credentials"] === false));
}
const otherEnvs = files.flatMap((f) => jobsOf(f).filter(([j, x]) => x.environment && !CRED[`${f}:${j}`]).map(([j, x]) => `${f}:${j}=${envName(x)}`));
check("no other job names an environment", otherEnvs.length === 0, otherEnvs);
check("pages.yml references only the Pages token; deploy.yml only the Worker deploy token",
  [...TEXT["pages.yml"].matchAll(/secrets\.([A-Za-z_]+)/g)].every((m) => m[1] === "CLOUDFLARE_PAGES_API_TOKEN") &&
    [...TEXT["deploy.yml"].matchAll(/secrets\.([A-Za-z_]+)/g)].every((m) => m[1] === "CLOUDFLARE_API_TOKEN"));
for (const f of ["tests.yml", "security-quality.yml"]) check(`${f} references no secret`, !TEXT[f].includes("secrets."));
check("intel-infrastructure.yml references only INTEL_ secrets and variables, and only in its main-only dispatch deploy job (#1073)", (() => {
  const t = TEXT["intel-infrastructure.yml"], w = W["intel-infrastructure.yml"];
  if (!t) return false;
  const names = [...t.matchAll(/\b(?:secrets|vars)\.([A-Za-z_]+)/g)].map((m) => m[1]);
  return names.length > 0 && names.every((n) => /^INTEL_[A-Z0-9_]+$/.test(n)) && !has(w.jobs.validate, "secrets.")
    && String(w.jobs.deploy.if).replace(/\s+/g, " ").trim() === "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";
})());
check("attest.yml uses only the external heartbeat secret in its completion step", (() => {
  const job = W["attest.yml"].jobs.attest;
  const secretSteps = (job.steps || []).filter((step) => has(step, "secrets."));
  return !has(job.env, "secrets.") && !has(job.outputs, "secrets.") && secretSteps.length === 1
    && secretSteps[0].name === "External attestation heartbeat"
    && secretSteps[0].env?.ATTEST_HEARTBEAT_URL === "${{ secrets.ATTEST_HEARTBEAT_URL }}"
    && !has(secretSteps[0].with, "secrets.") && !String(secretSteps[0].run || "").includes("secrets.")
    && [...TEXT["attest.yml"].matchAll(/secrets\.([A-Z_]+)/g)].every((m) => m[1] === "ATTEST_HEARTBEAT_URL");
})());
check("tests.yml site-build and deploy.yml build state an empty Cloudflare token (the dry-run works without one)",
  W["tests.yml"].jobs["site-build"].env?.CLOUDFLARE_API_TOKEN === "" && W["deploy.yml"].jobs.build.env?.CLOUDFLARE_API_TOKEN === "");

// ---------------------------------------------------------------- 4. main-only production
const ctx = (values, failed = false) => ({ failed, lookup: (p) => { if (p in values) return values[p]; if (/^(inputs|vars)\./.test(p)) return null; throw new Error(`no value for ${p}`); } });
const NOT_SUP = { "needs.candidate.outputs.superseded": "", "needs.current.outputs.superseded": "", "needs.verify-rc.result": "success" };
const ev = (expr, v) => { try { return stepRuns(expr, ctx(v)); } catch (e) { return `error: ${e.message}`; } };
const D = W["deploy.yml"].jobs, P = W["pages.yml"].jobs;
for (const j of ["build", "candidate", "upload"]) {
  const main = ev(D[j].if, { "github.ref": "refs/heads/main", "github.event_name": "push", "inputs.verify_only": false, ...NOT_SUP });
  const branch = ev(D[j].if, { "github.ref": "refs/heads/feature", "github.event_name": "workflow_dispatch", "inputs.verify_only": false, ...NOT_SUP });
  const vonly = ev(D[j].if, { "github.ref": "refs/heads/main", "github.event_name": "workflow_dispatch", "inputs.verify_only": true, ...NOT_SUP });
  check(`deploy.yml ${j}: runs for main, not for a dispatch from another ref, not for verify_only`, main === true && branch === false && vonly === false, { main, branch, vonly });
}
check("deploy.yml upload: a superseded candidate never enters `production`",
  ev(D.upload.if, { "github.ref": "refs/heads/main", "github.event_name": "push", "inputs.verify_only": false, "needs.candidate.outputs.superseded": "b".repeat(40) }) === false);
const guard = steps("deploy.yml", "upload")[0];
check("deploy.yml upload: the first step is the production ref guard, and it fires off main or for another event",
  /Production ref guard/.test(guard.name) && /exit 1/.test(guard.run) &&
    ev(guard.if, { "github.ref": "refs/heads/feature", "github.event_name": "push" }) === true &&
    ev(guard.if, { "github.ref": "refs/heads/main", "github.event_name": "pull_request" }) === true &&
    ev(guard.if, { "github.ref": "refs/heads/main", "github.event_name": "push" }) === false, guard);
const group = (v) => safe(() => evaluate(W["deploy.yml"].concurrency.group, ctx({ "github.run_id": "123", ...v })));
check("deploy.yml concurrency: one `deploy-production` lane for main, a run-specific group otherwise, never cancel-in-progress",
  group({ "github.ref": "refs/heads/main", "inputs.verify_only": false }) === "deploy-production" &&
    group({ "github.ref": "refs/heads/main", "inputs.verify_only": true }) === "deploy-readonly-123" &&
    group({ "github.ref": "refs/heads/feature", "inputs.verify_only": false }) === "deploy-readonly-123" && W["deploy.yml"].concurrency["cancel-in-progress"] === false,
  [group({ "github.ref": "refs/heads/main", "inputs.verify_only": false }), group({ "github.ref": "refs/heads/feature" })]);
{
  const v = (o) => ({ "github.event_name": "push", "github.ref": "refs/heads/main", ...NOT_SUP, ...o });
  const main = ev(P.production.if, v({})), pr = ev(P.production.if, v({ "github.event_name": "pull_request", "github.ref": "refs/pull/1/merge" })), other = ev(P.production.if, v({ "github.ref": "refs/heads/release" }));
  check("pages.yml production: a push to main only", main === true && pr === false && other === false, { main, pr, other });
  check("pages.yml production: one non-cancelling `pages-production` lane", P.production.concurrency?.group === "pages-production" && P.production.concurrency["cancel-in-progress"] === false);
  const rcMain = ev(P.rc.if, v({})), rcPr = ev(P.rc.if, v({ "github.event_name": "pull_request", "github.ref": "refs/pull/1/merge" })), rcOther = ev(P.rc.if, v({ "github.ref": "refs/heads/release" })),
    rcSup = ev(P.rc.if, v({ "needs.current.outputs.superseded": "b".repeat(40) }));
  check("pages.yml rc: a push to main that is still main's head only", rcMain === true && rcPr === false && rcOther === false && rcSup === false, { rcMain, rcPr, rcOther, rcSup });
  const unverified = ["failure", "skipped", "cancelled"].map((x) => ev(P.production.if, v({ "needs.verify-rc.result": x })));
  check("pages.yml production: never runs unless verify-rc succeeded (failed, skipped or cancelled candidate → no production job)", unverified.every((x) => x === false), unverified);
  const m = (mode) => ev(P.preview.if, { "needs.intent.outputs.mode": mode });
  check("pages.yml preview: only intent `requested` (never fork, disabled or withdrawn)", m("requested") === true && ["fork", "disabled", "withdrawn", ""].every((x) => m(x) === false));
}

// ---------------------------------------------------------------- 5. guards before tokens
const order = (f, j) => steps(f, j).map((s, i) => [i, s]);
const tokenIdx = (f, j) => order(f, j).filter(([, s]) => has(s.env, "secrets.")).map(([i]) => i);
const idIdx = (f, j, id) => steps(f, j).findIndex((s) => s.id === id || (s.name || "").startsWith(id));
function guardsFirst(f, j, guards) {
  const t = tokenIdx(f, j), g = guards.map((id) => idIdx(f, j, id));
  return [t.length > 0 && g.every((i) => i > -1) && g.every((i) => t.every((k) => i < k)), { tokens: t, guards: Object.fromEntries(guards.map((id, n) => [id, g[n]])) }];
}
{
  const [ok, d] = guardsFirst("deploy.yml", "upload", ["Production ref guard", "preflight", "assets", "current"]);
  check("deploy.yml upload: ref guard, toolchain preflight, asset proof and current-main check all precede the token step", ok, d);
  check("deploy.yml upload: one token step (the deploy), gated on not superseded",
    tokenIdx("deploy.yml", "upload").length === 1 && /steps\.current\.outputs\.superseded == ''/.test(findStep(W["deploy.yml"], "upload", "upload").if));
}
{
  const [ok, d] = guardsFirst("pages.yml", "production", ["artifact", "current"]);
  check("pages.yml production: artifact check and current-main check precede every token step", ok, d);
  const [ok2, d2] = guardsFirst("pages.yml", "preview", ["artifact"]);
  check("pages.yml preview: the artifact check precedes every token step", ok2, d2);
  const [ok3, d3] = guardsFirst("pages.yml", "rc", ["artifact", "branch"]);
  check("pages.yml rc: artifact check and release-candidate branch precede every token step", ok3, d3);
  const [ok4, d4] = guardsFirst("pages.yml", "production", ["artifact", "promote", "current"]);
  check("pages.yml production: the verified-candidate check (#81) precedes every token step", ok4, d4);
  for (const j of ["preview", "rc", "production"])
    check(`pages.yml ${j}: the token is in the credential and upload steps only`, order("pages.yml", j).filter(([, s]) => has(s.env, "secrets.")).map(([, s]) => s.id).join() === "credential,upload");
}
await knownGap("pages:consent", "pages.yml preview: the consent re-check (job token only, base branch's script) precedes every token step and every install", () => {
  const c = steps("pages.yml", "preview").find((s) => s.id === "consent");
  const [ok, d] = guardsFirst("pages.yml", "preview", ["consent", "artifact"]);
  const npm = steps("pages.yml", "preview").findIndex((s) => /npm (ci|install)/.test(s.run || ""));
  return [!!c && ok && idIdx("pages.yml", "preview", "consent") < npm && c.env?.GH_TOKEN === "${{ github.token }}" && !has(c, "secrets.") &&
    /^node scripts\/preview-consent\.mjs /.test(String(c.run).trim()) && P.preview.permissions?.["pull-requests"] === "read" &&
    Object.keys(P.preview.permissions).sort().join() === "contents,pull-requests" && steps("pages.yml", "preview")[0].with?.ref === "${{ needs.build.outputs.merged_onto }}" &&
    c.env?.BASE_SHA === "${{ needs.build.outputs.merged_onto }}" && !has(c, "github.event.pull_request.base.sha") &&
    has(findStep(W["pages.yml"], "preview", "Report failed phase").env, "steps.consent.outcome"), { ...d, consent: c }];
});
await knownGap("pages:triggers", "pages.yml: label removal and closing a PR start a run (cancelling a pending approval); a closed PR is `withdrawn` and builds nothing", async () => {
  const types = W["pages.yml"].on.pull_request.types;
  const t = standIns();
  const r = await runStep(findStep(W["pages.yml"], "intent", "decide").run, { SAME_REPO: "true", LABELLED: "true", ENABLED: "true", NUMBER: "467", STATE: "closed", PAGES_PRODUCTION_BRANCH: "main" }, { standIns: t });
  const open = await runStep(findStep(W["pages.yml"], "intent", "decide").run, { SAME_REPO: "true", LABELLED: "true", ENABLED: "true", NUMBER: "467", STATE: "open", PAGES_PRODUCTION_BRANCH: "main" }, { standIns: t });
  t.cleanup();
  return [["unlabeled", "closed", "labeled"].every((x) => types.includes(x)) && !types.includes("edited") &&
    ev(P.build.if, { "github.event.action": "closed" }) === false && ev(P.build.if, { "github.event.action": "synchronize" }) === true &&
    findStep(W["pages.yml"], "intent", "decide").env?.STATE === "${{ github.event.pull_request.state }}" &&
    r.outputs.mode === "withdrawn" && open.outputs.mode === "requested", { types, closed: r.outputs, open: open.outputs }];
});

// ---------------------------------------------------------------- 6. aggregate checks
function aggregateOk(f, name) {
  const all = jobsOf(f), agg = all.find(([, x]) => x.name === name);
  if (!agg) return [false, `no job named "${name}" in ${f}`];
  const [id, x] = agg, needs = [].concat(x.needs || []).sort(), others = all.map(([j]) => j).filter((j) => j !== id).sort();
  return [JSON.stringify(needs) === JSON.stringify(others) && /^always\(\)/.test(String(x.if).trim()) && !x.environment && !has(x, "secrets."), { id, needs, others, if: x.if }];
}
// A cancelled run's always() jobs still wait for a runner. In a shared group they
// hold up the newer run: on 2026-12-25, 43 runs waited that way (#571).
{
  const pr = (ref, run, more = {}) => ctx({ "github.event_name": "pull_request", "github.ref": ref, "github.run_id": run, "inputs.scope": "all", ...more });
  const at = (cc, c) => (cc?.group ? safe(() => String(cc.group).replace(/\$\{\{.*?\}\}/g, (x) => evaluate(x, c))) : undefined);
  const A = "refs/pull/1/merge", B = "refs/pull/2/merge";
  const audit = (w) => {
    const bad = [];
    if (w["ci.yml"].concurrency) bad.push("ci.yml has a workflow group");
    if (w["security-quality.yml"].concurrency) bad.push("security-quality.yml has a workflow group");
    const t = w["tests.yml"].concurrency, main = { "github.event_name": "push" };
    if (at(t, pr(A, "1")) === at(t, pr(A, "2"))) bad.push("tests.yml: two runs of one pull request share a group");
    if (at(t, pr("refs/heads/main", "1", main)) !== at(t, pr("refs/heads/main", "2", main))) bad.push("tests.yml: a newer push to main no longer cancels");
    const names = new Map();
    for (const f of ["tests.yml", "security-quality.yml"]) for (const [id, j] of Object.entries(w[f].jobs)) {
      if (/always\(\)/.test(String(j.if))) { if (j.concurrency) bad.push(`${f} ${id}: a summary job has a group`); continue; }
      const one = at(j.concurrency, pr(A, "1"));
      if (typeof one !== "string" || one !== at(j.concurrency, pr(A, "2")) || one === at(j.concurrency, pr(B, "1")) || j.concurrency["cancel-in-progress"] !== true) bad.push(`${f} ${id}: a newer push does not cancel it`);
      if (names.has(one)) bad.push(`${f} ${id}: shares ${one} with ${names.get(one)}`);
      names.set(one, id);
    }
    const site = w["tests.yml"].jobs["site-build"].concurrency, dep = { ...main, "inputs.scope": "site" };
    if (at(site, pr("refs/heads/main", "1", dep)) === at(site, pr("refs/heads/main", "2", dep))) bad.push("a newer push cancels a deploy's browser job");
    return bad;
  };
  const now = audit(W);
  check("superseded pull request runs: the work is cancelled job by job, and no summary job holds up the newer run", now.length === 0, now);
  const edit = (f) => { const w = structuredClone(W); f(w); return audit(w).length > 0; };
  check("superseded pull request runs: a workflow group, a job without a group, one that never cancels, or a shared deploy group is noticed", [
    (w) => { w["ci.yml"].concurrency = { group: "ci-${{ github.ref }}", "cancel-in-progress": true }; }, (w) => { w["tests.yml"].concurrency.group = "tests-${{ github.ref }}"; },
    (w) => { delete w["tests.yml"].jobs["worker-tests"].concurrency; }, (w) => { w["security-quality.yml"].jobs["source-quality"].concurrency["cancel-in-progress"] = false; },
    (w) => { w["tests.yml"].jobs["site-build"].concurrency.group = "site-build-${{ github.ref }}"; }, (w) => { w["tests.yml"].jobs.required.concurrency = { group: "x-${{ github.ref }}" }; },
  ].every(edit));
}
await knownGap("aggregate:tests.yml", "tests.yml: \"Tests result\" runs always() and needs every other job, and fails unless all succeeded", async () => {
  const [ok, d] = aggregateOk("tests.yml", "Tests result");
  if (!ok) return [false, d];
  const s = W["tests.yml"].jobs[d.id].steps.find((x) => x.run);
  const t = standIns();
  const good = await runStep(s.run, { RESULTS: "success success" }, { standIns: t });
  const bad = await Promise.all(["success skipped", "failure success", "success cancelled"].map((x) => runStep(s.run, { RESULTS: x }, { standIns: t })));
  t.cleanup();
  return [good.code === 0 && bad.every((b) => b.code !== 0) && s.env?.RESULTS === "${{ join(needs.*.result, ' ') }}", { good: good.code, bad: bad.map((b) => b.code) }];
});
await knownGap("aggregate:pages.yml", "pages.yml: \"Pages result\" runs always(), needs every other job and states one end state with scripts/pages-outcome.mjs", () => {
  const [ok, d] = aggregateOk("pages.yml", "Pages result");
  if (!ok) return [false, d];
  const s = W["pages.yml"].jobs[d.id].steps.find((x) => x.run);
  return [/node scripts\/pages-outcome\.mjs --event "\$GITHUB_EVENT_NAME"/.test(s.run) && s.env?.NEEDS === "${{ toJSON(needs) }}", s];
});

// #572: the Pages build, and its comparison with the Worker's _site/, reach CI
// verdict through tests.yml, in a step that can fail the job.
{
  const covers = (steps) => {
    const i = steps.findIndex((x) => /node scripts\/parity\.mjs/.test(x.run || "")), s = steps[i];
    const dry = steps.findIndex((x) => /check-dryrun\.mjs --run/.test(x.run || ""));
    return !!s && dry >= 0 && dry < i && !s.if && !s["continue-on-error"] && !/\|\|/.test(s.run) &&
      [/node scripts\/build-site\.mjs --target pages --out "\$RUNNER_TEMP\/pages-dist"/, /node scripts\/publish-manifest\.mjs --dir "\$RUNNER_TEMP\/pages-dist" --target pages/,
        /node scripts\/parity\.mjs --old _site --new "\$RUNNER_TEMP\/pages-dist"/].every((c) => c.test(s.run));
  };
  const steps = W["tests.yml"].jobs["site-build"].steps, at = steps.findIndex((x) => /parity\.mjs/.test(x.run || ""));
  check("tests.yml: the Pages build, its publish list and parity run in the browser job, inside CI verdict (#572)", covers(steps), steps[at]);
  const edit = (f) => { const c = structuredClone(steps); f(c); return covers(c); };
  check("…and the check refuses the step when it is removed, soft-failed, conditional or loses a command",
    [(c) => c.splice(at, 1), (c) => { c[at]["continue-on-error"] = true; }, (c) => { c[at].if = "github.event_name == 'push'"; },
      (c) => { c[at].run = c[at].run.replace(/node scripts\/build-site\.mjs[^\n]*/, "true"); },
      (c) => { c[at].run = c[at].run.replaceAll('"$RUNNER_TEMP/pages-dist"', "dist"); }, (c) => { c[at].run += " || true"; }].every((f) => !edit(f)));
}

// ---------------------------------------------------------------- 7. head guards, executed
const A = "a".repeat(40), B = "b".repeat(40);
const T = standIns();
const HEADS = [["same", { FAKE_GH_TIP: A }], ["newer", { FAKE_GH_TIP: B }], ["unreadable", { FAKE_GH_MODE: "fail" }], ["null", { FAKE_GH_MODE: "null" }]];
async function headGuard(f, j, id, extra = {}) {
  const s = findStep(W[f], j, id), out = {};
  for (const [what, env] of HEADS) {
    T.reset();
    out[what] = await runStep(s.run, { GITHUB_REPOSITORY: "DeFiScoring/website", GITHUB_SHA: A, REVISION: A, PAGES_PRODUCTION_BRANCH: "main", ...extra, ...env }, { standIns: T });
    out[what].gh = T.ghCalls();
  }
  return out;
}
for (const [j, id] of [["candidate", "head"], ["upload", "current"]]) {
  const r = await headGuard("deploy.yml", j, id);
  check(`deploy.yml ${j}/${id}: same head → exit 0, not superseded (reads commits/main once)`, r.same.code === 0 && !r.same.outputs.superseded && r.same.gh.length === 1 && /commits\/main/.test(r.same.gh[0]), r.same);
  check(`deploy.yml ${j}/${id}: newer head → exit 0, superseded=<newer head>`, r.newer.code === 0 && r.newer.outputs.superseded === B, r.newer.outputs);
  check(`deploy.yml ${j}/${id}: gh failure → non-zero, no superseded output (fails closed)`, r.unreadable.code !== 0 && !("superseded" in r.unreadable.outputs), r.unreadable);
  await knownGap(`deploy:${j}/${id}:null`, `deploy.yml ${j}/${id}: a non-SHA head (gh printed null) → non-zero, no superseded output (fails closed)`,
    () => [r.null.code !== 0 && !("superseded" in r.null.outputs), { code: r.null.code, outputs: r.null.outputs }]);
}
{
  const r = await headGuard("pages.yml", "production", "current");
  check("pages.yml production/current: same head → exit 0, not superseded", r.same.code === 0 && !r.same.outputs.superseded, r.same);
  await knownGap("pages:production/current:newer", "pages.yml production/current: newer head → exit 0 with superseded=<newer head> (not a failure)",
    () => [r.newer.code === 0 && r.newer.outputs.superseded === B, { code: r.newer.code, outputs: r.newer.outputs }]);
  check("pages.yml production/current: gh failure → non-zero, not superseded", r.unreadable.code !== 0 && !r.unreadable.outputs.superseded, r.unreadable);
  check("pages.yml production/current: a non-SHA head (null) → non-zero, not superseded", r.null.code !== 0 && !r.null.outputs.superseded, r.null);
}
await knownGap("pages:current-job", "pages.yml current (before pages-production): no environment, secret or checkout; same/newer/unreadable/null; production needs it", async () => {
  const c = P.current;
  if (!c) return [false, "no job `current`"];
  const r = await headGuard("pages.yml", "current", "head");
  const v = { "github.event_name": "push", "github.ref": "refs/heads/main" };
  return [!c.environment && !has(c, "secrets.") && !(c.steps || []).some((s) => /checkout@/.test(s.uses || "")) && ev(c.if, v) === true &&
    [].concat(P.production.needs).includes("current") && c.outputs?.superseded === "${{ steps.head.outputs.superseded }}" &&
    ev(P.production.if, { ...v, "needs.verify-rc.result": "success", "needs.current.outputs.superseded": B }) === false && ev(P.production.if, { ...v, "needs.verify-rc.result": "success", "needs.current.outputs.superseded": "" }) === true &&
    [].concat(P.rc.needs).includes("current") && ev(P.rc.if, { ...v, "needs.current.outputs.superseded": B }) === false &&
    r.same.code === 0 && !r.same.outputs.superseded && r.newer.code === 0 && r.newer.outputs.superseded === B && /superseded/.test(r.newer.summary) &&
    r.unreadable.code !== 0 && r.null.code !== 0 && !r.null.outputs.superseded, { same: r.same.code, newer: r.newer.outputs, null: r.null.code }];
});

// ---------------------------------------------------------------- 8. late approval, executed
const TOKEN = "fake-token-never-printed";
{
  // candidate sees the same head; main moves while upload waits for `production`.
  const values = { "github.token": "x", "secrets.CLOUDFLARE_API_TOKEN": TOKEN, "runner.temp": path.join(T.dir, "runner-temp"), "github.sha": A,
    "github.ref": "refs/heads/main", "github.event_name": "push", "inputs.verify_only": false, "inputs.commit": "" };
  const env = { GITHUB_REPOSITORY: "DeFiScoring/website", GITHUB_SHA: A, GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" };
  T.reset();
  const cand = await runJob(W["deploy.yml"], "candidate", { values, standIns: T, env: { ...env, FAKE_GH_TIP: A }, only: ["head"] });
  const enters = ev(D.upload.if, { ...values, "needs.candidate.outputs.superseded": cand.outputs.superseded });
  const late = await runJob(W["deploy.yml"], "upload", { values, standIns: T, env: { ...env, FAKE_GH_TIP: B }, only: ["current", "upload"] });
  check("deploy.yml late approval: candidate passes, upload sees a newer head → upload step skipped, zero Wrangler calls, job green, superseded output",
    cand.outputs.superseded === "" && enters === true && late.result === "success" && late.steps.upload.outcome === "skipped" && T.wranglerCalls().length === 0 && late.outputs.superseded === B,
    { cand: cand.outputs, enters, late: { r: late.result, up: late.steps.upload?.outcome, out: late.outputs }, calls: T.wranglerCalls() });
  T.reset();
  const same = await runJob(W["deploy.yml"], "upload", { values, standIns: T, env: { ...env, FAKE_GH_TIP: A }, only: ["current", "upload"] });
  const call = T.wranglerCalls()[0] || {};
  check("deploy.yml control: same head → exactly one `npx --no-install wrangler deploy`, with the token",
    same.steps.upload.outcome === "success" && T.wranglerCalls().length === 1 && call.args.slice(0, 3).join(" ") === "--no-install wrangler deploy" && call.token, { same: same.steps.upload, calls: T.wranglerCalls() });
  for (const mode of ["fail", "null"]) {
    T.reset();
    const r = await runJob(W["deploy.yml"], "upload", { values, standIns: T, env: { ...env, FAKE_GH_MODE: mode }, only: ["current", "upload"] });
    const ok = r.result === "failure" && r.failedAt === "current" && T.wranglerCalls().length === 0;
    if (mode === "fail") check("deploy.yml upload: main's head unreadable → job fails at the head check, zero Wrangler calls", ok, { r: r.result, at: r.failedAt, calls: T.wranglerCalls().length });
    else await knownGap("deploy:upload/current:null", "deploy.yml upload: head `null` → job fails at the head check (not reported as superseded), zero Wrangler calls",
      () => [ok, { r: r.result, at: r.failedAt, sup: r.outputs.superseded, calls: T.wranglerCalls().length }]);
  }
}
{
  const values = { "github.token": "x", "secrets.CLOUDFLARE_PAGES_API_TOKEN": TOKEN, "needs.build.outputs.revision": A, "needs.build.outputs.digest": "d",
    "runner.temp": path.join(T.dir, "runner-temp"), "github.event_name": "push", "github.ref": "refs/heads/main", "needs.verify-rc.outputs.evidence": `rc-${A.slice(0, 12)}/x` };
  const env = { GITHUB_REPOSITORY: "DeFiScoring/website", GITHUB_SHA: A };
  const prod = (o, v = values) => runJob(W["pages.yml"], "production", { values: v, standIns: T, env: { ...env, ...o }, only: ["current", "credential", "upload"] });
  T.reset();
  let r = await prod({ FAKE_GH_TIP: B });
  check("pages.yml production: main moved while waiting → zero Wrangler calls", T.wranglerCalls().length === 0, T.wranglerCalls());
  await knownGap("pages:late-superseded", "pages.yml production: main moved while waiting → credential and upload skipped, job green, outputs superseded and upload=skipped",
    () => [r.result === "success" && r.steps.credential?.outcome === "skipped" && r.steps.upload?.outcome === "skipped" && r.outputs.superseded === B && r.outputs.upload === "skipped",
      { r: r.result, at: r.failedAt, steps: Object.fromEntries(Object.entries(r.steps).map(([k, s]) => [k, s.outcome])), out: { superseded: r.outputs.superseded, upload: r.outputs.upload } }]);
  T.reset();
  r = await prod({ FAKE_GH_TIP: A });
  check("pages.yml production control: same head → exactly one upload to the production branch, with the token",
    r.steps.upload?.outcome === "success" && T.wranglerCalls().length === 1 && T.wranglerCalls()[0].args.includes("--branch") && T.wranglerCalls()[0].token, { r: r.steps.upload, calls: T.wranglerCalls() });
  for (const mode of ["fail", "null"]) {
    T.reset();
    r = await prod({ FAKE_GH_MODE: mode });
    check(`pages.yml production: head ${mode === "fail" ? "unreadable" : "`null`"} → fails at the head check, zero Wrangler calls`,
      r.result === "failure" && r.failedAt === "current" && T.wranglerCalls().length === 0, { r: r.result, at: r.failedAt });
  }
  T.reset();
  r = await prod({ FAKE_GH_TIP: A }, { ...values, "secrets.CLOUDFLARE_PAGES_API_TOKEN": "" });
  check("pages.yml production: a missing token still fails (main must not go quietly unpublished), zero Wrangler calls",
    r.result === "failure" && r.failedAt === "credential" && T.wranglerCalls().length === 0 && /'pages-production' environment/.test(r.steps.credential.log), { r: r.result, at: r.failedAt });
  await knownGap("pages:verify-production-if", "pages.yml verify-production: runs only after a successful, non-superseded upload", () => {
    const v = (res, sup) => ev(P["verify-production"].if, { "needs.production.result": res, "needs.production.outputs.superseded": sup });
    return [v("success", "") === true && v("success", B) === false && v("failure", "") === false, P["verify-production"].if ?? "(no if)"];
  });
}

// ---------------------------------------------------------------- 8b. verify-then-promote (#81), executed
{
  const DIG = "d".repeat(64), OTHER = "e".repeat(64), RC = `rc-${A.slice(0, 12)}`;
  const values = { "github.token": "x", "secrets.CLOUDFLARE_PAGES_API_TOKEN": TOKEN, "needs.build.outputs.revision": A, "needs.build.outputs.digest": DIG,
    "runner.temp": path.join(T.dir, "runner-temp"), "github.event_name": "push", "github.ref": "refs/heads/main",
    "needs.verify-rc.outputs.revision": A, "needs.verify-rc.outputs.branch": RC, "needs.verify-rc.outputs.digest": DIG,
    "needs.verify-rc.outputs.deployment_id": "0f1e2d3c-aaaa-4bbb-8ccc-123456789abc", "needs.verify-rc.outputs.evidence": `${RC}/0f1e2d3c-aaaa-4bbb-8ccc-123456789abc` };
  const env = { GITHUB_REPOSITORY: "DeFiScoring/website", GITHUB_SHA: A };
  const rcJob = (v = values) => runJob(W["pages.yml"], "rc", { values: v, standIns: T, cwd: process.cwd(), env, only: ["branch", "credential", "upload"] });
  T.reset();
  let r = await rcJob();
  const call = T.wranglerCalls()[0] || {};
  check("pages.yml rc: exactly one upload, to rc-<first 12 hex of the revision>, never to main, with the token; outputs the branch and digest",
    r.result === "success" && T.wranglerCalls().length === 1 && call.args[call.args.indexOf("--branch") + 1] === RC && !call.args.includes("main") && call.token &&
      r.outputs.branch === RC && r.outputs.digest === DIG, { r: r.result, at: r.failedAt, calls: T.wranglerCalls(), out: r.outputs });
  T.reset();
  r = await rcJob({ ...values, "secrets.CLOUDFLARE_PAGES_API_TOKEN": "" });
  check("pages.yml rc: a missing token fails at the preflight (names pages-production), zero Wrangler calls, no digest output",
    r.result === "failure" && r.failedAt === "credential" && T.wranglerCalls().length === 0 && /'pages-production' environment/.test(r.steps.credential.log) && !r.outputs.digest, { r: r.result, at: r.failedAt });
  T.reset();
  r = await rcJob({ ...values, "needs.build.outputs.revision": "a".repeat(12) });
  check("pages.yml rc: an abbreviated revision gets no candidate branch: fails before the token, zero Wrangler calls",
    r.result === "failure" && r.failedAt === "branch" && T.wranglerCalls().length === 0, { r: r.result, at: r.failedAt });
  const prod = (v, o = {}) => runJob(W["pages.yml"], "production", { values: v, standIns: T, cwd: process.cwd(), env: { ...env, FAKE_GH_TIP: A, ...o }, only: ["promote", "current", "credential", "upload"] });
  T.reset();
  r = await prod(values);
  const pc = T.wranglerCalls()[0] || {};
  check("pages.yml production: the verified candidate is this artifact → exactly one upload, to main",
    r.result === "success" && r.steps.promote.outcome === "success" && T.wranglerCalls().length === 1 && pc.args[pc.args.indexOf("--branch") + 1] === "main", { r: r.result, at: r.failedAt, calls: T.wranglerCalls() });
  for (const [what, o] of [["a candidate verified with another digest", { "needs.verify-rc.outputs.digest": OTHER }],
    ["a candidate of another revision", { "needs.verify-rc.outputs.revision": B, "needs.verify-rc.outputs.branch": `rc-${B.slice(0, 12)}` }],
    ["no verified candidate (empty verify-rc outputs)", { "needs.verify-rc.outputs.revision": "", "needs.verify-rc.outputs.branch": "", "needs.verify-rc.outputs.digest": "", "needs.verify-rc.outputs.deployment_id": "" }]]) {
    T.reset();
    r = await prod({ ...values, ...o });
    check(`pages.yml production: ${what} → fails at the promote check, before the head check and the token; zero Wrangler calls`,
      r.result === "failure" && r.failedAt === "promote" && T.wranglerCalls().length === 0 && T.ghCalls().length === 0 && /::error title=pre-upload::/.test(r.steps.promote.log),
      { r: r.result, at: r.failedAt, calls: T.wranglerCalls().length, gh: T.ghCalls().length });
  }
}

await knownGap("pages:merged-onto", "pages.yml build: exports merged_onto, the first parent of the commit it built (read from the commit object, so a shallow checkout works), and on a PR checks the second parent is the PR head", () => {
  const b = P.build, rev = steps("pages.yml", "build").find((x) => x.id === "rev");
  const run = String(rev?.run ?? "");
  return [b.outputs?.merged_onto === "${{ steps.rev.outputs.merged_onto }}" && /git cat-file -p HEAD/.test(run) && /merged_onto=/.test(run)
    && /PR_HEAD_SHA/.test(run) && /exit 1/.test(run), { outputs: b.outputs, run: run.slice(0, 400) }];
});
await knownGap("pages:record-superseded", "pages.yml pages-release-record: needs current and passes --superseded from current or the late production check; Pages result needs the record job", () => {
  const j = P["pages-release-record"], st = steps("pages.yml", "pages-release-record").find((x) => /pages-finalize/.test(x.run || ""));
  const sup = String(st?.env?.SUPERSEDED ?? "");
  return [!!j && j.needs.includes("current") && /--superseded "\$SUPERSEDED"/.test(st.run) && sup.includes("needs.current.outputs.superseded") && sup.includes("needs.production.outputs.superseded")
    && (P.result?.needs ?? []).includes("pages-release-record"), { needs: j?.needs, env: st?.env, resultNeeds: P.result?.needs }];
});

// ---------------------------------------------------------------- 9. preview: consent and not-configured, executed
{
  const values = { "github.token": "ghs_job", "secrets.CLOUDFLARE_PAGES_API_TOKEN": TOKEN, "needs.build.outputs.revision": A, "needs.build.outputs.head_sha": A,
    "needs.intent.outputs.branch": "pr-467", "runner.temp": path.join(T.dir, "runner-temp"),
    "github.event.pull_request.number": 467, "github.event.pull_request.base.ref": "main",
    // A stale event base.sha (the base tip when the head last changed): the
    // consent step must compare against the build's merged_onto instead.
    "github.event.pull_request.base.sha": "e".repeat(40), "needs.build.outputs.merged_onto": B };
  const env = { GITHUB_REPOSITORY: "DeFiScoring/website", GITHUB_SHA: A };
  // Loopback stand-in for the REST API the consent step reads.
  let pr = null, tip = B;
  const server = http.createServer((req, res) => {
    const body = /\/pulls\/467$/.test(req.url) ? pr : /\/commits\/main$/.test(req.url) ? { sha: tip } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify(body ?? { message: "Not Found" }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const api = `http://127.0.0.1:${server.address().port}`;
  const PR = (o = {}) => ({ state: "open", merged: false, head: { sha: A, repo: { full_name: "DeFiScoring/website" } }, base: { sha: B, ref: "main" }, labels: [{ name: "pages-preview" }], ...o });
  const job = (v = values) => runJob(W["pages.yml"], "preview", { values: v, standIns: T, cwd: process.cwd(), env: { ...env, GITHUB_API_URL: api }, only: ["consent", "credential", "upload"] });
  await knownGap("pages:consent", "pages.yml preview, executed: label removed, closed, merged, head moved, base retargeted, base moved, fork → stops at consent, zero Wrangler calls; an ok PR uploads once", async () => {
    if (!steps("pages.yml", "preview").some((s) => s.id === "consent")) return [false, "no consent step"];
    const out = {};
    for (const [code, p, t] of [["label-removed", PR({ labels: [] })], ["closed", PR({ state: "closed" })], ["merged", PR({ state: "closed", merged: true })],
      ["head-moved", PR({ head: { sha: "c".repeat(40), repo: { full_name: "DeFiScoring/website" } } })], ["base-retargeted", PR({ base: { sha: B, ref: "release" } })],
      ["base-moved", PR(), "d".repeat(40)], ["fork", PR({ head: { sha: A, repo: { full_name: "x/website" } } })]]) {
      T.reset(); pr = p; tip = t || B;
      const r = await job();
      out[code] = r.failedAt === "consent" && T.wranglerCalls().length === 0 && r.steps.consent.log.includes(`consent withdrawn (${code})`) && /nothing was sent/.test(r.steps.consent.log);
    }
    T.reset(); pr = PR(); tip = B;
    const okRun = await job();
    out.ok = okRun.result === "success" && T.wranglerCalls().length === 1;
    return [Object.values(out).every(Boolean), out];
  });
  T.reset(); pr = PR(); tip = B;
  const nc = await job({ ...values, "secrets.CLOUDFLARE_PAGES_API_TOKEN": "" });
  check("pages.yml preview: a missing token never reaches Wrangler", T.wranglerCalls().length === 0, T.wranglerCalls());
  await knownGap("pages:not-configured", "pages.yml preview: a missing token → job green, configured=false, upload skipped, state not-configured, summary names pages-preview",
    () => [nc.result === "success" && nc.steps.credential?.outputs.configured === "false" && nc.steps.upload?.outcome === "skipped" && nc.outputs.state === "not-configured" &&
      /pages-preview/.test(nc.steps.credential.summary) && /not-configured/.test(nc.steps.credential.log),
    { r: nc.result, at: nc.failedAt, cred: nc.steps.credential?.outputs, up: nc.steps.upload?.outcome, state: nc.outputs.state }]);
  T.reset();
  const yes = await job();
  check("pages.yml preview control: with a token (and consent, where checked) → exactly one upload to pr-467, the token never printed",
    yes.result === "success" && T.wranglerCalls().length === 1 && T.wranglerCalls()[0].args.includes("pr-467") && Object.values(yes.steps).every((s) => !String(s.log || "").includes(TOKEN)),
    { r: yes.result, at: yes.failedAt, calls: T.wranglerCalls().length });
  await knownGap("pages:verify-preview-base", "pages.yml verify-preview: checks out the base SHA (the base branch's verifier) and runs only after an upload", () => {
    const vp = P["verify-preview"], v = (state) => ev(vp.if, { "needs.intent.outputs.mode": "requested", "needs.preview.outputs.state": state });
    return [steps("pages.yml", "verify-preview")[0].with?.ref === "${{ needs.build.outputs.merged_onto }}" && v("uploaded") === true && v("not-configured") === false,
      { ref: steps("pages.yml", "verify-preview")[0].with?.ref, if: vp.if }];
  });
  server.close();
}
T.cleanup();

check("every KNOWN_GAPS entry names an issue (#n)", Object.values(KNOWN_GAPS).every((i) => /^#\d+$/.test(i)), KNOWN_GAPS);
const failed = results.filter((x) => !x.ok).length;
if (gaps.xfail) console.log(`\n${gaps.xfail} expected failure(s) listed in KNOWN_GAPS (closed by the S03 workflow patch)`);
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
