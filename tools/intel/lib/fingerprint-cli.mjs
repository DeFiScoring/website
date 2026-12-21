#!/usr/bin/env node
// Groups INT-007 artifacts by INT-037 failure fingerprint (#1105).
//
//   node tools/intel/lib/fingerprint-cli.mjs <artifact.jsonl> [...]
//       prints { files: [{ file, ok, added, duplicates, refused, conflicts, errors }], groups: [...] }
//       exit 0 when every file was read, 1 when any was rejected or conflicted
//   node tools/intel/lib/fingerprint-cli.mjs --write-contract
//       regenerates tools/intel/contracts/failure-fingerprint.v1.json
//
// Offline; reads only the files named. Diagnostics never echo a record value.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FailureCatalogue, describe } from "./failure-fingerprint.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const args = process.argv.slice(2);
if (args[0] === "--write-contract") {
  fs.writeFileSync(path.join(root, "tools/intel/contracts/failure-fingerprint.v1.json"), JSON.stringify(describe(), null, 2) + "\n");
  process.exit(0);
}
if (!args.length) { process.stderr.write("usage: fingerprint-cli.mjs <artifact.jsonl> [...] | --write-contract\n"); process.exit(2); }
const cat = new FailureCatalogue();
const files = args.map((file) => {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return { file, ok: false, errors: [{ line: 0, code: "unreadable" }] }; }
  const r = cat.add(text);
  return { file, ok: r.ok && r.conflicts.length === 0, added: r.added, duplicates: r.duplicates, refused: r.refused, conflicts: r.conflicts, errors: r.errors };
});
process.stdout.write(JSON.stringify({ files, groups: cat.groups() }, null, 2) + "\n");
process.exitCode = files.every((f) => f.ok) ? 0 : 1;
