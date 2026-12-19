// INT-001 (#1069): the architecture record, threat matrix and interface
// contract of the internal intelligence system agree with each other and with
// the issue texts they were copied from. Each validator is also run against a
// mutated copy, to show the rule fails when it should.
//
// Offline; node built-ins only; reads files under docs/intel, tools/intel and
// the production wrangler.jsonc (read only, to make sure none of its
// identifiers appears in the intelligence tree).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../scripts/check-dryrun.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail != null ? `\n        ${JSON.stringify(detail)}` : ""}`);
}
const clone = (o) => JSON.parse(JSON.stringify(o));

const THREATS = "tools/intel/contracts/threats.v1.json";
const IFACES = "tools/intel/contracts/interfaces.v1.json";
const DOC = "docs/intel/architecture.md";
const threats = JSON.parse(read(THREATS));
const ifaces = JSON.parse(read(IFACES));
const doc = read(DOC);

const REQUIRED_CATEGORIES = ["untrusted-pr-artifact", "credential-leakage", "poisoning", "replay", "compromised-client", "cross-environment"];
const INT_IDS = Array.from({ length: 30 }, (_, i) => `INT-${String(i + 1).padStart(3, "0")}`);

// ---------------------------------------------------------------- validators
export function threatProblems(t, intIds = INT_IDS) {
  const p = [];
  if (t.schema !== "intel.threats.v1") p.push("schema");
  for (const c of REQUIRED_CATEGORIES) {
    if (!t.categories.includes(c)) p.push(`category not declared: ${c}`);
    if (!t.threats.some((x) => x.category === c)) p.push(`category without a threat: ${c}`);
  }
  const ids = new Set(), ntIds = new Set();
  for (const x of t.threats) {
    if (ids.has(x.id)) p.push(`duplicate threat ${x.id}`);
    ids.add(x.id);
    if (!t.categories.includes(x.category)) p.push(`${x.id}: unknown category ${x.category}`);
    if (!Array.isArray(x.controls) || x.controls.length === 0) p.push(`${x.id}: no control`);
    if (!Array.isArray(x.owners) || x.owners.length === 0) p.push(`${x.id}: no owner`);
    for (const o of x.owners || []) if (!intIds.includes(o)) p.push(`${x.id}: owner ${o} is not an INT issue`);
    if (!Array.isArray(x.negative_tests) || x.negative_tests.length === 0) p.push(`${x.id}: no negative test`);
    for (const n of x.negative_tests || []) {
      if (ntIds.has(n.id)) p.push(`duplicate negative test ${n.id}`);
      ntIds.add(n.id);
      if (!n.id.startsWith(`NT-${x.id}-`)) p.push(`${n.id}: id does not name ${x.id}`);
      if (!(x.owners || []).includes(n.owner)) p.push(`${n.id}: owner ${n.owner} does not own ${x.id}`);
      if (n.status === "implemented") {
        if (!n.file || !fs.existsSync(path.join(root, n.file))) p.push(`${n.id}: implemented without an existing file`);
      } else if (n.status !== "specified") p.push(`${n.id}: status ${n.status}`);
    }
  }
  return p;
}

export function interfaceProblems(f) {
  const p = [];
  if (f.schema !== "intel.interfaces.v1") p.push("schema");
  const byId = new Map(f.items.map((x) => [x.id, x]));
  if (JSON.stringify(f.items.map((x) => x.id)) !== JSON.stringify(INT_IDS)) p.push("items are not exactly INT-001..INT-030 in order");
  const provider = new Map();
  for (const x of f.items) {
    if (x.issue !== 1068 + Number(x.id.slice(4))) p.push(`${x.id}: issue ${x.issue}`);
    if (!f.stages.includes(x.stage)) p.push(`${x.id}: unknown stage ${x.stage}`);
    for (const pr of x.provides) {
      if (provider.has(pr)) p.push(`${pr}: provided twice`);
      provider.set(pr, x.id);
    }
    for (const d of x.depends_on) if (!byId.has(d) || d === x.id) p.push(`${x.id}: bad dependency ${d}`);
  }
  for (const x of f.items) {
    for (const c of x.consumes) {
      const by = provider.get(c);
      if (!by) p.push(`${x.id}: consumes ${c}, which nobody provides`);
      else if (by !== "INT-001" && !x.depends_on.includes(by)) p.push(`${x.id}: consumes ${c} from ${by}, not a direct dependency`);
    }
  }
  // acyclic
  const state = new Map();
  const visit = (id, trail) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) { p.push(`cycle: ${[...trail, id].join(" -> ")}`); return; }
    state.set(id, 1);
    for (const d of byId.get(id)?.depends_on || []) visit(d, [...trail, id]);
    state.set(id, 2);
  };
  for (const x of f.items) visit(x.id, []);
  return p;
}

// ---------------------------------------------------------------- threats
console.log("threat matrix");
const tp = threatProblems(threats);
check("threat matrix: every #1069 category has a threat; each threat has controls, INT owners and an owned negative test", tp.length === 0, tp);
check("threat matrix: cross-environment tests NT-T13-a..c, NT-T14-a and NT-T15-a are owned by INT-003",
  ["NT-T13-a", "NT-T13-b", "NT-T13-c", "NT-T14-a", "NT-T15-a"].every((id) => threats.threats.flatMap((t) => t.negative_tests).find((n) => n.id === id)?.owner === "INT-003"));
{
  const m = clone(threats); m.threats = m.threats.filter((t) => t.category !== "replay");
  check("threat matrix (mutant): removing every replay threat is caught", threatProblems(m).some((s) => s.includes("replay")));
  const m2 = clone(threats); m2.threats[0].negative_tests[0].owner = "INT-030";
  check("threat matrix (mutant): a negative test owned outside its threat's owners is caught", threatProblems(m2).length > 0);
  const m3 = clone(threats); m3.threats[0].negative_tests[0].status = "implemented";
  check("threat matrix (mutant): 'implemented' without a test file is caught", threatProblems(m3).some((s) => s.includes("implemented")));
}

