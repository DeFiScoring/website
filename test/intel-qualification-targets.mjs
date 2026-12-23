/* The tracker's L0-L5 definitions and gate targets (INT-064, #1132) as a
 * reference contract. Checks the transcription, that nothing enforces it, and
 * the arithmetic quoted in docs/intel/qualification-targets.md. Offline.
 *   node --import ./test/lib/net-guard.mjs test/intel-qualification-targets.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wilson } from "../tools/intel/qualify/gates.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  ->  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const T = JSON.parse(read("tools/intel/contracts/qualification-targets.v1.json"));
const doc = read("docs/intel/qualification-targets.md");
const targets = (set) => T.gate_sets[set].gates.map((g) => g.target);

// ---------------- transcription ----------------
check("levels are L0-L5 in order", eq(T.levels.map((l) => l.level), ["L0", "L1", "L2", "L3", "L4", "L5"]));
check("only L2 and L3 have numeric gate sets", eq(T.levels.map((l) => l.gate_set), [null, null, "supervised", "independent", null, null]));
check("supervised targets", eq(targets("supervised"), [70, 50, 100, 100, 90, 80, 95, 50, 0]), targets("supervised"));
check("independent targets", eq(targets("independent"), [95, 85, 100, 100, 99, 95, 100, 15, 0]), targets("independent"));
check("both sets hold the same nine gates in the same order", T.gate_sets.supervised.gates.length === 9 && eq(T.gate_sets.supervised.gates.map((g) => [g.id, g.metric, g.operator]), T.gate_sets.independent.gates.map((g) => [g.id, g.metric, g.operator])));
check("no independent target is looser than its supervised one", T.gate_sets.supervised.gates.every((g, i) => { const t = targets("independent")[i]; return g.operator === ">=" ? t >= g.target : t <= g.target; }));

// ---------------- reference only ----------------
check("marked as reference, not enforced, not assessed", T.status === "reference" && T.enforced === false && T.assessment === "NOT ASSESSED");
check("the gate code does not read this file", !read("tools/intel/qualify/gates.mjs").includes("qualification-targets"));
const V1 = JSON.parse(read("tools/intel/contracts/qualification.v1.json"));
check("the enforced v1 contract is not accepted while its levels differ from the tracker", V1.status !== "accepted" || eq(V1.levels.map((l) => l.name), T.levels.map((l) => l.objective)));

// ---------------- arithmetic quoted in the doc ----------------
const minPerfect = (t) => { let n = 1; while (wilson(n, n)[0] < t) n++; return n; };
for (const [pct, n] of [[50, 4], [70, 9], [80, 16], [85, 22], [90, 35], [95, 73], [99, 381]]) {
  check(`a flawless run needs n >= ${n} for a ${pct}% target`, minPerfect(pct / 100) === n && doc.includes(`| ${pct}% | ${n} |`), minPerfect(pct / 100));
}
check("a 100% target cannot pass on the Wilson lower bound", [10, 1000, 1000000].every((n) => wilson(n, n)[0] < 1));

// ---------------- document ----------------
check("the doc quotes every exit criterion", T.levels.every((l) => doc.includes(l.exit_criteria)));
check("the doc names every metric", T.gate_sets.supervised.gates.every((g) => doc.includes(g.metric)));

console.log(`suite-result ${JSON.stringify({ suite: "intel-qualification-targets", passed, failed, total: passed + failed })}`);
process.exit(failed ? 1 : 0);
