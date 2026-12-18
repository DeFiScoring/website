// Independent verification (#803), session DFS-20261218-S18.
// Consumer C (validation/independent/s18/consumer-c.mjs) is written from the
// contract alone. This suite checks:
//   1. C against the separate answer key, and in all 120 delivery orders;
//   2. C against every differential case whose basis is the contract;
//   3. consumers A and B against the same cases. Their known contract failures are
//      listed in KNOWN below and are release blockers for the #803 integration.
//      The list is strict: a listed failure that now passes fails this suite
//      until it is removed from KNOWN and from the verification record.
// Cases marked contract_silent are owner decisions and are reported, never asserted.
import { runDifferential } from "../validation/independent/s18/differential.mjs";

const KNOWN = new Set([
  "R03:A", "R03:B",   // restricted record with amount "0" passed on as zero
  "R04:A",            // "1e3" accepted as an exact decimal
  "R05:A", "R05:B",   // non-integer block accepted (B truncates to 100)
  "N01:A", "N01:B",   // unknown kind treated as a correction and promoted
  "N02:B",            // all revisions withdrawn gives current = -Infinity
  "N03:A",            // offsets ordered as strings, not instants
]);

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail).slice(0, 300)));
};

const r = runDifferential();
for (const row of r.answer_key_c) check(`C vs answer key: ${row.item}`, row.pass, row);

const silent = [];
for (const c of r.cases) {
  for (const [who, v] of Object.entries(c.consumers)) {
    const consumer = who.startsWith("C") ? "C" : who;
    const label = `${c.id} ${who}: ${c.title}`;
    if (c.basis === "contract_silent") { silent.push(`${c.id}:${who}=${v.pass ? "matches proposal" : "differs " + JSON.stringify(v.observed)}`); continue; }
    if (consumer === "C") { check(label, v.pass, v.observed); continue; }
    const key = `${c.id}:${consumer}`;
    if (KNOWN.has(key)) check(`${label} [known defect still present]`, !v.pass, v.pass ? "now passes: remove from KNOWN and update the S18 record" : null);
    else check(label, v.pass, v.observed);
  }
}
console.log("\nContract-silent cases (owner decisions, not asserted):\n  " + silent.join("\n  "));
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
