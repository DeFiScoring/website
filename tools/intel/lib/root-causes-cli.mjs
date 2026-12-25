#!/usr/bin/env node
// Checks an INT-038 root-cause ledger (#1106).
//
//   node tools/intel/lib/root-causes-cli.mjs verify <ledger.json>
//       replays the ledger (a JSON array of entries); prints
//       { ok, errors: [{ seq, code }], hypotheses: [...] }; exit 0 when it replays, 1 otherwise
//   node tools/intel/lib/root-causes-cli.mjs --write-contract
//       regenerates tools/intel/contracts/root-causes.v1.json
//
// Offline; reads only the file named. Diagnostics carry codes, never values.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RootCauseLedger, describe } from "./root-causes.mjs";
import { parseUnambiguous } from "./unambiguous-json.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [cmd, file] = process.argv.slice(2);
if (cmd === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/root-causes.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (cmd !== "verify" || !file) { process.stderr.write("usage: root-causes-cli.mjs verify <ledger.json> | --write-contract\n"); process.exit(2); }
let entries;
try { entries = parseUnambiguous(fs.readFileSync(file, "utf8")); } catch { process.stdout.write(JSON.stringify({ ok: false, errors: [{ seq: 0, code: "unreadable" }], hypotheses: [] }) + "\n"); process.exit(1); }
const r = RootCauseLedger.load(entries);
process.stdout.write(JSON.stringify({ ok: r.ok, errors: r.errors, hypotheses: r.ok ? r.ledger.hypotheses() : [] }, null, 2) + "\n");
process.exitCode = r.ok ? 0 : 1;
