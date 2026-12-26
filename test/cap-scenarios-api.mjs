// The #168 scenarios at the API stage: registry → observations → source
// policy → netting → arithmetic → snapshot → /api/v1 responses, on the
// node:sqlite D1 shim with the real migrations.
//
// Modes, printed with every line:
//   integrated    the step runs session 04's module (registry #150/#152, observations
//                 #160, source policy #161, inclusion #153, snapshot #165, directory #157,
//                 rankings #166) and this session's netting (#164) and cap-math (#163)
//   fixture-only  the step is this file's own glue. Today that is the *assembler*: the
//                 code that turns selected observations and netted supply into snapshot
//                 members. No module owns this yet (gap registered with session 04 on #168).
//                 A source-policy run with fixture thresholds is also marked fixture-only,
//                 because SOURCE_POLICY_V1's thresholds are still PENDING.
//   skipped       a module this needs is not on the branch. The blocker is named, and it
//                 never counts as a pass.
//   gap           an acceptance criterion the integrated modules do not meet yet. It is
//                 reported with its owning file and issue and does not fail this suite,
//                 because the fix belongs to another lane.
//
// When the modules are absent (for example on main before session 04's stack lands),
// every scenario prints SKIP with its blockers and the suite exits 0.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { suiteResult } from "./lib/suite-result.mjs";
import { makeValidator } from "./lib/schema-lite.mjs";
import { licenceForTest } from "./lib/test-licences.mjs";

licenceForTest(["src:venue", "src:agg", "src:chain", "market-a", "market-b", "chain", "issuer-a"]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEED = {
  "worker/lib/registry-lifecycle.js": "#152 (PR #282)",
  "worker/lib/observations.js": "#160 (PR #347)",
  "worker/lib/source-policy.js": "#161 (PR #348)",
  "worker/lib/inclusion.js": "#153",
  "worker/lib/rank-snapshot.js": "#165 (on main)",
  "worker/handlers/v1/assets.js": "#157 (PR #378)",
  "worker/handlers/v1/rankings.js": "#166 (PR #394)",
  "migrations/0027_cap_observations.sql": "#160 (PR #347)",
};
const missing = Object.entries(NEED).filter(([f]) => !fs.existsSync(path.join(root, f)));
const SCEN = ["1-depeg", "2-duplicate-ticker", "3-missing-supply", "4-stale-floor", "5-spam-collection", "6-delisting", "7-cross-chain-stablecoin", "8-rank-replay"];
if (missing.length) {
  console.log("API-stage scenarios: modules absent on this branch, every scenario skipped.");
  for (const s of SCEN) console.log(`SKIP  [skipped] ${s}: blocked by ${missing.map(([f, i]) => `${f} ${i}`).join("; ")}`);
  console.log(`\n0/0 passed, ${SCEN.length} skipped`);
  process.exit(0);
}

const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
const { D1 } = await import("./d1.mjs");
const { nftRow, nftEvidence, rwaRow, navEvidence } = await imp("worker/lib/cohort-transforms.js");
const validate = makeValidator(JSON.parse(fs.readFileSync(path.join(root, "docs/data-contracts/schemas/read-api-v1.schema.json"), "utf8")));
const { applyEvent, mintRegistryId } = await imp("worker/lib/registry-lifecycle.js");
const { addRelationship } = await imp("worker/lib/registry.js");
const { appendPrice, appendSupply } = await imp("worker/lib/observations.js");
const { selectInputs, SOURCE_POLICY_V1 } = await imp("worker/lib/source-policy.js");
const { recordDecision, evaluate } = await imp("worker/lib/inclusion.js");
const { buildSnapshot, persistSnapshot, replaySnapshot, diffSnapshots } = await imp("worker/lib/rank-snapshot.js");
const { handleV1Directory } = await imp("worker/handlers/v1/assets.js");
const { handleV1Rankings, MEASURE_KEY } = await imp("worker/handlers/v1/rankings.js");
const { nettedSupply } = await imp("worker/lib/supply-netting.js");
const { NETTING_RULES_VERSION, UNRECONCILED_POLICY } = await imp("worker/lib/supply-netting.js");

const MIG = path.join(root, "migrations");
const H = 3_600_000, DAY = 24 * H;
const T1 = Date.UTC(2026, 11, 2, 12);        // after SOURCE_POLICY_V1.effective_from
const T2 = T1 + DAY;
const NOW = T2 + 2 * H;
const iso = (t) => new Date(t).toISOString();
const E18 = "0".repeat(18), E6 = "0".repeat(6);

const results = [];
const tally = { integrated: 0, "fixture-only": 0, skipped: 0, gap: 0 };
function check(mode, name, cond, detail) {
  tally[mode]++;
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + `[${mode}] ${name}` + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 500)));
}
const gaps = [];
function gap(name, holds, owner, detail) {
  tally.gap++;
  gaps.push({ name, holds, owner });
  console.log((holds ? "PASS  [integrated] " : "GAP   [gap] ") + name + (holds ? "" : `  (owner: ${owner})` + (detail ? "  →  " + JSON.stringify(detail).slice(0, 300) : "")));
}

// ---- fixture source register and a fixture-calibrated policy -------------------------
const SOURCES = [
  { source_id: "src:venue", kind: "venue", attests: ["price"], licence_class: "redistributable", independence_group: "g-venue" },
  { source_id: "src:agg", kind: "aggregator", attests: ["price", "supply:circulating"], licence_class: "redistributable", independence_group: "g-agg" },
  { source_id: "src:chain", kind: "aggregator", attests: ["supply:circulating"], licence_class: "redistributable", independence_group: "g-chain" },
];
// Fixture thresholds stand in for the PENDING ones. Labelled, never published.
const POLICY_FIXTURE = Object.freeze({
  ...SOURCE_POLICY_V1, version: "fixture-calibrated",
  price: { ...SOURCE_POLICY_V1.price, tolerance_bps: 100 },
  supply: { ...SOURCE_POLICY_V1.supply, divergence_bps: 100 },
});
const POLICIES = { inclusion: "1.0.0", source: POLICY_FIXTURE.version, netting: NETTING_RULES_VERSION };

