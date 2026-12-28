#!/usr/bin/env node
// Which rating reads what from which chain, and what has been shown (#1714).
//
//   node scripts/node-rating-matrix.mjs           write docs/architecture/node-rating-matrix.md
//   node scripts/node-rating-matrix.mjs --check   exit 1 if a claim is wrong or the page is stale
//
// The facts are in docs/architecture/node-rating-matrix.json. Sources, uses and
// approvals come from docs/decisions/rating-source-modes.json, network identity
// and finality from docs/decisions/network-qualification.json, and the seeded
// registry from the migrations. Nothing here admits a network or a source.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_CHAIN_IDS } from "../worker/lib/chains.js";
import { OPERATIONS, capabilityFor } from "../worker/lib/chain/interface.js";
import { APPROVED_RULES } from "../worker/lib/chain/finality-policies.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA = "docs/architecture/node-rating-matrix.json";
export const PAGE = "docs/architecture/node-rating-matrix.md";
const KINDS = ["node", "index", "explorer"];
const READ_CLASSES = ["interactive", "policy_depth", "published", null];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const json = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

/** Modules whose import means "this file reads a chain". */
const SOURCES = /from\s*["'][^"']*\/(providers|etherscan-legacy|nft)\.js["']/;
const RAW_RPC = /method:\s*["']eth_/;

/** Files under worker/ that read a chain without the chain interface, and the families that make a reader. */
export function scanWorker(root = ROOT) {
  const readers = [], families = new Set();
  for (const f of fs.readdirSync(path.join(root, "worker"), { recursive: true }).map((x) => "worker/" + String(x).split(path.sep).join("/")).filter((x) => x.endsWith(".js")).sort()) {
    const text = fs.readFileSync(path.join(root, f), "utf8");
    if (!/^worker\/lib\/chain\//.test(f)) for (const m of text.matchAll(/chainReader\(\s*(?:env|\{[^}]*\})\s*,\s*\{[^}]*\bfamily:\s*["'](\w+)["']/g)) families.add(m[1]);
    if (/^worker\/lib\/(chain\/|(providers|etherscan-legacy|nft)\.js$)/.test(f)) continue;
    if (SOURCES.test(text) || RAW_RPC.test(text)) readers.push(f);
  }
  return { readers, families: [...families].sort() };
}

/** node: a plain JSON-RPC node can answer. index: needs an index over addresses. explorer: neither. */
export const kindOf = (read) => (read.op ? (capabilityFor(read.op, { tag: "latest" }).startsWith("index_") ? "index" : "node") : read.kind);

/** Calls that the engines of a family need and no code of the Worker makes yet, from the input list (#1721). One line per shared call. */
export function specifiedReads(family, inputs) {
  const rows = inputs.rows.filter((r) => family.specified_for?.includes(r.engine) && r.read.kind !== "not_a_chain_read" && !family.reads.some((x) => (x.shared_reads ? x.shared_reads.includes(r.read.shared_read) : x.op && x.op === r.read.operation)));
  return [...Map.groupBy(rows, (r) => r.read.shared_read ?? r.id)].map(([name, rs]) => ({ name, op: rs[0].read.operation ?? null, kind: rs[0].read.operation ? undefined : "node", facts: rs.map((r) => r.id) }));
}

/** Problems as text. Empty when every claim holds. */
export function checkMatrix(data, { record, scan, root = ROOT, suites, inputs }) {
  const out = [], bad = (where, what) => out.push(`${where}: ${what}`);
  const families = data.families || {}, chains = ALL_CHAIN_IDS;
  const exists = (f) => fs.existsSync(path.join(root, f));
  for (const f of Object.keys(record.families)) if (!families[f]) bad(f, "is in the source record and not in the matrix");
  const named = new Set(Object.keys(data.outside_ratings || {}));
  for (const [name, f] of Object.entries(families)) {
    if (!record.families[name]) bad(name, "is not a family of the source record");
    if (!READ_CLASSES.includes(f.read_class)) bad(name, "unknown read class");
    if (!Array.isArray(f.issues) || !f.issues.length) bad(name, "names no issue");
    if (f.reads.length && !f.fallback) bad(name, "does not say what happens when a read fails");
    for (const e of f.specified_for || []) if (!inputs.engines.some((x) => x.id === e)) bad(name, `engine ${e} is not in the input list`);
    for (const r of f.reads) {
      const where = `${name}, ${r.what}`;
      if (r.op ? !Object.hasOwn(OPERATIONS, r.op) : !KINDS.includes(r.kind)) bad(where, "needs an operation of the chain interface, or a kind when there is none");
      if (r.op && r.kind) bad(where, "the kind follows from the operation; remove it");
      if (!Object.hasOwn(data.paths, r.path)) bad(where, "unknown path");
      if (r.path === "not_built") { if (r.caller !== null) bad(where, "has a caller, so it is built"); continue; }
      const [file, symbol] = String(r.caller).split("#");
      named.add(file);
      if (!exists(file)) bad(where, `${file} does not exist`);
      else if (!symbol || !fs.readFileSync(path.join(root, file), "utf8").includes(symbol)) bad(where, `${file} does not mention ${symbol}`);
    }
    if (f.reads.some((r) => /^reader/.test(r.path)) !== scan.families.includes(name)) bad(name, scan.families.includes(name) ? "the code makes a chain reader for it; say which reads use it" : "no code makes a chain reader for it");
  }
  for (const f of scan.readers) if (!named.has(f)) bad(f, "reads a chain and is neither a rating read nor listed under outside_ratings");
  for (const f of Object.keys(data.outside_ratings || {})) if (!scan.readers.includes(f)) bad(f, "no longer reads a chain; remove it from outside_ratings");
  for (const e of data.simulator_evidence) {
    const where = `simulator evidence ${e.family}`;
    if (!families[e.family]?.reads.some((r) => r.op === e.op && r.path === "reader")) bad(where, "names a read that no production code sends through the reader");
    if (!e.chains.every((c) => chains.includes(c))) bad(where, "names an unknown chain");
    if (!suites.includes(e.suite)) bad(where, `the suite ${e.suite} does not run`);
  }
  for (const [list, by] of [["independent_reviews", "reviewer_role"], ["live_verifications", "operator_role"]]) for (const e of data[list]) {
    if (!families[e.family] || !chains.includes(e.chain)) bad(list, "names an unknown family or chain");
    if (!e[by] || !DAY.test(e.on || "") || !e.reference) bad(`${list} ${e.family} on ${e.chain}`, `needs ${by}, a date and a reference`);
    if (/fixture|simulat|synthetic/i.test(`${e.reference} ${e.note || ""}`)) bad(`${list} ${e.family} on ${e.chain}`, "a simulator or fixture result is not evidence here");
  }
  for (const a of data.owner_actions) if (!a.title || !a.who || !a.why || !a.steps?.length || !a.after || !a.issues?.length) bad("owner action", `${a.title || "without a title"} is incomplete`);
  return out;
}

/**
 * Five separate answers for one family on one chain. None follows from another:
 * a passing simulator says nothing about a review, a node or an approval.
 */
export function readiness(data, record, family, chain) {
  const reads = data.families[family].reads, row = record.rows.find((r) => r.family === family && r.chain === chain);
  const permitted = Object.values(row.uses).some((u) => u !== "none");
  // A read that needs a final block uses a node only where a finality rule is approved.
  const routed = permitted ? reads.filter((r) => r.path === "reader" && (!r.needs_final_rule || APPROVED_RULES.has(chain))) : [];
  const tested = routed.filter((r) => data.simulator_evidence.some((e) => e.family === family && e.op === r.op && e.chains.includes(chain)));
  const share = (part) => (!reads.length ? "no" : part.length === reads.length ? "yes" : part.length ? `${part.length} of ${reads.length} reads` : "no");
  const has = (list) => data[list].some((e) => e.family === family && e.chain === chain);
  return {
    implemented: share(routed), simulator: share(tested),
    reviewed: has("independent_reviews") ? "yes" : "no", live: has("live_verifications") ? "yes" : "no",
    approved: record.status === "approved" && row.approved === true && Object.values(row.uses).includes("publish") ? "yes" : "no",
  };
}

/** What production still lacks before a node can answer on a chain. `registry` holds the seeded rows. */
export function chainFacts(chain, { qualification, registry }) {
  const q = qualification.networks.find((n) => n.registry_chain === chain), row = registry.chains.find((c) => c.id === chain);
  const missing = [];
  if (!row?.expected_genesis_hash) missing.push("genesis hash in the registry");
  if (!row?.finality_policy_ref) missing.push(/^approved/.test(q?.finality?.policy || "") ? "its approved finality rule in the registry" : "an approved finality rule");
  if (!registry.endpoints.some((e) => e.chain_id === chain && e.kind !== "managed")) missing.push("a node in the registry");
  if (!registry.endpoints.some((e) => e.chain_id === chain && e.capabilities.some((c) => c.capability === "state_at_block" && c.state === "verified"))) missing.push("an endpoint with verified state reads");
  missing.push(...(registry.revisions ? [] : ["an active routing revision"]));
  return { decision: q ? q.decision : "no decision", missing };
}

const link = (n) => `[#${n}](https://github.com/DeFiScoring/website/issues/${n})`;
export function renderMatrix(data, context) {
  const { record, qualification } = context, families = Object.entries(data.families);
  const reached = (what) => families.some(([f]) => ALL_CHAIN_IDS.some((c) => readiness(data, record, f, c)[what] === "yes"));
  const approved = families.map(([f]) => [f, ALL_CHAIN_IDS.filter((c) => readiness(data, record, f, c).approved === "yes")]).filter(([, on]) => on.length).map(([f, on]) => `\`${f}\` on ${on.join(", ")}`);
  const NAME = { node: "a node", index: "an index", explorer: "an explorer" };
  const L = [
    "<!-- Generated from node-rating-matrix.json by scripts/node-rating-matrix.mjs. Do not edit by hand. -->",
    "# What each rating reads from a chain, and how far it is",
    "",
    `${approved.length ? `**Approved to use a node: ${approved.join(", ")}, and nothing else.** That is a decision, not a test` : "**No rating is approved to use a node**"}, and ${reached("live") ? "some reads were verified on a real node" : "**no real node has been tested**"}. A result against the simulator shows the code, not a node. This page is an inventory, not a permission.`,
    "",
    "Which source may be used where is decided in [rating-source-modes](../decisions/rating-source-modes.md). Which network is admitted is decided in [network-qualification](../decisions/network-qualification.md).",
    "",
    "## Reads per rating family",
    "",
    "A plain node answers questions about blocks, contracts, balances and events. It has **no index of addresses**: it cannot list the tokens, the NFTs or the first transaction of a wallet. Those reads need an indexed source, also when every node works.",
    "",
    "A read that is only specified has a name like `erc20.balance_of`. [The input list](../data-contracts/chain-state-inputs.md) says which facts it gives, in which unit, and what happens when it is missing.",
    "",
    "| Family | Read | Needs | Operation | Capability | Today |",
    "|---|---|---|---|---|---|",
  ];
  for (const [name, f] of families) {
    const later = specifiedReads(f, context.inputs);
    if (!f.reads.length && !later.length) L.push(`| \`${name}\` | not specified yet (${f.issues.map(link).join(", ")}) | | | | |`);
    for (const r of f.reads) L.push(`| \`${name}\` | ${r.what} | ${NAME[kindOf(r)]} | ${r.op ? `\`${r.op}\`` : "**none yet**"} | ${r.op ? `\`${capabilityFor(r.op, { tag: "latest" })}\`` : ""} | ${data.paths[r.path]} |`);
    for (const r of later) L.push(`| \`${name}\` | \`${r.name}\` (${r.facts.length === 1 ? "1 fact" : r.facts.length + " facts"}) | ${NAME[kindOf(r)]} | ${r.op ? `\`${r.op}\`` : "**none yet**"} | ${r.op ? `\`${capabilityFor(r.op, { tag: "finalized" })}\`` : ""} | specified, and no rating reads it |`);
  }
  L.push("", "## Finality and fallback per family", "",
    "- **interactive:** reads the newest block, and says so.",
    "- **policy_depth:** reads up to a block that the chain's finality rule calls deep enough.",
    "- **published:** reads final blocks only. It is refused on a chain without an approved rule.", "",
    "| Family | Read class | When a read fails | Issues |", "|---|---|---|---|",
    ...families.map(([n, f]) => `| \`${n}\` | ${f.read_class ?? "not decided"} | ${f.fallback ?? "not decided"} | ${f.issues.map(link).join(", ")} |`),
    "", "## What each chain still lacks in production", "",
    "From the seeded registry in `migrations/`. Production has only some of these migrations (" + link(82) + ").", "",
    "| Chain | Strict admission | Missing before a node can answer |", "|---|---|---|",
    ...ALL_CHAIN_IDS.map((c) => { const f = chainFacts(c, context); return `| ${c} | ${f.decision} | ${f.missing.join("; ") || "nothing"} |`; }),
    "", "Strict admission counts for `lending_pilot` only.", "",
    "## Readiness per family and chain", "",
    "The five answers are separate. None follows from another.", "",
    "| Family | Chain | Implemented | Tested against the simulator | Independently reviewed | Verified on a real node | Approved for publication |", "|---|---|---|---|---|---|---|");
  for (const [name] of families) {
    const groups = new Map();
    for (const c of ALL_CHAIN_IDS) { const key = Object.values(readiness(data, record, name, c)).join(" | "); groups.set(key, [...(groups.get(key) || []), c]); }
    for (const [key, chains] of groups) L.push(`| \`${name}\` | ${chains.length === ALL_CHAIN_IDS.length ? "all 11" : chains.join(", ")} | ${key} |`);
  }
  const unused = families.filter(([n, f]) => f.reads.some((r) => r.path === "reader") && ALL_CHAIN_IDS.every((c) => readiness(data, record, n, c).implemented === "no")).map(([n]) => `\`${n}\``);
  L.push("", "A family counts as implemented on a chain only where the source record proposes a source for it." + (unused.length ? ` The code for ${unused.join(", ")} can use the reader, and the record gives it no source on any chain.` : ""), "",
    "Suites with the simulator results. A suite that `npm test` does not run yet (lane `deferred` in `test/manifest.json`) gives no result here.", "",
    ...[...new Set(data.simulator_evidence.map((e) => e.suite))].map((s) => `- \`${s}\`: ${data.simulator_evidence.filter((e) => e.suite === s).map((e) => `${e.family} \`${e.op}\` (${e.chains.join(", ")})`).join("; ")}`));
  L.push("", "## What the owner and the operator have to do", "", "Each action says what it needs first. Nothing here is done by merging code.", "");
  data.owner_actions.forEach((a, i) => L.push(`### ${i + 1}. ${a.title}`, "", `**Who:** ${a.who}. **Why:** ${a.why}`, "", ...a.steps.map((s) => `- ${s}`), "", `**Needs first:** ${a.after} ${a.issues.map(link).join(", ")}`, ""));
  L.push("## Chain reads outside the ratings", "", ...Object.entries(data.outside_ratings).map(([f, why]) => `- \`${f}\`: ${why}.`), "",
    `Networks without a registry row are not in this page: ${qualification.networks.filter((n) => !n.registry_chain).map((n) => n.network).join(", ")}.`, "");
  return L.join("\n");
}

