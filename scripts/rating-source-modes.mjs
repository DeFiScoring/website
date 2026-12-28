// Checks docs/decisions/rating-source-modes.json and writes its view (NODE-01, #115).
//   node scripts/rating-source-modes.mjs          write docs/decisions/rating-source-modes.md
//   node scripts/rating-source-modes.mjs --check  exit 1 if the record is invalid or the view is stale
// worker/lib/chain/reader.js reads the same record at run time.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_CHAIN_IDS } from "../worker/lib/chains.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JSON_FILE = path.join(root, "docs/decisions/rating-source-modes.json");
const MD_FILE = path.join(root, "docs/decisions/rating-source-modes.md");
const ADMISSION_FILE = path.join(root, "docs/decisions/cloudflare-network-admission.json");

export const SOURCES = Object.freeze(["managed_provider", "external_rpc", "self_hosted_node", "strict_gateway"]);
export const USES = Object.freeze(["publish", "shadow", "none"]);
const day = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Problems in the record, as { code, ... }. Empty when it is valid. `admission` is the strict record (#785). */
export function checkSourceModes(record, { chains = ALL_CHAIN_IDS, admission = null } = {}) {
  const out = [];
  const bad = (code, detail = {}) => out.push({ code, ...detail });
  if (!record || record.schema !== "rating-source-modes/1") return [{ code: "schema" }];
  const families = record.families && typeof record.families === "object" ? record.families : {};
  const approved = record.status === "approved";
  if (!["proposed", "approved"].includes(record.status)) bad("status");
  if (approved ? !(record.approval && record.approval.by && day(record.approval.on) && record.approval.reference) : record.approval !== null) bad("approval");
  // Aptos numbers its mainnet 1 as well, so it is left out of a lookup by EVM chain id.
  const strictChains = admission && new Map(admission.production.filter((n) => n.family !== "aptos").map((n) => [String(n.chain_id?.value ?? n.chain_id), n.decision]));
  const seen = new Set();
  for (const row of record.rows || []) {
    const cell = { family: row.family, chain: row.chain }, key = row.family + "|" + row.chain;
    if (!Object.hasOwn(families, row.family)) bad("unknown_family", cell);
    if (!chains.includes(row.chain)) bad("unknown_chain", cell);
    if (seen.has(key)) bad("duplicate_cell", cell);
    seen.add(key);
    const use = row.uses || {};
    if (Object.keys(use).sort().join() !== [...SOURCES].sort().join() || !Object.values(use).every((v) => USES.includes(v))) { bad("invalid_uses", cell); continue; }
    if (typeof row.approved !== "boolean" || (row.approved && !approved)) bad("approved_without_decision", cell);
    if (SOURCES.every((s) => use[s] === "none") && !Object.hasOwn(record.reasons || {}, row.reason)) bad("none_without_reason", cell);
    const strict = families[row.family]?.mode === "strict";
    for (const s of SOURCES) {
      if (use[s] === "none") continue;
      if (strict !== (s === "strict_gateway")) bad(strict ? "source_forbidden_by_strict_mode" : "strict_source_outside_strict_mode", { ...cell, source: s });
    }
    if (strict && use.strict_gateway !== "none" && strictChains) {
      const id = String(record.chain_ids?.[row.chain]);
      if (strictChains.get(id) !== "candidate-only" && strictChains.get(id) !== "admitted") bad("strict_network_blocked", cell);
      if (use.strict_gateway === "publish" && strictChains.get(id) !== "admitted") bad("strict_network_not_admitted", cell);
    }
  }
  for (const family of Object.keys(families)) for (const chain of chains) if (!seen.has(family + "|" + chain)) bad("missing_cell", { family, chain });
  return out;
}

const cellText = (row) => {
  const on = SOURCES.filter((s) => row.uses[s] !== "none");
  return on.length ? on.map((s) => `${s}: ${row.uses[s]}`).join("; ") : `none (${row.reason})`;
};

export function renderSourceModes(record) {
  const chains = Object.keys(record.chain_ids);
  const L = [
    "<!-- Generated from rating-source-modes.json by scripts/rating-source-modes.mjs. Do not edit by hand. -->",
    "# Source modes per rating family and chain",
    "",
    record.status === "approved"
      ? `Status: **approved in part** by ${record.approval.by} on ${record.approval.on} (${record.approval.reference}). Approved: ${record.rows.filter((r) => r.approved).map((r) => `**${r.family} on ${r.chain}** (${cellText(r)})`).join(", ") || "no row"}. Every other row is a proposal, and the chain reader runs it in \`shadow\` at most, whatever the flag says.`
      : "Status: **proposed. Nothing in this record is approved.** Every value below is a proposal for the owner. While the status is `proposed`, the chain reader runs a permitted family and chain in `shadow` at most, whatever the flag says.",
    "",
    `Record: [rating-source-modes.json](rating-source-modes.json), revision \`${record.revision}\`. Read by \`worker/lib/chain/reader.js\`; contract: [chain-reader.md](../data-contracts/chain-reader.md).`,
    "",
    "## Words used",
    "",
    ...Object.entries(record.sources).map(([k, v]) => `- \`${k}\`: ${v}`),
    ...Object.entries(record.uses).map(([k, v]) => `- **${k}**: ${v}`),
    "",
    `## ${record.status === "approved" ? "Values: a cell counts only without \"not approved\"" : "Proposed values (not approved)"}`,
    "",
    `| Family | ${chains.join(" | ")} |`,
    `|---|${chains.map(() => "---").join("|")}|`,
    ...Object.keys(record.families).map((f) => `| ${f} | ${chains.map((c) => {
      const row = record.rows.find((r) => r.family === f && r.chain === c);
      return cellText(row) + (row.approved ? "" : " (not approved)");
    }).join(" | ")} |`),
    "",
    "## Families",
    "",
    ...Object.entries(record.families).map(([k, v]) => `- \`${k}\` (${v.mode} mode): ${v.what}`),
    "",
    "## Reasons for `none`",
    "",
    ...Object.entries(record.reasons).map(([k, v]) => `- \`${k}\`: ${v}`),
    "",
    "## Decisions for the owner",
    "",
    ...record.questions.map((q, i) => `${i + 1}. ${q.question} Options: ${q.options.join(" / ")}. Proposed: **${q.proposed}**. Answer: ${q.answer ?? "none yet"}.`),
    "",
    "## Approving",
    "",
    "Set `status` to `approved`, fill `approval` (`by` as a role, `on`, `reference`), set `approved: true` on each approved row, then run `node scripts/rating-source-modes.mjs`. The checker refuses an approved row while the status is `proposed`.",
    "",
    "## Related records",
    "",
    "- [Strict source policy and network admission](cloudflare-network-admission.md): a separate, opt-in mode that excludes `self_hosted_node` and `external_rpc`.",
    "- [Source activation packet](source-activation-packet.md) and [data plane](../architecture/data-plane.md): unchanged by this record.",
    "- [Network qualification](network-qualification.md): the state of each network.",
    "",
  ];
  return L.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = JSON.parse(fs.readFileSync(JSON_FILE, "utf8"));
  const problems = checkSourceModes(record, { admission: JSON.parse(fs.readFileSync(ADMISSION_FILE, "utf8")) });
  if (problems.length) { console.error(JSON.stringify(problems, null, 2)); process.exit(1); }
  const view = renderSourceModes(record);
  if (process.argv.includes("--check")) {
    if (!fs.existsSync(MD_FILE) || fs.readFileSync(MD_FILE, "utf8") !== view) { console.error("rating-source-modes.md is stale: run node scripts/rating-source-modes.mjs"); process.exit(1); }
    console.log("record is valid and the view is current");
  } else {
    fs.writeFileSync(MD_FILE, view);
    console.log("wrote docs/decisions/rating-source-modes.md");
  }
}