// ---- harness -------------------------------------------------------------------------
let evn = 0;
const prov = (t, tag) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:cap-scenarios-api#${tag}`, evidenceHash: null });
async function lifecycle(db, op, args, t) {
  const r = await applyEvent(db, { eventKey: `capapi#${++evn}`, op, reason: `fixture ${op}`, args, prov: prov(t, evn) });
  if (!["applied", "no-op"].includes(r.status)) throw new Error(`${op}: ${JSON.stringify(r)}`);
  return r;
}
let addrSeq = 0;
async function asset(db, { ticker, t = T1 - 10 * DAY, legs = [{ chain: "1", decimals: 18 }] }) {
  const id = await mintRegistryId(db, "asset");
  await lifecycle(db, "create-asset", { id, effectiveAt: t }, t);
  await lifecycle(db, "rename", { subjectId: id, nameKind: "ticker", value: ticker, effectiveAt: t }, t);
  const deps = [];
  for (const leg of legs) {
    const dep = await mintRegistryId(db, "deployment");
    const addr = "0x" + (++addrSeq).toString(16).padStart(40, "0");
    await lifecycle(db, "add-deployment", { deployment: { id: dep, assetId: id, chainNamespace: "eip155", chainReference: leg.chain, assetNamespace: "erc20", assetReference: addr, decimals: leg.decimals }, effectiveAt: t }, t);
    deps.push({ id: dep, decimals: leg.decimals, chain: leg.chain });
  }
  return { id, deps };
}
const S = (id, type = "asset") => ({ subject_type: type, subject_id: id });
const ev = (t, tag) => ({ evidence_locator: `fixture:cap-scenarios-api#${tag}`, observed_at: t, ingested_at: t + 1000, status: "observed" });
// Prices are recorded 5 minutes before the snapshot hour: the #146 budget makes a
// price stale after 15 minutes, and #161 v1 withholds stale inputs.
async function price(db, id, hourBefore, p, source = "src:venue", quote = "USD") {
  const t = hourBefore + 55 * 60_000;
  return appendPrice(db, { subject: S(id), ...ev(t, "p" + id + t + source), source_id: source, quote_currency: quote, price: p, source_kind: source === "src:venue" ? "venue" : "aggregator" });
}
async function supply(db, subject, t, base, decimals, source = "src:agg") {
  return appendSupply(db, { subject, ...ev(t, "s" + subject.subject_id + t), source_id: source, definition: "circulating", amount_base: base, decimals, units: "token", attribution: "third_party_computed", methodology_ref: "fixture" });
}
const rows = async (db, table, id, t) => (await db.prepare(`SELECT * FROM ${table} WHERE subject_id = ? AND observed_at <= ? ORDER BY observed_at`).bind(id, t).all()).results;

/**
 * FIXTURE-ONLY assembler: observations → source-policy verdict (real) →
 * netting (real) → snapshot member. No module owns this step yet.
 */
async function member(db, a, at, { cls = null, decision = "eligible", reason, nettingRelationships = [], depSupply = false, extraLegObs = [] } = {}) {
  if (decision !== "eligible") return { ...S(a.id), decision, reason, inputs: null };
  const prices = await rows(db, "price_observations", a.id, at);
  let supplies = await rows(db, "supply_observations", a.id, at);
  const sel = selectInputs({ class: cls, at, prices, supplies, sources: SOURCES, policy: POLICY_FIXTURE });
  const out = { ...S(a.id), decision: "eligible", inputs: { price_obs_id: sel.chosen.price?.obs_id ?? null, supply_obs_id: sel.chosen.supply?.obs_id ?? null, source_verdict: sel.verdict } };
  if (sel.verdict === "conflicting") out.flags = { conflictingSources: true };
  const p = sel.chosen.price && prices.find((x) => x.obs_id === sel.chosen.price.obs_id);
  if (p) out.price = { amount: p.price, currency: p.quote_currency, observed_at: iso(p.observed_at) };
  if (depSupply) {
    // Per-deployment legs, netted by the real #164 kernel.
    const legRows = [];
    for (const d of a.deps) legRows.push(...(await rows(db, "supply_observations", d.id, at)).map((r) => ({ subject_id: d.id, measure: r.definition === "circulating" ? "circulating" : r.definition, base: r.amount_base, decimals: r.decimals, observed_at: r.observed_at, status: r.status === "observed" ? "observed" : "unavailable" })));
    const n = nettedSupply({ id: a.id, deployments: a.deps }, nettingRelationships, [...legRows, ...extraLegObs], { asOf: at });
    out.inputs.netted = n.legs.map((l) => ({ deployment_id: l.deploymentId, leg: l.leg, counted: l.counted, reason: l.reason, supply: l.supply, observed_at: l.observedAt }));
    out.inputs.netting_status = n.status;
    if (n.status === "unreconciled") out.flags = { ...(out.flags || {}), unreconciled: true };
    if (n.counted) {
      const latest = Math.max(...n.legs.filter((l) => l.counted).map((l) => l.observedAt));
      out.supply = { base: n.counted.base, decimals: n.counted.decimals, observed_at: iso(latest) };
    }
  } else {
    const s = sel.chosen.supply && supplies.find((x) => x.obs_id === sel.chosen.supply.obs_id);
    if (s) out.supply = { base: s.amount_base, decimals: s.decimals, observed_at: iso(s.observed_at) };
  }
  return out;
}
async function publish(db, cohort, at, members, { maxAge = DAY } = {}) {
  const input = { cohort_id: cohort, snapshot_at: iso(at), max_observation_age_s: maxAge / 1000, policies: POLICIES, crawl: { complete: true }, members };
  const built = await buildSnapshot(input);
  // Declared inputs, and netted legs with no contracted amounts yet (#164):
  // the reconciliation precondition (#589) would refuse the netted row, so it
  // is switched off here, explicitly. test/rank-snapshot.mjs covers it.
  await persistSnapshot(db, built, { now: iso(at + H), reconcile: false });
  return { input, built };
}
async function api(db, url, handler = handleV1Rankings, now = NOW) {
  const res = await handler(new Request("https://defiscoring.test" + url), { HEALTH_DB: db }, { now: () => now });
  if (!res) return null;
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}
const rowOf = (body, id) => (body?.data || []).find((x) => x.subject?.subject_id === id);

