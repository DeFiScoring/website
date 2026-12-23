#!/usr/bin/env node
// Verify-then-promote for the Pages production lane (#81). On a push to main,
// .github/workflows/pages.yml uploads the build's artifact to a release-
// candidate preview branch `rc-<first 12 hex of the revision>`, verifies that
// immutable deployment in a secretless job, and only then uploads the SAME
// artifact to the production branch. This script holds the rules those jobs
// apply; the workflow only passes values through quoted env vars.
//
//   node scripts/pages-promote.mjs branch --revision <40-hex>
//     prints `branch=rc-<12 hex>` for $GITHUB_OUTPUT.
//
//   node scripts/pages-promote.mjs verified --revision <40-hex> --branch <rc-…> \
//        --digest <64-hex> --deployment-id <id>
//     run by `verify-rc` after the candidate passed scripts/verify-pages.mjs:
//     prints revision=, branch=, digest=, deployment_id= and evidence= (the
//     candidate's identity, handed to `production`). Exit 1 if any value is
//     missing or does not belong to this revision.
//
//   node scripts/pages-promote.mjs check --revision <40-hex> --digest <64-hex> \
//        --rc-revision <40-hex> --rc-branch <rc-…> --rc-digest <64-hex> --rc-deployment-id <id>
//     run by `production` before any token step: the verified candidate is
//     this revision and this artifact (digest equal). Exit 1 with one
//     `::error title=pre-upload::` line per problem; nothing is uploaded.
//
// Exit 2 on bad usage. No network, no secret.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const REVISION = /^[0-9a-f]{40}$/;
export const DIGEST = /^[0-9a-f]{64}$/;
export const RC_BRANCH = /^rc-[0-9a-f]{12}$/;
// Cloudflare Pages deployment ids are UUIDs; the offline fixtures use
// `fake-<8 hex>`. Anything that could break a log line or a path is refused.
export const DEPLOYMENT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export function rcBranch(revision) {
  if (!REVISION.test(String(revision ?? ""))) throw new Error(`revision ${JSON.stringify(revision)} is not 40 lowercase hex`);
  return `rc-${revision.slice(0, 12)}`;
}

// The identity of one verified candidate: problems, or the outputs verify-rc
// hands to production. `evidence` (<rc branch>/<deployment id>) is what the
// production upload names in its Pages commit message, so the dashboard links
// each production deployment to the candidate that was verified.
export function candidate({ revision, branch, digest, deploymentId }) {
  const problems = [];
  const rev = String(revision ?? ""), br = String(branch ?? ""), dg = String(digest ?? ""), id = String(deploymentId ?? "");
  if (!REVISION.test(rev)) problems.push(`candidate revision ${JSON.stringify(revision ?? null)} is not 40 lowercase hex`);
  if (!RC_BRANCH.test(br)) problems.push(`candidate branch ${JSON.stringify(branch ?? null)} is not rc-<12 hex>`);
  else if (REVISION.test(rev) && br !== rcBranch(rev)) problems.push(`candidate branch ${br} is not ${rcBranch(rev)}, the branch of revision ${rev}`);
  if (!DIGEST.test(dg)) problems.push(`candidate digest ${JSON.stringify(digest ?? null)} is not a sha256 hex digest (was the candidate uploaded?)`);
  if (!DEPLOYMENT_ID.test(id)) problems.push(`candidate deployment id ${JSON.stringify(deploymentId ?? null)} is missing or malformed`);
  if (problems.length) return { problems, outputs: null };
  return { problems, outputs: { revision: rev, branch: br, digest: dg, deployment_id: id, evidence: `${br}/${id}` } };
}

// Production may upload only the artifact that was verified as the candidate:
// same revision, same digest, a well-formed candidate identity.
export function promoteCheck({ revision, digest, rc = {} }) {
  const problems = [];
  if (!REVISION.test(String(revision ?? ""))) problems.push(`build revision ${JSON.stringify(revision ?? null)} is not 40 lowercase hex`);
  if (!DIGEST.test(String(digest ?? ""))) problems.push(`build digest ${JSON.stringify(digest ?? null)} is not a sha256 hex digest`);
  const noCandidate = !rc.revision && !rc.branch && !rc.digest && !rc.deploymentId;
  if (noCandidate) {
    problems.push("no verified release candidate: verify-rc handed over nothing, so nothing is promoted");
    return { problems };
  }
  const c = candidate(rc);
  problems.push(...c.problems);
  if (rc.revision && rc.revision !== revision) problems.push(`the verified candidate is revision ${rc.revision}, not the build revision ${revision}`);
  if (rc.digest && digest && rc.digest !== digest) problems.push(`the verified candidate's digest ${rc.digest} is not this artifact's digest ${digest}`);
  return { problems, promoted: problems.length ? null : c.outputs };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [cmd, ...argv] = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : ""; };
  const summary = (line) => { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n"); };
  const fail = (title, problems) => { for (const p of problems) console.log(`::error title=${title}::${p}`); process.exit(1); };
  if (cmd === "branch") {
    let b;
    try { b = rcBranch(arg("--revision")); } catch (e) { console.error(`pages-promote: ${e.message}`); process.exit(2); }
    console.log(`branch=${b}`);
  } else if (cmd === "verified") {
    const c = candidate({ revision: arg("--revision"), branch: arg("--branch"), digest: arg("--digest"), deploymentId: arg("--deployment-id") });
    if (c.problems.length) fail("verification", c.problems);
    for (const [k, v] of Object.entries(c.outputs)) console.log(`${k}=${v}`);
    summary(`### Release candidate verified: \`${c.outputs.branch}\`, deployment \`${c.outputs.deployment_id}\`, digest \`${c.outputs.digest}\``);
  } else if (cmd === "check") {
    const r = promoteCheck({ revision: arg("--revision"), digest: arg("--digest"),
      rc: { revision: arg("--rc-revision"), branch: arg("--rc-branch"), digest: arg("--rc-digest"), deploymentId: arg("--rc-deployment-id") } });
    if (r.problems.length) {
      summary("### Pages production: **not promoted** — the verified candidate is not this artifact; nothing was uploaded");
      fail("pre-upload", r.problems);
    }
    console.log(`promoting ${r.promoted.revision} · digest ${r.promoted.digest} · verified as ${r.promoted.evidence}`);
    summary(`### Promoting the verified candidate \`${r.promoted.branch}\` (deployment \`${r.promoted.deployment_id}\`): same revision, same digest \`${r.promoted.digest}\``);
  } else {
    console.error("usage: pages-promote.mjs branch|verified|check …  (see header)");
    process.exit(2);
  }
}
