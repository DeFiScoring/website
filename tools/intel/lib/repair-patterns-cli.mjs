#!/usr/bin/env node
// Repair-pattern candidates (INT-039, #1107).
//
//   node tools/intel/lib/repair-patterns-cli.mjs derive <request.json>
//       request: { entries, links, changes, title, summary, constraints? }
//       prints { ok, candidate } or { ok: false, codes | code }; exit 0 when derived, 1 otherwise
//   node tools/intel/lib/repair-patterns-cli.mjs verify <candidate.json>
//       prints { ok, codes }; exit 0 when the digest, id and admitted flag check out
//   node tools/intel/lib/repair-patterns-cli.mjs --write-contract
//       regenerates tools/intel/contracts/repair-pattern.v1.json
//
// Offline; reads only the file named. Nothing is admitted or released.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveCandidate, verifyCandidate, describe } from "./repair-patterns.mjs";
import { parseUnambiguous } from "./unambiguous-json.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [cmd, file] = process.argv.slice(2);
if (cmd === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/repair-pattern.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (!["derive", "verify"].includes(cmd) || !file) { process.stderr.write("usage: repair-patterns-cli.mjs derive <request.json> | verify <candidate.json> | --write-contract\n"); process.exit(2); }
let input;
try { input = parseUnambiguous(fs.readFileSync(file, "utf8")); } catch { process.stdout.write(JSON.stringify({ ok: false, code: "unreadable" }) + "\n"); process.exit(1); }
const out = cmd === "derive" ? deriveCandidate(input ?? {}) : verifyCandidate(input);
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
process.exitCode = out.ok ? 0 : 1;
