#!/usr/bin/env node
// Writes docs/verification/s18/evidence-records.json from the S18 differential
// cases and probes, so the record is regenerated rather than hand-edited.
//   node validation/independent/s18/record.mjs           write
//   node validation/independent/s18/record.mjs --check   exit 1 if the file is stale
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runDifferential } from "./differential.mjs";
import { runProbes } from "./probes-assurance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const out = path.join(root, "docs/verification/s18/evidence-records.json");
const d = runDifferential();
const records = {
  schema: "s18-evidence/1",
  session: "DFS-20261218-S18",
  statement: "Synthetic fixtures only. No customer wallet, no production data, no external call. An AI verification session is not the human or owner sign-off any acceptance criterion requires.",
  base_revision: "a0141620 (main)",
  reconstruction_803: {
    answer_key_vs_consumer_c: { passed: d.answer_key_c.filter((x) => x.pass).length, total: d.answer_key_c.length },
    cases: d.cases.map((c) => ({ id: c.id, title: c.title, basis: c.basis, expected: c.expected,
      observed: Object.fromEntries(Object.entries(c.consumers).map(([w, v]) => [w, { pass: v.pass, observed: v.observed }])) })),
  },
  probes: runProbes().map((x) => ({ ...x, verdict: x.holds === null ? "owner_decision" : x.holds ? "control_holds" : "defect" })),
};
const text = JSON.stringify(records, null, 1) + "\n";
if (process.argv.includes("--check")) {
  const cur = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
  if (cur !== text) { console.error("evidence-records.json is stale: run node validation/independent/s18/record.mjs"); process.exit(1); }
  console.log("evidence-records.json is current");
} else { fs.writeFileSync(out, text); console.log(`wrote ${path.relative(root, out)}`); }
