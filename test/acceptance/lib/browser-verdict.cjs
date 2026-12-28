// Browser evidence for one head commit, from its check runs (#579).
//
// The verdict comes from the job that joins the browser jobs' records. A Pages or Workers preview
// that deployed, or "Verify preview" passing, says the site was published,
// not that the browser checks ran: it never stands in for the browser job.
//   passed   the browser job completed with success on this head
//   pending  the browser job is queued or running, or has not reported yet
//   failed   it failed, was cancelled, timed out, was skipped or needs action
// Input: the `check_runs` array of GET /repos/{o}/{r}/commits/{sha}/check-runs.
// For S01's PR verdict; this module decides nothing else.
"use strict";

// Runs only when the site build and all three browser jobs succeeded (#1729).
// Pull requests reach tests.yml through ci.yml, which prefixes the name.
const BROWSER_JOB = "Tests / Browser evidence";
const NOT_EVIDENCE = [/preview/i, /^Workers Builds/i, /^Cloudflare Pages/i];

function browserVerdict(checkRuns, { job = BROWSER_JOB } = {}) {
  const runs = (checkRuns || []).filter((r) => r && r.name === job);
  const ignored = (checkRuns || []).filter((r) => r && r.name !== job && NOT_EVIDENCE.some((re) => re.test(r.name)) && r.conclusion === "success").map((r) => r.name);
  if (!runs.length) return { verdict: "pending", reason: `no "${job}" run on this head yet`, ignored };
  // The newest attempt decides (a re-run replaces the earlier result).
  const r = runs.slice().sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")) || (b.id || 0) - (a.id || 0))[0];
  if (r.status !== "completed") return { verdict: "pending", reason: `"${job}" is ${r.status}`, ignored };
  if (r.conclusion === "success") return { verdict: "passed", reason: `"${job}" succeeded`, ignored };
  return { verdict: "failed", reason: `"${job}" ${r.conclusion || "ended without a conclusion"}`, ignored };
}

module.exports = { BROWSER_JOB, browserVerdict };
