// One label per open issue that says who must act (#1728).
// node test/label-audit.mjs   (offline; made-up issues)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { audit, readAll, render, main, LABELS, REPO } from "../scripts/label-audit.mjs";

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); } else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail).slice(0, 500))); }
}
const issue = (number, labels, more = {}) => ({ number, title: `Issue ${number}`, state: "open", labels: labels.map((name) => ({ name })), ...more });

{
  const r = audit([issue(1, ["ready", "P1"]), issue(2, ["P1"]), issue(3, ["ready", "blocked: pr"]), issue(4, [], { pull_request: {} }), issue(5, ["blocked: licence"]), issue(5, ["blocked: licence"])]);
  check("one label is right, whatever other labels there are", !r.violations.some((v) => v.number === 1 || v.number === 5), r);
  check("no label is reported", r.violations.some((v) => v.number === 2 && v.labels.length === 0), r);
  check("two labels are reported, by name", r.violations.some((v) => v.number === 3 && v.labels.join() === "ready,blocked: pr"), r);
  check("a pull request is left out", r.pulls === 1 && !r.violations.some((v) => v.number === 4), r);
  check("an issue listed on two pages counts once", r.issues === 4 && r.counts["blocked: licence"] === 1, r);
  check("the report names each violation", /#2 {2}none of the six labels/.test(render(r)) && /#3 {2}ready \+ blocked: pr/.test(render(r)) && /^2 violation\(s\)$/m.test(render(r)), render(r));
}
check("a label that only looks like one of the six does not count", audit([issue(1, ["Ready", "blocked:owner", "blocked"])]).violations.length === 1);
{
  const refuses = [null, {}, [{ number: 1 }], [{ labels: [] }], [issue(1, ["ready"], { state: "closed" })]].map((x) => { try { audit(x); return false; } catch { return true; } });
  check("something that is not a list of open issues is refused", refuses.every(Boolean), refuses);
}

// ── Reading ──────────────────────────────────────────────────────────────────
const many = (n, labels = ["ready"]) => Array.from({ length: n }, (_, i) => issue(i + 1, labels));
const api = (list, { count = list.length, breakPage = 0 } = {}) => (p) => {
  if (p === `repos/${REPO}`) return { open_issues_count: count };
  const page = Number(/[?&]page=(\d+)/.exec(p)[1]);
  if (page === breakPage) throw new Error("HTTP 502");
  return list.slice((page - 1) * 100, page * 100);
};
const run = (argv, get) => { const out = []; const code = main(argv, { get, log: (x) => out.push(x), err: (x) => out.push(x) }); return { code, text: out.join("\n") }; };
check("all pages are read: 250 issues", readAll(api(many(250))).length === 250 && run([], api(many(250))).code === 0);
check("a list that ends exactly at a page is read to the end", readAll(api(many(200))).length === 200);
check("violations → exit 1", run([], api(many(3, []))).code === 1);
{
  const broken = run([], api(many(250), { breakPage: 2 })), short = run([], api(many(100), { count: 350 })), none = run([], api([], { count: 0 })), noCount = run([], (p) => (p === `repos/${REPO}` ? {} : [])), odd = run([], (p) => (p === `repos/${REPO}` ? { open_issues_count: 1 } : { message: "Not Found" }));
  check("a page that fails, a list that is too short, an empty list or no count → exit 2, and no result is printed",
    [broken, short, none, noCount, odd].every((r) => r.code === 2 && /not complete/.test(r.text) && !/violation/.test(r.text)), [broken, short, none, noCount, odd]);
}
{
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "label-audit-")), "issues.json");
  fs.writeFileSync(f, JSON.stringify([many(2), [issue(9, [])]]));
  const r = run(["--from", f]), j = run(["--from", f, "--json"]), bad = run(["--from", f + ".missing"]), usage = run(["--fix"]);
  check("--from reads saved pages, --json prints the same result", r.code === 1 && /#9/.test(r.text) && JSON.parse(j.text).violations[0].number === 9);
  check("a missing file or an unknown option → exit 2", bad.code === 2 && usage.code === 2);
  fs.rmSync(path.dirname(f), { recursive: true });
}
{
  const src = fs.readFileSync(new URL("../scripts/label-audit.mjs", import.meta.url), "utf8");
  check("the script only reads: every gh call is an explicit GET", (src.match(/execFileSync\("gh"/g) || []).length === 1 && src.includes('["api", "--method", "GET", p]') && !/["'](POST|PATCH|PUT|DELETE)["']/.test(src));
  const doc = fs.readFileSync(new URL("../docs/process/issue-labels.md", import.meta.url), "utf8");
  check("the document explains each of the six labels", LABELS.length === 6 && LABELS.every((l) => doc.includes(`| \`${l}\` |`)));
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
