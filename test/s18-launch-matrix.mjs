// S18-F15 re-verification (#873): the launch matrix against the issue text and
// against the routes the code actually has. Session DFS-20261218-S18.
//
// Written from #873's implementation scope, not from test/launch-matrix.mjs:
//   "a separate row for core portfolio, Pro report, each news permission, model
//    and billing route, scheduled review, ChatGPT, Claude, local MCP and offline
//    file. Record approved purpose, test evidence, accountable role, remaining
//    blocker, review date, feature flag and rollback."
//
// Part C reconciles the matrix with the code: every Workers AI model the worker
// calls and every billing route it serves needs a row. Part D asks whether the
// cited test evidence runs anywhere. A gap in KNOWN is a recorded finding: the
// suite asserts it is still present, so resolving it fails this suite until
// KNOWN and the S18 report are updated (same convention as the other S18 suites).
//
// This suite approves nothing. Every decision stays with the owner.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { USES } from "../assets/js/pro/news-sources.js";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");
const mx = JSON.parse(read("docs/decisions/launch-matrix.json"));
const manifest = read("test/manifest.json");

// Gaps found 2026-12-22. Each is a scope question for the owner, not a release. A cited suite
// that stops running fails part D again.
const KNOWN = new Set([
  "model:@cf/meta/llama-3.1-8b-instruct-fast",
  "billing:/api/billing/config",
  "billing:/api/billing/checkout",
  "billing:/api/billing/portal",
  "billing:/api/webhooks/stripe",
]);
// Cited suites that fail on main and so cannot be registered yet (#868, claimed by session S15 on #200). They may
// close in either merge order, so a closed one is reported, not failed. No other suite may join this list silently.
const CLOSING = new Set([
  "evidence-not-run:test/mcp-hosts.mjs",
  "evidence-not-run:test/mcp-portfolio.mjs",
]);

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS " : "FAIL "} ${name}${ok ? "" : "  →  " + JSON.stringify(detail ?? null).slice(0, 400)}`);
};
const rowText = (r) => JSON.stringify(r).toLowerCase();
const rows = mx.rows;

// A. One row per product or channel named in #873.
const named = {
  "core portfolio": (r) => /core.?portfolio/.test(r.id),
  "Pro report": (r) => /pro.?report/.test(r.id),
  "scheduled review": (r) => /scheduled.?review/.test(r.id),
  "ChatGPT": (r) => /chatgpt/.test(r.id),
  "Claude": (r) => /^claude$|connector.?claude|mcp.?claude/.test(r.id),
  "local MCP": (r) => /local.?mcp/.test(r.id),
  "offline file": (r) => /offline/.test(r.id),
  "billing route": (r) => /billing|settle/.test(r.id),
  "model route": (r) => /model/.test(r.id),
};
for (const [label, match] of Object.entries(named)) {
  const hits = rows.filter(match);
  check(`A: #873 names "${label}" and the matrix has its own row`, hits.length >= 1, rows.map((r) => r.id));
}
for (const use of USES) {
  const hits = rows.filter((r) => r.news_permission === use);
  check(`A: news permission "${use}" has exactly one row of its own`, hits.length === 1, hits.map((r) => r.id));
}
check("A: row ids are unique", new Set(rows.map((r) => r.id)).size === rows.length, rows.map((r) => r.id));

// B. The seven fields #873 asks every row to record, and no self-authorization.
const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const nonblank = (s) => typeof s === "string" && s.trim().length > 0;
const fields = {
  "approved purpose (recorded, null until the owner approves)": (r) => "approved_purpose" in r && (r.approved_purpose === null || nonblank(r.approved_purpose)),
  "test evidence": (r) => Array.isArray(r.evidence) && r.evidence.length > 0 && r.evidence.every(nonblank),
  "accountable role": (r) => nonblank(r.accountable_role),
  "remaining blocker": (r) => Array.isArray(r.blockers) && r.blockers.length > 0 && r.blockers.every(nonblank),
  "review date (a real calendar day, not before the matrix was prepared)": (r) => isDay(r.review_by) && r.review_by >= mx.prepared,
  "feature flag": (r) => nonblank(r.flag),
  "rollback": (r) => nonblank(r.rollback),
};
for (const [label, ok] of Object.entries(fields)) {
  const bad = rows.filter((r) => !ok(r)).map((r) => r.id);
  check(`B: every row records ${label}`, bad.length === 0, bad);
}
const selfApproved = rows.filter((r) => r.decision !== "pending_owner" || r.released !== false || r.approved_purpose !== null).map((r) => r.id);
check("B: no row is approved, released or given an approved purpose without the owner", selfApproved.length === 0, selfApproved);

// C. Reconcile with the code: every model the worker calls and every billing route it serves.
function walk(dir, out = []) {
  for (const name of readdirSync(join(root, dir))) {
    const p = join(dir, name);
    if (statSync(join(root, p)).isDirectory()) walk(p, out);
    else if (/\.(m?js)$/.test(name)) out.push(p);
  }
  return out;
}
const workerSrc = walk("worker").map((p) => [p, read(p)]);
const models = new Set();
for (const [, src] of workerSrc) for (const m of src.matchAll(/["'`](@cf\/[a-z0-9_-]+\/[a-z0-9_.-]+)["'`]/g)) models.add(m[1]);
const index = read("worker/index.js");
const billing = new Set([...index.matchAll(/url\.pathname === "(\/api\/(?:billing\/[a-z0-9_-]+|webhooks\/stripe))"/g)].map((m) => m[1]));
check("C: the scan finds model ids and billing routes (the scan itself works)", models.size >= 2 && billing.size >= 1, { models: [...models], billing: [...billing] });

const slug = (m) => m.split("/").pop().toLowerCase();
const gaps = [];
for (const m of [...models].sort()) {
  const s = slug(m), s2 = s.replace(/[-.]/g, "_");
  if (!rows.some((r) => rowText(r).includes(s) || r.id.includes(s2))) gaps.push(`model:${m}`);
}
for (const route of [...billing].sort()) {
  if (!rows.some((r) => rowText(r).includes(route))) gaps.push(`billing:${route}`);
}

// D. Cited test evidence that no runner or workflow executes.
const laneOf = (file) => (manifest.split("\n").find((l) => l.includes(`"file": "${file}"`)) ?? "").match(/"lane": "([^"]+)"/)?.[1] ?? "unlisted";
const cited = [...new Set(["test/launch-matrix.mjs", ...rows.flatMap((r) => r.evidence).map((e) => e.split(" ")[0]).filter((f) => f.startsWith("test/"))])].sort();
for (const f of cited) {
  const lane = laneOf(f);
  if (lane !== "runner" && lane !== "workflow-step") gaps.push(`evidence-not-run:${f}`);
}

for (const g of gaps) {
  if (KNOWN.has(g)) check(`known gap still present (owner decision): ${g}`, true);
  else if (CLOSING.has(g)) console.log(`OPEN   cited evidence that nothing runs yet: ${g}`);
  else check(`new gap: ${g}`, false, g);
}
for (const k of KNOWN) {
  if (!gaps.includes(k)) check(`known gap resolved: ${k} (remove it from KNOWN and update the S18 report)`, false, k);
}

for (const k of CLOSING) if (!gaps.includes(k)) console.log(`CLOSED ${k} (remove it from CLOSING)`);

console.log("\nNOT RUN here: phone and browser compatibility, the four studies, #833 frames. No row is approved by this suite.");
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
