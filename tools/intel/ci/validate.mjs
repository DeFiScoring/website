#!/usr/bin/env node
// Validate CI intelligence JSONL artifacts against the INT-007 schemas (#1075).
//
//   node tools/intel/ci/validate.mjs <file.jsonl> [...]        exit 0 valid, 1 invalid, 2 usage
//   node tools/intel/ci/validate.mjs --describe                print the machine-readable contract
//   node tools/intel/ci/validate.mjs --write-contract          rewrite tools/intel/contracts/ci-records.v1.json
//
// Prints one JSON line per file: {file, ok, records, by_kind, errors}. Errors
// name the line, a code and the field, never a value.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateArtifact, describe } from "./schema.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const CONTRACT_PATH = "tools/intel/contracts/ci-records.v1.json";
export const contractText = () => JSON.stringify(describe(), null, 2) + "\n";

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--describe")) { process.stdout.write(contractText()); process.exit(0); }
  if (args.includes("--write-contract")) { fs.writeFileSync(path.join(root, CONTRACT_PATH), contractText()); console.log(`wrote ${CONTRACT_PATH}`); process.exit(0); }
  if (!args.length) { console.error("usage: validate.mjs <file.jsonl> [...] | --describe | --write-contract"); process.exit(2); }
  let bad = 0;
  for (const f of args) {
    let text;
    try { text = fs.readFileSync(f, "utf8"); } catch { console.log(JSON.stringify({ file: f, ok: false, errors: [{ line: 0, code: "unreadable" }] })); bad++; continue; }
    const r = validateArtifact(text);
    console.log(JSON.stringify({ file: f, ...r }));
    if (!r.ok) bad++;
  }
  process.exit(bad ? 1 : 0);
}