// ---- 0. the shipped policy is uncalibrated ------------------------------------------------
{
  const db = new D1(MIG);
  const a = await asset(db, { ticker: "CAL" });
  await price(db, a.id, T1 - H, "1");
  await supply(db, S(a.id), T1 - H, "5" + E18, 18);
  const sel = selectInputs({ at: T1, prices: await rows(db, "price_observations", a.id, T1), supplies: await rows(db, "supply_observations", a.id, T1), sources: SOURCES });
  check("integrated", "SOURCE_POLICY_V1 as shipped selects nothing: policy-not-calibrated (thresholds PENDING), so every scenario below runs a fixture-calibrated copy",
    sel.verdict === "policy-not-calibrated" && sel.computable === false, sel.verdict);
}

// ---- 1. depeg --------------------------------------------------------------------------
console.log("\n── 1-depeg");
{
  const db = new D1(MIG);
  const stb = await asset(db, { ticker: "STB", legs: [{ chain: "1", decimals: 6 }] });
  const nbr = await asset(db, { ticker: "NBR", legs: [{ chain: "1", decimals: 6 }] });
  const eur = await asset(db, { ticker: "EURX" });
  for (const [t, p] of [[T1 - H, "1.0000"], [T2 - H, "0.8700"]]) { await price(db, stb.id, t, p, "src:venue"); await price(db, stb.id, t, p, "src:agg"); }
  for (const t of [T1 - H, T2 - H]) {
    await price(db, nbr.id, t, "1", "src:venue"); await price(db, nbr.id, t, "1", "src:agg");
    await supply(db, S(stb.id), t, "1000000" + E6, 6); await supply(db, S(nbr.id), t, "900000" + E6, 6);
    await price(db, eur.id, t, "2", "src:venue", "EUR"); await supply(db, S(eur.id), t, "500" + E18, 18);
  }
  for (const at of [T1, T2]) await publish(db, "fungible", at, [await member(db, stb, at, { cls: "stablecoin" }), await member(db, nbr, at), await member(db, eur, at)]);
  const cur = await api(db, "/api/v1/rankings/fungible?include=all");
  const t1 = await api(db, `/api/v1/rankings/fungible?include=all&snapshot=${encodeURIComponent(`rsn:fungible:${iso(T1)}:r1`)}`);
  const s2 = rowOf(cur.body, stb.id), n2 = rowOf(cur.body, nbr.id), s1 = rowOf(t1.body, stb.id), n1 = rowOf(t1.body, nbr.id);
  check("integrated", "API: stablecoin cap follows the observed 0.87 (870000.000000), no par substitution", s2?.[MEASURE_KEY]?.value === "870000.000000", s2);
  check("integrated", "API: the T1 snapshot still shows 1000000.000000 at the observed 1.0000", s1?.[MEASURE_KEY]?.value === "1000000.000000", s1);
  check("integrated", "API: rank moves with price (above the 900k neighbour at T1, below at T2)", s1.rank < n1.rank && s2.rank > n2.rank, [s1.rank, n1.rank, s2.rank, n2.rank]);
  const e2 = rowOf(cur.body, eur.id);
  check("integrated", "API: a EUR-quoted asset is not converted through the stablecoin (withheld no-price under #161 v1's USD-only quotes; no 1:1)", e2 && e2.rank === null && e2.rank_status === "withheld" && e2[MEASURE_KEY].value === null, e2);
  const capd = await api(db, `/api/v1/assets/${stb.id}/capitalization`);
  check("integrated", "API: /assets/{STB}/capitalization names its dated price input and carries no par figure", capd.status === 200 && !/par_value/.test(capd.text) && capd.text.includes("0.87"), capd.body?.data);
}

// ---- 2. duplicate ticker -----------------------------------------------------------------
console.log("\n── 2-duplicate-ticker");
{
  const db = new D1(MIG);
  const a = await asset(db, { ticker: "DUP" }), b = await asset(db, { ticker: "DUP" });
  for (const [x, p] of [[a, "3.5"], [b, "0.02"]]) { await price(db, x.id, T1 - H, p, "src:venue"); await price(db, x.id, T1 - H, p, "src:agg"); await supply(db, S(x.id), T1 - H, "1000" + E18, 18); }
  await publish(db, "fungible", T1, [await member(db, a, T1), await member(db, b, T1)]);
  const r = await api(db, "/api/v1/resolve?ticker=DUP", handleV1Directory);
  const cands = JSON.stringify(r?.body || {});
  check("integrated", "API: /resolve?ticker=DUP is ambiguous and lists both IDs, choosing neither", r?.status === 200 && /ambiguous/.test(cands) && cands.includes(a.id) && cands.includes(b.id), r?.body);
  const k = await api(db, "/api/v1/rankings/fungible");
  check("integrated", "API: each is priced by its own ID (3500 and 20), distinct ranks", rowOf(k.body, a.id)?.[MEASURE_KEY].value === "3500.000000" && rowOf(k.body, b.id)?.[MEASURE_KEY].value === "20.000000" && rowOf(k.body, a.id).rank !== rowOf(k.body, b.id).rank, k.body?.data);
}

