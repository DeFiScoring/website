#!/usr/bin/env node
// Register of later infrastructure prerequisites (#202): validator and renderer.
//
//   node scripts/prerequisites.mjs          write docs/architecture/prerequisites.md
//   node scripts/prerequisites.mjs --check  exit 1 if the .md is stale or the register violates the rule
//
// validate() returns stable problem codes. test/prerequisites.mjs runs it on
// the committed register and on the four fixtures from the issue.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const JSON_PATH = path.join(root, "docs/architecture/prerequisites.json");
export const MD_PATH = path.join(root, "docs/architecture/prerequisites.md");
const STATUSES = ["undecided", "approved", "declined", "superseded"];
const REQUIRED = ["id", "item", "unlocks", "without_it", "earliest_milestone", "owner", "status", "needed_for", "evidence", "activation_gate", "consumers"];
// Where a row must be approved: a gate on the real-node activation path, or a milestone gate.
const NODE_GATES = ["shadow", "canary", "primary"];
const ROW_GATES = [...NODE_GATES, "M2 gate", "M3 gate"];
// Figures the register must not assert: a currency amount, or a size or rate with a unit.
const FIGURE = /[$€£]\s?\d|\b\d+(\.\d+)?\s?(USD|EUR|GB|TB|MB|req\/s|rps|per month|\/month)\b/i;

export function validate(reg) {
  const problems = [];
  const rows = reg.rows || [];
  const ids = new Set();
  for (const r of rows) {
    for (const k of REQUIRED) if (r[k] == null || r[k] === "") problems.push(`${r.id || "?"}:missing_${k}`);
    if (ids.has(r.id)) problems.push(`${r.id}:duplicate_row`);
    ids.add(r.id);
    if (r.status && !STATUSES.includes(r.status)) problems.push(`${r.id}:unknown_status`);
    if (r.status === "approved" && !(r.decision && r.decision.date && r.decision.scope && r.decision.by)) problems.push(`${r.id}:approved_without_decision`);
    if (r.status === "declined" && !(r.decision && r.decision.reason)) problems.push(`${r.id}:declined_without_reason`);
    if (FIGURE.test(JSON.stringify(r))) problems.push(`${r.id}:asserts_a_figure`);
    // Fixture work never waits for a register row: every row is needed for live activation only.
    if (r.needed_for && r.needed_for !== "live activation") problems.push(`${r.id}:needed_for_fixture_work`);
    if (r.activation_gate && !ROW_GATES.includes(r.activation_gate)) problems.push(`${r.id}:unknown_activation_gate`);
    if (r.owner_operated_node && r.activation_gate && !NODE_GATES.includes(r.activation_gate)) problems.push(`${r.id}:owner_node_outside_activation_path`);
    if (!("external_party" in r)) problems.push(`${r.id}:missing_external_party`);
    for (const c of r.consumers || []) {
      if (c.relation !== "blocked_by") continue;
      if (c.milestone === "M0" || c.milestone === "M1") problems.push(`${r.id}:blocks_${c.milestone}:${c.issue}`);
      if (r.owner_operated_node && ["M0", "M1", "M2"].includes(c.milestone)) problems.push(`${r.id}:owner_node_blocks_${c.milestone}:${c.issue}`);
      if (c.milestone === "M2" && r.status !== "approved") {
        const pending = (reg.pending_before_gate || []).some((p) => p.issue === c.issue && p.row === r.id && p.milestone === "M2");
        if (!pending) problems.push(`${r.id}:undecided_blocks_M2:${c.issue}`);
      }
    }
  }
  for (const p of reg.pending_before_gate || []) {
    const r = rows.find((x) => x.id === p.row);
    if (!r || !(r.consumers || []).some((c) => c.issue === p.issue && c.relation === "blocked_by")) problems.push(`pending:${p.issue}:${p.row}:stale`);
  }
  // Repository deliverables that fixture work needs: each names its issue and the suite that proves it,
  // and none is a register row (those are owner decisions, not repository work).
  if (!(reg.fixture_prerequisites || []).length) problems.push("fixture_prerequisites:missing");
  for (const f of reg.fixture_prerequisites || []) {
    if (!f.issue || !f.deliverable || !f.evidence || typeof f.on_main !== "boolean") problems.push(`fixture:${f.issue || "?"}:incomplete`);
    if (f.on_main === false && !f.where) problems.push(`fixture:${f.issue}:off_main_without_location`);
    if (rows.some((r) => r.id === f.row || r.id === f.id)) problems.push(`fixture:${f.issue}:is_a_register_row`);
  }
  const gates = (reg.activation_path || []).map((g) => g.gate).join(">");
  if (gates !== "simulator>shadow>canary>primary") problems.push("activation_path:gates");
  for (const g of reg.activation_path || []) if (!g.evidence || !g.approver || !(g.issues || []).length) problems.push(`activation_path:${g.gate}:incomplete`);
  if (!/designated owner/.test(reg.activation_path?.at(-1)?.approver || "")) problems.push("activation_path:final_decision_not_owner");
  if (["M1", "M2", "M3"].some((m) => !(reg.reviews || []).some((v) => v.gate === m))) problems.push("reviews:missing_gate");
  for (const v of reg.reviews || []) if (v.status === "done" && !(v.date && v.by)) problems.push(`reviews:${v.gate}:done_without_record`);
  return problems;
}