/** The seeded registry, from the real migrations. */
export async function seededRegistry(root = ROOT) {
  const { D1 } = await import("../test/d1.mjs");
  const db = new D1(path.join(root, "migrations"));
  const all = async (sql) => (await db.prepare(sql).all()).results;
  const caps = await all("SELECT endpoint_id, capability, state FROM provider_endpoint_capabilities");
  const endpoints = await all("SELECT e.id, e.chain_id, p.kind FROM provider_endpoints e JOIN providers p ON p.id = e.provider_id");
  return {
    chains: await all("SELECT id, expected_genesis_hash, finality_policy_ref FROM chains"),
    endpoints: endpoints.map((e) => ({ ...e, capabilities: caps.filter((c) => c.endpoint_id === e.id) })),
    revisions: (await all("SELECT COUNT(*) AS n FROM routing_active"))[0].n,
  };
}

export async function loadContext(root = ROOT) {
  return {
    record: json(root, "docs/decisions/rating-source-modes.json"), qualification: json(root, "docs/decisions/network-qualification.json"),
    registry: await seededRegistry(root), scan: scanWorker(root), root,
    inputs: json(root, "docs/data-contracts/chain-state-inputs.json"),
    suites: json(root, "test/manifest.json").entries.filter((s) => s.lane !== "deferred").map((s) => s.id),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const data = json(ROOT, DATA), context = await loadContext();
  const problems = checkMatrix(data, context);
  for (const p of problems) console.error("- " + p);
  const page = renderMatrix(data, context), file = path.join(ROOT, PAGE);
  if (problems.length) process.exitCode = 1;
  else if (!process.argv.includes("--check")) { fs.writeFileSync(file, page); console.log("wrote " + PAGE); }
  else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== page) { console.error(`${PAGE} is stale: run node scripts/node-rating-matrix.mjs`); process.exitCode = 1; }
  else console.log("every claim holds and the page is current");
}
