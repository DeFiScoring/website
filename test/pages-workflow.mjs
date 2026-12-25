// .github/workflows/pages.yml: the credential boundary, the release identity
// and the artifact checks, asserted on the parsed workflow — and the shell
// the workflow runs, executed here against fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import * as yaml from "js-yaml";
import { validateRecord } from "../scripts/pages-deploy-meta.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const text = fs.readFileSync(".github/workflows/pages.yml", "utf8");
const wf = yaml.load(text);
const jobs = wf.jobs;
const steps = (j) => jobs[j].steps || [];
const step = (j, name) => steps(j).find((s) => (s.name || "").startsWith(name));
const idx = (j, name) => steps(j).findIndex((s) => (s.name || "").startsWith(name));
const secretUsers = Object.keys(jobs).filter((j) => JSON.stringify(jobs[j]).includes("secrets."));
const CRED = ["preview", "rc", "production"];

// ---- shape
check("jobs: build, parity, intent, preview, verify-preview, rc, verify-rc, production, verify-production",
  ["build", "parity", "intent", "preview", "verify-preview", "rc", "verify-rc", "production", "verify-production"].every((j) => jobs[j]), Object.keys(jobs));
check("workflow token is read-only", wf.permissions?.contents === "read" && Object.keys(wf.permissions).length === 1, wf.permissions);
check("pull_request reruns on `labeled`, so adding pages-preview requests a preview",
  wf.on.pull_request.types.includes("labeled") && !("pull_request_target" in wf.on), wf.on);

// ---- credential boundary
check("only the three upload jobs (preview, release candidate, production) reference secrets", JSON.stringify(secretUsers) === JSON.stringify(CRED), secretUsers);
check("the upload jobs use protected environments pages-preview / pages-production (release candidate and production)",
  jobs.preview.environment === "pages-preview" && jobs.rc.environment === "pages-production" && jobs.production.environment === "pages-production");
check("no secretless job names an environment", Object.keys(jobs).filter((j) => !CRED.includes(j)).every((j) => !jobs[j].environment));
check("only the Pages token is referenced, never the Worker deploy token",
  [...text.matchAll(/secrets\.([A-Z_]+)/g)].every((m) => m[1] === "CLOUDFLARE_PAGES_API_TOKEN") && !/CLOUDFLARE_API_TOKEN\s*\}\}/.test(text));
check("the preview upload runs only when intent is `requested`", /needs\.intent\.outputs\.mode == 'requested'/.test(jobs.preview.if), jobs.preview.if);
check("production upload runs only for a push to main",
  /github\.event_name == 'push'/.test(jobs.production.if) && /github\.ref == 'refs\/heads\/main'/.test(jobs.production.if), jobs.production.if);
check("the preview job runs base-branch tooling, not the PR's: the commit the build merged onto, not the event's stale base.sha (#569)",
  step("preview", "Pre-upload") && steps("preview")[0].with?.ref === "${{ needs.build.outputs.merged_onto }}", steps("preview")[0]);
check("credentialed installs skip install scripts",
  CRED.every((j) => steps(j).filter((s) => /npm (ci|install)/.test(s.run || "")).every((s) => /--ignore-scripts/.test(s.run))));
for (const j of CRED) {
  const secretSteps = steps(j).map((s, i) => [i, s]).filter(([, s]) => JSON.stringify(s).includes("secrets."));
  check(`${j}: the token is in env of the preflight and upload steps only`,
    secretSteps.map(([, s]) => s.id).join() === "credential,upload", secretSteps.map(([, s]) => s.id));
  check(`${j}: artifact check, then credential preflight, then upload`,
    idx(j, "Pre-upload — the downloaded tree") < idx(j, "Pre-upload — credential") && idx(j, "Pre-upload — credential") < steps(j).findIndex((s) => s.id === "upload"));
  check(`${j}: the preflight names its environment and never prints the token`,
    step(j, "Pre-upload — credential").run.includes(`'${jobs[j].environment}' environment`) && !/echo[^\n]*\$CLOUDFLARE_API_TOKEN/.test(step(j, "Pre-upload — credential").run));
  const up = steps(j).find((s) => s.id === "upload");
  check(`${j}: upload sends the build revision, no bundling, and writes a structured record`,
    /--commit-hash "\$REVISION"/.test(up.run) && /--no-bundle/.test(up.run) && up.env.WRANGLER_OUTPUT_FILE_PATH && up.env.REVISION === "${{ needs.build.outputs.revision }}");
  check(`${j}: upload runs outside the checkout (no wrangler.jsonc bindings)`, up["working-directory"] === "${{ runner.temp }}");
}
check("preview upload refuses a branch that is not pr-<n> or equals production",
  /\^pr-\[0-9\]\+\$/.test(steps("preview").find((s) => s.id === "upload").run) && /"\$BRANCH" = "\$PAGES_PRODUCTION_BRANCH"/.test(steps("preview").find((s) => s.id === "upload").run));
