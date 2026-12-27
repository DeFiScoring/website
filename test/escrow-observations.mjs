// Escrow observations (#164): the balances locked behind bridged tokens.
// Table 0074, its writer, the as-of reader, and the check before publication.
// Synthetic assets and amounts only.
//
//   node --no-warnings --import ./test/lib/net-guard.mjs test/escrow-observations.mjs
import { TERMS } from "./lib/test-licences.mjs";
import { cohortWorld, account, T, PUB, H, MIN } from "./lib/cohort-world.mjs";
import { appendEscrow } from "../worker/lib/observations.js";
import { readUniverse, assembleCohort } from "../worker/lib/cohort-assembly.js";
import { buildSnapshot } from "../worker/lib/rank-snapshot.js";
import { evaluatePublication, loadPublicationObservations } from "../worker/lib/publication-gate.js";
import { ESCROW_PROBLEMS as P, escrowTotals, readEscrows } from "../worker/lib/escrow.js";

let pass = 0, failed = 0;
const check = (name, ok, detail) => { ok ? pass++ : failed++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700))); };
const refused = async (fn, re) => { try { await fn(); return "accepted"; } catch (e) { return re.test(e.message) || e.message; } };

const w = await cohortWorld({ ordinary: 2 });
const { db, ids, deps, whole } = w;
const count = async () => (await db.prepare("SELECT COUNT(*) AS n FROM escrow_observations").first()).n;

/* ---------------------------------------------------------------- writer */
const base = { bridged_deployment_id: deps["bridged@10"], escrow_deployment_id: deps["bridged@1"], escrow_account: account(1), source_id: "src:chain", evidence_locator: "fixture:x",
  observed_at: T - H, ingested_at: T - H, status: "observed", amount_base: "5", decimals: 18, block_ref: "1" };
const before = await count();
for (const [name, o, re] of [
  ["a number instead of a string", { amount_base: 5 }, /exact string/],
  ["a decimal amount", { amount_base: "5.5" }, /integer/],
  ["a zero without observed_zero", { amount_base: "0" }, /observed_zero/],
  ["no amount and no reason", { amount_base: null, status: "unavailable" }, /reason/],
  ["no block", { block_ref: null }, /block_ref/],
  ["an unregistered deployment", { escrow_deployment_id: "dep_00000000000000000000000000" }, /registered/],
  ["the leg as its own escrow", { escrow_deployment_id: deps["bridged@10"] }, /same asset/],
  ["another asset's deployment", { escrow_deployment_id: deps["two-native@1"] }, /same asset/],
  ["the wrong chain", { chain_ref: "eip155:10" }, /eip155:1/],
  ["the wrong decimals", { decimals: 6 }, /18 decimals/],
  ["an account on another chain", { escrow_account: account(1).replace(":1:", ":10:") }, /CAIP-10/],
  ["an account that is not an address", { escrow_account: "eip155:1:bridge" }, /EVM address/],
  ["a restatement of another account", { escrow_account: account(9), supersedes: (await readEscrows(db, { at: T, knownAt: PUB })).find((r) => r.escrow_account === account(1)).obs_id }, /another series/],
]) { const r = await refused(() => appendEscrow(db, { ...base, ...o }), re); check(`writer refuses ${name}`, r === true, r); }
check("a refused write stores nothing", await count() === before);

/* ----------------------------------------------------------------- table */
const row = await db.prepare("SELECT * FROM escrow_observations ORDER BY obs_id LIMIT 1").first();
const put = (o, verb = "INSERT") => { const r = { ...row, obs_id: "eob_raw", ...o }, c = Object.keys(r); return db.prepare(`${verb} INTO escrow_observations (${c.join()}) VALUES (${c.map(() => "?").join()})`).bind(...Object.values(r)).run(); };
for (const [name, fn, re] of [
  ["UPDATE", () => db.prepare("UPDATE escrow_observations SET amount_base = '1' WHERE obs_id = ?").bind(row.obs_id).run(), /append-only/],
  ["DELETE", () => db.prepare("DELETE FROM escrow_observations WHERE obs_id = ?").bind(row.obs_id).run(), /append-only/],
  ["INSERT OR REPLACE", () => put({ obs_id: row.obs_id, amount_base: "1" }, "INSERT OR REPLACE"), /append-only/],
  ["raw SQL: another asset's escrow", () => put({ escrow_deployment_id: deps["two-native@1"] }), /same asset/],
  ["raw SQL: a chain the escrow is not on", () => put({ chain_ref: "eip155:10", escrow_account: account(1).replace(":1:", ":10:") }), /stated chain/],
  ["raw SQL: a second spelling of an address", () => put({ escrow_account: `eip155:1:0x${"AB".repeat(20)}` }), /CHECK/],
  ["raw SQL: an amount with status unavailable", () => put({ status: "unavailable", reason: "x" }), /CHECK/],
  ["raw SQL: a leading zero", () => put({ amount_base: "05" }), /CHECK/],
]) { const r = await refused(fn, re); check(`table refuses ${name}`, r === true, r); }
check("the table is unchanged after all of these", await count() === before);

