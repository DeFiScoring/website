/* scripts/integration-evidence.mjs: argument parsing, summary extraction,
 * and one real run against the local HEAD (a temporary worktree, no fetch,
 * no network). Standalone: node test/integration-evidence.mjs
 */
import { parseArgs, summaryLine, run } from "../scripts/integration-evidence.mjs";
import { execFileSync } from "node:child_process";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

check("--base is required", parseArgs(["--suite", "x"]).error === "--base is required");
check("at least one --suite is required", /--suite/.test(parseArgs(["--base", "HEAD"]).error));
check("a suite name cannot be a path", /bad suite name/.test(parseArgs(["--base", "HEAD", "--suite", "../x"]).error || ""));
check("unknown arguments are refused", /unknown/.test(parseArgs(["--base", "HEAD", "--suite", "a", "--push"]).error || ""));
const ok = parseArgs(["--base", "HEAD", "--merge", "a", "--merge", "b", "--suite", "s"]);
check("--union files are collected", JSON.stringify(parseArgs(["--base", "HEAD", "--suite", "s", "--union", "CHANGELOG.md"]).union) === '["CHANGELOG.md"]');
check("merges keep their order", JSON.stringify(ok.merge) === '["a","b"]' && ok.suite[0] === "s");
check("summaryLine finds the last N/M line", summaryLine("PASS x\n12/12 passed\n\n") === "12/12 passed" && summaryLine("noise\n3/4 checks passed\nbye") === "3/4 checks passed");

const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const before = execFileSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8" });
const r = run({ base: "HEAD", merge: ["HEAD"], suite: ["freshness", "no-such-suite"] });
check("run: base resolved to a commit, merge of HEAD is clean", r.base.sha === head && r.merges[0].merged === true, r.merges);
check("run: a present suite passes under the net guard", r.suites[0].present && r.suites[0].ok && r.suites[0].net_guard && /\d+\/\d+/.test(r.suites[0].summary), r.suites[0]);
const dep = run({ base: "HEAD", merge: [], suite: ["admin-session"] });
check("run: a suite that imports packages resolves them (node_modules linked)", dep.node_modules === true && dep.suites[0].ok && !dep.suites[0].crashed, dep.suites[0]);
check("run: an absent suite is reported, and the report is not ok", r.suites[1].present === false && r.ok === false, r.suites[1]);
const after = execFileSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8" });
check("run: the temporary worktree is removed", before === after);

const nfail = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
