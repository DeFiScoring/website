// Checks docs/data-contracts/chain-state-inputs.json and writes its page (#1721).
//   node scripts/chain-state-inputs.mjs          write docs/data-contracts/chain-state-inputs.md
//   node scripts/chain-state-inputs.mjs --check  exit 1 if a row is wrong or the page is stale
// The JSON file is the source. Ingestion (#144) reads it too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATIONS } from "../worker/lib/chain/interface.js";
import { TYPE_NAMES } from "../worker/lib/evidence.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA = path.join(root, "docs/data-contracts/chain-state-inputs.json");
export const PAGE = path.join(root, "docs/data-contracts/chain-state-inputs.md");
export const OWNER_ISSUES = Object.freeze([187, 188, 189, 190, 191, 192, 505, 506, 749, 783]);

const isIndex = (op) => op.startsWith("index");
const text = (s) => typeof s === "string" && s.trim().length > 0;
const SIGNATURE = /^[A-Za-z_]\w*\([a-z0-9,()[\]]*\)$/;
const readText = (f) => { const p = path.join(root, f); return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null; };
// The manifest's source classes that can stand behind each kind of read.
const CHAIN_CLASSES = ["node_rpc", "indexer"];
const CLASSES_OF = { market_feed: ["market_feed"], marketplace: ["marketplace"], issuer_disclosure: ["issuer_filing", "attestation"], curated_research: ["curated_research"] };

/** What the rows are checked against. */
export const loadContext = () => ({
  manifest: new Map(JSON.parse(readText("docs/models/evidence-manifest.json")).entries.map((e) => [e.id, e])),
  source: readText,
});

const LISTS = [["callAt", "functions", SIGNATURE], ["getLogs", "events", SIGNATURE], ["getStorageAt", "slots", /^eip1967\.proxy\.\w+$/]];
const listOf = (read) => read.functions ?? read.events ?? read.slots ?? [];
const callOf = (read) => JSON.stringify([read.operation, listOf(read)]);

function readProblems(read) {
  if (!read || typeof read !== "object") return ["has no read"];
  if (read.kind === "not_a_chain_read") return TYPE_NAMES.includes(read.source_type) && read.source_type !== "chain_state" ? [] : [`source type ${read.source_type} is not one for a fact outside the chain`];
  if (read.kind === "no_operation") return text(read.needs) ? [] : ["does not say which operation is missing"];
  if (read.kind !== "chain") return [`read kind ${read.kind} is unknown`];
  if (!Object.hasOwn(OPERATIONS, read.operation)) return [`operation ${read.operation} is not in worker/lib/chain/interface.js`];
  const out = [];
  if (!text(read.shared_read)) out.push("has no shared read name");
  for (const [op, key, form] of LISTS) {
    const list = read[key];
    if (read.operation === op ? !(Array.isArray(list) && list.length && list.every((s) => form.test(s))) : list != null) out.push(`${read.operation} and its ${key} do not agree`);
  }
  return out;
}

function datasetProblem(row, manifest) {
  if (row.dataset === "missing") return null;
  const entry = manifest.get(row.dataset);
  if (!entry) return `dataset ${row.dataset} is not in the evidence manifest, and is not "missing"`;
  const allowed = row.read?.kind === "not_a_chain_read" ? CLASSES_OF[row.read.source_type] ?? [] : CHAIN_CLASSES;
  return entry.source_classes.some((c) => allowed.includes(c)) ? null : `dataset ${row.dataset} does not accept this source`;
}

/** Problems as "<row>: <text>". Empty when every row holds. */
export function checkInputs(data, { manifest, source }) {
  const out = [], ids = new Set(), engines = new Map(data.engines.map((e) => [e.id, e])), named = new Map(), calls = new Map();
  for (const e of data.engines) {
    if (!data.rows.some((r) => r.engine === e.id)) out.push(`${e.id}: has no row`);
    for (const f of e.files) if (source(f) === null) out.push(`${e.id}: ${f} does not exist`);
  }
  for (const n of data.no_chain_read) if (source(n.file) === null || !text(n.reason)) out.push(`${n.file}: needs an existing file and a reason`);
  for (const r of data.rows) {
    const bad = (t) => out.push(`${r.id}: ${t}`);
    if (ids.has(r.id)) bad("is listed twice");
    ids.add(r.id);
    const engine = engines.get(r.engine);
    if (!engine) { bad(`engine ${r.engine} is unknown`); continue; }
    if (!text(r.fact)) bad("has no fact");
    if (!text(r.unit)) bad("has no unit");
    if (!OWNER_ISSUES.includes(r.owner_issue) || !engine.owner_issues.includes(r.owner_issue)) bad("has no owner issue of its engine");
    // The reason code must be in the engine: a rule that nobody wrote is not a rule.
    if (!text(r.when_missing?.rule) || !text(r.when_missing?.code)) bad("has no missing-value rule");
    else if (!engine.files.some((f) => source(f)?.includes(r.when_missing.code))) bad(`${r.when_missing.code} is not in ${engine.files.join(" or ")}`);
    if (r.freshness?.budget !== "not decided" || !Number.isInteger(r.freshness?.decided_by)) bad("has a freshness budget that no issue approved");
    const read = readProblems(r.read);
    read.forEach(bad);
    const ds = datasetProblem(r, manifest);
    if (ds) bad(ds);
    if (read.length) continue;
    if (r.read.kind !== "chain") { if (r.finality !== "not_applicable") bad("has a finality class without a chain read"); continue; }
    if (!["published", "interactive"].includes(r.finality)) bad(`finality class ${r.finality} is unknown`);
    if (isIndex(r.read.operation) && r.finality === "published") bad("an index answer cannot be published at a pinned block");
    // One fact, one collector: the same call has one name, and one name is one call.
    const call = callOf(r.read), name = r.read.shared_read;
    if ((named.get(name) ?? call) !== call || (calls.get(call) ?? name) !== name) bad(`shared read ${name} and its call do not match the other rows`);
    if (!named.has(name)) named.set(name, call);
    if (!calls.has(call)) calls.set(call, name);
  }
  return out;
}

