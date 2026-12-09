// Rewrites manifest.json file hashes after an intentional fixture change:
//   node test/fixtures/cap/write-manifest.mjs
// test/cap-scenarios.mjs fails if a file no longer matches its recorded hash.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const at = (p) => new URL(p, import.meta.url);
const m = JSON.parse(readFileSync(at("manifest.json"), "utf8"));
m.files = m.files.map((f) => ({ path: f.path, sha256: createHash("sha256").update(readFileSync(at(f.path))).digest("hex") }));
writeFileSync(at("manifest.json"), JSON.stringify(m, null, 2) + "\n");
console.log(m.files.map((f) => `${f.sha256}  ${f.path}`).join("\n"));
