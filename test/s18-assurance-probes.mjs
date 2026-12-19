// Independent probes (#821, #823, #808), session DFS-20261218-S18.
// Probes live in validation/independent/s18/probes-assurance.mjs. A probe that
// holds is asserted. A probe in KNOWN is a recorded defect: the suite asserts it
// still fails, so a fix makes this suite fail until KNOWN and the S18 record are
// updated. Probes with holds === null are owner decisions and are only printed.
import { runProbes } from "../validation/independent/s18/probes-assurance.mjs";

// #808 D01–D03, D05–D08, D10, D11 fixed (S18-F11, F12, F13).
// #821 E01, E04–E08 fixed (S18-F06, F07, F08).
const KNOWN = new Set(["U02", "U03", "U05", "U06"]);
let pass = 0, fail = 0;
for (const x of runProbes()) {
  const label = `${x.id} #${x.issue} ${x.criterion}`;
  if (x.holds === null) { console.log(`OWNER ${label}\n      observed: ${x.observed}`); continue; }
  const ok = KNOWN.has(x.id) ? !x.holds : x.holds;
  ok ? pass++ : fail++;
  const tag = KNOWN.has(x.id) ? (x.holds ? "now holds: remove from KNOWN and update the S18 record" : "known defect still present") : "";
  console.log(`${ok ? "PASS " : "FAIL "} ${label}${tag ? ` [${tag}]` : ""}${ok ? "" : `\n      expected: ${x.expected}\n      observed: ${x.observed}`}`);
}
{
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["validation/independent/s18/record.mjs", "--check"], { encoding: "utf8" });
  const ok = r.status === 0;
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS " : "FAIL "} docs/verification/s18/evidence-records.json is regenerated from these probes${ok ? "" : "\n      " + r.stderr.trim()}`);
}
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
