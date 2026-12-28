// The matrix of ratings, chain reads and readiness (#1714): every claim is
// checked against the code, the source record and the seeded registry.
import { readFileSync } from "node:fs";
import { ALL_CHAIN_IDS } from "../worker/lib/chains.js";
import { CHAIN_STATE_READS } from "../worker/lib/ingest-chain-state.js";
import { DATA, PAGE, specifiedReads, chainFacts, checkMatrix, kindOf, loadContext, readiness, renderMatrix } from "../scripts/node-rating-matrix.mjs";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1500)}`); };

const data = JSON.parse(readFileSync(DATA, "utf8"));
const context = await loadContext();
const problems = checkMatrix(data, context);
check("every claim of the matrix holds", problems.length === 0, problems);
check("the page is current. Otherwise run: node scripts/node-rating-matrix.mjs", readFileSync(PAGE, "utf8") === renderMatrix(data, context));
check("the scan finds the readers it must find", ["worker/handlers/cron.js", "worker/handlers/gas.js", "worker/lib/auth.js", "worker/lib/defi.js"].every((f) => context.scan.readers.includes(f)), context.scan.readers);

/* ---------- what a node cannot give ---------- */
const reads = Object.values(data.families).flatMap((f) => f.reads);
const indexed = reads.filter((r) => kindOf(r) === "index").map((r) => r.what);
check("token lists, NFTs and first transactions are index reads, never node reads", ["token list with amounts", "NFT collections", "wallet age (first transaction)", "age of a contract (first transaction)"].every((w) => indexed.includes(w)), indexed);

/* ---------- negatives: each wrong claim gives exactly its own problem ---------- */
const wrong = (change, ctx = context) => { const d = structuredClone(data); change(d); return checkMatrix(d, ctx); };
const one = (name, found, pattern) => check(name, found.length === 1 && pattern.test(found[0]), found);
one("a family of the source record that is missing fails", wrong((d) => { delete d.families.treasury; }), /^treasury: is in the source record/);
one("a read without an operation and without a kind fails", wrong((d) => { delete d.families.portfolio.reads[2].kind; }), /^portfolio, NFT collections: needs an operation/);
one("an operation the chain interface does not have fails", wrong((d) => { d.families.lending.reads[1].op = "sendTransaction"; d.simulator_evidence.pop(); }), /^lending, Morpho.*needs an operation/);
one("an index read cannot be relabelled as a node read", wrong((d) => { d.families.wallet_score.reads[2].kind = "node"; }), /the kind follows from the operation/);
one("a caller that does not make the read fails", wrong((d) => { d.families.alerts.reads[3].caller = "worker/lib/approvals.js#noSuchRead"; }), /does not mention noSuchRead/);
one("a family that claims the reader without code fails", checkMatrix(data, { ...context, scan: { ...context.scan, families: context.scan.families.filter((f) => f !== "alerts") } }), /^alerts: no code makes a chain reader/);
one("a family that got a reader and does not say so fails", wrong((d) => { for (const r of d.families.alerts.reads) if (r.path === "reader") r.path = "present"; d.simulator_evidence = d.simulator_evidence.filter((e) => e.family !== "alerts"); }), /^alerts: the code makes a chain reader/);
one("a new file that reads a chain must be listed", checkMatrix(data, { ...context, scan: { ...context.scan, readers: [...context.scan.readers, "worker/handlers/new-read.js"] } }), /^worker\/handlers\/new-read\.js: reads a chain/);
one("simulator evidence for a read nobody routes fails", wrong((d) => { d.simulator_evidence[0].op = "getStorageAt"; }), /names a read that no production code sends/);
one("simulator evidence from a suite that does not run fails", wrong((d) => { d.simulator_evidence[0].suite = "no-such-suite"; }), /no-such-suite does not run/);
const review = { family: "lending", chain: "ethereum", reviewer_role: "independent reviewer", on: "2026-12-26", reference: "review record 1" };
check("a complete review entry is accepted", wrong((d) => { d.independent_reviews.push(review); }).length === 0);
one("a review without a date fails", wrong((d) => { d.independent_reviews.push({ ...review, on: "soon" }); }), /needs reviewer_role, a date and a reference/);
one("a simulator result is no evidence for a real node", wrong((d) => { d.live_verifications.push({ family: "lending", chain: "ethereum", operator_role: "operator", on: "2026-12-26", reference: "simulator run 4" }); }), /is not evidence here/);

one("a read that is not built and names a caller fails", wrong((d) => { d.families.ingest.reads[2].caller = "worker/lib/ingest-chain-state.js#getLogs"; }), /^ingest, the reads.*so it is built/);
check("the scan finds every family that makes a reader, also with a wrapped environment", context.scan.families.join() === "alerts,control_events,gas,ingest,lending,portfolio,wallet_score", context.scan.families);
one("an engine that the input list does not have fails", wrong((d) => { d.families.treasury.specified_for = ["no_such_engine"]; }), /^treasury: engine no_such_engine is not in the input list$/);

/* ---------- specified reads count for nothing yet ---------- */
const specified = specifiedReads(data.families.treasury, context.inputs), rows = context.inputs.rows.filter((r) => r.engine === "treasury" && r.read.kind === "chain");
check("every chain fact of the treasury is in the matrix once", specified.flatMap((r) => r.facts).sort().join() === rows.map((r) => r.id).sort().join(), specified);
check("facts that a node cannot give are not listed as reads", !specified.some((r) => r.facts.includes("treasury.fx_rate")));
check("an index read stays an index read when it is only specified", kindOf(specified.find((r) => r.op === "indexTransfers")) === "index");
check("a family with nothing but specified reads is not implemented anywhere", ["look_through", "treasury"].every((f) => ALL_CHAIN_IDS.every((c) => readiness(data, context.record, f, c).implemented === "no")));

const later = specifiedReads(data.families.ingest, context.inputs).map((r) => r.name), made = data.families.ingest.reads.flatMap((r) => r.shared_reads || []);
check("ingestion: the matrix names exactly the shared reads that its adapter makes, and lists the others as specified", made.slice().sort().join() === Object.keys(CHAIN_STATE_READS).sort().join() && later.length > 10 && !later.some((n) => made.includes(n)) && later.includes("control.holder"), [made, later]);
check("ingestion on Ethereum is implemented in part, never complete", readiness(data, context.record, "ingest", "ethereum").implemented === "2 of 3 reads" && readiness(data, context.record, "ingest", "base").implemented === "no");

/* ---------- the five answers stay separate ---------- */
const now = ALL_CHAIN_IDS.flatMap((c) => Object.keys(data.families).map((f) => readiness(data, context.record, f, c)));
check("nothing is reviewed or verified on a node today, and one cell is approved", now.every((r) => r.reviewed === "no" && r.live === "no") && now.filter((r) => r.approved === "yes").length === 1);
const cell = readiness(data, context.record, "lending", "ethereum");
check("control events are read by a job and approved, on Ethereum only, and nobody ran that against a node", ALL_CHAIN_IDS.every((c) => { const r = readiness(data, context.record, "control_events", c); const eth = c === "ethereum" ? "yes" : "no"; return r.implemented === eth && r.approved === eth && r.live === "no"; }) && renderMatrix(data, context).includes("**Approved to use a node: `control_events` on ethereum, and nothing else.**"));
check("both lending reads on Ethereum are implemented and ran against simulated nodes", cell.implemented === "yes" && cell.simulator === "yes", cell);
check("a chain the source record leaves out is not implemented", readiness(data, context.record, "lending", "bnb").implemented === "no");
check("an approval scan counts only where a finality rule is approved", readiness(data, context.record, "alerts", "ethereum").implemented === "yes" && readiness(data, context.record, "alerts", "base").implemented === "2 of 4 reads");
check("a family with a reader and no source in the record is not implemented, and the page says why", readiness(data, context.record, "gas", "ethereum").implemented === "no" && /The code for `gas` can use the reader/.test(renderMatrix(data, context)));
const record = structuredClone(context.record), row = record.rows.find((r) => r.family === "lending" && r.chain === "ethereum");
row.approved = true;
record.status = "proposed";
check("an approved row in a record that is only proposed is not approved", readiness(data, record, "lending", "ethereum").approved === "no");
record.status = "approved";
const approved = readiness(data, record, "lending", "ethereum");
check("an approval changes no other answer", approved.approved === "yes" && ["implemented", "simulator", "reviewed", "live"].every((k) => approved[k] === cell[k]), approved);
for (const k of Object.keys(row.uses)) row.uses[k] = "shadow";
check("an approval to compare is not an approval to publish", readiness(data, record, "lending", "ethereum").approved === "no");

const empty = chainFacts("ethereum", context), registry = structuredClone(context.registry);
registry.chains.find((c) => c.id === "ethereum").expected_genesis_hash = "0x" + "11".repeat(32);
check("a recorded genesis hash removes that gap and no other", empty.missing.includes("genesis hash in the registry") && chainFacts("ethereum", { ...context, registry }).missing.length === empty.missing.length - 1, empty);
check("zkSync has no admission decision, and the page says so", chainFacts("zksync", context).decision === "no decision");

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} node rating matrix checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
