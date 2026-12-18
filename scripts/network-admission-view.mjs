// Writes docs/decisions/cloudflare-network-admission.md from the JSON record (#785).
//   node scripts/network-admission-view.mjs          write the view
//   node scripts/network-admission-view.mjs --check  exit 1 if the view is stale or the record invalid
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderAdmissionView, validateAdmission } from "../worker/lib/network-admission.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = path.join(root, "docs/decisions/cloudflare-network-admission.json");
const md = path.join(root, "docs/decisions/cloudflare-network-admission.md");
const doc = JSON.parse(fs.readFileSync(json, "utf8"));
const problems = validateAdmission(doc);
if (problems.length) { console.error(JSON.stringify(problems, null, 2)); process.exit(1); }
const view = renderAdmissionView(doc);
if (process.argv.includes("--check")) {
  const cur = fs.existsSync(md) ? fs.readFileSync(md, "utf8") : "";
  if (cur !== view) { console.error("cloudflare-network-admission.md is stale: run node scripts/network-admission-view.mjs"); process.exit(1); }
  console.log("view is current");
} else {
  fs.writeFileSync(md, view);
  console.log(`wrote ${path.relative(root, md)}`);
}