check("production checks it is still the current main before uploading",
  idx("production", "Pre-upload — still the current main") > -1 && idx("production", "Pre-upload — still the current main") < steps("production").findIndex((s) => s.id === "upload"));

// ---- hygiene
const runs = Object.entries(jobs).flatMap(([j, x]) => (x.steps || []).filter((s) => s.run).map((s) => [j, s]));
check("no run: script interpolates ${{ }} (values go through quoted env vars)", runs.every(([, s]) => !s.run.includes("${{")),
  runs.filter(([, s]) => s.run.includes("${{")).map(([j, s]) => `${j}: ${s.name || s.run.slice(0, 30)}`));
const uses = Object.values(jobs).flatMap((x) => (x.steps || []).filter((s) => s.uses).map((s) => s.uses));
check("every action is pinned to a commit SHA", uses.every((u) => /@[0-9a-f]{40}$/.test(u)), uses.filter((u) => !/@[0-9a-f]{40}$/.test(u)));
check("every checkout drops its credentials", Object.values(jobs).flatMap((x) => x.steps || []).filter((s) => /actions\/checkout@/.test(s.uses || ""))
  .every((s) => s.with?.["persist-credentials"] === false));
check("every job pins its runner image", Object.values(jobs).every((x) => /^ubuntu-\d\d\.\d\d$/.test(x["runs-on"])), Object.values(jobs).map((x) => x["runs-on"]));
check("Node comes from .node-version everywhere", Object.values(jobs).flatMap((x) => x.steps || []).filter((s) => /setup-node@/.test(s.uses || ""))
  .every((s) => s.with?.["node-version-file"] === ".node-version" && !s.with?.["node-version"]));
for (const j of ["build", ...CRED])
  check(`${j}: the toolchain preflight runs after install and before any upload or test`,
    idx(j, "Toolchain preflight") > steps(j).findIndex((s) => /^npm ci/.test(s.run || "")) &&
      idx(j, "Toolchain preflight") < Math.max(idx(j, "Worker + site"), steps(j).findIndex((s) => s.id === "upload")));
check("parity checks out the build revision and asserts the downloaded dist/ carries it",
  steps("parity")[0].with?.ref === "${{ needs.build.outputs.revision }}" &&
    idx("parity", "Same revision on both sides") > -1 && idx("parity", "Same revision on both sides") < steps("parity").findIndex((s) => /jekyll build/.test(s.run || "")));
check("parity keeps the Jekyll gate on the downloaded artifact", step("parity", "Compare every file") && steps("parity").some((s) => /download-artifact@/.test(s.uses || "")));
check("build exports revision, head_sha, digest and the Actions artifact id", ["revision", "head_sha", "digest", "artifact_id"].every((k) => jobs.build.outputs[k])
  && jobs.build.outputs.artifact_id === "${{ steps.dist-artifact.outputs.artifact-id }}" && steps("build").some((x) => x.id === "dist-artifact" && /upload-artifact@/.test(x.uses || "")));
