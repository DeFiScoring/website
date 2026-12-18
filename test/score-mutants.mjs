/* The mutation runner for the boundary suite keeps its three answers apart (#592).
 *
 * scripts/score-mutants.mjs is run by hand when a threshold changes, so
 * nothing else would notice it going wrong. This suite runs it on a few
 * changes chosen for their outcome: a real one that test/score-boundaries.mjs
 * detects, ones it must not count as detected, and ones that are setup
 * errors. It runs the command line for each of its three exit codes, and
 * checks that the checkout is left byte-identical. The full list is not run
 * here.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COPIED, MUTANTS, runMutants, exitCodeFor } from "../scripts/score-mutants.mjs";
import { BOUNDARY_TABLE_SHA256, boundaryTableHash } from "../worker/lib/model-registry.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const SCORE = "worker/lib/score.js";
const SUITE = "test/score-boundaries.mjs";
const FIXTURE = "test/fixtures/score-boundaries.json";
const RUNNER = "scripts/score-mutants.mjs";
const sha = () => createHash("sha256").update(fs.readFileSync(path.join(root, SCORE))).digest("hex");
const real = MUTANTS.find((m) => m.id === "M01");

// A root of its own: the files the runner copies, and the runner, so that a
// wrong table, a wrong suite or a missing file can be put in front of it
// without touching the checkout. The runner works on the root it is in.
const roots = [];
function makeRoot(edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "score-mutants-root-"));
  roots.push(dir);
  for (const f of [...COPIED, RUNNER]) fs.cpSync(path.join(root, f), path.join(dir, f), { recursive: true });
  // Installed packages, as in a checkout (the suite imports the registry, #592).
  fs.symlinkSync(fs.realpathSync(path.join(root, "node_modules")), path.join(dir, "node_modules"), "dir");
  edit(dir);
  return dir;
}
const editTable = (fn) => (dir) => {
  const tables = JSON.parse(fs.readFileSync(path.join(dir, FIXTURE), "utf8"));
  fn(Object.values(tables.score_model)[0]);
  fs.writeFileSync(path.join(dir, FIXTURE), JSON.stringify(tables));
};
const suiteIs = (source) => (dir) => fs.writeFileSync(path.join(dir, SUITE), source);
function cli(dir, args, env = {}) {
  const r = spawnSync(process.execPath, [path.join(dir, RUNNER), ...args],
    { encoding: "utf8", timeout: 120000, env: { ...process.env, ...env } });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

try {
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
      "ph.topPositionShare > 0.80,", "Math.max(300, Math.min(850, baseScore))", "(0.35 * Lr.value)"]
      .every((before) => MUTANTS.some((m) => m.area === "Composite" && m.before === before)));
  check("the changes found in review are in the list: age rounding, the above direction, the score-change delta, the pinned budgets",
    [["Age days", /^Math\.ceil\(/], ["Age days", /^Math\.round\(/], ["Alarm above", /v >= cfg\.trigger/], ["Clear above", /v < cfg\.clear/],
      ["Score change", /<= cfg\.delta/], ["Score change", /delta: 49/], ["Quote age", /stale_after_ms: 16 \* MIN/],
      ["Score age", /stale_after_ms: 3 \* DAY$/], ["Score age", /withhold_after_ms: 15 \* DAY/],
      ["Vote age", /stale_after_ms: 4 \* DAY$/], ["Vote age", /withhold_after_ms: 15 \* DAY/]]
      .every(([area, after]) => MUTANTS.some((m) => m.id.startsWith("R") && m.area === area && after.test(m.after))),
    MUTANTS.filter((m) => m.id.startsWith("R")).map((m) => [m.area, m.after]));

  /* ---------- outcomes ---------- */
  // Every change here is built from M01's own text, so only a change to that
  // threshold line can move these checks: no other wording in the scoring
  // code is relied on.
  const before = sha();
  const report = runMutants({
    root,
    mutants: [
      real,
      { ...real, id: "T-area", area: "Votes" },
      { ...real, id: "T-unseen", after: real.before + " " },
      { ...real, id: "T-absent", before: real.before + " /* not in the code */" },
      { ...real, id: "T-nofile", file: "worker/lib/no-such-file.js" },
      { ...real, id: "T-crash", after: real.before + " ) ] }" },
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
  check("a missing file is a setup error", by["T-nofile"]?.outcome === "setup-error" && by["T-nofile"].reason === "file not found", by["T-nofile"]);
  check("a change that stops the suite before any FAIL line is a setup error, not a detection",
    by["T-crash"]?.outcome === "setup-error" && /without a FAIL line/.test(by["T-crash"].reason), by["T-crash"]);

  const twice = runMutants({ root: makeRoot((dir) => fs.appendFileSync(path.join(dir, SCORE), `\n// ${real.before}\n`)), mutants: [real] });
  check("text that occurs twice is a setup error",
    twice.setup_error === null && twice.results[0]?.outcome === "setup-error" && /occurs 2 times/.test(twice.results[0].reason), twice);

  /* ---------- exit codes ---------- */
  // Only with the outcomes above in hand: a run that produced none ends in
  // FAIL lines and the total, not in a TypeError.
  const have = (...list) => list.every((id) => by[id]);
  const only = (...list) => ({ setup_error: null, results: list.map((id) => by[id]) });
  check("exit 0 only when every change is detected", have("M01") && exitCodeFor(only("M01")) === 0);
  check("exit 1 when a change survives",
    have("M01", "T-unseen", "T-area") && exitCodeFor(only("M01", "T-unseen")) === 1 && exitCodeFor(only("T-area")) === 1);
  check("exit 2 for a setup error, also beside a survivor",
    have("M01", "T-absent", "T-unseen", "T-crash") && exitCodeFor(only("M01", "T-absent")) === 2 &&
      exitCodeFor(only("T-unseen", "T-crash")) === 2 && exitCodeFor({ setup_error: "x", results: [] }) === 2);

  /* ---------- the checkout ---------- */
  check("the checkout is byte-identical after the run", sha() === before);
  check("the temporary copy is outside the checkout and removed",
    path.relative(root, report.tmp).startsWith("..") && !fs.existsSync(report.tmp), report.tmp);

  /* ---------- the unchanged copy must pass ---------- */
  // Otherwise a failure that was there before the change would be counted as
  // the change being detected.
  const wrongRow = makeRoot(editTable((t) => { t.loan_health_factor.find(([hf]) => hf === 1)[1] = 0; }));
  const red = runMutants({ root: wrongRow, mutants: [real] });
  check("a table with a wrong row is a setup error and no change is tried",
    /does not pass on the unchanged copy/.test(red.setup_error || "") && /Loan HF: 1 → 0/.test(red.setup_error) && red.results.length === 0, red);

  const failsButExitsZero = runMutants({ root: makeRoot(suiteIs('console.log("FAIL  made up");\n')), mutants: [real] });
  check("a FAIL line on the unchanged copy is a setup error whatever the exit code",
    /does not pass on the unchanged copy/.test(failsButExitsZero.setup_error || "") && failsButExitsZero.results.length === 0, failsButExitsZero);

  const killed = runMutants({ root: makeRoot(suiteIs('process.kill(process.pid, "SIGKILL");\n')), mutants: [real] });
  check("a suite that is killed has not passed",
    /does not pass on the unchanged copy/.test(killed.setup_error || "") && killed.results.length === 0, killed);

  /* ---------- the command line ---------- */
  const detected = cli(root, ["--only", "M01"]);
  check("command line: a detected change exits 0 and is counted",
    detected.code === 0 && /^detected\s+M01\s/m.test(detected.out) && /\n1 of 1 changes detected, 0 survived, 0 setup error\(s\)\n$/.test(detected.out), detected);

  const unknown = cli(root, ["--only", "M01,M99"]);
  check("command line: an id that is not in the list exits 2 and runs nothing",
    unknown.code === 2 && /^setup error: no such change: M99$/m.test(unknown.out) && !/changes detected/.test(unknown.out), unknown);

  // The rows around a health factor of 1 are gone, so nothing in Loan HF sees M01.
  const noRows = makeRoot(editTable((t) => {
    t.loan_health_factor = t.loan_health_factor.filter(([hf]) => Math.abs(hf - 1) > 0.001);
    t.row_counts.loan_health_factor = t.loan_health_factor.length;
  }));
  // The weakened table stands in for a reviewed one: its hash is recorded in
  // this root's registry, or the frozen-table check (#592) would stop the run.
  {
    const reg = path.join(noRows, "worker/lib/model-registry.js");
    const table = JSON.parse(fs.readFileSync(path.join(noRows, FIXTURE), "utf8")).score_model[SCORE_MODEL_VERSION];
    const src = fs.readFileSync(reg, "utf8");
    const was = BOUNDARY_TABLE_SHA256.score_model[SCORE_MODEL_VERSION];
    fs.writeFileSync(reg, src.replace(was, boundaryTableHash(table)));
  }
  const survived = cli(noRows, ["--only", "M01"]);
  check("command line: a change that survives exits 1",
    survived.code === 1 && /^survived\s+M01\s/m.test(survived.out) && /\n0 of 1 changes detected, 1 survived, 0 setup error\(s\)\n$/.test(survived.out), survived);

  const redCli = cli(wrongRow, ["--only", "M02"]);
  check("command line: a suite that fails before any change exits 2, not 0 or 1",
    redCli.code === 2 && /^setup error: the suite does not pass on the unchanged copy/m.test(redCli.out) &&
      /\n0 of 0 changes detected, 0 survived, 1 setup error\(s\)\n$/.test(redCli.out), redCli);

  const json = cli(wrongRow, ["--only", "M02", "--json"]);
  let parsed = null;
  try { parsed = JSON.parse(json.out); } catch { /* reported by the check */ }
  check("command line: --json carries the setup error and the same exit code",
    json.code === 2 && /unchanged copy/.test(parsed?.setup_error || "") && Array.isArray(parsed?.results) && parsed.results.length === 0, json);

  // Failures of the copy itself throw. They must not leave by the uncaught
  // path, whose exit code is the 1 that means a change survived.
  const noTable = cli(makeRoot((dir) => fs.rmSync(path.join(dir, FIXTURE))), ["--only", "M01"]);
  check("command line: a file the suite needs is missing: exit 2",
    noTable.code === 2 && /^setup error: .*score-boundaries\.json/m.test(noTable.out) && /1 setup error\(s\)/.test(noTable.out), noTable);

  const inside = makeRoot((dir) => fs.mkdirSync(path.join(dir, "tmp")));
  const tmpInside = cli(inside, ["--only", "M01"], { TMPDIR: path.join(inside, "tmp"), TMP: path.join(inside, "tmp"), TEMP: path.join(inside, "tmp") });
  check("command line: a temporary directory inside the checkout is refused: exit 2, nothing left behind",
    tmpInside.code === 2 && /^setup error: temporary directory .* is inside the checkout$/m.test(tmpInside.out) &&
      fs.readdirSync(path.join(inside, "tmp")).length === 0, tmpInside);

  check("the checkout is byte-identical after the command-line runs", sha() === before);
} finally {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} score-mutants checks passed`);
process.exit(failed.length ? 1 : 0);