// ---- 3. missing supply -----------------------------------------------------------------
console.log("\n── 3-missing-supply");
{
  const db = new D1(MIG);
  const xs = [];
  for (const [tk, p] of [["AAA", "5"], ["BBB", "3"], ["MISS", "4"]]) {
    const x = await asset(db, { ticker: tk }); xs.push(x);
    await price(db, x.id, T1 - H, p, "src:venue"); await price(db, x.id, T1 - H, p, "src:agg");
    if (tk !== "MISS") await supply(db, S(x.id), T1 - H, "100" + E18, 18);
  }
  await publish(db, "fungible", T1, await Promise.all(xs.map((x) => member(db, x, T1))));
  const r = await api(db, "/api/v1/rankings/fungible?include=all");
  const m = rowOf(r.body, xs[2].id);
  check("integrated", "API: missing supply → withheld no-attributable-supply, rank null, value null (never 0)", m && m.rank === null && m.rank_status === "withheld" && m.reason === "no-attributable-supply" && m[MEASURE_KEY].value === null, m);
  check("integrated", "API: the denominator counts it (eligible = ranked + withheld)", r.body.meta.coverage.snapshot && JSON.stringify(r.body.meta.coverage).includes("withheld"), r.body.meta.coverage);
  check("integrated", "API: neighbours unaffected (AAA 500 rank 1, BBB 300 rank 2)", rowOf(r.body, xs[0].id).rank === 1 && rowOf(r.body, xs[1].id).rank === 2);
}

// ---- 4 & 5. NFT stale floor and spam collection -------------------------------------------
console.log("\n── 4-stale-floor and 5-spam-collection");
{
  const db = new D1(MIG);
  const col = await mintRegistryId(db, "collection");
  const spam = await mintRegistryId(db, "collection");
  // A collection priced by its floor, published in the 'nft' cohort the router accepts.
  const flAt = T1 - 10 * DAY;
  const m = { ...S(col, "nft_collection"), decision: "eligible", price: { amount: "3", currency: "USD", observed_at: iso(flAt) }, supply: { base: "5000", decimals: 0, observed_at: iso(T1 - H) }, inputs: { nft: { floor_source_id: "market-a", eligible_supply_source_id: "chain" } } };
  const fresh = { ...m, price: { ...m.price, observed_at: iso(T1 - H) } };
  await publish(db, "nft", T1, [m, { ...S(spam, "nft_collection"), decision: "excluded", reason: "excluded-spam", inputs: null }], { maxAge: 3 * DAY });
  const r = await api(db, "/api/v1/rankings/nft?include=all");
  const row = rowOf(r.body, col);
  check("integrated", "API (4): a floor older than the snapshot budget is withheld stale-input, never ranked", row && row.rank === null && row.reason === "stale-input", row);
  const sp = rowOf(r.body, spam);
  check("integrated", "API (5): the spam collection is excluded with its reason and absent from ranked rows", sp && sp.rank_status === "excluded" && sp.reason === "excluded-spam");
  await publish(db, "nft", T2, [fresh], { maxAge: 3 * DAY });
  const r2 = await api(db, "/api/v1/rankings/nft");
  // #172 (owner decision, 15 Dec): own key `indicative_value`, labelled on every row.
  check("integrated", "API (#172): NFT indicative value is never published under a capitalization key",
    !(r2.text.includes(MEASURE_KEY) || r2.text.includes("circulating_market_cap")), rowOf(r2.body, col));
  const nr = rowOf(r2.body, col);
  check("integrated", "API (#172): the ranked NFT row carries indicative_value, measure 'indicative' and its label",
    nr && nr.indicative_value?.value != null && nr.indicative_value.measure === "indicative" && /not market cap/.test(nr.indicative_value.label), nr);
  check("integrated", "API (#172): snapshot meta names the NFT measure and label", r2.body.meta.coverage?.snapshot?.measure === "indicative_value" && /not market cap/.test(r2.body.meta.coverage.snapshot.label), r2.body.meta);
  // #172 A3: sales and bid depth beside the value, or why each is missing.
  const PARTS = ["executed_sales", "bid_depth"];
  check("integrated", "API (#172): a snapshot that stored no sales or bids says so on each part, with no figure",
    PARTS.every((f) => nr[f]?.status === "unavailable" && nr[f].reason === "not-recorded" && Object.keys(nr[f]).length === 4), nr);
  const seen = { id: col, contract: "0x" + "c1".repeat(20), identity: "resolved" };
  const obs = (sales, bids) => [
    { subject_id: col, kind: "floor", amount: "3", currency: "USD", observed_at: T2 - H, source: "market-a" },
    { subject_id: col, kind: "eligible", base: "5000", observed_at: T2 - H, source: "chain" },
    { subject_id: col, kind: "sales", window: "P7D", observed_at: T2 - H, source: "market-a", ...sales },
    { subject_id: col, kind: "bids", observed_at: T2 - H, source: "market-b", ...bids },
  ];
  const evidence = (sales, bids) => nftEvidence(nftRow(seen, obs(sales, bids), { asOf: T2, floorBudgetMs: 3 * DAY }));
  const full = evidence({ count: "4", volume: { amount: "10", currency: "USD" } }, { levels: [{ price: "3", quantity: "2" }, { price: "2.8", quantity: "5" }] });
  const T3 = T2 + H;
  await publish(db, "nft", T3, [{ ...fresh, inputs: { nft: full } }], { maxAge: 3 * DAY });
  const r3 = await api(db, "/api/v1/rankings/nft");
  const e3 = rowOf(r3.body, col);
  check("integrated", "API (#172): the row carries sales and bid depth with source and time",
    e3.executed_sales.count === "4" && e3.executed_sales.window === "P7D" && e3.executed_sales.volume.value === "10" && e3.bid_depth.absorbable_floor_sales === "2"
      && PARTS.every((f) => e3[f].source_id && e3[f].observed_at === iso(T2 - H)), e3);
  check("integrated", "API (#172): sales and bids do not change the indicative value (3 × 5000)", e3.indicative_value.value === "15000.000000" && nr.indicative_value.value === "15000.000000", e3.indicative_value);
  const d3 = (await api(db, `/api/v1/assets/${col}/capitalization`)).body.data;
  check("integrated", "API (#172): the collection detail serves the same two parts", PARTS.every((f) => JSON.stringify(d3[f]) === JSON.stringify(e3[f])), d3);
  check("integrated", "API (#172): an older snapshot keeps the parts it was published with",
    rowOf((await api(db, `/api/v1/rankings/nft?snapshot=${encodeURIComponent(r2.body.meta.coverage.snapshot.snapshot_id)}`)).body, col).bid_depth.reason === "not-recorded");
  const read = JSON.parse(await (await handleV1Rankings(new Request("https://defiscoring.test/api/v1/rankings/nft"), { HEALTH_DB: db }, { now: () => NOW, withheldFields: PARTS })).text()).data.find((x) => x.subject.subject_id === col);
  check("integrated", "API (#172): under a licence each part is withheld, with no figure and no zero status",
    PARTS.every((f) => read[f].status === "withheld" && read[f].reason === "licence" && Object.keys(read[f]).length === 4), read);
  const zero = evidence({ count: "0", volume: null }, { levels: [] });
  check("integrated", "evidence (#172): an observed zero is kept as zero, not as missing",
    zero.executed_sales.status === "observed-zero" && zero.executed_sales.count === "0" && zero.bid_depth.status === "observed-zero" && zero.bid_depth.absorbable_floor_sales === "0", zero);
  const old = nftEvidence(nftRow(seen, obs({ count: "4" }, {}).map((o) => (["sales", "bids"].includes(o.kind) ? { ...o, observed_at: T2 - 9 * DAY } : o)), { asOf: T2, floorBudgetMs: 3 * DAY }));
  check("integrated", "evidence (#172): an old part is stale with its date and no figure", PARTS.every((f) => old[f].status === "stale" && old[f].observed_at && !("count" in old[f]) && !("levels" in old[f])), old);
  for (const [k, x] of Object.entries({ rankingRow: [nr, e3, read, ...[zero, old].map((x) => ({ ...e3, executed_sales: x.executed_sales, bid_depth: x.bid_depth }))], capitalizationDetail: [d3] })) {
    const errs = x.flatMap((v) => validate(k, v));
    check("integrated", `schema (#172): every form of the two parts is valid in ${k}`, errs.length === 0, errs);
  }
  const cd = await api(db, `/api/v1/assets/${col}/capitalization`);
  check("integrated", "API (#172): collection capitalization detail uses indicative_value, never the cap key",
    cd?.status === 200 && cd.body.data.indicative_value?.measure === "indicative" && !cd.text.includes("circulating_market_cap"), cd?.body);
  const ch = await api(db, `/api/v1/assets/${col}/capitalization/history`);
  check("integrated", "API (#172): collection history points use indicative_value with the label",
    ch?.status === 200 && ch.body.data.length > 0 && ch.body.data.every((x) => x.indicative_value?.measure === "indicative") && !ch.text.includes("circulating_market_cap"), ch?.body);
  const wd = await handleV1Rankings(new Request(`https://defiscoring.test/api/v1/assets/${col}/capitalization`), { HEALTH_DB: db }, { now: () => NOW, withheldFields: ["indicative_value"] });
  const wb = JSON.parse(await wd.text());
  check("integrated", "API (#172): licence withholding by name applies to indicative_value", wb.data.indicative_value.value === null && wb.data.indicative_value.reason === "licence", wb.data);
  const fx = await api(db, "/api/v1/rankings/fungible");
  check("integrated", "API (#172): no fungible row carries NFT sales or bids", !/executed_sales|bid_depth/.test(fx.text));
  check("integrated", "API (#172): the fungible cohort still uses circulating_market_cap with no indicative label",
    fx.status === 200 && !fx.text.includes("indicative_value"), fx.body?.meta);
  let recErr = null;
  try {
    await recordDecision(db, { subject: S(spam, "nft_collection"), result: evaluate({ identity: "unresolved", class: "nft_collection", independent_sources: 0, supply_attributable: false, data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "SPAM", name: "Spam collection" }), decided_at: T1 - DAY, decided_by: "job:fixture", class: "nft_collection", chains: ["eip155:1"] });
  } catch (e) { recErr = String(e.message || e); }
  const ex = await api(db, "/api/v1/excluded", handleV1Directory);
  gap("#172/#168(5): the spam collection appears in /api/v1/excluded with its reason", ex?.status === 200 && ex.text.includes(spam),
    "worker/lib/inclusion.js recordDecision (#153) / worker/handlers/v1/assets.js excluded() (#157) for nft_collection subjects", { recordDecision: recErr || "ok", data: ex?.body?.data });
}