check("build stamps RELEASE_SHA from the checkout revision", step("build", "Build dist/").env.RELEASE_SHA === "${{ steps.rev.outputs.revision }}");
for (const j of ["verify-preview", "verify-rc", "verify-production"]) {
  // A preview is judged by the base branch's verifier, which the PR cannot edit (#569).
  const ref = j === "verify-preview" ? "${{ needs.build.outputs.merged_onto }}" : "${{ needs.build.outputs.revision }}";
  check(`${j}: checks out ${j === "verify-preview" ? "the base SHA" : "the build revision"} and runs no install`, steps(j)[0].with?.ref === ref && !steps(j).some((s) => /npm/.test(s.run || "")));
  const v = steps(j).filter((s) => /verify-pages\.mjs/.test(s.run || ""));
  check(`${j}: every verification passes the revision and the project host check`,
    v.length >= 1 && v.every((s) => /--sha "\$REVISION"/.test(s.run) && /--project "\$PAGES_PROJECT"/.test(s.run)));
  check(`${j}: the deployment record is validated before any smoke test`,
    idx(j, "Post-upload — deployment record") > -1 && idx(j, "Post-upload — deployment record") < steps(j).findIndex((s) => /verify-pages/.test(s.run || "")));
}
// ---- verify-then-promote on main (#81)
{
  const v = (o) => ({ "github.event_name": "push", "github.ref": "refs/heads/main", "needs.current.outputs.superseded": "", ...o });
  check("rc: runs for a push to main that is still main's head, after build, parity and the early current-main check",
    JSON.stringify(jobs.rc.needs) === JSON.stringify(["build", "parity", "current"]) && /github\.event_name == 'push'/.test(jobs.rc.if) &&
      /github\.ref == 'refs\/heads\/main'/.test(jobs.rc.if) && /needs\.current\.outputs\.superseded == ''/.test(jobs.rc.if), [jobs.rc.needs, jobs.rc.if]);
  check("production: needs the release candidate and runs only once verify-rc succeeded",
    ["rc", "verify-rc"].every((j) => jobs.production.needs.includes(j)) && /needs\.verify-rc\.result == 'success'/.test(jobs.production.if), [jobs.production.needs, jobs.production.if]);
  check("verify-rc: needs the candidate upload, runs only when it succeeded, holds no secret and no environment",
    JSON.stringify(jobs["verify-rc"].needs) === JSON.stringify(["build", "rc"]) && jobs["verify-rc"].if === "needs.rc.result == 'success'" &&
      !JSON.stringify(jobs["verify-rc"]).includes("secrets.") && !jobs["verify-rc"].environment);
  check("rc: its artifact re-check is the same script as preview's and production's",
    step("rc", "Pre-upload — the downloaded tree").run === step("preview", "Pre-upload — the downloaded tree").run);
  check("rc: its credential preflight is production's (a missing token fails: main must not go quietly unpublished)",
    step("rc", "Pre-upload — credential").run === step("production", "Pre-upload — credential").run);
  const br = steps("rc").findIndex((s) => s.id === "branch");
  check("rc: the candidate branch comes from scripts/pages-promote.mjs, after the artifact check and before the credential",
    br > idx("rc", "Pre-upload — the downloaded tree") && br < idx("rc", "Pre-upload — credential") &&
      /node scripts\/pages-promote\.mjs branch --revision "\$REVISION"/.test(steps("rc")[br].run) && jobs.rc.outputs.branch === "${{ steps.branch.outputs.branch }}");
  const up = steps("rc").find((s) => s.id === "upload");
  check("rc: uploads to the candidate branch, not the production branch, and exports the digest it uploaded only after a record",
    up.env.BRANCH === "${{ steps.branch.outputs.branch }}" && /--branch "\$BRANCH"/.test(up.run) && !/PAGES_PRODUCTION_BRANCH" --no-bundle/.test(up.run) &&
      up.run.indexOf('echo "digest=$DIGEST"') > up.run.indexOf('echo "record=$record"') && up.env.DIGEST === "${{ needs.build.outputs.digest }}" &&
      jobs.rc.outputs.digest === "${{ steps.upload.outputs.digest }}");
  const vr = steps("verify-rc"), vi = (id) => vr.findIndex((s) => s.id === id);
  check("verify-rc: record check, then the immutable candidate URL verified unbound, then the verified identity",
    vi("meta") > -1 && vi("meta") < vi("immutable") && vi("immutable") < vi("verified") && /--api unbound/.test(vr[vi("immutable")].run) &&
      vr[vi("immutable")].env.DEPLOY_URL === "${{ steps.meta.outputs.url }}" && /--environment preview/.test(vr[vi("meta")].run) &&
      /pages-promote\.mjs verified/.test(vr[vi("verified")].run) && !("if" in vr[vi("verified")]));
  check("verify-rc: hands over only what the verified step printed",
    ["revision", "branch", "digest", "deployment_id", "evidence"].every((k) => jobs["verify-rc"].outputs[k] === `\${{ steps.verified.outputs.${k} }}`), jobs["verify-rc"].outputs);
  check("verify-rc: a candidate smoke record is kept (always) as pages-candidate-verify-<attempt>, apart from pages-release-*",
    step("verify-rc", "Candidate smoke record")?.if === "always()" && vr.some((s) => s.with?.name === "pages-candidate-verify-${{ github.run_attempt }}" && s.if === "always()"));
  const pr = steps("production").findIndex((s) => s.id === "promote"), p = steps("production")[pr];
  check("production: the promote check runs after the artifact re-check and before the current-main check, the credential and the upload",
    pr > idx("production", "Pre-upload — the downloaded tree") && pr < idx("production", "Pre-upload — still the current main") &&
      pr < idx("production", "Pre-upload — credential") && pr < steps("production").findIndex((s) => s.id === "upload"), pr);
  check("production: the promote check compares the build's revision and digest with verify-rc's outputs, holding no secret",
    /node scripts\/pages-promote\.mjs check/.test(p.run) && p.env.DIGEST === "${{ needs.build.outputs.digest }}" &&
      p.env.RC_DIGEST === "${{ needs.verify-rc.outputs.digest }}" && p.env.RC_REVISION === "${{ needs.verify-rc.outputs.revision }}" &&
      p.env.RC_DEPLOYMENT_ID === "${{ needs.verify-rc.outputs.deployment_id }}" && !JSON.stringify(p).includes("secrets."), p);
  const pu = steps("production").find((s) => s.id === "upload");
  check("production: the Pages deployment's commit message names the verified candidate <rc branch>/<deployment id>",
    pu.env.RC_EVIDENCE === "${{ needs.verify-rc.outputs.evidence }}" && /--commit-message "main \$REVISION, verified as \$RC_EVIDENCE"/.test(pu.run), pu.env);
  check("production: a failed promote check is reported as pre-upload (nothing was sent)",
    step("production", "Report failed phase").env.PROMOTE === "${{ steps.promote.outcome }}" && /"\$PROMOTE" != success/.test(step("production", "Report failed phase").run));
  // CI verdict (#698, the required check on main per the #78 decision) can
// only take the credential-free Pages checks: build and parity must stay
// separable from the credentialed lanes (docs/release-promote.md §4).
check("build and parity hold no secret, name no environment and need nothing outside themselves (separable for CI verdict)",
  ["build", "parity"].every((j) => !JSON.stringify(jobs[j]).includes("secrets.") && !jobs[j].environment) &&
    !jobs.build.needs && JSON.stringify([].concat(jobs.parity.needs)) === JSON.stringify(["build"]), [jobs.build.needs, jobs.parity.needs]);
check("Pages result: needs the release candidate and its verification",
    ["rc", "verify-rc"].every((j) => jobs.result.needs.includes(j)), jobs.result.needs);
  check("production: the verify-production job (immutable URL, then alias) is unchanged by the promote lane",
    JSON.stringify(jobs["verify-production"].needs) === JSON.stringify(["build", "production"]));
}
check("production verifies the release URL, then the alias", /immutable/.test(steps("verify-production")[3].name) && /alias/.test(steps("verify-production")[4].name));
// One step per URL: a failing alias must not hide behind a passing deployment
// URL, nor the other way round.
for (const [j, alias] of [["verify-preview", '"$ALIAS_URL"'], ["verify-production", '"https://$PAGES_PROJECT.pages.dev"']]) {
  const bases = steps(j).filter((s) => /verify-pages\.mjs/.test(s.run || "")).map((s) => (s.run.match(/verify-pages\.mjs/g).length === 1 && /--base (\S+)/.exec(s.run)?.[1]) || null);
  check(`${j}: the immutable deployment URL and the alias are verified in two separate steps`,
    JSON.stringify(bases) === JSON.stringify(['"$DEPLOY_URL"', alias]), bases);
}