// ---------------------------------------------------------------- interfaces
console.log("interface contract");
const ip = interfaceProblems(ifaces);
check("interfaces: INT-001..INT-030, acyclic, each consumed interface provided by a direct dependency or INT-001", ip.length === 0, ip);
// The dependency lists are copied from the issues; pin a few of them so a
// silent edit shows up (source: issue bodies, 2026-12-19).
const dep = (id) => ifaces.items.find((x) => x.id === id).depends_on.join(",");
check("interfaces: INT-002 depends on INT-001; INT-003 on INT-001,INT-002; INT-005 on INT-002,INT-003,INT-004",
  dep("INT-002") === "INT-001" && dep("INT-003") === "INT-001,INT-002" && dep("INT-005") === "INT-002,INT-003,INT-004");
check("interfaces: INT-030 depends on INT-011,INT-015,INT-018,INT-025,INT-028,INT-029",
  dep("INT-030") === "INT-011,INT-015,INT-018,INT-025,INT-028,INT-029");
check("interfaces: every threat owner and every negative-test owner has an interface entry",
  threats.threats.every((t) => t.owners.every((o) => ifaces.items.some((x) => x.id === o))));
{
  const m = clone(ifaces); m.items.find((x) => x.id === "INT-001").depends_on = ["INT-030"];
  check("interfaces (mutant): a cycle INT-001 -> INT-030 -> ... -> INT-001 is caught", interfaceProblems(m).some((s) => s.startsWith("cycle")));
  const m2 = clone(ifaces); m2.items.find((x) => x.id === "INT-013").consumes.push("intel.release-manifest.v1");
  check("interfaces (mutant): consuming an interface from a non-dependency is caught", interfaceProblems(m2).some((s) => s.includes("not a direct dependency")));
  const m3 = clone(ifaces); m3.items.find((x) => x.id === "INT-028").consumes.push("intel.nothing");
  check("interfaces (mutant): consuming an interface nobody provides is caught", interfaceProblems(m3).some((s) => s.includes("nobody provides")));
}

// ---------------------------------------------------------------- the record
console.log("architecture record");
check("record: names both contracts and this test", doc.includes(THREATS) && doc.includes(IFACES) && doc.includes("test/intel-architecture.mjs"));
check("record: pins the audited commit, and both contracts pin the same one",
  doc.includes(threats.audited_commit) && threats.audited_commit === ifaces.audited_commit && /^[0-9a-f]{40}$/.test(threats.audited_commit));
const mermaid = (doc.match(/```mermaid\n([\s\S]*?)```/) || [])[1] || "";
const STAGES = ["GitHub Actions", "Collector", "Ingest Worker", "R2 quarantine", "Queue processing", "processing-dlq", "D1 intelligence", "R2 evidence", "Independent admission", "R2 releases", "Local sync client"];
check("record: the data-flow diagram has every stage from Actions to local sync", STAGES.every((s) => mermaid.includes(s)), STAGES.filter((s) => !mermaid.includes(s)));
for (const h of ["Trust zones and identities", "Data classes", "Resource isolation", "Owner decision: account (decided: separate account)", "Failure modes", "Ownership", "Interfaces and dependencies", "Negative isolation tests (specified)", "Limitations"]) {
  check(`record: has the section "${h}"`, doc.includes(`## ${h}`) || doc.includes(`### ${h}`));
}
check("record: the account decision is recorded as decided for option A, with a date, and the inventory agrees",
  /Status: \*\*decided, option A \(separate Cloudflare account\)\*\*, by the designated owner on \d{4}-\d{2}-\d{2}/.test(doc)
  && JSON.parse(read("tools/intel/contracts/bindings.v1.json")).account.mode === "separate");
check("record: every identity named by INT-004 appears in the trust-zone table", ["collector", "processor", "reviewer", "release", "sync"].every((i) => doc.includes(`\`${i}\``)));

// ---------------------------------------------------------------- no production identifiers
console.log("no production identifiers");
const prod = parseJsonc(read("wrangler.jsonc"));
const prodIds = [prod.account_id, ...(prod.kv_namespaces || []).map((k) => k.id), ...(prod.d1_databases || []).map((d) => d.database_id)].filter(Boolean);
check("production wrangler.jsonc yields identifiers to look for", prodIds.length >= 3, prodIds.length);
const walk = (dir) => fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]) : [];
const intelFiles = [...walk("tools/intel"), ...walk("docs/intel")];
const hits = intelFiles.flatMap((f) => prodIds.filter((id) => read(f).includes(id)).map((id) => `${f}: ${id.slice(0, 6)}…`));
check(`no production account, KV or D1 id appears in ${intelFiles.length} intelligence files`, intelFiles.length > 0 && hits.length === 0, hits);
check("the owner is never named by address in the intelligence tree", intelFiles.every((f) => !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/.test(read(f))));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