/* ------------------------------------------------ reader, through assembly */
// The oracle: a bridged asset ranks only if the locked amounts add up to the
// 5,000,000 minted. Each case is one more asset, larger than the ordinary ones.
const cases = {};
const leg = async (key, minted = 5_000_000) => {
  await w.asset(key, { chains: ["1", "10"] }); await w.price(key, "270"); await w.supply(key, whole(20_000_000 + minted));
  await w.supply(key, whole(20_000_000), { chain: "1" }); await w.supply(key, whole(minted), { chain: "10" });
  await w.edge("bridged_from", deps[`${key}@10`], deps[`${key}@1`], `e:${key}`);
};
const LATE = PUB + H;
let acc = 10;
const expect = async (key, want, fn) => { await leg(key); await fn((amount, o = {}) => w.escrow(key, typeof amount === "string" ? amount : whole(amount), { escrow_account: account(acc), ...o })); acc += 2; cases[key] = want; };
const one = 10n ** 18n, five = 5_000_000n * one;
await expect("exact", null, (e) => e(5_000_000));
await expect("one-unit-short", "unreconciled-representation", (e) => e(String(five - 1n)));
await expect("one-unit-over", "unreconciled-representation", (e) => e(String(five + 1n)));
await expect("account-not-recorded", "unreconciled-representation", (e) => e(3_000_000));
await expect("account-unavailable", "unreconciled-representation", async (e) => { await e(5_000_000); await e(null, { amount_base: null, status: "unavailable", reason: "rpc-timeout", escrow_account: account(acc + 1) }); });
await expect("newest-unavailable", "unreconciled-representation", async (e) => { await e(5_000_000, { observed_at: T - 2 * H }); await e(null, { amount_base: null, status: "unavailable", reason: "rpc-timeout" }); });
await expect("contradicts-itself", "conflicting-sources", async (e) => { await e(5_000_000); await e(4_000_000); });
await expect("recorded-twice", null, async (e) => { await e(5_000_000); await e(5_000_000); });
await expect("stale-escrow", "stale-input", (e) => e(5_000_000, { observed_at: T - 25 * H, ingested_at: T - 25 * H }));
await expect("newer-wins", null, async (e) => { await e(4_000_000, { observed_at: T - 3 * H, ingested_at: T - 3 * H }); await e(5_000_000); });
await expect("future-dated", "unreconciled-representation", (e) => e(5_000_000, { observed_at: T + MIN, ingested_at: T + MIN }));
await expect("emptied-account", null, async (e) => { await e(5_000_000); await e("0", { status: "observed_zero", escrow_account: account(acc + 1) }); });
await expect("restated-later", "unreconciled-representation", async (e) => { const r = await e(4_000_000); await e(5_000_000, { supersedes: r.obs_id, ingested_at: LATE - MIN }); });
await expect("restated-away", null, async (e) => { const r = await e(5_000_000); await e(4_000_000, { supersedes: r.obs_id, ingested_at: LATE - MIN }); });
await expect("arrived-later", "unreconciled-representation", (e) => e(5_000_000, { ingested_at: LATE - MIN }));

