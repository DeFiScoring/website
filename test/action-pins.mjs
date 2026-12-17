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
check("fixture: every failure names file and line",
  ["      - uses: ruby/setup-ruby@v1", "      - uses: owner/act@main", "      - uses: owner/act@abcdef1", `      - uses: owner/act@${A}`, `      - uses: owner/act@${A} # v4`]
    .every((y) => run("\n" + y).problems[0]?.message.startsWith("w.yml:2: ")) &&
  run(`      - uses: owner/act@${A} # v1.2.3\n      - uses: owner/act@${B} # v1.2.3`).problems[0]?.message.startsWith("w.yml:2: "));
check("fixture: a subdirectory action is pinned like any other", codes(run(`      - uses: github/codeql-action/init@${A} # v3.28.0`)) === "");
check("fixture: docker:// needs an @sha256 digest", codes(run("      - uses: docker://alpine:3.20")) === "docker-unpinned" &&
  codes(run(`      - uses: docker://alpine@sha256:${"c".repeat(64)}`)) === "");
check("fixture: a local ./ action needs no pin", codes(run("      - uses: ./.github/actions/setup")) === "");
check("fixture: comments, run: text and echo lines are not references",
  parseUses("# uses: x/y@v1\n      - run: echo 'uses: x/y@v1'\n      - name: uses: nope\n", "w").length === 0);
const mixed = run(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/checkout@${B} # v7.0.1`);
check("fixture: mixed majors are a note, not a failure", codes(mixed) === "" && mixed.notes[0]?.code === "mixed-majors");
const C = "c".repeat(40);
const ls = () => `${A}\trefs/tags/v1.2.3\n${A}\trefs/tags/v1\n${C}\trefs/tags/v9.9.9\n${B}\trefs/tags/v9.9.9^{}\n`;
check("remote: a comment that names a tag at that SHA passes; one that does not is reported",
  remoteMismatches(parseUses(`      - uses: o/r@${A} # v1.2.3`, "w"), ls).length === 0 &&
  remoteMismatches(parseUses(`      - uses: o/r@${A} # v1.2.4`, "w"), ls)[0]?.tags.join() === "v1.2.3,v1" &&
  remoteMismatches(parseUses(`      - uses: o/r@${B} # v9.9.9`, "w"), ls).length === 0);
check("remote: an annotated tag counts at its peeled commit (^{}), not at the tag object's SHA",
  remoteMismatches(parseUses(`      - uses: o/r@${C} # v9.9.9`, "w"), ls).length === 1);

// The real tree: every reference passes, with no exceptions list. The
// workflow patch that pinned ruby/setup-ruby in tests.yml and made the
// pages.yml comments exact (# v4.4.0, # v4.6.2; tags checked with
// `node scripts/action-pins.mjs --verify-remote`) closed the last ones.
const uses = readUses(root);
const real = checkPins(uses);
check(`the workflows hold ${uses.length} action references`, uses.length > 20, uses.length);
check("every action reference is pinned to a full SHA with an exact, consistent version comment", real.problems.length === 0, real.problems.map((p) => p.message));
const byFile = new Map();
for (const u of uses) byFile.set(u.file, (byFile.get(u.file) || 0) + 1);
for (const f of [".github/workflows/tests.yml", ".github/workflows/deploy.yml", ".github/workflows/pages.yml", ".github/workflows/attest.yml", ".github/workflows/security-quality.yml"]) {
  check(`${f} is read and checked (${byFile.get(f) || 0} references)`, (byFile.get(f) || 0) > 0, [...byFile.keys()]);
}
for (const n of real.notes) console.log(`note: ${n.message}`);

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