const esc = (s) => String(s ?? "—").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
export function render(reg) {
  const row = (a) => "| " + a.map(esc).join(" | ") + " |";
  return `# Register: later infrastructure prerequisites

Decision: ${reg.decision} (parent ${reg.parent}). Data: \`docs/architecture/prerequisites.json\`. Generated by \`node scripts/prerequisites.mjs\`; do not edit by hand. Test: \`test/prerequisites.mjs\`.

**Rule.** ${reg.rule}

Each row says what works without the item, so that its absence never reads as a defect. The register asserts no vendor, price, date or capacity figure; where a figure will be needed, it reads "to be set after baseline measurement". The designated owner holds every decision. Proposing a dependency on an undecided row from M0–M2 work is out of bounds.

## Rows

Every row is an owner decision, needed for live activation only; none is needed for fixture work, which the next section lists. Each row also says whether it depends on an outside party.

${row(["Id", "Item", "Unlocks", "Without it", "Earliest", "Owner", "Status", "Consumers"])}
${row(Array(8).fill("---"))}
${reg.rows.map((r) => row([`\`${r.id}\``, r.item + (r.owner_operated_node ? " *(owner-operated node)*" : ""), r.unlocks, r.without_it, r.earliest_milestone, r.owner, r.status + (r.decision ? ` (${r.decision.date || ""} ${r.decision.scope || r.decision.reason || ""})` : ""), r.consumers.map((c) => `${c.issue} ${c.milestone || "epic"} ${c.relation}`).join("; ")])).join("\n")}

Relations:
- \`blocked_by\`: the issue cannot finish without the item. Only these are checked against the rule.
- \`enhancement\`: the issue works without the item, and the item would improve it.
- \`later\`: the issue names the item as a later step.

### Evidence and gate per row

${row(["Id", "Needed for", "Evidence before approval", "Approved at", "Outside party"])}
${row(Array(5).fill("---"))}
${reg.rows.map((r) => row([`\`${r.id}\``, r.needed_for, r.evidence, r.activation_gate, r.external_party || "none (owner-side)"])).join("\n")}

## Repository deliverables for fixture work

These are not register rows and need no owner decision: fixture work depends only on them. Each is proven by the suite named, on synthetic data with no live node or service.

${row(["Issue", "Deliverable", "Evidence", "On main"])}
${row(Array(4).fill("---"))}
${reg.fixture_prerequisites.map((f) => row([f.issue, f.deliverable, `\`${f.evidence}\``, f.on_main ? "yes" : `no: ${f.where}`])).join("\n")}

## Pending before a gate

${(reg.pending_before_gate || []).length ? reg.pending_before_gate.map((p) => `- ${p.issue} (${p.milestone}) ← \`${p.row}\`: ${p.note}`).join("\n") : "None."}

## Activation path for real nodes (after the M3 rehearsal)

${row(["Gate", "Issues", "Evidence required", "Approves"])}
${row(Array(4).fill("---"))}
${reg.activation_path.map((g) => row([g.gate, g.issues.join(", "), g.evidence, g.approver])).join("\n")}

The designated owner makes the final activation decision. The details live in the cited issues and are not restated here.

## Reviews at milestone gates

${row(["Gate", "Status", "Date", "By"])}
${row(Array(4).fill("---"))}
${reg.reviews.map((v) => row([v.gate, v.status, v.date, v.by])).join("\n")}

The M1 release record states which bindings and platform features M1 used and confirms that none of them is an undecided row here (\`docs/architecture/data-plane.json\`, #193).

## Release record and non-production preflight

\`node scripts/footprint.mjs\` prints the release record (\`defiscoring.release-footprint/1\`), and exits 1 when the record fails. The record lists:
- every binding type and platform feature that \`wrangler.jsonc\` uses;
- which of them were adopted for phase one;
- every finding where a binding type is gated by a row here that is not approved.

The \`prerequisites\` suite fails if today's configuration produces a finding. Adding an R2 bucket, a queue or a second environment therefore needs the matching row approved first.

\`node scripts/footprint.mjs --preflight <env>\` checks a proposed isolated environment, the evidence for **isolated-environment**, before any load test or ingestion rerun uses it. The env is ready only when all of these hold:
- it exists;
- its \`ENVIRONMENT\` is set and is not \`production\`;
- it declares its own id for every KV and D1 binding, and reuses no production id or name;
- it serves no route on the production zone;
- ingestion is off, unless \`INGEST_ALLOW_NON_PRODUCTION\` is set.

Today it reports \`env_missing\`. The command is read-only.
`;
}

export const loadRegister = () => JSON.parse(fs.readFileSync(JSON_PATH, "utf8"));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reg = loadRegister();
  const problems = validate(reg);
  if (process.argv.includes("--check")) {
    const stale = !fs.existsSync(MD_PATH) || fs.readFileSync(MD_PATH, "utf8") !== render(reg);
    if (problems.length || stale) { console.error([...problems, ...(stale ? ["prerequisites.md is stale"] : [])].join("\n")); process.exit(1); }
    console.log("register valid and rendered");
  } else {
    fs.writeFileSync(MD_PATH, render(reg));
    console.log(problems.length ? `wrote ${MD_PATH} with problems:\n${problems.join("\n")}` : `wrote ${MD_PATH}`);
  }
}
