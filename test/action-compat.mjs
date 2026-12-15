// Action update compatibility (#574): each pinned release fits the way the
// workflows call it (inputs, required inputs, Node runtime, artifact pairs),
// and a change updates the major of one unit at a time. Fixtures for each
// rule, then the real tree against test/fixtures/action-manifests.json.
// Offline: the networked --record, --preview and --pending modes of the
// script are run by hand (docs/action-updates.md).
//   node --no-warnings --import ./test/lib/net-guard.mjs test/action-compat.mjs
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseActionYml, parseSteps, checkCompat, isolation, pendingFromTags, latestRelease, readSteps, readUsesAt, loadManifests,
  UNITS, PROBES, PENDING_MAJORS, probesOf, MANIFESTS } from "../scripts/action-compat.mjs";
import { parseUses, readUses, classify } from "../scripts/action-pins.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 800)));
}
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40);
const codes = (r) => r.problems.map((p) => p.code).sort().join();

// ---- action.yml ----
const yml = `name: 'x'
inputs:
  path:
    description: 'where'
    required: true
  name:
    description: 'artifact name'
    default: 'artifact'
  retention-days:
    description: >
      multi
      line
    required: true
    default: 0
outputs:
  artifact-id:
    description: id
runs:
  using: 'node24'
  main: 'dist/index.js'
`;
const am = parseActionYml(yml);
check("action.yml: inputs, outputs and runs.using are read", am.inputs.join() === "name,path,retention-days" && am.outputs.join() === "artifact-id" && am.using === "node24", am);
check("action.yml: required means required with no default", am.required.join() === "path", am.required);
check("action.yml: a composite action reads as composite", parseActionYml("runs:\n  using: composite\n  steps: []\n").using === "composite");

// ---- steps ----
const wf = `jobs:
  a:
    steps:
      - uses: actions/upload-artifact@${A} # v7.0.2
        with:
          name: site
          path: _site   # comment
      - name: Download
        uses: actions/download-artifact@${B} # v8.0.2
        with:
          name: site
          digest-mismatch: error
      - run: echo
`;
const steps = parseSteps(wf, "w.yml");
check("steps: with: keys of each step, also when uses: is not the step's first key",
  steps.length === 2 && Object.keys(steps[0].with).join() === "name,path" && steps[0].with.path === "_site" &&
  Object.keys(steps[1].with).join() === "name,digest-mismatch", steps);

const M = {
  [`actions/upload-artifact@${A}`]: { version: "v7.0.2", using: "node24", inputs: ["name", "path", "retention-days"], required: ["path"], outputs: [] },
  [`actions/download-artifact@${B}`]: { version: "v8.0.2", using: "node24", inputs: ["name", "path", "pattern", "artifact-ids", "digest-mismatch", "merge-multiple"], required: [], outputs: [] },
  [`actions/upload-artifact@${C}`]: { version: "v3.1.3", using: "node16", inputs: ["name", "path"], required: ["path"], outputs: [] },
  [`actions/checkout@${D}`]: { version: "v4.2.2", using: "node20", inputs: ["fetch-depth"], required: [], outputs: [] },
};
const run = (text, pending = {}) => checkCompat(parseSteps(text, "w.yml"), M, pending);
check("fixture: steps that fit their recorded releases pass", codes(run(wf)) === "", run(wf).problems);
check("fixture: a pin with no recorded action.yml fails (unrecorded)",
  codes(run(`      - uses: actions/setup-node@${"e".repeat(40)} # v7.2.0`)) === "unrecorded");
check("fixture: a comment that disagrees with the recorded version fails",
  codes(run(`      - uses: actions/upload-artifact@${A} # v7.0.1\n        with:\n          path: x\n          name: y`)) === "version-mismatch");