// ---- #171: real-world assets, two cohorts at issuer NAV -----------------------------------
console.log("\n── #171 real-world asset cohorts");
{
  const db = new D1(MIG);
  const fund = await mintRegistryId(db, "asset"), credit = await mintRegistryId(db, "asset"), bare = await mintRegistryId(db, "asset");
  const review = { steward_role: "rwa-steward", document_ref: "fixture://doc/statement", review_date: T1 - 30 * DAY };
  const rowFor = (id, type, supply, amount, curated) => rwaRow({ id, tokenizationType: type, typeEvidence: review }, [
    { subject_id: id, kind: "supply", observed_at: T1 - H, source: "chain", evidence: "fixture://supply", supply: { base: supply, decimals: 0 }, ...(curated ? { curated } : {}) },
    { subject_id: id, kind: "nav", observed_at: T1 - H, source: "issuer-a", evidence: "fixture://nav", navPerToken: { amount, currency: "USD" }, valuation_date: T1 - DAY, series: "daily" },
  ], { asOf: T1, navBudgetMs: 3 * DAY });
  const mem = (id, supply, amount, row) => ({ ...S(id), decision: "eligible", price: { amount, currency: "USD", observed_at: iso(T1 - DAY) }, supply: { base: supply, decimals: 0, observed_at: iso(T1 - H) }, inputs: row ? { rwa: navEvidence(row) } : null });
  const fr = rowFor(fund, "distributed", "1000", "100"), cr = rowFor(credit, "represented", "50", "2000", review);
  await publish(db, "rwa-distributed", T1, [mem(fund, "1000", "100", fr), mem(bare, "10", "1", null)], { maxAge: 3 * DAY });
  await publish(db, "rwa-represented", T1, [mem(credit, "50", "2000", cr)], { maxAge: 3 * DAY });
  const d = await api(db, "/api/v1/rankings/rwa-distributed"), p = await api(db, "/api/v1/rankings/rwa-represented");
  const f = rowOf(d.body, fund), c = rowOf(p.body, credit), b = rowOf(d.body, bare);
  check("integrated", "API (#171): two cohorts, each ranked at supply × issuer NAV and labelled so",
    f?.rwa_nav_value?.value === fr.value.value && c?.rwa_nav_value?.value === cr.value.value && [f, c].every((x) => x.rank === 1 && x.rwa_nav_value.measure === "supply-at-nav" && /not market cap/.test(x.rwa_nav_value.label)), { f, c });
  check("integrated", "API (#171): an asset is listed only in the cohort of its type", !rowOf(p.body, fund) && !rowOf(d.body, credit));
  check("integrated", "API (#171): never under a capitalization key, on the ranking, detail or history",
    ![d.text, p.text, ...(await Promise.all(["", "/history"].map((x) => api(db, `/api/v1/assets/${fund}/capitalization${x}?cohort=rwa-distributed`)))).map((r) => { if (r.status !== 200) throw new Error("status " + r.status); return r.text; })].some((t) => t.includes("circulating_market_cap")));
  check("integrated", "API (#171): the snapshot names one measure and its label", [d, p].every((r) => r.body.meta.coverage.snapshot.measure === "rwa_nav_value" && /not market cap/.test(r.body.meta.coverage.snapshot.label)));
  check("integrated", "API (#171): each row gives the type, the NAV's valuation date, series, source and age",
    f.valuation.tokenization_type === "distributed" && f.valuation.nav_valuation_date === iso(T1 - DAY) && f.valuation.nav_age_s === DAY / 1000 && f.valuation.nav_source_id === "issuer-a" && f.valuation.nav_series === "daily", f.valuation);
  check("integrated", "API (#171): a curated value shows the steward's role, document and review date, and no name",
    Object.keys(c.valuation.supply_review).sort().join() === "document_ref,reviewed_at,steward_role" && c.valuation.supply_review.steward_role === "rwa-steward" && c.valuation.supply_review.reviewed_at === iso(T1 - 30 * DAY) && c.valuation.type_review && f.valuation.supply_review === null, c.valuation);
  check("integrated", "API (#171): a row stored without NAV evidence says not-recorded", b.valuation === null && b.valuation_reason === "not-recorded", b);
  const one = (await api(db, `/api/v1/assets/${fund}/capitalization?cohort=rwa-distributed`)).body.data;
  const hist = (await api(db, `/api/v1/assets/${fund}/capitalization/history?cohort=rwa-distributed`)).body.data;
  check("integrated", "API (#171): the detail serves the same value and evidence", one.rwa_nav_value.value === f.rwa_nav_value.value && JSON.stringify(one.valuation) === JSON.stringify(f.valuation), one);
  const errs = [...[f, c, b].flatMap((x) => validate("rankingRow", x)), ...validate("capitalizationDetail", one), ...hist.flatMap((x) => validate("historyPoint", x))];
  check("integrated", "schema (#171): rows, detail and history validate", hist.length === 1 && errs.length === 0, errs);
  check("integrated", "schema (#171): a row with two measure keys is refused",
    validate("rankingRow", { ...f, circulating_market_cap: { value: "1", unit: "USD", reason: null, cap_status: "computed" } }).length > 0);
  const gone = await api(db, "/api/v1/rankings/rwa");
  check("integrated", "API (#171): there is no single rwa cohort", gone.status === 404, gone.status);
}

