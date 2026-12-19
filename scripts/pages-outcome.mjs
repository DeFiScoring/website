#!/usr/bin/env node
// One end state per Pages run (#134, #582). The final "Pages result" job of
// .github/workflows/pages.yml passes `${{ toJSON(needs) }}` in $NEEDS; this
// script names the run's end state and fails the job only for a real failure.
//
// Neutral end states (exit 0): the code checks passed and nothing that should
// have been published is missing.
//   disabled         no preview requested (label or PAGES_PREVIEWS absent)
//   skipped-fork     fork PR: never credentialed
//   withdrawn        the PR was closed
//   not-configured   preview requested, but `pages-preview` holds no token:
//                    nothing was uploaded. Not promotable, not a code failure.
//   superseded       a newer commit is main's head: nothing uploaded, nothing
//                    verified (early `current` job or the late in-job check)
//   verified         preview uploaded and verified
//   published-verified  production uploaded and verified
// Failing end states (exit 1):
//   failed-checks    build, parity (while listed) or intent failed (pull_request)
//   failed-upload    the preview job failed (consent, artifact, upload)
//   failed-verify    the preview uploaded but did not verify
//   uploaded-unverified  the preview uploaded, verification did not run
//   not-published    push: nothing was sent (checks failed, main's head
//                    unreadable, a pre-upload check failed)
//   candidate-failed push, verify-then-promote lane (#81): the release
//                    candidate rc-<sha12> was not uploaded or did not verify,
//                    so nothing was promoted; production is unchanged
//   outcome-uncertain  push: the upload step failed or was interrupted
//   published-unverified  push: uploaded, verification failed or did not run
// Malformed input (exit 2): $NEEDS missing or not the toJSON(needs) shape.
//
//   NEEDS='{"build":{"result":"success","outputs":{}},...}' \
//     node scripts/pages-outcome.mjs --event pull_request|push [--summary]
// Writes `state=<state>` to $GITHUB_OUTPUT and, with --summary, one line to
// $GITHUB_STEP_SUMMARY. It never prints job outputs that may hold URLs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NEUTRAL = ["disabled", "skipped-fork", "withdrawn", "not-configured", "superseded", "verified", "published-verified"];
export const FAILING = ["failed-checks", "failed-upload", "failed-verify", "uploaded-unverified", "not-published", "candidate-failed", "outcome-uncertain", "published-unverified", "record-failed"];
const RESULTS = new Set(["success", "failure", "cancelled", "skipped"]);
const JOBS = {
  pull_request: ["build", "intent", "preview", "verify-preview"],
  push: ["build", "current", "production", "verify-production"],
};
// The Jekyll parity job (#79) goes when Jekyll does. Until then pages.yml
// lists it and it gates like build; once a workflow no longer lists it, it is
// simply absent. Optional rather than required so that the result job, which
// runs the BASE branch's copy of this script on a pull request, accepts the
// pull request that removes the job (docs/handoffs/2026-12-15/S02R-jekyll-retirement.patch).
const OPTIONAL = ["parity"];
// The verify-then-promote lane (#81): a push run whose needs name either
// candidate job must name both.
const PROMOTE = ["rc", "verify-rc"];

export class MalformedNeeds extends Error {}