const code = (s) => "`" + s + "`";
const row = (cells) => `| ${cells.map((c) => String(c).replaceAll("|", "\\|")).join(" | ")} |`;
const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const calls = (read) => listOf(read).map(code).join(", ");
function readCell({ read }) {
  if (read.kind === "not_a_chain_read") return `Not a chain read: ${code(read.source_type)}`;
  if (read.kind === "no_operation") return `**No operation yet.** ${read.needs}`;
  return [code(read.operation), calls(read), read.per_contract ? "(example; the name differs per contract)" : ""].filter(Boolean).join(" ");
}

export function renderPage(data) {
  const chain = data.rows.filter((r) => r.read.kind === "chain");
  const shared = Map.groupBy(chain, (r) => r.read.shared_read);
  const gaps = data.rows.filter((r) => r.read.kind === "no_operation");
  const count = (k) => data.rows.filter((r) => r.read.kind === k).length;
  const out = [
    "# Chain facts that each rating engine needs",
    "<!-- Written by scripts/chain-state-inputs.mjs from chain-state-inputs.json. Do not edit by hand. -->",
    `Issue #1721. Read by the ingestion work (#144). Data: [chain-state-inputs.json](chain-state-inputs.json). Suite: ${code("test/chain-state-inputs.mjs")}.`,
    `${data.note} It has ${data.rows.length} rows: ${chain.length} chain reads, ${count("not_a_chain_read")} facts that a node cannot give${gaps.length ? `, and ${gaps.length} facts that no operation reads yet` : ""}.`,
    "## How to read a row",
    [
      `- **Read:** an operation of ${code("worker/lib/chain/interface.js")} with its contract function or event. An operation that starts with ${code("index")} needs an address index. A standard node does not have one.`,
      `- **Dataset:** an entry of [the evidence manifest](../models/evidence-manifest.json), or ${code("missing")} when no entry exists yet.`,
      `- **Freshness:** no budget is approved, so every row says "not decided" and names the issue that decides.`,
      `- **Finality:** ${code("published")} needs a finalized block and an approved finality rule. ${code("interactive")} is a private view, and never supports a published rating.`,
      "- **When missing:** what the engine does today, with the code or field in its source. A failed read must reach the engine as missing, never as 0.",
    ].join("\n"),
    ...(gaps.length ? ["## Facts that no operation reads yet", "A new operation is a change to the chain interface, not to this list.",
      table(["Fact", "Needs", "Row"], gaps.map((r) => [r.fact, r.read.needs, code(r.id)]))] : []),
  ];
  for (const e of data.engines) {
    const rows = data.rows.filter((r) => r.engine === e.id);
    out.push(`## ${e.title}`, `${e.files.map(code).join(", ")}. Owner: ${e.owner_issues.map((n) => "#" + n).join(", ")}.`,
      table(["Fact", "Unit", "Read", "Dataset", "Freshness", "Finality", "When missing", "Owner"], rows.map((r) => [
        r.fact + (r.note ? `. ${r.note}.` : ""), r.unit, readCell(r), code(r.dataset), `${r.freshness.budget} (#${r.freshness.decided_by})`,
        r.read.kind === "chain" ? code(r.finality) : "—", `${r.when_missing.rule} (${code(r.when_missing.code)})`, "#" + r.owner_issue])));
  }
  out.push("## Engines that need no chain read", data.no_chain_read.map((n) => `- ${code(n.file)}: ${n.reason}`).join("\n"),
    "## One read, several engines", "Collect each of these once. The same call always has the same name.",
    table(["Shared read", "Call", "Used by"], [...shared].filter(([, rs]) => new Set(rs.map((r) => r.engine)).size > 1)
      .map(([name, rs]) => [code(name), [code(rs[0].read.operation), calls(rs[0].read)].filter(Boolean).join(" "), rs.map((r) => code(r.id)).join(", ")])));
  return out.join("\n\n") + "\n";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const data = JSON.parse(fs.readFileSync(DATA, "utf8"));
  const problems = checkInputs(data, loadContext());
  problems.forEach((p) => console.error(p));
  const page = renderPage(data);
  if (process.argv.includes("--check")) {
    const stale = !fs.existsSync(PAGE) || fs.readFileSync(PAGE, "utf8") !== page;
    if (stale) console.error("chain-state-inputs.md is stale: run node scripts/chain-state-inputs.mjs");
    process.exitCode = problems.length || stale ? 1 : 0;
  } else if (problems.length) process.exitCode = 1;
  else fs.writeFileSync(PAGE, page);
}