// ---- 6. delisting ------------------------------------------------------------------------
console.log("\n── 6-delisting");
{
  const db = new D1(MIG);
  const d = await asset(db, { ticker: "DLST" }), k = await asset(db, { ticker: "KEEP" });
  for (const x of [d, k]) for (const t of [T1 - H, T2 - H]) { await price(db, x.id, t, "7", "src:venue"); await price(db, x.id, t, "7", "src:agg"); await supply(db, S(x.id), t, (x === d ? "42000" : "100") + E18, 18); }
  for (const x of [d, k]) await recordDecision(db, { subject: S(x.id), result: evaluate({ identity: "resolved", class: "protocol_token", independent_sources: 3, supply_attributable: true, data_age_s: 3600, duplicate_of: null, licence_restricted: false, symbol: "TKN", name: "Token" }), decided_at: T1 - DAY, decided_by: "job:fixture", class: "protocol_token", chains: ["eip155:1"] });
  await publish(db, "fungible", T1, [await member(db, d, T1), await member(db, k, T1)]);
  const T1ID = `rsn:fungible:${iso(T1)}:r1`;
  const before = await api(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`, handleV1Rankings, T1 + 2 * H);
  await lifecycle(db, "delist", { assetId: d.id, effectiveAt: T1 + 6 * H }, T1 + 6 * H);
  // FIXTURE-ONLY: the assembler maps a delisted registry status to a tombstoned member.
  await publish(db, "fungible", T2, [await member(db, d, T2, { decision: "tombstoned", reason: "delisted" }), await member(db, k, T2)]);
  const after = await api(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`);
  check("integrated", "API: the T1 snapshot is byte-identical before and after the delisting and the T2 publication", before.text === after.text && rowOf(after.body, d.id)?.rank === 1, [before.status, after.status]);
  const cur = await api(db, "/api/v1/rankings/fungible?include=all");
  const r = rowOf(cur.body, d.id);
  check("fixture-only", "API: in the T2 snapshot DLST leaves the ranking as tombstoned:delisted (assembler mapping)", r && r.rank === null && r.rank_status === "tombstoned" && r.reason === "delisted", r);
  const one = await api(db, `/api/v1/assets/${d.id}`, handleV1Directory);
  check("integrated", "API: /api/v1/assets/{DLST} answers 200 with status delisted (ID still resolves)", one?.status === 200 && JSON.stringify(one.body.data).includes('"delisted"'), one?.body?.data);
  const hist = await api(db, `/api/v1/assets/${d.id}/capitalization/history`);
  check("integrated", "API: capitalization history keeps the T1 point (dated history, not deleted)", hist.status === 200 && JSON.stringify(hist.body.data).includes(iso(T1)), hist.body?.data);
}

