// Security and quality workflow (#469): static contract plus a scenario
// matrix that runs the workflow's own step scripts against throwaway git
// repositories. Standalone, no network: node test/security-quality.mjs
// Set ACTIONLINT=/path/to/actionlint to also lint the scenario workflows.
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WF = readFileSync(join(ROOT, ".github/workflows/security-quality.yml"), "utf8");
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail))); }
}

// ── Static contract ─────────────────────────────────────────────────────────
const jobNames = [...WF.matchAll(/^ {4}name: (.+)$/gm)].map((m) => m[1]);
check("one job, with the name CI verdict looks for on each pull request of a queue group (#1729)", JSON.stringify(jobNames) === JSON.stringify(["Dependency review and source quality"]) &&
  JSON.parse(readFileSync(join(ROOT, ".github/ci-verdict.json"), "utf8")).constituent_evidence.check_name === jobNames[0], jobNames);
// Since #572 the workflow is reached through ci.yml, which runs on every
// pull_request and on merge_group and passes no secrets; its own only trigger
// is workflow_call, so it never runs twice for one change.
check("triggers: workflow_call only (pull requests and merge_group come through ci.yml)", /^on:\n(?:  #[^\n]*\n)*  workflow_call:\n\n/m.test(WF) &&
  !/^  (push|pull_request|pull_request_target|merge_group|workflow_run|schedule|workflow_dispatch):/m.test(WF), null);
{
  const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  check("ci.yml runs on every pull_request and on merge_group (checks_requested), unfiltered",
    /^on:\n  pull_request:\n  merge_group:\n    types: \[checks_requested\]\n/m.test(CI) && !/^\s+(branches|branches-ignore|paths|paths-ignore):/m.test(CI.split(/^permissions:/m)[0]), null);
  check("ci.yml calls this workflow and passes it no secrets", /^  security:\n    name: Security and quality\n    uses: \.\/\.github\/workflows\/security-quality\.yml\n/m.test(CI) && !/secrets/.test(CI.replace(/^\s*#.*$/gm, "")), null);
}
check("token is read-only: one permissions block, contents: read", (WF.match(/permissions:/g) || []).length === 1 && /^permissions:\n  contents: read\n\n/m.test(WF) && !/: write\b/.test(WF), null);
check("checkout does not persist credentials", /actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+if: [^\n]*\n\s+with:\n\s+fetch-depth: 2\n\s+persist-credentials: false/.test(WF), null);
const uses = [...WF.matchAll(/^\s+(?:- )?uses: (\S+)(.*)$/gm)].map((m) => [m[1], m[2].trim()]);
check("every action in this workflow is pinned to a SHA with an exact version comment", uses.length === 3 && uses.every(([u, c]) => /@[0-9a-f]{40}$/.test(u) && /^# v\d+\.\d+\.\d+$/.test(c)), uses);
check("no CodeQL action here (managed default setup owns CodeQL)", !/codeql/i.test(WF.replace(/^#.*$/gm, "")), null);
check("no secrets referenced", !/secrets\./.test(WF), null);
{
  // One failed step fails the job, so a step may not be made optional, and no
  // step may be skipped because an earlier one failed.
  const blocks = WF.split("\n    steps:\n")[1].split(/^      (?=- )/m).slice(1);
  const at = (b) => /^ {8}if: (.+)$/m.exec(b)?.[1], isReview = (b) => /uses: actions\/dependency-review-action@/.test(b);
  const ok = (bs) => bs.filter(isReview).length === 1 && bs.every((b) => at(b) === (isReview(b) ? "github.event_name == 'pull_request'" : "${{ !cancelled() }}") && !/continue-on-error/.test(b)) && bs.length >= 10;
  check("dependency review runs on pull_request only; every other step always runs, also after a failed one, and none may fail quietly", ok(blocks), blocks.map((b) => [b.split("\n")[0], at(b)]));
  check("the same, checked on changed copies: a quiet step, a conditional step or a review on no pull request is noticed",
    [(b) => [b[0] + "        continue-on-error: true\n", ...b.slice(1)], (b) => [...b.slice(0, -1), b.at(-1).replace("!cancelled()", "success()")], (b) => [b[0].replace("== 'pull_request'", "== 'push'"), ...b.slice(1)], (b) => b.slice(1)].every((f) => !ok(f(blocks))));
}
check("actionlint is version-pinned and sha256-verified", /ACTIONLINT_VERSION: 1\.7\.12\n/.test(WF) && /ACTIONLINT_SHA256: [0-9a-f]{64}\n/.test(WF) && /sha256sum -c -/.test(WF), null);

// Pull each step's run: script out of the workflow, by step name.
function stepScript(name) {
  const lines = WF.split("\n");
  const i = lines.findIndex((l) => l.trim() === "- name: " + name);
  if (i < 0) throw new Error("no step " + name);
  let j = i + 1;
  while (!/^\s+run: \|/.test(lines[j]) && !/^\s+run: /.test(lines[j])) j++;
  if (!/\|$/.test(lines[j])) return lines[j].replace(/^\s+run: /, "");
  const ind = lines[j + 1].match(/^\s*/)[0].length, out = [];
  for (let k = j + 1; k < lines.length && (lines[k].trim() === "" || lines[k].match(/^\s*/)[0].length >= ind); k++) out.push(lines[k].slice(ind));
  return out.join("\n").trim();
}
const S = {
  ws: stepScript("Check whitespace in the PR diff"),
  syntax: stepScript("Check first-party JavaScript syntax"),
  pins: stepScript("Check new action references are pinned"),
};
check("step scripts extracted", Object.values(S).every((s) => s.length > 10), S);

// ── Scenario matrix ─────────────────────────────────────────────────────────
// Each scenario: a base commit like main, then one "PR" commit on top, as
// actions/checkout with fetch-depth: 2 leaves it (HEAD^1 = base).
const SHA = "11bd71901bbe5b1630ceea73d27597364c9af683";
const BASE = {
  "package.json": '{ "name": "x", "type": "module", "dependencies": { "a": "1.0.0" } }\n',
  "assets/js/app.js": "window.x = 1;\n",
  "test/unit.mjs": "export const a = 1;\n",
  "test/browser-a11y.cjs": "const x = require('node:path');\n",
  "validation/lib/canonical.js": "export function f() { return 1; }\n",
  "assets/revolution/js/source/vendor.js": "window.ok = true;\n",
  ".github/workflows/tests.yml": "name: Tests\non: pull_request\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: echo hi\n",
};
const sh = (cwd, cmd) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", cmd], { cwd, encoding: "utf8" });
function repo(change) {
  const d = mkdtempSync(join(tmpdir(), "sq-"));
  const write = (files) => { for (const [p, c] of Object.entries(files)) { if (c === null) { rmSync(join(d, p)); continue; } mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), c); } };
  const git = (...a) => execFileSync("git", a, { cwd: d, encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t");
  write(BASE); git("add", "-A"); git("commit", "-qm", "base");
  write(change); git("add", "-A"); git("commit", "-qm", "pr");
  return d;
}
function run(change) {
  const d = repo(change), r = {};
  for (const [k, s] of Object.entries(S)) { const o = sh(d, s); r[k] = o.status === 0 ? "pass" : "fail"; r[k + "Out"] = (o.stdout + o.stderr).trim(); }
  if (process.env.ACTIONLINT) { const o = sh(d, `"${process.env.ACTIONLINT}" -no-color -oneline`); r.lint = o.status === 0 ? "pass" : "fail"; r.lintOut = (o.stdout + o.stderr).trim(); }
  rmSync(d, { recursive: true, force: true });
  return r;
}
const wf = (u) => `name: X\non: pull_request\npermissions:\n  contents: read\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${u}\n`;
const M = [
  // [scenario, change, expected {ws, syntax, pins}]
  ["normal PR: source and test edits", { "assets/js/app.js": "window.x = 2;\n", "test/unit.mjs": "export const a = 2;\n" }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["dependency-only PR: package.json bump", { "package.json": '{ "name": "x", "type": "module", "dependencies": { "a": "1.0.1" } }\n' }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["workflow-only PR: new action pinned to a SHA", { ".github/workflows/x.yml": wf(`actions/checkout@${SHA} # v4.2.2`) }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["workflow-only PR: new action on a floating tag", { ".github/workflows/x.yml": wf("actions/checkout@v4") }, { ws: "pass", syntax: "pass", pins: "fail" }],
  ["workflow-only PR: quoted floating tag", { ".github/workflows/x.yml": wf('"actions/checkout@v4"') }, { ws: "pass", syntax: "pass", pins: "fail" }],
  ["workflow-only PR: short SHA is not a pin", { ".github/workflows/x.yml": wf("actions/checkout@11bd719") }, { ws: "pass", syntax: "pass", pins: "fail" }],
  ["workflow-only PR: local action and docker digest", { ".github/workflows/x.yml": wf("./.github/actions/local") + "      - uses: docker://alpine@sha256:" + "a".repeat(64) + "\n" }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["Dependabot-style PR: SHA bump with version comment", { ".github/workflows/x.yml": wf(`actions/checkout@${"b".repeat(40)} # v4.3.0`) }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["edit near an existing floating tag (owner's line untouched)", { ".github/workflows/tests.yml": BASE[".github/workflows/tests.yml"].replace("echo hi", "echo hello") }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["syntax error in a CommonJS browser test", { "test/browser-a11y.cjs": "const x = require('node:path'\n" }, { ws: "pass", syntax: "fail", pins: "pass" }],
  ["syntax error under validation/", { "validation/lib/canonical.js": "export function f( { return 1; }\n" }, { ws: "pass", syntax: "fail", pins: "pass" }],
  ["vendored slider stays out of scope", { "assets/revolution/js/source/vendor.js": "window.ok = (;\n" }, { ws: "pass", syntax: "pass", pins: "pass" }],
  ["trailing whitespace in a doc", { "docs/a.md": "line with space \n" }, { ws: "fail", syntax: "pass", pins: "pass" }],
  ["new blank line at end of file", { "test/unit.mjs": "export const a = 1;\n\n" }, { ws: "fail", syntax: "pass", pins: "pass" }],
];
for (const [name, change, want] of M) {
  const got = run(change);
  const keys = Object.keys(want);
  check(`matrix: ${name} → ${keys.map((k) => k + " " + want[k]).join(", ")}`, keys.every((k) => got[k] === want[k]),
    Object.fromEntries(keys.filter((k) => got[k] !== want[k]).map((k) => [k, got[k] + ": " + got[k + "Out"].slice(0, 300)])));
}
const pinFail = run({ ".github/workflows/x.yml": wf("actions/checkout@v4") });
check("pin failure names the line and the fix", /\+\s+- uses: actions\/checkout@v4/.test(pinFail.pinsOut) && /::error::Pin each added action to a full commit SHA/.test(pinFail.pinsOut), pinFail.pinsOut);
const synFail = run({ "test/browser-a11y.cjs": "const x = require('node:path'\n" });
check("syntax failure names the file", /test\/browser-a11y\.cjs/.test(synFail.syntaxOut), synFail.syntaxOut);

// Whole-tree checks that need no install: they run on every PR and in a
// merge queue, whatever the diff touches (#574, #578).
const TREE = {
  "Check every action reference is pinned": "node scripts/action-pins.mjs",
  "Check action releases and major updates": "node scripts/action-compat.mjs --base HEAD^1",
  "Check the Dependabot config against the repository": "node test/dependabot-config.mjs",
};
for (const [name, cmd] of Object.entries(TREE)) {
  let script = null;
  try { script = stepScript(name); } catch { /* reported below */ }
  check(`step "${name}" runs \`${cmd}\``, script === cmd, script);
  if (script !== cmd) continue;
  // The npm test checkout may hold one commit: compare with HEAD there.
  const o = sh(ROOT, script.replace("HEAD^1", "HEAD"));
  check(`this tree: "${name}" passes`, o.status === 0, (o.stdout + o.stderr).slice(-600));
}
const order = ["Check new action references are pinned", ...Object.keys(TREE), "Lint workflow files"].map((n) => WF.indexOf("- name: " + n));
check("whole-tree steps run after the added-lines pin message and before workflow lint", order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), order);
for (const f of ["scripts/action-pins.mjs", "scripts/action-compat.mjs", "test/dependabot-config.mjs"]) {
  const imports = [...readFileSync(join(ROOT, f), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  check(`${f} imports only node: built-ins and local files (Source quality runs no npm ci)`, imports.every((i) => i.startsWith("node:") || i.startsWith("./") || i.startsWith("../")), imports);
}

// ── Repository: the real tree passes its own checks ────────────────────────
const real = sh(ROOT, S.syntax);
check("this tree: every tracked first-party script parses", real.status === 0, (real.stdout + real.stderr).slice(0, 400));
const listed = sh(ROOT, "git ls-files -- '*.js' '*.mjs' '*.cjs' ':(exclude)assets/revolution/**'").stdout.split("\n").filter(Boolean);
check("this tree: CommonJS tests and validation/ are in scope, vendored slider is not",
  listed.some((f) => /^test\/.*\.cjs$/.test(f)) && listed.some((f) => f.startsWith("validation/")) && !listed.some((f) => f.startsWith("assets/revolution/")), listed.length);
if (process.env.ACTIONLINT) {
  const l = sh(ROOT, `"${process.env.ACTIONLINT}" -no-color -oneline`);
  check("this tree: actionlint is clean", l.status === 0, l.stdout.slice(0, 600));
}
check("actionlint config declares only verified hosted labels", existsSync(join(ROOT, ".github/actionlint.yaml")) &&
  /labels:\n    - ubuntu-26\.04\n?$/.test(readFileSync(join(ROOT, ".github/actionlint.yaml"), "utf8")), null);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