// ---- the Pages release record (#81, #132): receipt, smoke record, record
{
  const rec = step("production", "Record Pages upload result"), smoke = step("verify-production", "Pages smoke record"), fin = jobs["pages-release-record"];
  check("pages-release-record: a build that left no revision is recorded under the pushed commit",
    fin.steps.find((x) => /pages-finalize/.test(x.run || ""))?.env.REVISION === "${{ needs.build.outputs.revision || github.sha }}");
  check("production: the Pages upload receipt is written whatever happened (always()), after the upload, with no secret",
    rec && rec.if === "always()" && idx("production", "Record Pages upload result") > steps("production").findIndex((s) => s.id === "upload")
    && !JSON.stringify(rec).includes("secrets.") && rec.env.OUTCOME === "${{ steps.upload.outcome }}" && /pages-upload --revision "\$REVISION" --digest "\$DIGEST"/.test(rec.run)
    && /--wrangler-output "\$RUNNER_TEMP\/wrangler-output\.ndjson"/.test(rec.run), rec);
  check("production: the receipt is uploaded as pages-release-upload-<attempt>, kept 90 days",
    steps("production").some((s) => /upload-artifact@/.test(s.uses || "") && s.if === "always()" && s.with?.name === "pages-release-upload-${{ github.run_attempt }}" && s.with["retention-days"] === 90));
  check("verify-production: a smoke record bound to the deployment id, from every check's outcome, whatever happened",
    smoke && smoke.if === "always()" && smoke.env.DEPLOYMENT_ID === "${{ steps.meta.outputs.deployment_id }}" && smoke.env.IMMUTABLE === "${{ steps.immutable.outcome }}"
    && smoke.env.ALIAS === "${{ steps.alias.outcome }}" && /--check "immutable-url=\$IMMUTABLE" --check "production-alias=\$ALIAS"/.test(smoke.run)
    && steps("verify-production").some((s) => /upload-artifact@/.test(s.uses || "") && s.with?.name === "pages-release-verify-${{ github.run_attempt }}"), smoke);
  check("pages-release-record: runs after the production lane on every push to main, holds no secret, and writes one record",
    fin && JSON.stringify(fin.needs) === JSON.stringify(["build", "current", "production", "verify-production"]) && /always\(\)/.test(fin.if) && /github\.event_name == 'push'/.test(fin.if)
    && !JSON.stringify(fin).includes("secrets.") && !fin.environment && (fin.steps || []).some((s) => /pages-finalize --dir "\$RUNNER_TEMP\/pages-release"/.test(s.run || ""))
    && (fin.steps || []).some((s) => s.with?.name === "pages-release-record" && s.with["retention-days"] === 90), fin);
}