// ---- 7. cross-chain stablecoin ------------------------------------------------------------
console.log("\n── 7-cross-chain-stablecoin");
{
  const db = new D1(MIG);
  const x = await asset(db, { ticker: "XSTB", legs: [{ chain: "1", decimals: 6 }, { chain: "10", decimals: 6 }, { chain: "8453", decimals: 18 }, { chain: "56", decimals: 18 }] });
  const [l1, l2, l3, br] = x.deps;
  const relT = T1 - 10 * DAY;
  await addRelationship(db, { kind: "bridged_from", fromId: br.id, toId: l1.id, validFrom: relT }, prov(relT, "bridge"), { reason: "bridge escrow", eventKey: "capapi#bridge" });
  const rels = (await db.prepare("SELECT kind, from_id, to_id, ratio, state, valid_from, valid_to, evidence_locator FROM registry_relationships").all()).results;
  const at = T1 - H;
  await supply(db, S(l1.id, "deployment"), at, "1000000" + E6, 6, "src:chain");
  await supply(db, S(l2.id, "deployment"), at, "250000" + E6, 6, "src:chain");
  await supply(db, S(l3.id, "deployment"), at, "125000" + E18, 18, "src:chain");
  await supply(db, S(br.id, "deployment"), at, "40000" + E18, 18, "src:chain");
  // Escrow is recorded as the bridged leg's own fixture observation (no #160 measure for escrow yet).
  const escrow = { subject_id: br.id, measure: "escrow", base: "40000" + E6, decimals: 6, observed_at: at, status: "observed" };
  await price(db, x.id, at, "0.999", "src:venue"); await price(db, x.id, at, "0.999", "src:agg");
  const mem = await member(db, x, T1, { cls: "stablecoin", depSupply: true, nettingRelationships: rels, extraLegObs: [escrow] });
  check("integrated", "netting over registry rows (real #150 relationship, real #160 per-deployment supply): bridged leg excluded, escrow reconciled",
    mem.inputs.netting_status === "netted" && mem.inputs.netted.some((l) => l.deployment_id === br.id && l.leg === "bridged" && !l.counted), mem.inputs);
  await publish(db, "fungible", T1, [mem]);
  const r = rowOf((await api(db, "/api/v1/rankings/fungible")).body, x.id);
  check("integrated", "API: cap = native legs only × 0.999 = 1373625.000000 (bridged 40,000 not double counted)", r?.[MEASURE_KEY]?.value === "1373625.000000", r);
  const c = await api(db, `/api/v1/assets/${x.id}/capitalization`);
  const legs = c.body?.data?.representations_netted || [];
  check("integrated", "API: /assets/{XSTB}/capitalization lists the excluded bridged leg with its reason (representations_netted)",
    legs.some((l) => l.deployment_id === br.id && l.leg === "bridged" && l.reason === "bridged-representation-of-escrowed-supply"), legs);
  const sum = legs.filter((l) => l.counted).reduce((acc, l) => acc + BigInt(l.supply.base) * 10n ** BigInt(18 - l.supply.decimals), 0n);
  check("fixture-only", "API: per-chain legs in representations_netted sum to the asset's counted supply (leg content written by the fixture assembler)",
    sum === 1375000n * 10n ** 18n, sum.toString());
  // Unreconciled policy. The owner decided on withhold (#164 rules 1.1.0, matching
  // #165 FLAG_REASONS). With an older #164 kernel ('flag') this stays a named gap.
  const short = { ...escrow, base: "30000" + E6 };
  const memU = await member(db, x, T1, { cls: "stablecoin", depSupply: true, nettingRelationships: rels, extraLegObs: [short] });
  const bU = await buildSnapshot({ cohort_id: "fungible", snapshot_at: iso(T1), max_observation_age_s: 86400, policies: POLICIES, crawl: { complete: true }, members: [memU] });
  if (UNRECONCILED_POLICY === "withhold") {
    check("integrated", `unreconciled bridge (escrow 30,000 < minted 40,000): #164 ${NETTING_RULES_VERSION} withholds and #165 withholds as unreconciled-representation — one policy`,
      memU.inputs.netting_status === "unreconciled" && !memU.supply && bU.rows[0].row_status === "withheld" && bU.rows[0].reason === "unreconciled-representation", { netting: memU.inputs.netting_status, row: bU.rows[0] });
  } else {
    gap(`#164/#165: an unreconciled bridge follows one policy (#164 ${NETTING_RULES_VERSION}: ${UNRECONCILED_POLICY}; #165: withheld unreconciled-representation)`,
      bU.rows[0].row_status === "ranked", "#164 rules 1.1.0 (withhold) not in this tree: worker/lib/supply-netting.js (session 09, PR #420)", bU.rows[0]);
  }
}

