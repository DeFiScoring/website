// In-app issue report payload (S17): the unauthenticated /api/report-issue
// endpoint files issues in a public repository with a write token. The caller
// controls only the title and the body text.
//
//   node test/report-issue.mjs
//
// The issue is public, so the server-written trailer carries only the page
// path and the time: no wallet address, no User-Agent, no query string or
// fragment, even when an older client sends them (owner decision 2026-12-17,
// #541). The client and page copy are checked too.
//
// The lib checks run on worker/lib/report-issue.js. The router checks drive
// worker/index.js with a stubbed fetch and fail if handleReportIssue stops
// calling buildIssue.

import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import {
  buildIssue, reportLabels, plainField, defuseMentions, upstreamError, reportPagePath, reportTrailer, REPORT_LABELS, BASE_LABEL,
} from "../worker/lib/report-issue.js";

const results = [];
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
  check("trailer: a valid wallet address is never shown, and no wallet line is written (#541)",
    !trailer.includes(WALLET) && !/Wallet/.test(trailer), trailer);
  check("trailer: a client-sent User-Agent is never shown (#541)", !/User-Agent|UA/.test(trailer), trailer);
}
for (const w of ["0x123", "vitalik.eth", "`0x" + "ab".repeat(20) + "`", WALLET + "\n## x", 42]) {
  const r = buildIssue({ title: "t", body: "b", wallet: w }, { now: NOW });
  check(`trailer: wallet ${JSON.stringify(w).slice(0, 30)} is not shown`, !r.issue.body.includes(String(w).slice(0, 12)) || String(w) === "42" && !/Wallet/.test(r.issue.body), r.issue.body);
}
check("plainField strips control characters, line separators and backticks",
  plainField("a`b\u0000c\u2028d\n\ne", 100) === "a b c d e", plainField("a`b\u0000c\u2028d\n\ne", 100));