const unknown = run(`      - uses: actions/upload-artifact@${A} # v7.0.2\n        with:\n          path: x\n          overwrite-all: true`);
check("fixture: an input the release does not declare fails, naming file, line and input",
  codes(unknown) === "unknown-input" && /^w\.yml:1: .*"overwrite-all"/.test(unknown.problems[0].message), unknown.problems);
check("fixture: a required input that is missing fails", codes(run(`      - uses: actions/upload-artifact@${A} # v7.0.2\n        with:\n          name: y`)) === "missing-input");
check("fixture: a Node 20 release fails when its major is not pending", codes(run(`      - uses: actions/checkout@${D} # v4.2.2`)) === "old-runtime");
const pend = run(`      - uses: actions/checkout@${D} # v4.2.2`, { "actions/checkout v4": "#574" });
check("fixture: a Node 20 release of a pending major is a note, not a failure", codes(pend) === "" && pend.notes[0]?.code === "pending-major", pend);
check("fixture: a pending major no longer in use fails (the list only shrinks)",
  codes(run(wf, { "actions/checkout v4": "#574" })) === "stale-pending");
check("fixture: download v8 of an upload v3 artifact fails (different artifact backend)",
  run(`      - uses: actions/upload-artifact@${C} # v3.1.3\n        with:\n          name: site\n          path: x\n      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          name: site`).problems.some((p) => p.code === "artifact-backend"));
check("fixture: a download of a name no step uploads fails",
  codes(run(`      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          name: other`)) === "artifact-orphan");
check("fixture: a download with no name, pattern or artifact-ids fails",
  codes(run(`      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          path: x`)) === "artifact-unnamed");
check("fixture: download by artifact-ids, by a pattern that matches an upload, or of an upload named with an expression passes",
  codes(run(`      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          artifact-ids: \${{ needs.b.outputs.id }}`)) === "" &&
  codes(run(`      - uses: actions/upload-artifact@${A} # v7.0.2\n        with:\n          name: release-\${{ github.run_attempt }}\n          path: x\n      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          pattern: release-*`)) === "" &&
  codes(run(`      - uses: actions/upload-artifact@${A} # v7.0.2\n        with:\n          name: r-\${{ github.sha }}\n          path: x\n      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          name: r-\${{ github.sha }}`)) === "");
check("fixture: a pattern that matches no upload fails",
  codes(run(`      - uses: actions/download-artifact@${B} # v8.0.2\n        with:\n          pattern: nothing-*`)) === "artifact-orphan");