// needs: `toJSON(needs)` parsed: { <job>: { result, outputs } }.
// On a push, a `pages-release-record` job that is listed and did not succeed
// turns any end state into `record-failed`: the ledger has no record of this
// run (#132, #553), whatever the upload did.
export function pagesEndState(event, needs) {
  const r = pagesEndStateOfJobs(event, needs);
  const rec = event === "push" ? needs?.["pages-release-record"] : null;
  if (rec != null) {
    if (typeof rec !== "object" || !RESULTS.has(rec.result)) throw new MalformedNeeds("needs.pages-release-record.result is missing or not a job result");
    if (rec.result !== "success") return { state: "record-failed", ok: false, why: `${r.why}; the release record job ended ${rec.result}, so the ledger has no record of this run (end state without it: ${r.state})` };
  }
  return r;
}
function pagesEndStateOfJobs(event, needs) {
  if (!JOBS[event]) throw new MalformedNeeds(`unknown event ${JSON.stringify(event)}`);
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) throw new MalformedNeeds("needs is not an object");
  const promote = event === "push" && PROMOTE.some((j) => j in needs);
  const want = promote ? [...JOBS[event], ...PROMOTE] : JOBS[event];
  for (const j of [...want, ...OPTIONAL.filter((o) => needs[o] !== undefined)]) {
    const n = needs[j];
    if (!n || typeof n !== "object" || !RESULTS.has(n.result)) throw new MalformedNeeds(`needs.${j}.result is missing or not a job result`);
    if (n.outputs != null && (typeof n.outputs !== "object" || Array.isArray(n.outputs))) throw new MalformedNeeds(`needs.${j}.outputs is not an object`);
  }
  const res = (j) => needs[j].result, out = (j, k) => String(needs[j].outputs?.[k] ?? "");
  const gates = ["build", ...OPTIONAL.filter((o) => needs[o] !== undefined)];
  const ran = gates.length > 1 ? "build, tests and parity passed" : "build and tests passed";
  const end = (state, why) => ({ state, ok: NEUTRAL.includes(state), why });

  if (event === "pull_request") {
    const mode = out("intent", "mode");
    // A closed PR skips the build on purpose.
    if (res("intent") === "success" && mode === "withdrawn") return end("withdrawn", "the PR is closed: nothing was built or uploaded");
    for (const j of [...gates, "intent"])
      if (res(j) !== "success") return end("failed-checks", `${j} ended ${res(j)}`);
    if (mode === "fork") return end("skipped-fork", `fork PR: previews never run with credentials; ${ran}`);
    if (mode === "disabled") return end("disabled", `no preview requested; ${ran}`);
    if (mode !== "requested") return end("failed-checks", `intent gave no known mode (${JSON.stringify(mode)})`);
    const p = res("preview"), pstate = out("preview", "state");
    if (p !== "success") return end("failed-upload", p === "failure" ? "the preview job failed (see its failed phase)" : `the preview job ended ${p}; nothing is verified`);
    if (pstate === "not-configured") return end("not-configured", "the pages-preview environment has no CLOUDFLARE_PAGES_API_TOKEN: nothing was uploaded (not promotable)");
    if (pstate !== "uploaded") return end("uploaded-unverified", `the preview job succeeded but reported state ${JSON.stringify(pstate)}`);
    const v = res("verify-preview");
    if (v === "success") return end("verified", "uploaded and verified");
    if (v === "failure") return end("failed-verify", "uploaded, and verification failed");
    return end("uploaded-unverified", `uploaded; verification ended ${v}`);
  }

  for (const j of gates)
    if (res(j) !== "success") return end("not-published", `${j} ended ${res(j)}: nothing was uploaded`);
  if (res("current") === "failure") return end("not-published", "main's head could not be read: nothing was uploaded (fails closed)");
  const sup = out("current", "superseded") || out("production", "superseded");
  if (sup) return end("superseded", "a newer commit is main's head: nothing was uploaded or verified");
  if (res("current") !== "success") return end("not-published", `the current-main check ended ${res("current")}: nothing was uploaded`);
  if (promote) {
    const rc = res("rc"), vr = res("verify-rc");
    if (rc === "skipped") return end("not-published", "the release-candidate job did not run: nothing was uploaded");
    if (rc !== "success") return end("candidate-failed", `the release-candidate upload ended ${rc} (upload step ${out("rc", "upload") || "not run"}): nothing was promoted, production is unchanged`);
    if (vr !== "success") return end("candidate-failed", `the release candidate ${out("rc", "branch") || "rc-?"} did not pass verification (verify-rc ended ${vr}): nothing was promoted, production is unchanged`);
  }
  const p = res("production"), upload = out("production", "upload");
  if (p === "skipped") return end("not-published", "the production job did not run: nothing was uploaded");
  if (p !== "success") {
    if (upload === "skipped" || (p === "failure" && upload === "")) return end("not-published", "production failed before the upload: nothing was sent");
    return end("outcome-uncertain", `production ended ${p} with the upload step ${upload || "unknown"}: production may have changed`);
  }
  if (res("verify-production") === "success") return end("published-verified", "uploaded and verified");
  return end("published-unverified", `uploaded; verification ended ${res("verify-production")}`);
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : null; };
  const event = arg("--event");
  let r;
  try {
    let needs;
    try { needs = JSON.parse(process.env.NEEDS ?? ""); } catch { throw new MalformedNeeds("NEEDS is not JSON"); }
    r = pagesEndState(event, needs);
  } catch (e) {
    if (!(e instanceof MalformedNeeds)) throw e;
    console.log(`::error title=pages-result::cannot state the end state: ${e.message}`);
    process.exit(2);
  }
  const line = `### Pages: **${r.state}** — ${r.why}`;
  console.log(r.ok ? line : `::error title=pages-result::${r.state}: ${r.why}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `state=${r.state}\n`);
  if (argv.includes("--summary") && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
  process.exit(r.ok ? 0 : 1);
}
