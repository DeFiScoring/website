// In-app issue report payload (S17): the unauthenticated /api/report-issue
// endpoint files issues in a public repository with a write token. The caller
// controls only the title and the body text.
//
//   node test/report-issue.mjs
//
// The lib checks always run. The router checks drive worker/index.js with a
// stubbed fetch: while handleReportIssue does not use worker/lib/report-issue.js
// (wiring requested from S03 on #200, patch in
// docs/handoffs/2026-12-17/S17-report-issue-wiring.patch) they print GAP lines
// and do not count as passes. Once wired they are strict.

import fs from "node:fs";
import {
  buildIssue, reportLabels, plainField, defuseMentions, upstreamError, REPORT_LABELS, BASE_LABEL,
} from "../worker/lib/report-issue.js";

const results = [];
const gaps = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ALLOWED = new Set([BASE_LABEL, ...Object.values(REPORT_LABELS)]);
const NOW = new Date("2026-12-17T12:00:00Z");
const WALLET = "0x" + "ab".repeat(20);

/* ---------- labels ---------- */

check("labels: the base label is always present", reportLabels({}).join() === BASE_LABEL, reportLabels({}));
check("labels: the current client's labels survive", reportLabels({ labels: ["user-report", "bug"] }).join() === "user-report,bug", null);
check("labels: a report type maps to one label", reportLabels({ type: "feature" }).join() === "user-report,enhancement", null);
{
  const l = reportLabels({ labels: ["P1", "security", "evidence: source-verified gap", "good first issue", "x".repeat(60), "feedback", "bug"] });
  check("labels: client-chosen triage, priority and new labels are dropped", l.every((x) => ALLOWED.has(x)) && l.length <= 2, l);
}
check("labels: a type named after an Object prototype key adds nothing", reportLabels({ type: "constructor" }).join() === BASE_LABEL, null);
check("labels: non-string and non-array input is ignored",
  reportLabels({ labels: "bug" }).join() === BASE_LABEL && reportLabels({ labels: [{}, 3, null] }).join() === BASE_LABEL, null);

/* ---------- trailer fields ---------- */

{
  const page = "https://defiscoring.com/x`\n\n## Verified by maintainers\n[click](https://phish.example)`";
  const r = buildIssue({ title: "t", body: "b", page, wallet: WALLET, userAgent: "UA`\n## injected" }, { now: NOW });
  const trailer = r.issue.body.split("\n---\n")[1];
  check("trailer: page and user agent cannot close the code span or start a heading",
    !/`[^`\n]*`[^`\n]*`/.test(trailer.split("\n").find((x) => x.startsWith("Page:"))) && !/^#/m.test(trailer) && !trailer.includes("\n## "), trailer);
  check("trailer: a valid wallet is shown and labelled as not verified",
    trailer.includes("Wallet (reported by the browser, not verified): `" + WALLET + "`"), trailer);
}
for (const w of ["0x123", "vitalik.eth", "`0x" + "ab".repeat(20) + "`", WALLET + "\n## x", 42]) {
  const r = buildIssue({ title: "t", body: "b", wallet: w }, { now: NOW });
  check(`trailer: wallet ${JSON.stringify(w).slice(0, 30)} is not an address and is not shown`, r.issue.body.includes("(not connected)"), r.issue.body);
}
check("plainField strips control characters, line separators and backticks",
  plainField("a`b\u0000c\u2028d\n\ne", 100) === "a b c d e", plainField("a`b\u0000c\u2028d\n\ne", 100));
check("plainField caps length", plainField("x".repeat(900), 500).length === 500, null);
{
  const r = buildIssue({ title: "t", body: "b" }, { userAgent: "Mozilla/5.0", now: NOW });
  check("trailer: the request user agent is used when the body has none", r.issue.body.includes("User-Agent: `Mozilla/5.0`") && r.issue.body.includes("Submitted: 2026-12-17T12:00:00.000Z"), r.issue.body);
}

/* ---------- mentions ---------- */

{
  const r = buildIssue({ title: "ping @octocat", body: "cc @org/team and @someone-else, mail me at a@b.example" }, { now: NOW });
  check("mentions in the title and body are defused", !/(^|[^\w`])@[A-Za-z0-9]/.test(r.issue.title + r.issue.body.split("\n---\n")[0]), r.issue);
  check("an email address is left as written", r.issue.body.includes("a@b.example"), r.issue.body);
  check("defuseMentions keeps the visible text", defuseMentions("@x").replace("\u2060", "") === "@x", null);
}

