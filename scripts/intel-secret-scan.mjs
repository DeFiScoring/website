#!/usr/bin/env node
// Secret scan for the internal intelligence system (#1072, INT-004).
//
//   node scripts/intel-secret-scan.mjs [--root DIR] [--json]
//
// Scans every file of the intel scope (tools/intel/, docs/intel/ and
// .github/workflows/intel-*.yml) for secret material, and validates the
// identity contract (names only, no value fields). Prints file:line and the
// pattern class, never the matched text. Exit 0 clean, 1 findings, 2 usage.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { containsSecretMaterial, validateContract } from "../tools/intel/lib/identities.mjs";

const args = process.argv.slice(2);
let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let json = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--root" && args[i + 1]) root = path.resolve(args[++i]);
  else if (args[i] === "--json") json = true;
  else { console.error("usage: intel-secret-scan.mjs [--root DIR] [--json]"); process.exit(2); }
}

const SCOPE = ["tools/intel", "docs/intel"];
const WORKFLOW = /^intel-[a-z0-9-]+\.ya?ml$/;

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) out.push(p); // reported below: a link could point anywhere
    else if (e.isDirectory()) out.push(...listFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const files = [
  ...SCOPE.flatMap((d) => listFiles(path.join(root, d))),
  ...(fs.existsSync(path.join(root, ".github/workflows")) ? fs.readdirSync(path.join(root, ".github/workflows")).filter((f) => WORKFLOW.test(f)).map((f) => path.join(root, ".github/workflows", f)) : []),
].sort();

const findings = [];
for (const f of files) {
  const rel = path.relative(root, f);
  if (fs.lstatSync(f).isSymbolicLink()) { findings.push({ file: rel, line: 0, kind: "symlink" }); continue; }
  if (/\.(pem|key|p12|pfx|der|env)$/i.test(f) || /^\.env/.test(path.basename(f))) { findings.push({ file: rel, line: 0, kind: "secret-file-type" }); continue; }
  const text = fs.readFileSync(f, "utf8");
  text.split("\n").forEach((line, i) => { if (containsSecretMaterial(line)) findings.push({ file: rel, line: i + 1, kind: "secret-shape" }); });
}

const contractPath = path.join(root, "tools/intel/contracts/identities.v1.json");
let contract = null;
if (fs.existsSync(contractPath)) {
  try { contract = JSON.parse(fs.readFileSync(contractPath, "utf8")); } catch { findings.push({ file: "tools/intel/contracts/identities.v1.json", line: 0, kind: "contract-unparseable" }); }
  if (contract) for (const e of validateContract(contract).errors) findings.push({ file: "tools/intel/contracts/identities.v1.json", line: 0, kind: "contract", detail: e });
} else findings.push({ file: "tools/intel/contracts/identities.v1.json", line: 0, kind: "contract-missing" });

if (json) console.log(JSON.stringify({ scanned: files.length, findings }, null, 2));
else {
  for (const x of findings) console.log(`FAIL  ${x.file}:${x.line} ${x.kind}${x.detail ? `: ${x.detail}` : ""}`);
  console.log(`intel secret scan: ${files.length} files, ${findings.length} finding(s)`);
}
process.exit(findings.length ? 1 : 0);