// ---- 8. rank replay ----------------------------------------------------------------------
console.log("\n── 8-rank-replay");
{
  const db = new D1(MIG);
  const xs = [];
  for (const [tk, p, s] of [["TIEA", "2", "3000"], ["TIEB", "1", "6000"], ["OTH", "5", "10"]]) {
    const x = await asset(db, { ticker: tk }); xs.push(x);
    await price(db, x.id, T1 - H, p, "src:venue"); await price(db, x.id, T1 - H, p, "src:agg"); await supply(db, S(x.id), T1 - H, s + E18, 18);
  }
  const { input, built } = await publish(db, "fungible", T1, await Promise.all(xs.map((x) => member(db, x, T1))));
  const T1ID = `rsn:fungible:${iso(T1)}:r1`;
  const first = await api(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`);
  // A restatement arrives after T1.
  await supply(db, S(xs[0].id), T1 + 3 * H, "3100" + E18, 18);
  const again = await api(db, `/api/v1/rankings/fungible?snapshot=${encodeURIComponent(T1ID)}`);
  check("integrated", "API: a snapshot read by id is byte-identical after a later restatement", first.text === again.text);
  const asof = await api(db, `/api/v1/rankings/fungible?as_of=${encodeURIComponent(iso(T1 + 2 * H))}`);
  check("integrated", "API: ?as_of= after T1 returns the T1 snapshot", asof.body?.meta?.coverage?.snapshot?.snapshot_id === T1ID, asof.body?.meta?.coverage?.snapshot);
  const rebuilt = await member(db, xs[0], T1);
  const rp = await replaySnapshot({ input: { ...input, members: [rebuilt, ...input.members.slice(1)] }, header: built.header, rows: built.rows });
  check("integrated", "replay from archived inputs (assembler re-run as of T1 over the stored rows) reproduces the content hash", rp.match === true, rp.diff);
  const planted = await replaySnapshot({ input: { ...input, members: input.members.map((m) => (m.subject_id === xs[2].id ? { ...m, supply: { ...m.supply, base: "11" + E18 } } : m)) }, header: built.header, rows: built.rows });
  const changedIds = JSON.stringify(planted.diff || {});
  check("integrated", "a planted input change is detected and localized to the changed subject", planted.match === false && changedIds.includes(xs[2].id) && !changedIds.includes(xs[0].id), planted.diff);
  const tie = [rowOf(first.body, xs[0].id), rowOf(first.body, xs[1].id)];
  check("integrated", "API: an exact tie (6000 = 6000) is flagged and ordered by subject id", tie.every((t) => t.tie === true) && ((xs[0].id < xs[1].id) === (tie[0].rank < tie[1].rank)), tie);
}

// ---- 9. reorder and replay at the API stage (#168) -----------------------------------------
// The depeg world is rebuilt with its observation events in input order, in
// three seeded shuffles, and with every event delivered twice. Ids are random
// and a replayed event writes a second row, so the comparison is over what the
// API publishes: per ticker the rank, status, tie, cap value and reason, and
// for each cited input its source, observation time and value. A mutant world
// (one price changed) must differ, so the comparison is not vacuous.
console.log("\n── 9-reorder-replay (API stage)");
{
  const seeded = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const shuffle = (xs, seed) => { const r = seeded(seed), a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  async function depegWorld({ order = (e) => e, twice = false, stbT2 = "0.8700" } = {}) {
    const db = new D1(MIG);
    const stb = await asset(db, { ticker: "STB", legs: [{ chain: "1", decimals: 6 }] });
    const nbr = await asset(db, { ticker: "NBR", legs: [{ chain: "1", decimals: 6 }] });
    const eur = await asset(db, { ticker: "EURX" });
    const events = [];
    for (const [t, p] of [[T1 - H, "1.0000"], [T2 - H, stbT2]]) for (const src of ["src:venue", "src:agg"]) events.push(() => price(db, stb.id, t, p, src));
    for (const t of [T1 - H, T2 - H]) {
      for (const src of ["src:venue", "src:agg"]) events.push(() => price(db, nbr.id, t, "1", src));
      events.push(() => supply(db, S(stb.id), t, "1000000" + E6, 6), () => supply(db, S(nbr.id), t, "900000" + E6, 6));
      events.push(() => price(db, eur.id, t, "2", "src:venue", "EUR"), () => supply(db, S(eur.id), t, "500" + E18, 18));
    }
    for (const e of order(events)) { await e(); if (twice) await e(); }
    for (const at of [T1, T2]) await publish(db, "fungible", at, [await member(db, stb, at, { cls: "stablecoin" }), await member(db, nbr, at), await member(db, eur, at)]);
    const tickers = { [stb.id]: "STB", [nbr.id]: "NBR", [eur.id]: "EURX" };
    const obs = (kind, id) => id ? db.db.prepare(`SELECT source_id, observed_at, ${kind === "price" ? "price" : "amount_base"} AS v FROM ${kind}_observations WHERE obs_id = ?`).get(id) : null;
    const view = async (url) => {
      const r = await api(db, url);
      return { status: r.status, rows: r.body.data.map((x) => ({ t: tickers[x.subject.subject_id], rank: x.rank, st: x.rank_status, tie: x.tie, prev: x.previous_rank,
        cap: x[MEASURE_KEY], reason: x.reason, price: obs("price", x.inputs.price_obs_id), supply: obs("supply", x.inputs.supply_obs_id),
        src: [x.inputs.price_source_id, x.inputs.price_observed_at, x.inputs.supply_source_id, x.inputs.supply_observed_at] })) };
    };
    return JSON.stringify([await view("/api/v1/rankings/fungible?include=all"),
      await view(`/api/v1/rankings/fungible?include=all&snapshot=${encodeURIComponent(`rsn:fungible:${iso(T1)}:r1`)}`)]);
  }
  const base = await depegWorld();
  const variants = [
    ["seeded shuffle 168", { order: (e) => shuffle(e, 168) }],
    ["seeded shuffle 7", { order: (e) => shuffle(e, 7) }],
    ["reversed", { order: (e) => [...e].reverse() }],
    ["every event delivered twice", { twice: true }],
    ["shuffled and delivered twice", { order: (e) => shuffle(e, 42), twice: true }],
  ];
  for (const [label, opts] of variants) {
    const got = await depegWorld(opts);
    check("integrated", `API reorder/replay: ${label} publishes the same ranks, statuses, caps and cited inputs as input order`, got === base, { base: base.slice(0, 300), got: got.slice(0, 300) });
  }
  const mutant = await depegWorld({ stbT2: "0.8600" });
  check("integrated", "API reorder/replay mutant: one changed price (0.86) changes the published view, so the comparison is not vacuous", mutant !== base && mutant.includes("860000.000000"));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nModes: integrated ${tally.integrated}, fixture-only ${tally["fixture-only"]}, gap ${tally.gap} (${gaps.filter((g) => !g.holds).length} open)`);
for (const g of gaps.filter((x) => !x.holds)) console.log(`  open gap: ${g.name}\n            owner: ${g.owner}`);
console.log(`${results.length - failed}/${results.length} passed`);
// One result line (#593): a gap that now holds prints a PASS line, so it counts as a passed check.
suiteResult(results.length - failed + gaps.filter((g) => g.holds).length, failed);
process.exit(failed ? 1 : 0);
