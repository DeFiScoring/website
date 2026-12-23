import { json } from "../lib/json-response.js";
import { buildIssue, upstreamError } from "../lib/report-issue.js";

// ---------------------------------------------------------------------------
// POST /api/report-issue → create a GitHub issue from in-app feedback.
//
// Body: { title, body, labels?: string[], page? }
//
// Required env:
//   env.GITHUB_TOKEN        – classic PAT with "repo" scope (CF Worker secret)
//   env.GITHUB_REPO_OWNER   – default repo owner (CF Worker var)
//   env.GITHUB_REPO_NAME    – default repo name  (CF Worker var)
//
// The issue is public: worker/lib/report-issue.js puts only the page path in it.
// ---------------------------------------------------------------------------
export async function handleReportIssue(request, env) {
  if (!env.GITHUB_TOKEN) {
    return json({ success: false, error: "Issue reporting is not configured. Set GITHUB_TOKEN on the Worker." }, 503);
  }
  const owner = env.GITHUB_REPO_OWNER;
  const repo  = env.GITHUB_REPO_NAME;
  if (!owner || !repo) {
    return json({ success: false, error: "GITHUB_REPO_OWNER / GITHUB_REPO_NAME not configured on the Worker." }, 503);
  }

  let data;
  try { data = await request.json(); }
  catch { return json({ success: false, error: "Invalid JSON" }, 400); }

  // Labels, trailer fields and mentions are fixed by lib/report-issue.js: the
  // caller controls only the title and body text (S17). The public issue
  // still carries only the page path: wallet and User-Agent are not sent.
  const built = buildIssue(data, { userAgent: request.headers.get("user-agent") });
  if (!built.ok) return json({ success: false, error: built.error }, built.status);

  const ghRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, {
    method: "POST",
    headers: {
      "Authorization": "token " + env.GITHUB_TOKEN,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "DeFiScoring-Worker",
    },
    body: JSON.stringify(built.issue),
  });

  if (!ghRes.ok) {
    console.warn("[report-issue] GitHub refused the issue:", ghRes.status);
    await ghRes.text();
    return json(upstreamError(ghRes.status), 502);
  }

  const issue = await ghRes.json();
  return json({ success: true, issueNumber: issue.number, issueUrl: issue.html_url });
}
