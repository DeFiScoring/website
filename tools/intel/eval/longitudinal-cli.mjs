#!/usr/bin/env node
// Longitudinal evaluation reports (INT-067, #1135).
//
//   node tools/intel/eval/longitudinal-cli.mjs compare <baseline-run.json> <candidate-run.json> <cohort.json> [<cohort.json>]
//       prints { ok, report } or { ok: false, code, which }; exit 0 when a report was produced
//   node tools/intel/eval/longitudinal-cli.mjs --write-contract
//       regenerates tools/intel/contracts/longitudinal-eval.v1.json
//
// Offline; reads only the files named.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compare, describe } from "./longitudinal.mjs";
import { parseUnambiguous } from "../lib/unambiguous-json.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [cmd, ...files] = process.argv.slice(2);
if (cmd === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/longitudinal-eval.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (cmd !== "compare" || files.length < 3) { process.stderr.write("usage: longitudinal-cli.mjs compare <baseline> <candidate> <cohort> [<cohort>] | --write-contract\n"); process.exit(2); }
let docs;
try { docs = files.map((f) => parseUnambiguous(fs.readFileSync(f, "utf8"))); } catch { process.stdout.write(JSON.stringify({ ok: false, code: "unreadable" }) + "\n"); process.exit(1); }
const [a, b, ...cs] = docs;
const out = compare(a, b, { cohorts: new Map(cs.map((c) => [c?.digest, c])) });
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exitCode = out.ok ? 0 : 1;
