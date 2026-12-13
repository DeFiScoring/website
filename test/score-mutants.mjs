/* The mutation runner for the boundary suite keeps its three answers apart (#592).
 *
 * scripts/score-mutants.mjs is run by hand when a threshold changes, so
 * nothing else would notice it going wrong. This suite runs it on a few
 * changes chosen for their outcome: a real one that test/score-boundaries.mjs
 * detects, ones it must not count as detected, and ones that are setup
 * errors. It also checks that the checkout is left byte-identical. The full
 * list is not run here.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MUTANTS, runMutants, exitCodeFor } from "../scripts/score-mutants.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const SCORE = "worker/lib/score.js";
const sha = () => createHash("sha256").update(fs.readFileSync(path.join(root, SCORE))).digest("hex");
const real = MUTANTS.find((m) => m.id === "M01");

/* ---------- the list ---------- */
const ids = MUTANTS.map((m) => m.id);
check("the list holds the 37 one-comparison changes of the study, each with its own id",
  ids.filter((id) => id.startsWith("M")).length === 37 && new Set(ids).size === ids.length, ids);
check("every one-comparison change swaps strict and inclusive and nothing else",
  MUTANTS.filter((m) => m.id.startsWith("M")).every((m) =>
    m.before !== m.after && m.before.replace(/[<>]=?/, "") === m.after.replace(/[<>]=?/, "")),
  MUTANTS.filter((m) => m.id.startsWith("M")).map((m) => [m.before, m.after]));
check("the six composite changes listed in #592 are in the list",
  ["Lr.lowestHealthFactor > 2.0)", "if (Ph.activeChains >= 3) {", "Lr.lowestHealthFactor < 1.0)",
    "Ph.topPositionShare > 0.80)", "Math.max(300, Math.min(850, baseScore))", "(0.35 * Lr.value)"]
    .every((before) => MUTANTS.some((m) => m.area === "Composite" && m.before === before)));

/* ---------- outcomes ---------- */
const before = sha();
const report = runMutants({
  root,
  mutants: [
    real,
    { ...real, id: "T-area", area: "Votes" },
    { id: "T-unseen", area: "Composite", file: SCORE, before: "// Clamp to FICO range.", after: "// Clamp to the FICO range." },
    { id: "T-absent", area: "Loan HF", file: SCORE, before: "lowestHf < 0.5)", after: "lowestHf <= 0.5)" },
    { id: "T-twice", area: "Composite", file: SCORE, before: "Lr.lowestHealthFactor != null", after: "Lr.lowestHealthFactor !== null" },
    { id: "T-nofile", area: "Loan HF", file: "worker/lib/no-such-file.js", before: "a < b", after: "a <= b" },
    { id: "T-crash", area: "Wallet band", file: SCORE, before: "export function bandForScore(score) {", after: "export function bandForScore(score) {{" },
  ],
});
const by = Object.fromEntries(report.results.map((r) => [r.id, r]));

check("the unchanged copy passes, so every result is about the change", report.setup_error === null, report.setup_error);
check("a real change is detected, by a check in its own area that names the boundary",
  by.M01?.outcome === "detected" && by.M01.witnesses.includes("Loan HF: 1 → 20") && by.M01.line > 0, by.M01);
check("the same change filed under another area is not counted as detected",
  by["T-area"]?.outcome === "survived" && /failed only outside Votes/.test(by["T-area"].reason) && by["T-area"].elsewhere.length > 0, by["T-area"]);
check("a change no check sees survives", by["T-unseen"]?.outcome === "survived" && by["T-unseen"].reason === "every check still passed", by["T-unseen"]);
check("text that does not occur is a setup error, not a detection",
  by["T-absent"]?.outcome === "setup-error" && /occurs 0 times/.test(by["T-absent"].reason), by["T-absent"]);
check("text that occurs twice is a setup error",
  by["T-twice"]?.outcome === "setup-error" && /occurs 2 times/.test(by["T-twice"].reason), by["T-twice"]);
check("a missing file is a setup error", by["T-nofile"]?.outcome === "setup-error" && by["T-nofile"].reason === "file not found", by["T-nofile"]);
check("a change that stops the suite before any FAIL line is a setup error, not a detection",
  by["T-crash"]?.outcome === "setup-error" && /without a FAIL line/.test(by["T-crash"].reason), by["T-crash"]);

/* ---------- exit codes ---------- */
const only = (...list) => ({ setup_error: null, results: list.map((id) => by[id]) });
check("exit 0 only when every change is detected", exitCodeFor(only("M01")) === 0, exitCodeFor(only("M01")));
check("exit 1 when a change survives", exitCodeFor(only("M01", "T-unseen")) === 1 && exitCodeFor(only("T-area")) === 1);
check("exit 2 for a setup error, also beside a survivor",
  exitCodeFor(only("M01", "T-absent")) === 2 && exitCodeFor(only("T-unseen", "T-crash")) === 2 &&
    exitCodeFor({ setup_error: "x", results: [] }) === 2);

/* ---------- the checkout ---------- */
check("the checkout is byte-identical after the run", sha() === before);
check("the temporary copy is outside the checkout and removed",
  path.relative(root, report.tmp).startsWith("..") && !fs.existsSync(report.tmp), report.tmp);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} score-mutants checks passed`);
process.exit(failed.length ? 1 : 0);
