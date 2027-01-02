// Checks docs/decisions/commercial-history-rights.json and writes its view (#1872).
//   node scripts/commercial-history-rights.mjs          write docs/decisions/commercial-history-rights.md
//   node scripts/commercial-history-rights.mjs --check  exit 1 if the record is invalid or the view is stale
// worker/lib/history/commercial-policy.js decides from the same record.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RIGHTS, policyProblems } from "../worker/lib/history/commercial-policy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const JSON_FILE = path.join(root, "docs/decisions/commercial-history-rights.json");
export const MD_FILE = path.join(root, "docs/decisions/commercial-history-rights.md");

const WORDS = { paid_relay: "Answer a paying customer", internal_company_use: "Company, internal use", redistribution: "Customer passes it on", cache: "Cache", raw_history: "Keep raw history", derived_index: "Build indexes", download: "Files" };
const sentence = (id) => id[0].toUpperCase() + id.slice(1).replaceAll("_", " ");

export function renderRights(record) {
  const open = record.grants.filter((g) => g.state === "unset").length;
  return [
    "<!-- Generated from commercial-history-rights.json by scripts/commercial-history-rights.mjs. Do not edit by hand. -->",
    "# Rights for the paid Chain History API (#1872)",
    "",
    `Status: **${record.status}**${record.approval ? ` by ${record.approval.by} on ${record.approval.on} (${record.approval.reference})` : ""}. ${open} of ${record.grants.length} rows are unset. An unset row refuses every use.`,
    "",
    `Record: [commercial-history-rights.json](commercial-history-rights.json), revision \`${record.revision}\`. Rules: [contract](../data-contracts/commercial-history-rights.md). Contracts, prices and letters stay outside this repository.`,
    "",
    "## Sources",
    "",
    ...Object.entries(record.sources).map(([id, s]) => `- \`${id}\`: ${s.what}`),
    "",
    "## Decision matrix",
    "",
    `| Source | Part | Chain | ${RIGHTS.map((r) => WORDS[r]).join(" | ")} | After the end | Expires |`,
    `|---|---|---|${RIGHTS.map(() => "---").join("|")}|---|---|`,
    ...record.grants.map((g) => `| ${g.source} | ${g.component} | ${g.chain} | ${RIGHTS.map((r) => g.state === "withdrawn" ? "withdrawn" : g.rights[r]).join(" | ")} | ${g.after_end} | ${g.expires ?? "–"} |`),
    "",
    "## Before a production release",
    "",
    "Each item needs a reviewer role, a date, an expiry and a link to the decision.",
    "",
    "| Item | State |",
    "|---|---|",
    ...record.release_requirements.map((r) => `| ${sentence(r.id)} | ${r.state} |`),
    "",
    "## Checklist for the owner and counsel",
    "",
    ...record.questions.map((q, i) => `${i + 1}. **${sentence(q.for)}:** ${q.question} Answer: ${q.answer ?? "none yet"}.`),
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = JSON.parse(fs.readFileSync(JSON_FILE, "utf8"));
  const problems = policyProblems(record);
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  const view = renderRights(record);
  if (process.argv.includes("--check")) {
    if (!fs.existsSync(MD_FILE) || fs.readFileSync(MD_FILE, "utf8") !== view) { console.error("commercial-history-rights.md is stale: run node scripts/commercial-history-rights.mjs"); process.exit(1); }
    console.log("record is valid and the view is current");
  } else { fs.writeFileSync(MD_FILE, view); console.log("wrote docs/decisions/commercial-history-rights.md"); }
}
