#!/usr/bin/env node
// Pages preview consent re-check (#569). The `preview` job of
// .github/workflows/pages.yml waits for the `pages-preview` environment's
// reviewers. By the time a reviewer approves, the PR may have been closed or
// merged, lost its `pages-preview` label, received new commits, or been
// retargeted, and the base branch may have moved, so the merge commit the
// build made is no longer what the PR would merge as. This script re-reads
// the PR as it is NOW and says whether the preview is still asked for, for
// exactly the revision that was built. The workflow runs the BASE branch's
// copy (the preview job checks out the base SHA), with the job token only.
//
//   node scripts/preview-consent.mjs --repo <o/n> --number <n> --label pages-preview \
//     --head <40-hex> --base-ref <branch> --base-sha <40-hex>
//       reads GET /repos/<o/n>/pulls/<n> and GET /repos/<o/n>/commits/<base-ref>
//       from $GITHUB_API_URL (default https://api.github.com) with $GH_TOKEN.
//   node scripts/preview-consent.mjs --pr <pulls.json> --base-tip <40-hex> --repo ... --label ... \
//     --head ... --base-ref ... --base-sha ...
//       the same check on a PR object already read.
//
// Exit 0: consent current (summary line "consent current").
// Exit 1: consent withdrawn or not established (`::error title=pre-upload::`,
//         "nothing was sent"). A PR that cannot be read is not consent.
// Exit 2: usage (missing or non-hex argument).
// It prints no URLs, never prints a token, and sends the token only to the
// API host it was given.
//
// --base-sha is the commit the build merged onto: the first parent of the
// merge commit that was built (pages.yml `build` output `merged_onto`). It is
// NOT the event's pull_request.base.sha, which is the base tip when the PR
// head last changed and goes stale with every merge to main: a PR opened
// before the last merge would always read as base-moved (#569).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEX40 = /^[0-9a-f]{40}$/;

export const CODES = ["unreadable", "closed", "merged", "fork", "label-removed", "head-moved", "base-retargeted", "base-moved"];

// pr: the REST `pulls/<n>` object. Options are what the run was approved
// for: the build's PR head and base, and the base branch tip read just now.
// Returns null when consent holds, else { code, message }.
export function consentProblem(pr, { repo, label, headSha, baseRef, baseSha, baseTip } = {}) {
  for (const [k, v] of Object.entries({ headSha, baseSha })) if (!HEX40.test(String(v ?? ""))) throw new TypeError(`${k} must be 40 hex characters`);
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new TypeError("repo must be <owner>/<name>");
  if (!label || !baseRef) throw new TypeError("label and baseRef are required");
  const no = (code, message) => ({ code, message });
  if (!pr || typeof pr !== "object" || Array.isArray(pr) || typeof pr.state !== "string" || !pr.head || !pr.base || !Array.isArray(pr.labels))
    return no("unreadable", "the pull request could not be read as a PR object (state, head, base, labels)");
  if (!HEX40.test(String(pr.head.sha ?? "")) || !HEX40.test(String(baseTip ?? "")))
    return no("unreadable", "the PR head or the base branch tip is not a 40-hex commit");
  if (pr.state !== "open") {
    return pr.merged || pr.merged_at ? no("merged", "the PR was merged while the preview waited for approval")
      : no("closed", "the PR was closed while the preview waited for approval");
  }
  // A deleted fork has head.repo null: still not this repository.
  if (pr.head.repo?.full_name !== repo) return no("fork", "the PR head is not in this repository; fork PRs never get preview credentials");
  // Exact, case-sensitive: `Pages-Preview` is not consent.
  if (!pr.labels.some((l) => l && l.name === label)) return no("label-removed", `the '${label}' label was removed`);
  if (pr.head.sha !== headSha) return no("head-moved", `the PR head moved to ${pr.head.sha}; the build of ${headSha} is stale`);
  if (pr.base?.ref !== baseRef) return no("base-retargeted", `the PR now targets '${pr.base?.ref}', not '${baseRef}'`);
  // Strict (the open question in #569): any move of the base branch makes the
  // merge commit that was built differ from what the PR would merge as now.
  if (baseTip !== baseSha) return no("base-moved", `the base branch '${baseRef}' moved to ${baseTip}; the build merged onto ${baseSha}`);
  return null;
}

// Reads the PR and the base branch tip. `get(path)` returns parsed JSON or
// throws; injectable for tests. Any read failure is `unreadable`.
export async function readAndCheck({ repo, number, label, headSha, baseRef, baseSha }, get) {
  let pr, tip;
  try {
    pr = await get(`/repos/${repo}/pulls/${number}`);
    tip = (await get(`/repos/${repo}/commits/${encodeURIComponent(baseRef)}`))?.sha;
  } catch (e) {
    return { code: "unreadable", message: `the PR or its base branch could not be read (${String(e?.message || e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120)})` };
  }
  return consentProblem(pr, { repo, label, headSha, baseRef, baseSha, baseTip: tip });
}

export function restGetter({ api = "https://api.github.com", token = "", fetchImpl = fetch } = {}) {
  const base = api.replace(/\/+$/, "");
  return async (p) => {
    const res = await fetchImpl(base + p, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] ?? "" : null; };
  const opts = { repo: arg("--repo"), label: arg("--label"), headSha: arg("--head"), baseRef: arg("--base-ref"), baseSha: arg("--base-sha") };
  const prFile = arg("--pr"), number = arg("--number"), baseTip = arg("--base-tip");
  const usage = (why) => {
    console.error(`preview-consent: ${why}\nusage: preview-consent.mjs --repo <o/n> (--number <n> | --pr <file> --base-tip <40-hex>) --label <name> --head <40-hex> --base-ref <branch> --base-sha <40-hex>`);
    process.exit(2);
  };
  if (!opts.repo || !/^[^/\s]+\/[^/\s]+$/.test(opts.repo)) usage("--repo <owner/name> is required");
  if (!opts.label || !opts.baseRef) usage("--label and --base-ref are required");
  if (!HEX40.test(opts.headSha ?? "") || !HEX40.test(opts.baseSha ?? "")) usage("--head and --base-sha must be 40 hex characters");
  if (prFile == null && !/^[1-9][0-9]*$/.test(number ?? "")) usage("--number <n> or --pr <file> is required");
  if (prFile != null && !HEX40.test(baseTip ?? "")) usage("--pr needs --base-tip <40-hex>");

  let problem;
  if (prFile != null) {
    let pr = null;
    try { pr = JSON.parse(fs.readFileSync(prFile, "utf8")); } catch { pr = null; }
    problem = consentProblem(pr, { ...opts, baseTip });
  } else {
    const get = restGetter({ api: process.env.GITHUB_API_URL || "https://api.github.com", token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "" });
    problem = await readAndCheck({ ...opts, number }, get);
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (problem) {
    console.log(`::error title=pre-upload::consent withdrawn (${problem.code}): ${problem.message}; nothing was sent`);
    if (summary) fs.appendFileSync(summary, `### Pages preview: consent withdrawn (\`${problem.code}\`): ${problem.message}; nothing was sent\n`);
    process.exit(1);
  }
  console.log(`consent current: open, same repository, label '${opts.label}', head ${opts.headSha}, base ${opts.baseRef} at ${opts.baseSha}`);
  if (summary) fs.appendFileSync(summary, `### Pages preview: consent current (head \`${opts.headSha}\`, base \`${opts.baseRef}\` at \`${opts.baseSha}\`)\n`);
}