// ---- one major update per change ----
const u = (s) => parseUses(s, "w.yml");
const base = u(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/setup-node@${B} # v4.4.0\n      - uses: actions/upload-artifact@${C} # v4.6.2\n      - uses: actions/download-artifact@${D} # v4.3.0`);
const swap = (from, to) => u(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/setup-node@${B} # v4.4.0\n      - uses: actions/upload-artifact@${C} # v4.6.2\n      - uses: actions/download-artifact@${D} # v4.3.0`.replace(from, to));
check("isolation: no major change passes with nothing listed", isolation(base, base).ok && isolation(base, base).changed.length === 0);
check("isolation: a minor update is not a major change", isolation(base, swap("# v4.2.2", "# v4.3.1")).changed.length === 0);
const one = isolation(base, swap(`checkout@${A} # v4.2.2`, `checkout@${"f".repeat(40)} # v7.0.1`));
check("isolation: one action's major update passes and lists its probes (install, runtime)",
  one.ok && one.changed.length === 1 && one.changed[0].unit === "checkout" && one.changed[0].probes.join() === "install,runtime", one);
const two = isolation(base, u(`      - uses: actions/checkout@${A} # v7.0.1\n      - uses: actions/setup-node@${B} # v7.2.0\n      - uses: actions/upload-artifact@${C} # v4.6.2\n      - uses: actions/download-artifact@${D} # v4.3.0`));
check("isolation: two actions' majors in one change fail", !two.ok && two.changed.map((c) => c.unit).sort().join() === "checkout,setup-node", two);
const pair = isolation(base, u(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/setup-node@${B} # v4.4.0\n      - uses: actions/upload-artifact@${C} # v7.0.2\n      - uses: actions/download-artifact@${D} # v8.0.2`));
check("isolation: upload- and download-artifact together are one unit, with the artifact round-trip probe",
  pair.ok && pair.changed.length === 1 && pair.changed[0].unit === "artifact" && pair.changed[0].probes.includes("artifact"), pair);
check("isolation: setup-node and setup-ruby updates carry the cache probe", probesOf("setup-node").includes("cache") && probesOf("setup-ruby").includes("cache"));
check("probes: every probe a unit names is described", Object.values(UNITS).every((x) => x.probes.every((p) => PROBES[p])));

// ---- pending majors from upstream tags ----
const tags = `${A}\trefs/tags/v4.2.2\n${B}\trefs/tags/v10.0.0\n${C}\trefs/tags/v7.0.1\n${C}\trefs/tags/v7\n${D}\trefs/tags/v9.1.0^{}\n`;
check("pending: the latest release is the highest X.Y.Z tag (v10 > v9 > v7, numerically)", latestRelease(tags) === "v10.0.0", latestRelease(tags));
const pf = pendingFromTags(u(`      - uses: actions/checkout@${A} # v4.2.2\n      - uses: actions/checkout@${C} # v10.0.0`), () => tags);
check("pending: a major behind the latest release is listed, the current one is not",
  pf.length === 1 && pf[0].pinned === "v4" && pf[0].latest === "v10.0.0" && pf[0].unit === "checkout", pf);

// ---- the real tree ----
const manifests = loadManifests(root);
const realSteps = readSteps(root);
const real = checkCompat(realSteps, manifests);
check(`${MANIFESTS} records ${Object.keys(manifests).length} action releases`, Object.keys(manifests).length >= 5);
check("every pinned reference fits its recorded release (inputs, required inputs, runtime, artifact pairs)", real.problems.length === 0, real.problems.map((p) => p.message));
check("every record names the action.yml it was read from, at its own commit",
  Object.entries(manifests).every(([k, m]) => { const [a, sha] = k.split("@"); return m.source?.startsWith(`https://raw.githubusercontent.com/${a.split("/").slice(0, 2).join("/")}/${sha}/`) && /^v\d+\.\d+\.\d+$/.test(m.version); }));
const pinned = new Set(realSteps.map((s) => classify(s)).filter((c) => c.kind === "action").map((c) => `${c.action}@${c.rev}`));
check("no recorded release is left over after its pin moved", Object.keys(manifests).every((k) => pinned.has(k)), Object.keys(manifests).filter((k) => !pinned.has(k)));
const notesBy = new Set(real.notes.map((n) => n.key));
check("pending majors are exactly the Node 20 majors still pinned", Object.keys(PENDING_MAJORS).every((k) => notesBy.has(k)) && [...notesBy].every((k) => PENDING_MAJORS[k]), { listed: Object.keys(PENDING_MAJORS), seen: [...notesBy] });
for (const [k, why] of Object.entries(PENDING_MAJORS)) console.log(`note: pending major ${k}: ${why}`);
let head = null;
try { execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, stdio: "ignore" }); head = readUsesAt("HEAD", root); } catch { /* no git */ }
if (head) {
  const iso = isolation(head, readUses(root));
  check("this checkout against HEAD changes at most one action major", iso.ok, iso.changed);
} else console.log("SKIP  isolation against HEAD: not a git checkout");

const doc = existsSync(path.join(root, "docs/action-updates.md")) ? readFileSync(path.join(root, "docs/action-updates.md"), "utf8") : "";
check("docs/action-updates.md describes each unit and each probe",
  [...new Set(Object.values(UNITS).map((x) => x.unit))].every((n) => doc.includes(`\`${n}\``)) && Object.keys(PROBES).every((p) => new RegExp(`\\b${p}\\b`, "i").test(doc)));

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
