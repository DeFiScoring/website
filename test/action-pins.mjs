// Whole-tree action pins (#574): every `uses:` in every workflow is pinned to
// a full SHA with an exact `# vX.Y.Z` comment, consistently. Fixtures for each
// rule, then the real tree. Offline; --verify-remote in the script is the
// networked check of comments against tags, run by hand.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/action-pins.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseUses, checkPins, readUses, remoteMismatches } from "../scripts/action-pins.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 800)));
}
const A = "a".repeat(40), B = "b".repeat(40);
const run = (yaml) => checkPins(parseUses(yaml, "w.yml"));
const codes = (r) => r.problems.map((p) => p.code).join();

check("fixture: a full SHA with an exact version comment passes", codes(run(`      - uses: actions/checkout@${A} # v4.2.2`)) === "");
check("fixture: a quoted ref and a step without `- ` are read", parseUses(`    uses: "actions/x@${A}" # v1.0.0\n`, "w")[0]?.ref === `actions/x@${A}`);
check("fixture: a tag ref is unpinned", codes(run("      - uses: ruby/setup-ruby@v1")) === "unpinned");
check("fixture: a branch ref is unpinned", codes(run("      - uses: owner/act@main # v1.0.0")) === "unpinned");
check("fixture: a short SHA is unpinned", codes(run("      - uses: owner/act@abcdef1 # v1.0.0")) === "unpinned");
check("fixture: a SHA without a version comment fails", codes(run(`      - uses: owner/act@${A}`)) === "no-version");
check("fixture: a major-only comment (# v4) is imprecise", codes(run(`      - uses: owner/act@${A} # v4`)) === "imprecise-version");
check("fixture: one SHA with two version comments fails",
  codes(run(`      - uses: owner/act@${A} # v1.2.3\n      - uses: owner/act@${A} # v1.2.4`)) === "sha-two-versions");
check("fixture: one version at two SHAs fails",
  codes(run(`      - uses: owner/act@${A} # v1.2.3\n      - uses: owner/act@${B} # v1.2.3`)) === "version-two-shas");
check("fixture: a subdirectory action is pinned like any other", codes(run(`      - uses: github/codeql-action/init@${A} # v3.28.0`)) === "");
check("fixture: docker:// needs an @sha256 digest", codes(run("      - uses: docker://alpine:3.20")) === "docker-unpinned" &&
  codes(run(`      - uses: docker://alpine@sha256:${"c".repeat(64)}`)) === "");
check("fixture: a local ./ action needs no pin", codes(run("      - uses: ./.github/actions/setup")) === "");
check("fixture: comments, run: text and echo lines are not references",
  parseUses("# uses: x/y@v1\n      - run: echo 'uses: x/y@v1'\n      - name: uses: nope\n", "w").length === 0);
const mixed = run(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/checkout@${B} # v7.0.1`);
check("fixture: mixed majors are a note, not a failure", codes(mixed) === "" && mixed.notes[0]?.code === "mixed-majors");
const ls = () => `${A}\trefs/tags/v1.2.3\n${A}\trefs/tags/v1\n${B}\trefs/tags/v9.9.9^{}\n`;
check("remote: a comment that names a tag at that SHA passes; one that does not is reported",
  remoteMismatches(parseUses(`      - uses: o/r@${A} # v1.2.3`, "w"), ls).length === 0 &&
  remoteMismatches(parseUses(`      - uses: o/r@${A} # v1.2.4`, "w"), ls)[0]?.tags.join() === "v1.2.3,v1" &&
  remoteMismatches(parseUses(`      - uses: o/r@${B} # v9.9.9`, "w"), ls).length === 0);

// The real tree. PENDING lists today's problems (line numbers moved by the
// #571/#572/#596 workflow steps; the same eight references), each waiting on the
// workflow patch session 03 applies (#200, #574). Anything else fails. A
// listed problem that is already fixed is reported, so it can be removed from
// PENDING, without failing: the workflow patch and this file land separately.
const PENDING = new Set([
  ".github/workflows/pages.yml:75 imprecise-version",
  ".github/workflows/pages.yml:147 imprecise-version",
  ".github/workflows/pages.yml:167 imprecise-version",
  ".github/workflows/pages.yml:233 imprecise-version",
  ".github/workflows/pages.yml:313 imprecise-version",
  ".github/workflows/pages.yml:354 imprecise-version",
  ".github/workflows/pages.yml:436 imprecise-version",
  ".github/workflows/tests.yml:207 unpinned",
]);
const uses = readUses(root);
const real = checkPins(uses);
const seen = real.problems.map((p) => `${p.file}:${p.line} ${p.code}`);
const fresh = seen.filter((k) => !PENDING.has(k));
const fixed = [...PENDING].filter((k) => !seen.includes(k));
check(`the workflows hold ${uses.length} action references`, uses.length > 20, uses.length);
check("no action reference is unpinned or imprecise beyond the pending session 03 patch", fresh.length === 0, real.problems.filter((p) => !PENDING.has(`${p.file}:${p.line} ${p.code}`)));
if (fixed.length) console.log(`note: ${fixed.length} PENDING entr${fixed.length === 1 ? "y is" : "ies are"} fixed; remove from PENDING: ${fixed.join(", ")}`);
check("PENDING only lists problems in workflow files", [...PENDING].every((k) => k.startsWith(".github/workflows/")));
for (const n of real.notes) console.log(`note: ${n.message}`);

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