// ---- the workflow's own shell, executed
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pages-wf-"));
function bash(script, env, cwd = tmp) {
  const out = path.join(tmp, "out"), sum = path.join(tmp, "summary");
  fs.writeFileSync(out, ""); fs.writeFileSync(sum, "");
  const r = spawnSync("bash", ["-e", "-c", script], { cwd, env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, PAGES_PRODUCTION_BRANCH: "main", RUNNER_TEMP: tmp, ...env }, encoding: "utf8" });
  const outputs = Object.fromEntries(fs.readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { code: r.status, outputs, log: r.stdout + r.stderr, summary: fs.readFileSync(sum, "utf8") };
}

// The preview alias is verified on every preview, never skipped (#552): a
// record with no alias fails the step before any request.
const aliasStep = step("verify-preview", "Verification — preview alias");
check("verify-preview: the alias step has no condition that could skip it", aliasStep && !("if" in aliasStep), aliasStep?.if);
const aliasRun = bash(aliasStep.run, { ALIAS_URL: "", REVISION: "0".repeat(40), PAGES_PROJECT: "defiscoring-web" });
check("verify-preview: a record with no preview alias fails the alias step, saying so",
  aliasRun.code !== 0 && /::error::the deployment record names no preview alias/.test(aliasRun.log), aliasRun);