check("plainField caps length", plainField("x".repeat(900), 500).length === 500, null);
{
  const r = buildIssue({ title: "t", body: "b" }, { userAgent: "Mozilla/5.0", now: NOW });
  check("trailer: the request User-Agent is ignored; the time is kept", !r.issue.body.includes("Mozilla") && r.issue.body.includes("Submitted: 2026-12-17T12:00:00.000Z"), r.issue.body);
}
{
  const ADDR = "0x1111111111111111111111111111111111111111";
  const UA = "Mozilla/5.0 (FixtureOS) FixtureBrowser/1.0";
  check("path: query and fragment dropped", reportPagePath("https://defiscoring.com/dashboard/?address=" + ADDR + "#x") === "/dashboard/", reportPagePath("https://defiscoring.com/dashboard/?address=" + ADDR + "#x"));
  check("path: a bare path is kept", reportPagePath("/research/asset/") === "/research/asset/", null);
  check("path: backticks and line breaks cannot break the code span", !/[`\n]/.test(reportPagePath("/a`b\nc/")), reportPagePath("/a`b\nc/"));
  check("path: missing or unusable page gives empty", reportPagePath("") === "" && reportPagePath(null) === "", null);
  const tr = reportTrailer({ page: "/dashboard/?address=" + ADDR, wallet: ADDR, userAgent: UA }, new Date("2026-12-17T00:00:00Z"));
  check("trailer: page path and time only", tr.includes("Page: `/dashboard/`") && tr.includes("Submitted: 2026-12-17T00:00:00.000Z"), tr);
  check("trailer: no wallet, User-Agent or address", !/Wallet|User-Agent/.test(tr) && !tr.includes(ADDR) && !tr.includes(UA), tr);
  const b = buildIssue({ title: "t", body: "b", page: "https://defiscoring.com/dashboard/?address=" + ADDR + "#top", wallet: ADDR, userAgent: UA }, { now: NOW });
  check("buildIssue: the page in the issue is the path only", b.issue.body.includes("Page: `/dashboard/`") && !b.issue.body.includes("address="), b.issue.body);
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

const handlerSrc = fs.readFileSync(new URL("../worker/handlers/report-issue.js", import.meta.url), "utf8");
// Wired once handleReportIssue builds its payload with buildIssue (S03, #200). Importing
// reportTrailer alone (the #541 path-only trailer) does not apply the label and mention rules.
const wired = /\bbuildIssue\(/.test(handlerSrc);
const { default: worker } = await import("../worker/index.js");
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), GITHUB_TOKEN: "test-token-not-real", GITHUB_REPO_OWNER: "example-owner", GITHUB_REPO_NAME: "example-repo" };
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
const routerCheck = check;
check("router: handleReportIssue builds its payload with worker/lib/report-issue.js", wired, null);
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

{
  // An older client still sends the full payload (#541 owner decision).
  const ADDR = "0x1111111111111111111111111111111111111111";
  const UA = "Mozilla/5.0 (FixtureOS) FixtureBrowser/1.0";
  const r = await post({ title: "Score not updating", body: "Steps to reproduce.", page: "https://defiscoring.com/dashboard/?address=" + ADDR + "#top", wallet: ADDR, userAgent: UA });
  const gh = r.sent.find((s) => s.url.startsWith("https://api.github.com/"));
  check("router: exactly one GitHub call, to the configured repository", r.sent.length === 1 && gh && gh.url === "https://api.github.com/repos/example-owner/example-repo/issues", r.sent.map((s) => s.url));
  check("router: the issue keeps the report text and the page path", gh && gh.body.body.startsWith("Steps to reproduce.") && gh.body.body.includes("Page: `/dashboard/`"), gh && gh.body.body);
  check("router: the issue has no wallet address, User-Agent or query string", gh && !gh.body.body.includes(ADDR) && !gh.body.body.includes(UA) && !/Wallet|User-Agent|address=/.test(gh.body.body + gh.body.title), gh && gh.body.body);
}

/* ---------- client and page copy (#541) ---------- */

{
  const client = fs.readFileSync(new URL("../assets/js/report-issue.js", import.meta.url), "utf8");
  check("client: sends no wallet or User-Agent, and as page only what cameFrom() returns, when it is ticked",
    !/wallet\s*:/.test(client) && !/userAgent/.test(client) && /\n\s*page: \$\("issue-page"\)\.checked \? cameFrom\(\) : "",/.test(client) && (client.match(/\bpage:/g) || []).length === 1, null);
  // The function itself, run on what a browser can report as the page before.
  const src = (client.match(/function cameFrom\(\) \{[\s\S]*?\n  \}/) || [])[0] || "";
  const from = (referrer) => new Function("document", "window", src + "; return cameFrom();")(
    { referrer }, { location: { origin: "https://defiscoring.com", pathname: "/dashboard/report-issue/" } });
  const ADDR = "0x1111111111111111111111111111111111111111";
  const got = ["https://defiscoring.com/dashboard/score/?wallet=" + ADDR + "#x", "https://defiscoring.com/badge/" + ADDR + "/", "https://example.test/dashboard/score/",
    "https://defiscoring.com/dashboard/report-issue/", "", "not a url"].map(from);
  check("client: the page is the path of the page before on this site: no query string, no address, no other site, not this form",
    JSON.stringify(got) === JSON.stringify(["/dashboard/score/", "", "", "", "", ""]), got);
  const page = fs.readFileSync(new URL("../dashboard/report.html", import.meta.url), "utf8").replace(/\s+/g, " ");
  check("page: says the report is public, what is added, and that the wallet and browser details are not sent",
    /becomes an issue in our public GitHub repository, where anyone can read it\./.test(page) &&
    /We add only the time and the path of the page you came from, if you leave it ticked below\./.test(page) &&
    /Your wallet address, your account and your browser details are not sent\./.test(page), null);
  check("page and client: no setting name, route or server word is shown to a reader",
    !/GITHUB_TOKEN|Worker|token|administrator/i.test(page) && !/GITHUB_TOKEN|administrator/.test(client) && !/innerHTML/.test(client), null);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