// One account, two bridged legs: 5,000,000 locked cannot back 10,000,000 minted.
await w.asset("shared", { chains: ["1", "10", "137"] }); await w.price("shared", "270"); await w.supply("shared", whole(30_000_000));
for (const [c, n] of [["1", 20_000_000], ["10", 5_000_000], ["137", 5_000_000]]) await w.supply("shared", whole(n), { chain: c });
for (const c of ["10", "137"]) { await w.edge("bridged_from", deps[`shared@${c}`], deps["shared@1"], `shared${c}`); await w.escrow("shared", whole(5_000_000), { bridged_deployment_id: deps[`shared@${c}`], escrow_account: account(80) }); }
cases.shared = "unreconciled-representation";
// The balance is on a deployment that the edge does not name.
await w.asset("wrong-side", { chains: ["1", "10", "137"] }); await w.price("wrong-side", "270"); await w.supply("wrong-side", whole(30_000_000));
for (const [c, n] of [["1", 20_000_000], ["10", 5_000_000], ["137", 5_000_000]]) await w.supply("wrong-side", whole(n), { chain: c });
await w.edge("bridged_from", deps["wrong-side@10"], deps["wrong-side@1"], "wrong"); await w.escrow("wrong-side", whole(5_000_000), { escrow_deployment_id: deps["wrong-side@137"], escrow_account: account(81).replace(":1:", ":137:") });
cases["wrong-side"] = "unreconciled-representation";

const options = { ...w.options, size: 100 };
const build = async (knownAt = PUB) => { const a = assembleCohort(await readUniverse(db, { at: T, knownAt }), options); return { a, b: await buildSnapshot(a.input) }; };
const rowOf = (b, key) => b.rows.find((r) => r.subject_id === ids[key]);
const now = await build();
for (const [key, want] of Object.entries(cases)) {
  const r = rowOf(now.b, key);
  check(`${key}: ${want ? `withheld, ${want}` : "ranked on the native supply only"}`, want ? r.row_status === "withheld" && r.reason === want && r.cap_value === null : r.row_status === "ranked" && r.cap_value === "5400000000.000000", r);
}
const problem = (key, c = "10") => now.a.evidence[ids[key]].escrow[deps[`${key}@${c}`]].problem;
check("the evidence says why there is no locked total", problem("contradicts-itself") === P.contradictory && problem("stale-escrow") === P.stale && problem("shared") === P.shared && problem("shared", "137") === P.shared
  && problem("wrong-side") === P.otherDeployment && problem("newest-unavailable") === P.unusable && problem("future-dated") === P.notRecorded, now.a.evidence[ids.shared].escrow);
check("a rank cites both accounts of a leg", rowOf(now.b, "bridged").inputs.netted[0].escrow_obs_ids.length === 2);

/* ---------------------------------------------------- replay and correction */
{
  const later = await build(LATE);
  check("known later: a restated and a late balance now rank their assets", ["restated-later", "arrived-later"].every((k) => rowOf(later.b, k).row_status === "ranked"), rowOf(later.b, "restated-later"));
  check("known later: a balance restated down withholds its asset", rowOf(later.b, "restated-away").reason === "unreconciled-representation", rowOf(later.b, "restated-away"));
  check("as published: the same content hash as before they were known", (await build()).b.header.content_hash === now.b.header.content_hash);
}
{
  // The net figure: the source already left the bridged leg out.
  await w.asset("net-figure", { chains: ["1", "10"] }); await w.price("net-figure", "270"); await w.supply("net-figure", whole(20_000_000));
  await w.supply("net-figure", whole(20_000_000), { chain: "1" }); await w.supply("net-figure", whole(5_000_000), { chain: "10" });
  await w.edge("bridged_from", deps["net-figure@10"], deps["net-figure@1"], "net"); await w.escrow("net-figure", whole(5_000_000), { escrow_account: account(82) });
}
const { a, b } = await build();
const obs = await loadPublicationObservations(db, b.rows);
const backed = async (o = {}, rows = b.rows) => (await evaluatePublication({ built: { header: b.header, rows }, observations: { ...obs, ...o }, coverage: a.coverage, previous: null, register: null, now: new Date(PUB).toISOString() }))
  .failing.find((f) => f.reason === "bridged-supply-not-backed")?.legs.map((l) => l.reason) ?? [];
check("net figure: ranked, with the minted leg and its escrow cited", rowOf(b, "net-figure").row_status === "ranked" && rowOf(b, "net-figure").inputs.netted[0].minted_obs_id && rowOf(b, "net-figure").inputs.netted[0].escrow_obs_ids.length === 1, rowOf(b, "net-figure"));