const intent = step("intent", "Decide").run;
// STATE: the PR's state, read by the intent step once closed PRs start runs (#569).
const mode = (env) => bash(intent, { SAME_REPO: "true", LABELLED: "true", ENABLED: "true", NUMBER: "86", STATE: "open", ...env });
let r = mode({});
check("intent: same repo + label + variable → requested, branch pr-86", r.code === 0 && r.outputs.mode === "requested" && r.outputs.branch === "pr-86", r);
r = mode({ SAME_REPO: "false" });
check("intent: a fork is `fork`, even with the label and variable", r.outputs.mode === "fork", r.outputs);
r = mode({ ENABLED: "" });
check("intent: no PAGES_PREVIEWS variable → disabled, with the reason", r.outputs.mode === "disabled" && /PAGES_PREVIEWS/.test(r.summary), r);
r = mode({ LABELLED: "false" });
check("intent: no label → disabled, with the reason", r.outputs.mode === "disabled" && /label/.test(r.summary), r);
r = mode({ STATE: "closed" });
check("intent: a closed PR is `withdrawn`, with the reason (#569)", r.outputs.mode === "withdrawn" && /closed/.test(r.summary), r);
r = mode({ NUMBER: "86; echo pwned" });
check("intent: a non-numeric PR number is refused with no outputs", r.code !== 0 && !r.outputs.mode && !r.outputs.branch, r);

// Build revision: the checkout must be the event commit.
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo);
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
git("init", "-q"); fs.writeFileSync(path.join(repo, "a"), "1"); git("add", "a"); git("commit", "-qm", "head");
const head = git("rev-parse", "HEAD");
fs.writeFileSync(path.join(repo, "a"), "2"); git("commit", "-qam", "merge");
const merge = git("rev-parse", "HEAD");
const rev = step("build", "Build revision").run;
r = bash(rev, { EVENT_SHA: merge, PR_HEAD_SHA: head }, repo);
check("revision: a PR build's revision is the merge checkout; the head is kept apart",
  r.code === 0 && r.outputs.revision === merge && r.outputs.head_sha === head && merge !== head, r);
r = bash(rev, { EVENT_SHA: head, PR_HEAD_SHA: head }, repo);
check("revision: a checkout that is not the event commit stops the build", r.code !== 0 && /is not the event commit/.test(r.log), r.log);

// Digest: build's command and the upload jobs' re-check agree, and catch a change.
fs.mkdirSync(path.join(tmp, "dist/sub"), { recursive: true });
fs.writeFileSync(path.join(tmp, "dist/index.html"), "<html>");
fs.writeFileSync(path.join(tmp, "dist/sub/a.css"), "a{}");
fs.writeFileSync(path.join(tmp, "dist/release.json"), JSON.stringify({ sha: merge }));
const digest = bash(step("build", "Record artifact digest").run, {}).outputs.digest;
fs.cpSync(path.join(tmp, "dist"), path.join(tmp, "site"), { recursive: true });
const recheck = step("preview", "Pre-upload — the downloaded tree").run;
check("production's and the release candidate's re-check are the same script as preview's",
  step("production", "Pre-upload — the downloaded tree").run === recheck && step("rc", "Pre-upload — the downloaded tree").run === recheck);
r = bash(recheck, { DIGEST: digest, REVISION: merge, ARTIFACT_ID: "16413978355" });
check("artifact: the downloaded tree with the build's digest and revision passes", /^[0-9a-f]{64}$/.test(digest) && r.code === 0, r);
check("artifact: revision, Actions artifact id and digest are logged and summarised before any upload request",
  r.log.includes(`source revision ${merge} · Actions artifact 16413978355 · digest ${digest}`) && r.summary.includes("artifact `16413978355`") && r.summary.includes(merge), r);
r = bash(recheck, { DIGEST: digest, REVISION: merge, ARTIFACT_ID: "" });
check("artifact: a build that exported no artifact id is refused before upload", r.code !== 0 && /no artifact id/.test(r.log), r.log);
r = bash(recheck, { DIGEST: digest, REVISION: head, ARTIFACT_ID: "1" });
check("artifact: a release.json naming another revision is refused before upload", r.code !== 0 && /pre-upload/.test(r.log), r.log);
r = bash(recheck, { DIGEST: "", REVISION: merge, ARTIFACT_ID: "1" });
check("artifact: a missing digest output is refused", r.code !== 0, r.log);
fs.writeFileSync(path.join(tmp, "site/sub/extra.js"), "x");
r = bash(recheck, { DIGEST: digest, REVISION: merge, ARTIFACT_ID: "1" });
check("artifact: one added file changes the digest and is refused", r.code !== 0 && /artifact digest/.test(r.log), r.log);

