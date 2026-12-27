// The list of chain facts that each rating engine needs (#1721): every row is
// checked against the chain interface, the evidence manifest and the engines.
import { readFileSync } from "node:fs";
import { FAMILIES } from "../worker/lib/control-events.js";
import { FACTOR_KEYS } from "../worker/lib/protocol-track.js";
import { DATA, PAGE, checkInputs, loadContext, renderPage } from "../scripts/chain-state-inputs.mjs";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1500)}`); };

const data = JSON.parse(readFileSync(DATA, "utf8"));
const context = loadContext();
const problems = checkInputs(data, context);
check("every row holds", problems.length === 0, problems);
check("the page matches the JSON file. Otherwise run: node scripts/chain-state-inputs.mjs", readFileSync(PAGE, "utf8") === renderPage(data));

/* ---------- nothing is left out ---------- */
const files = new Set([...data.engines.flatMap((e) => e.files), ...data.no_chain_read.map((n) => n.file)]);
const wanted = ["class-stablecoin", "class-rwa", "class-native", "class-derivative", "class-nft", "class-protocol-token", "lookthrough-graph", "risk/fx-treasury",
  "lending/morpho-lookthrough", "deployment-evidence", "control-events", "protocol-track", "risk/governed-change"].map((f) => `worker/lib/${f}.js`);
check("every engine has rows, or a sentence that it needs no chain read", wanted.every((f) => files.has(f)), wanted.filter((f) => !files.has(f)));
const datasets = new Set(data.rows.map((r) => r.dataset));
const unused = [...context.manifest.keys()].filter((id) => !datasets.has(id));
check("every entry of the evidence manifest has a row", unused.length === 0, unused);
const factors = data.rows.filter((r) => r.engine === "protocol").map((r) => r.id.slice("protocol.".length)).sort();
check("the protocol rows are exactly the factors of the protocol track", JSON.stringify(factors) === JSON.stringify([...FACTOR_KEYS].sort()), factors);
const events = data.rows.filter((r) => r.engine === "control").flatMap((r) => r.read.events ?? []).sort();
check("the control rows name exactly the events that the collector knows", JSON.stringify(events) === JSON.stringify(Object.values(FAMILIES).flatMap((f) => f.signatures).sort()), events);

/* ---------- negatives: each wrong row gives exactly its own problem ---------- */
const at = (d, id) => d.rows.find((r) => r.id === id);
const wrong = (change) => { const d = structuredClone(data); change(d); return checkInputs(d, context); };
const one = (name, change, pattern) => { const found = wrong(change); check(name, found.length === 1 && pattern.test(found[0]), found); };
one("an operation the chain interface does not have fails", (d) => { at(d, "treasury.native_balance").read.operation = "sendTransaction"; }, /^treasury\.native_balance: operation sendTransaction is not in/);
one("an operation name from the object prototype fails", (d) => { at(d, "treasury.native_balance").read.operation = "toString"; }, /operation toString is not in/);
one("a dataset key that the manifest does not have fails", (d) => { at(d, "native.reorgs").dataset = "nat.reorgs"; }, /^native\.reorgs: dataset nat\.reorgs is not in/);
one("a dataset that does not accept the source fails", (d) => { at(d, "native.reorgs").dataset = "nat.custody"; }, /nat\.custody does not accept this source/);
one("a row without a unit fails", (d) => { delete at(d, "nft.supply").unit; }, /^nft\.supply: has no unit$/);
one("a row without a missing-value rule fails", (d) => { delete at(d, "nft.supply").when_missing; }, /^nft\.supply: has no missing-value rule$/);
one("a missing-value code that the engine does not have fails", (d) => { at(d, "nft.supply").when_missing.code = "supply_assumed_zero"; }, /supply_assumed_zero is not in worker\/lib\/class-nft\.js/);
one("a row without an owner issue fails", (d) => { delete at(d, "nft.supply").owner_issue; }, /^nft\.supply: has no owner issue/);
one("the owner issue of another engine fails", (d) => { at(d, "nft.supply").owner_issue = 505; }, /^nft\.supply: has no owner issue/);
one("an index answer marked as published fails", (d) => { at(d, "treasury.history").finality = "published"; }, /^treasury\.history: an index answer cannot be published/);
one("a freshness budget that nobody approved fails", (d) => { at(d, "nft.supply").freshness.budget = "1 hour"; }, /freshness budget that no issue approved/);
one("a call without its function fails", (d) => { delete at(d, "control.paused_now").read.functions; }, /callAt and its functions do not agree/);
one("a storage read without its slots fails", (d) => { delete at(d, "control.proxy_slot").read.slots; }, /getStorageAt and its slots do not agree/);
one("a slot name that is no EIP-1967 slot fails", (d) => { at(d, "control.proxy_slot").read.slots = ["owner"]; }, /getStorageAt and its slots do not agree/);
one("a fact without an operation still says what it needs", (d) => { Object.assign(at(d, "control.code_hash"), { read: { kind: "no_operation" }, finality: "not_applicable" }); }, /does not say which operation is missing/);
one("a market price marked as chain state fails", (d) => { at(d, "treasury.fx_rate").read.source_type = "chain_state"; }, /not one for a fact outside the chain/);
one("a second name for the same call fails", (d) => { at(d, "rwa.supply").read.shared_read = "rwa.total_supply"; }, /^rwa\.supply: shared read rwa\.total_supply/);
one("an engine without a row fails", (d) => { d.engines.push({ ...d.engines[0], id: "new_engine" }); }, /^new_engine: has no row$/);
one("a row listed twice fails", (d) => { d.rows.push(structuredClone(at(d, "nft.supply"))); }, /^nft\.supply: is listed twice$/);
check("a changed row makes the page stale", (() => { const d = structuredClone(data); at(d, "nft.supply").unit = "tokens"; return renderPage(d) !== readFileSync(PAGE, "utf8"); })());

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed`);
if (passed !== results.length) process.exitCode = 1;