/* ------------------------------------------------------------------- gate */
check("gate: every ranked bridged leg is backed by the rows it cites", (await backed()).length === 0, await backed());
{
  const tamper = (fn) => { const rows = structuredClone(b.rows), r = rows.find((x) => x.subject_id === ids.bridged); fn(r.inputs.netted[0]); return rows; };
  const entry = rowOf(b, "bridged").inputs.netted[0], [first] = entry.escrow_obs_ids;
  const swap = (o) => ({ escrow: new Map([...obs.escrow, [first, { ...obs.escrow.get(first), ...o }]]) });
  for (const [name, got, want] of [
    ["no escrow cited", await backed({}, tamper((e) => { delete e.escrow_obs_ids; })), "escrow-not-cited"],
    ["one row cited twice", await backed({}, tamper((e) => { e.escrow_obs_ids = [first, first]; })), "escrow-not-cited"],
    ["a cited row that is not stored", await backed({}, tamper((e) => { e.escrow_obs_ids = [first, "eob_none"]; })), "observation-not-found"],
    ["one of the two accounts left out", await backed({}, tamper((e) => { e.escrow_obs_ids = [first]; })), "escrow-and-minted-differ"],
    ["another leg's escrow", await backed(swap({ bridged_deployment_id: deps["exact@10"] })), "foreign-observation"],
    ["one account under two rows", await backed(swap({ escrow_account: obs.escrow.get(entry.escrow_obs_ids[1]).escrow_account })), "account-cited-twice"],
    ["a balance read after the snapshot", await backed(swap({ observed_at: T + 1 })), "escrow-unusable"],
    ["a balance off by one unit", await backed(swap({ amount_base: String(BigInt(obs.escrow.get(first).amount_base) + 1n) })), "escrow-and-minted-differ"],
  ]) check(`gate: ${name} → ${want}`, got.join() === want, got);
  const reg = { schema: "source-licences/1", reviewed_at: "2026-12-01", licences: ["src:venue", "src:agg", "src:chain"].map((s) => ({ licence_id: `lic-${s}`, source: s, state: "active", redistribution: "api", attribution: null, upstreams: [s], effective: "2026-12-01", expires: null, decision_ref: "test-decision", terms: TERMS() })) };
  const g = await evaluatePublication({ built: b, observations: { ...obs, ...swap({ source_id: "src:other" }) }, coverage: a.coverage, previous: null, register: reg, now: new Date(PUB).toISOString() });
  check("gate: the escrow's source needs publication rights too", g.failing.filter((f) => f.gate === "source-rights").map((f) => f.source).join() === "src:other,src:other", g.failing);
}

/* ------------------------------------------------------- order and schema */
{
  const rows = await readEscrows(db, { at: T, knownAt: PUB }), backing = new Map([[deps["bridged@10"], new Set([deps["bridged@1"]])]]);
  const run = (xs) => JSON.stringify([...escrowTotals(xs, { backing, at: T, maxAgeMs: 86400e3 })]);
  check("different decimals are added at the larger scale", escrowTotals([{ ...rows[0], obs_id: "a", bridged_deployment_id: "l", escrow_deployment_id: "e", escrow_account: "x", amount_base: "3", decimals: 0, status: "observed", observed_at: T },
    { obs_id: "b", bridged_deployment_id: "l", escrow_deployment_id: "e", escrow_account: "y", amount_base: "25", decimals: 1, status: "observed", observed_at: T }], { backing: new Map([["l", new Set(["e"])]]), at: T, maxAgeMs: 1 }).get("l").base === "55");
  check("two accounts add up to the minted amount", JSON.parse(run(rows))[0][1].base === whole(5_000_000), run(rows));
  const plan = (await db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM escrow_observations r WHERE r.supersedes = 'x' AND r.ingested_at <= 1").all()).results.map((r) => r.detail).join();
  check("the restatement lookup uses its index", /idx_escrow_obs_supersedes/.test(plan), plan);
  const old = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1_ERROR: no such table: escrow_observations: SQLITE_ERROR"); } }) }) };
  check("a schema older than 0074 has no recorded escrow", (await readEscrows(old, { at: T, knownAt: PUB })).length === 0);
  const broken = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1_ERROR: network"); } }) }) };
  check("any other database error is thrown, not read as an empty table", await refused(() => readEscrows(broken, { at: T, knownAt: PUB }), /network/) === true);
}
console.log(`\n${pass}/${pass + failed} passed`);
process.exit(failed ? 1 : 0);