// Parity: the Jekyll side must be the build revision, and so must the downloaded dist/.
const same = step("parity", "Same revision on both sides").run;
fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
fs.writeFileSync(path.join(repo, "dist/release.json"), JSON.stringify({ sha: merge }));
r = bash(same, { REVISION: merge }, repo);
check("parity: checkout and dist/ both at the build revision → proceeds", r.code === 0, r.log);
r = bash(same, { REVISION: head }, repo);
check("parity: a checkout that is not the build revision fails before Jekyll runs", r.code !== 0 && /is not the build revision/.test(r.log), r.log);
fs.writeFileSync(path.join(repo, "dist/release.json"), JSON.stringify({ sha: head }));
r = bash(same, { REVISION: merge }, repo);
check("parity: a dist/ stamped with another revision fails", r.code !== 0 && /downloaded dist\/ is stamped/.test(r.log), r.log);
r = bash(same, { REVISION: "" }, repo);
check("parity: an empty build revision fails", r.code !== 0, r.log);
fs.rmSync(path.join(repo, "dist"), { recursive: true });

// Release-candidate upload: only this revision's rc-<sha12> (#81), refused
// before Wrangler runs (no wrangler on PATH here: a refusal must not need one).
{
  const rcUp = steps("rc").find((s) => s.id === "upload").run, REVN = merge;
  for (const b of ["main", "pr-86", `rc-${head.slice(0, 12)}`, `rc-${REVN.slice(0, 12)}-x`, `rc-${REVN.slice(0, 11)}`, ""]) {
    r = bash(rcUp, { BRANCH: b, REVISION: REVN, DIGEST: digest, GITHUB_WORKSPACE: tmp, WRANGLER_OUTPUT_FILE_PATH: path.join(tmp, "w.ndjson") });
    check(`rc upload: branch ${JSON.stringify(b)} is refused before Wrangler, with no outputs`, r.code !== 0 && /refusing release-candidate branch/.test(r.log) && !r.outputs.record && !r.outputs.digest, r);
  }
}
// Missing secret: named, non-printing. A preview without a token is
// `not-configured` (#134): neutral, nothing uploaded. Production still fails.
r = bash(step("preview", "Pre-upload — credential").run, { CLOUDFLARE_API_TOKEN: "" });
check("preflight: a missing preview token is not-configured: exit 0, configured=false, names the pages-preview environment",
  r.code === 0 && r.outputs.configured === "false" && /'pages-preview' environment/.test(r.log) && /not-configured/.test(r.summary) && /`pages-preview`/.test(r.summary), r);
check("preview upload runs only when the preflight found a token", steps("preview").find((s) => s.id === "upload").if === "steps.credential.outputs.configured == 'true'");
r = bash(step("preview", "Pre-upload — credential").run, { CLOUDFLARE_API_TOKEN: "tok-sentinel-value" });
check("preflight: a present token passes, configured=true, and is never echoed", r.code === 0 && r.outputs.configured === "true" && !r.log.includes("tok-sentinel-value"), r.log);
r = bash(step("production", "Pre-upload — credential").run, { CLOUDFLARE_API_TOKEN: "" });
check("production preflight: a missing token still fails and names the pages-production environment", r.code !== 0 && /'pages-production' environment/.test(r.log), r.log);
fs.rmSync(tmp, { recursive: true, force: true });

// ---- deployment record (scripts/pages-deploy-meta.mjs)
const REV = "6c2e24ecf3b82cd2a3cf7a70086ef6ab56523730";
const rec = (o = {}) => JSON.stringify({ type: "pages-deploy-detailed", version: 1, pages_project: "defiscoring-web", deployment_id: "d1",
  url: "https://3f2a9c1b.defiscoring-web.pages.dev", alias: "https://pr-86.defiscoring-web.pages.dev", environment: "preview",
  production_branch: "main", deployment_trigger: { metadata: { commit_hash: REV } }, ...o });
const P = { project: "defiscoring-web", environment: "preview", branch: "pr-86", revision: REV };
let v = validateRecord(rec(), P);
check("record: a matching preview record yields the immutable URL and the alias",
  !v.problems.length && v.url === "https://3f2a9c1b.defiscoring-web.pages.dev" && v.alias === "https://pr-86.defiscoring-web.pages.dev", v);
