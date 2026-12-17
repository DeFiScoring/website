// In-app issue reports (#541, owner decision 2026-12-17): the GitHub issue
// is public, so it carries the page path only. No wallet address, no
// User-Agent, no query string or fragment, even when an older client sends
// them. Network is stubbed; the GitHub call is captured, never made.
import { readFileSync } from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { reportPagePath, reportTrailer } from "../worker/lib/report-issue.js";

let passed = 0, failed = 0;
function ok(name, cond, detail) {
  if (cond) { passed++; console.log("  PASS  " + name); }
  else { failed++; console.log("  FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}
const ADDR = "0x1111111111111111111111111111111111111111";
const UA = "Mozilla/5.0 (FixtureOS) FixtureBrowser/1.0";

// Unit.
ok("path: query and fragment dropped", reportPagePath("https://defiscoring.com/dashboard/?address=" + ADDR + "#x") === "/dashboard/");
ok("path: a bare path is kept", reportPagePath("/research/asset/") === "/research/asset/");
ok("path: backticks and spaces cannot break the code span", !/[`\s]/.test(reportPagePath("/a`b c/")));
ok("path: missing or unusable page gives empty", reportPagePath("") === "" && reportPagePath(null) === "");
const tr = reportTrailer({ page: "/dashboard/?address=" + ADDR, wallet: ADDR, userAgent: UA }, new Date("2026-12-17T00:00:00Z"));
ok("trailer: page path and time only", tr.includes("Page: `/dashboard/`") && tr.includes("Submitted: 2026-12-17T00:00:00.000Z"), tr);
ok("trailer: no wallet, User-Agent or address", !/Wallet|User-Agent/.test(tr) && !tr.includes(ADDR) && !tr.includes(UA), tr);

// Route: POST /api/report-issue with an older client's full payload.
const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.github.com/")) {
    sent.push({ url: String(url), init });
    return new Response(JSON.stringify({ number: 7, html_url: "https://github.invalid/o/r/issues/7" }), { status: 201 });
  }
  throw new Error("network disabled in test: " + url);
};
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), GITHUB_TOKEN: "fixture-token", GITHUB_REPO_OWNER: "o", GITHUB_REPO_NAME: "r" };
const req = new Request("https://defiscoring.com/api/report-issue", {
  method: "POST",
  headers: { "content-type": "application/json", "user-agent": UA, origin: "https://defiscoring.com" },
  body: JSON.stringify({ title: "Score not updating", body: "Steps to reproduce.", page: "https://defiscoring.com/dashboard/?address=" + ADDR + "#top", wallet: ADDR, userAgent: UA }),
});
const res = await worker.fetch(req, env, { waitUntil() {} });
const j = await res.json().catch(() => null);
ok("route: issue created", res.status === 200 && j && j.success === true && j.issueNumber === 7, { status: res.status, j });
const gh = sent.length === 1 ? JSON.parse(sent[0].init.body) : null;
ok("route: exactly one GitHub call, to the configured repository", sent.length === 1 && sent[0].url === "https://api.github.com/repos/o/r/issues", sent.map((s) => s.url));
ok("route: issue body keeps the report text and the page path", gh && gh.body.startsWith("Steps to reproduce.") && gh.body.includes("Page: `/dashboard/`"), gh && gh.body);
ok("route: issue has no wallet address, User-Agent or query string", gh && !gh.body.includes(ADDR) && !gh.body.includes(UA) && !/Wallet|User-Agent|address=/.test(gh.body + gh.title), gh && gh.body);

// Client and page copy.
const client = readFileSync(new URL("../assets/js/report-issue.js", import.meta.url), "utf8");
ok("client: sends no wallet or User-Agent, page as path only",
  !/wallet\s*:/.test(client) && !/userAgent/.test(client) && /page:\s*window\.location\.pathname/.test(client));
const page = readFileSync(new URL("../dashboard/report.html", import.meta.url), "utf8");
ok("page: says only the path is added and the wallet and browser details are not sent",
  /Only the path of the page/.test(page) && /not\s+sent/.test(page) && !/User-Agent string are appended/.test(page));

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exit(1);