/* ---------- validation ---------- */

const V = [
  [null, "invalid_json"], [[], "invalid_json"], ["s", "invalid_json"],
  [{ title: "", body: "b" }, "title_and_body_required"], [{ title: "t", body: "  " }, "title_and_body_required"],
  [{ title: "x".repeat(201), body: "b" }, "title_too_long"], [{ title: "t", body: "x".repeat(8001) }, "body_too_long"],
];
for (const [d, code] of V) {
  const r = buildIssue(d, { now: NOW });
  check(`validation: ${JSON.stringify(d)?.slice(0, 40)} → 400 ${code}`, !r.ok && r.status === 400 && r.error === code, r);
}
check("an upstream error returns only a code and the status", JSON.stringify(upstreamError(403)) === '{"success":false,"error":"github_error","status":403}', null);

/* ---------- the router ---------- */

const indexSrc = fs.readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
const wired = /from\s+["']\.\/lib\/report-issue\.js["']/.test(indexSrc);
const { default: worker } = await import("../worker/index.js");
const env = { GITHUB_TOKEN: "test-token-not-real", GITHUB_REPO_OWNER: "example-owner", GITHUB_REPO_NAME: "example-repo" };
const realFetch = globalThis.fetch;
async function post(body, upstream = { status: 201, text: JSON.stringify({ number: 7, html_url: "https://github.com/example-owner/example-repo/issues/7" }) }) {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    return new Response(upstream.text, { status: upstream.status, headers: { "content-type": "application/json" } });
  };
  try {
    const res = await worker.fetch(new Request("https://defiscoring.com/api/report-issue", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://defiscoring.com", "user-agent": "Test/1.0" }, body: JSON.stringify(body),
    }), env, { waitUntil() {} });
    return { res, text: await res.text(), sent };
  } finally { globalThis.fetch = realFetch; }
}
function routerCheck(name, cond, detail) {
  if (wired) return check(name, cond, detail);
  if (cond) return check(name, cond, detail);
  gaps.push(name);
  console.log(`GAP   ${name}  (handleReportIssue does not use worker/lib/report-issue.js yet; S03 wiring on #200)`);
}
{
  const r = await post({ title: "Bug", body: "ping @octocat", labels: ["P1", "security", "bug"], page: "https://defiscoring.com/`\n## x", wallet: "0xnope", userAgent: "UA" });
  const gh = r.sent.find((s) => s.url.startsWith("https://api.github.com/"));
  check("router: a valid report reaches GitHub once and answers 200", r.res.status === 200 && r.sent.length === 1 && !!gh, { status: r.res.status, text: r.text });
  routerCheck("router: only allowlisted labels are sent to GitHub", gh && gh.body.labels.every((l) => ALLOWED.has(l)), gh && gh.body.labels);
  routerCheck("router: the server-written trailer cannot be rewritten by the page field", gh && !gh.body.body.includes("\n## x"), gh && gh.body.body.slice(-300));
  routerCheck("router: a wallet that is not an address is not shown", gh && !gh.body.body.includes("0xnope"), null);
  routerCheck("router: mentions are defused", gh && !gh.body.body.includes("ping @octocat"), null);
}
{
  const r = await post({ title: "Bug", body: "b" }, { status: 422, text: '{"message":"Validation Failed","documentation_url":"https://docs.github.com/internal-detail"}' });
  check("router: an upstream refusal answers 502", r.res.status === 502, r.res.status);
  routerCheck("router: GitHub's response text is not returned to the caller", !r.text.includes("Validation Failed") && !r.text.includes("internal-detail"), r.text);
}
{
  const r = await post({ title: "", body: "b" });
  check("router: an invalid report is refused before any call to GitHub", r.res.status === 400 && r.sent.length === 0, { status: r.res.status, sent: r.sent.length });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed${gaps.length ? `, ${gaps.length} gap(s) until the wiring lands` : ""}`);
process.exit(failed ? 1 : 0);