const bad = [
  ["another project", { pages_project: "other" }],
  ["a production deployment from a preview job", { environment: "production" }],
  ["another commit", { deployment_trigger: { metadata: { commit_hash: "b".repeat(40) } } }],
  ["a non-pages.dev URL", { url: "https://3f2a9c1b.defiscoring-web.pages.dev.evil.example" }],
  ["a branch alias where the immutable URL belongs", { url: "https://pr-86.defiscoring-web.pages.dev" }],
  ["an http URL", { url: "http://3f2a9c1b.defiscoring-web.pages.dev" }],
  ["an alias for another branch", { alias: "https://pr-87.defiscoring-web.pages.dev" }],
];
for (const [what, o] of bad) check(`record: ${what} is rejected`, validateRecord(rec(o), P).problems.length > 0, o);
check("record: a preview branch equal to the production branch is rejected",
  validateRecord(rec({ production_branch: "pr-86" }), P).problems.some((p) => /production branch/.test(p)));
check("record: a truncated record is rejected", validateRecord("{\"type\":\"pages-deploy", P).problems.length === 1);
v = validateRecord(rec({ environment: "production", alias: null }), { ...P, environment: "production", branch: "main" });
check("record: a production record for main passes", !v.problems.length && v.url, v);
check("record: production to a branch other than the project's production branch is rejected",
  validateRecord(rec({ environment: "production" }), { ...P, environment: "production", branch: "release" }).problems.length > 0);
// The release candidate of a push to main (#81): a preview deployment on
// branch rc-<first 12 hex of the build revision>, nothing else.
{
  const RC = `rc-${REV.slice(0, 12)}`, R = { ...P, branch: RC };
  const rcRec = (o = {}) => rec({ alias: `https://${RC}.defiscoring-web.pages.dev`, ...o });
  v = validateRecord(rcRec(), R);
  check("record: a release-candidate preview on rc-<sha12> of the build revision passes, with its alias",
    !v.problems.length && v.url === "https://3f2a9c1b.defiscoring-web.pages.dev" && v.alias === `https://${RC}.defiscoring-web.pages.dev`, v);
  for (const [what, branch] of [["another revision's rc branch", `rc-${"b".repeat(12)}`], ["an rc branch with 11 hex", RC.slice(0, -1)],
    ["an rc branch with uppercase hex", RC.toUpperCase().replace("RC-", "rc-")], ["an rc branch with a suffix", `${RC}-x`], ["a bare rc- prefix", "rc-"]])
    check(`record: ${what} is rejected`, validateRecord(rcRec({ alias: null }), { ...P, branch }).problems.some((p) => /release-candidate branch/.test(p)), branch);
  check("record: a release candidate recorded as a production deployment is rejected",
    validateRecord(rcRec({ environment: "production" }), R).problems.length > 0);
  check("record: a release candidate whose alias names another branch is rejected",
    validateRecord(rcRec({ alias: "https://pr-86.defiscoring-web.pages.dev" }), R).problems.some((p) => /preview alias/.test(p)));
  check("record: a branch that is neither pr-<n> nor rc-<12 hex> is rejected, naming both forms",
    validateRecord(rec(), { ...P, branch: "release" }).problems.some((p) => /pr-<number> or rc-<12 hex>/.test(p)));
}
const cli = spawnSync(process.execPath, ["scripts/pages-deploy-meta.mjs", "--project", "defiscoring-web", "--environment", "preview", "--branch", "pr-86", "--revision", REV],
  { env: { ...process.env, DEPLOY_RECORD: rec() }, encoding: "utf8" });
check("record CLI prints GITHUB_OUTPUT lines", cli.status === 0 && /^url=https:\/\/3f2a9c1b\./m.test(cli.stdout) && /^alias=/m.test(cli.stdout), cli);
const cliBad = spawnSync(process.execPath, ["scripts/pages-deploy-meta.mjs", "--project", "defiscoring-web", "--environment", "preview", "--branch", "pr-86", "--revision", REV],
  { env: { ...process.env, DEPLOY_RECORD: rec({ pages_project: "x" }) }, encoding: "utf8" });
check("record CLI: a bad record is a post-upload error, exit 1, with no url output", cliBad.status === 1 && /post-upload/.test(cliBad.stderr) && !cliBad.stdout.includes("url="), cliBad);

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
