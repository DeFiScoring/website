/* NFT-collection class slice (#192): raw and wash-filtered sales, bid depth at three quantities,
 * floor never read, collection-versus-token boundary, exclusions, gate artifacts. Synthetic only.
 * Standalone: `node test/class-nft.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { registerFamily, registerVersion, transition, registerLegacyModels } from "../worker/lib/model-registry.js";
import {
  NEGATIVE_FIXTURE_KINDS, recordArtifact, gateMissing, gateFor,
  cardProblems, exclusionsProblems, hierarchyProblems, fixturesProblems, confidenceProblems,
} from "../worker/lib/class-gate.js";
import { decide } from "../worker/lib/asset-bands.js";
import {
  DIMENSIONS, COMMON_KEY_OF, NOT_APPLICABLE, WASH_FILTERS, COLLECTION_STATEMENT, INDICATIVE_LABEL, dedupeSales, BID_METHODS, isItemBid,
  washFilter, bidDepth, holderConcentration, floorView, holdingsFigure, evaluateNftCollection, toDecideInput, unsetThresholds,
} from "../worker/lib/class-nft.js";
import { FIXTURES, FIXTURE_PARAMS, DECIDE_PARAMS, AS_OF, healthy, WASH_HAND } from "./fixtures/class-nft/collections.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const ART = JSON.parse(read("docs/models/classes/nft/artifacts.json"));
const DRAFT = JSON.parse(read("docs/models/classes/nft/params.draft.json"));
const CARD = read("docs/models/cards/nft-collection.md");

function run(dossier, params = FIXTURE_PARAMS) {
  const ev = evaluateNftCollection(dossier, params, { as_of: AS_OF });
  const inp = toDecideInput(ev, { as_of: AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 });
  return { ev, dec: inp && decide(inp, DECIDE_PARAMS) };
}
function meets(e, { ev, dec }) {
  const bad = [];
  if (e.subject_state && ev.subject_state !== e.subject_state) bad.push(["subject_state", ev.subject_state, ev.reason]);
  if (e.reason && !e.decision && ev.reason !== e.reason) bad.push(["reason", ev.reason]);
  if (e.reason_code && ev.reason_code !== e.reason_code) bad.push(["reason_code", ev.reason_code]);
  if (e.decision === "rated" && dec?.state !== "rated") bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.decision === "not_rated" && (!dec || dec.state === "rated" || !dec.reasons.includes(e.reason))) bad.push(["decision", dec?.state, dec?.reasons]);
  if (e.band && dec?.overall?.band !== e.band) bad.push(["band", dec?.overall?.band, ev.dimensions]);
  if (e.confidence && ev.confidence_level !== e.confidence) bad.push(["confidence", ev.confidence_level]);
  if (e.factor && ev.factors[e.factor.key]?.state !== e.factor.state) bad.push(["factor", ev.factors[e.factor.key]?.state]);
  if ("filtered_volume" in e && ev.factors.sales_activity?.filtered?.volume !== e.filtered_volume) bad.push(["filtered_volume", ev.factors.sales_activity?.filtered?.volume]);
  if ("raw_volume" in e && ev.factors.sales_activity?.raw?.volume !== e.raw_volume) bad.push(["raw_volume", ev.factors.sales_activity?.raw?.volume]);
  if (e.floor && !Object.entries(e.floor).every(([k, v]) => ev.display?.floors?.[0]?.[k] === v)) bad.push(["floor", ev.display?.floors]);
  return bad;
}

// ── 1. fixtures ─────────────────────────────────────────────────────────────
const outcome = new Map();
for (const f of FIXTURES) {
  const r = run(f.dossier);
  const bad = meets(f.expect, r);
  outcome.set(f.id, { ...r, ok: !bad.length });
  check(`fixture ${f.id} (${f.kind}): ${f.note}`, !bad.length, bad);
}

// ── 2. wash sensitivity ─────────────────────────────────────────────────────
{
  const w = outcome.get("wash_pair").ev.factors.sales_activity;
  check("wash fixture: raw and filtered volume match the hand-computed figures exactly", w.raw.volume === WASH_HAND.raw_volume && w.filtered.volume === WASH_HAND.filtered_volume);
  check("wash fixture: every ping-pong leg is flagged circular", w.flagged.circular_flow === WASH_HAND.circular_flagged);
  check("every sales feature is published raw and filtered", ["trades", "volume", "median_price", "tokens_traded", "supply_share_traded", "last_sale"].every((k) => k in w.raw && k in w.filtered));
  const m = outcome.get("minor_wash").ev.factors.sales_activity;
  check("each published filter catches its own case", WASH_FILTERS.every((k) => k === "circular_flow" || m.flagged[k] === 1) && Math.abs(m.gap - 1 / 9) < 1e-12, m.flagged);
  check("a large gap withholds; a smaller one only lowers confidence", outcome.get("wash_pair").dec.state !== "rated" && outcome.get("minor_wash").dec.state === "rated" && outcome.get("minor_wash").ev.notes.includes("wash_gap_lowers_confidence"));
  const one = washFilter([{ t: AS_OF, token_id: 1, price: 2, buyer: "a", seller: "b", venue: "v", fee: 0.1 }, { t: AS_OF, token_id: 1, price: 2, buyer: "c", seller: "a", venue: "v", fee: 0.1 }], FIXTURE_PARAMS.wash);
  check("an ordinary resale (A→B, then A buys from C) is not circular", one.kept.length === 2);
  // A circle through four addresses, then a genuine buyer: worked by hand, the four legs go and the last sale stays.
  const day = (d) => new Date(Date.parse(AS_OF) - (20 - d) * 864e5).toISOString(), sale = (d, seller, buyer, price = 2) => ({ t: day(d), token_id: 9, price, buyer, seller, venue: "v", fee: 0.1 });
  const ring = [sale(1, "a", "b"), sale(2, "b", "c"), sale(3, "c", "d"), sale(4, "d", "a"), sale(5, "a", "x", 7)], P4 = (n) => ({ ...FIXTURE_PARAMS.wash, circle_max_sales: n });
  const four = washFilter(ring, P4(4));
  check("a circle through four addresses is circular on every leg, in any record order", four.flagged.circular_flow === 4 && four.kept.length === 1 && four.kept[0].price === 7 && washFilter([...ring].reverse(), P4(4)).flagged.circular_flow === 4);
  check("a circle longer than the limit is not flagged, and the limit has no default", washFilter(ring, P4(3)).flagged.circular_flow === 0 && unsetThresholds({ ...FIXTURE_PARAMS, wash: P4(null) }).join() === "wash.circle_max_sales");
  check("a chain that never comes back is not circular", washFilter(ring.slice(0, 3), P4(4)).flagged.circular_flow === 0);
  const lowFee = washFilter([{ t: AS_OF, token_id: 1, price: 0.5, buyer: "a", seller: "b", venue: "v", fee: 0 }], FIXTURE_PARAMS.wash);
  check("a zero fee below the price floor of the rule is not flagged", lowFee.kept.length === 1);
}

// ── 3. bids, floor and the collection/token boundary ───────────────────────
{
  const d = outcome.get("healthy").ev.factors.bid_depth.depth;
  check("bid depth is reported at no fewer than three quantities", d.length >= 3 && JSON.stringify(d.map((x) => x.quantity)) === JSON.stringify(FIXTURE_PARAMS.bids.quantities));
  check("bid depth walks the book best first", JSON.stringify(bidDepth([{ price: 1, quantity: 2 }, { price: 3, quantity: 1 }], [1, 2, 3, 4]).map((x) => x.value)) === JSON.stringify([3, 4, 5, null]));
  const thin = outcome.get("thin_bids").ev.factors.bid_depth;
  check("depth below a quantity is insufficient_depth, never filled from the floor", thin.depth.find((x) => x.quantity === 5).state === "insufficient_depth" && thin.depth.find((x) => x.quantity === 1).state === "assessed");
  // the ask floor is never read for severity
  const base = run(healthy()).ev.dimensions;
  const floors = [[], [{ source: "s", as_of: AS_OF, floor: 0 }], [{ source: "s", as_of: AS_OF, floor: 1e9 }]];
  check("changing the ask floor never changes any dimension", floors.every((f) => JSON.stringify(run(healthy("col_healthy", { floor_observations: f })).ev.dimensions) === JSON.stringify(base)));
  check("ask-only collection: bids observed none, never substituted by its floor of 100", outcome.get("ask_only").ev.factors.bid_depth.depth.every((x) => x.value === null));
  const zero = outcome.get("zero_floor_with_sales").ev.display.floors;
  check("a provider floor of 0 beside executed sales is unavailable, never an observed zero", zero[0].state === "unavailable" && zero[0].floor === null && zero[1].state === "assessed");
  const zeroNoSales = floorView([{ source: "p", as_of: AS_OF, floor: 0 }], { has_sales: false, as_of: AS_OF, max_age_days: 2 });
  check("a floor of 0 without sales is shown as the source's figure, labelled indicative", zeroNoSales[0].state === "assessed" && zeroNoSales[0].label.startsWith(INDICATIVE_LABEL));
  check("every shown floor carries the indicative, collection-level label", FIXTURES.flatMap((f) => outcome.get(f.id).ev.display?.floors || []).filter((x) => x.floor !== null).every((x) => x.label?.startsWith(INDICATIVE_LABEL)));
  check("every output states it is collection-level", FIXTURES.every((f) => outcome.get(f.id).ev.scope === "collection" && outcome.get(f.id).ev.statement === COLLECTION_STATEMENT));
  const keys = [];
  (function walk(o) { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v); } })(FIXTURES.map((f) => outcome.get(f.id).ev));
  check("no output field presents a token-level value", !keys.some((k) => /token_(value|price)|rarity|trait_value|item_value/i.test(k)));
  const h = holdingsFigure(3, 2.1);
  check("holdings figure is count × collection figure, labelled indicative and collection-level", Math.abs(h.value - 6.3) < 1e-12 && h.label.startsWith(INDICATIVE_LABEL) && h.statement === COLLECTION_STATEMENT);
  check("holdings figure without a collection figure is not available, never zero", holdingsFigure(3, null).value === null);
  check("marketplace verification is recorded as one source's opinion", outcome.get("healthy").ev.display.marketplace_verification.every((v) => v.kind === "source_opinion"));
  check("fungible-token dimensions are not applicable, not scored", JSON.stringify(outcome.get("healthy").ev.not_applicable) === JSON.stringify(NOT_APPLICABLE) && !outcome.get("healthy").ev.dimensions.some((x) => NOT_APPLICABLE.includes(x.key)));
}

// ── 4. concentration, dormancy, unknowns ────────────────────────────────────
{
  const c = holderConcentration([{ holder: "e", count: 900, kind: "escrow" }, { holder: "s", count: 50, kind: "staking" }, { holder: "b", count: 10, kind: "bridge" }, { holder: "x", count: 30, kind: "eoa" }, { holder: "y", count: 10, kind: "eoa" }]);
  check("escrow, staking and bridge holders are excluded from concentration", c.top_share === 0.75 && c.items_excluded === 960 && c.unique_holders === 2);
  check("no countable holders is unavailable, not zero concentration", holderConcentration([{ holder: "e", count: 5, kind: "escrow" }]) === null);
  const ask = outcome.get("ask_only").ev.factors.sales_activity;
  check("no sale in the window is observed_none, dated, and never favourable", ask.state === "observed_none" && /window to 2026-12-01/.test(ask.statement) && outcome.get("ask_only").dec.overall.band === "severe");
  const noSupply = run(healthy("col_nosupply", { supply: undefined }));
  check("unknown supply makes sales insufficient, never zero share", noSupply.ev.factors.sales_activity.state === "insufficient");
  const unknownCtl = run(healthy("col_ctl", { metadata: { source: "s", as_of: AS_OF, storage: "onchain", controller: "unknown" } }));
  check("an unknown metadata controller is insufficient, never 'none'", unknownCtl.ev.factors.metadata_mutability.state === "insufficient");
  check("dimensions map to #177 common keys", DIMENSIONS.every((k) => typeof COMMON_KEY_OF[k] === "string"));
}

// ── 5. thresholds and draft ─────────────────────────────────────────────────
{
  check("every threshold in the module is listed when absent", unsetThresholds({}).length === 25);
  check("fixture params set every threshold", unsetThresholds(FIXTURE_PARAMS).length === 0);
  check("fewer than three bid quantities is an unset threshold", unsetThresholds({ ...FIXTURE_PARAMS, bids: { ...FIXTURE_PARAMS.bids, quantities: [1, 5] } }).includes("bids.quantities"));
  const leaves = [];
  (function walk(o) { for (const v of Object.values(o)) { if (v && typeof v === "object") walk(v); else leaves.push(v); } })(DRAFT.params);
  check("draft params leave every threshold null", leaves.length > 0 && leaves.every((v) => v === null));
  const d = run(healthy("draft"), DRAFT.params);
  check("draft params abstain with class_model_not_ready, listing every unset threshold", d.ev.subject_state === "withheld" && d.ev.reason === "class_model_not_ready" && d.ev.unset.length === 25 && d.dec === null);
  check("draft declares the dimensions of the module", JSON.stringify(DRAFT.dimensions) === JSON.stringify(DIMENSIONS));
  const g = decide(toDecideInput(outcome.get("healthy").ev, { as_of: AS_OF, gate_passed: false, model_state: "shadow", coverage: 1, sources: 3, history_days: 60 }), DECIDE_PARAMS);
  check("gate not passed → decide() withholds with class_model_not_ready", g.state !== "rated" && g.reasons.includes("class_model_not_ready"));
}

// ── 6. gate artifacts ───────────────────────────────────────────────────────
const tally = (k) => { const xs = FIXTURES.filter((f) => f.kind === k); const passed = xs.filter((f) => outcome.get(f.id).ok).length; return { count: xs.length, passed, failed: xs.length - passed }; };
const fixturesArtifact = { positive: tally("positive"), negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, tally(k)])) };
check("card passes the #186 card check", cardProblems({ markdown: CARD }).length === 0, cardProblems({ markdown: CARD }));
check("card states the collection-versus-token boundary in its first section", /## Coverage\n[^#]*does not describe the value or risk of any individual token/.test(CARD));
check("exclusions, source hierarchy and confidence rules pass",
  !exclusionsProblems(ART.exclusions).length && !hierarchyProblems(ART.source_hierarchy).length && !confidenceProblems(ART.confidence_rules).length,
  [exclusionsProblems(ART.exclusions), hierarchyProblems(ART.source_hierarchy), confidenceProblems(ART.confidence_rules)]);
check("fixtures artifact derived from results passes", fixturesProblems(fixturesArtifact).length === 0, fixturesProblems(fixturesArtifact));
{
  const table = Object.fromEntries([...CARD.matchAll(/^\| (\w+) \| (\d+) \| (\d+) \| (\d+) \|$/gm)].map((m) => [m[1], { count: +m[2], passed: +m[3], failed: +m[4] }]));
  const expected = { positive: fixturesArtifact.positive, ...fixturesArtifact.negative, behaviour: tally("behaviour") };
  check("card fixture table matches the fixture results", Object.keys(table).length === 8 && Object.entries(table).every(([k, v]) => JSON.stringify(v) === JSON.stringify(expected[k])), { table, expected });
}
check("every exclusion id is named in the card", ART.exclusions.items.every((e) => CARD.includes("`" + e.id + "`")));
check("every exclusion reason the module gives is in the artifact",
  FIXTURES.map((f) => outcome.get(f.id).ev).filter((e) => e.subject_state === "excluded").every((e) => ART.exclusions.items.some((x) => x.id === e.reason && x.reason_code === e.reason_code)));
check("source hierarchy covers every dimension and the floor", [...DIMENSIONS, "ask_floor"].every((k) => ART.source_hierarchy.features.some((f) => f.feature === k)));
{
  const T0 = "2026-12-10T00:00:00.000Z";
  const db = new D1(path.join(root, "migrations"));
  await registerLegacyModels(db, T0);
  await registerFamily(db, { family_id: "nft-collection-risk", quantity: "risk_severity", description: "#192 draft", outside_gate: 0 }, T0);
  const v = await registerVersion(db, { family_id: "nft-collection-risk", version: "0.1.0-draft", class_label: "nft_collection", subject_types: ["asset"], params: DECIDE_PARAMS, author_role: "risk_research", card_ref: "docs/models/cards/nft-collection.md" }, T0);
  await transition(db, v.version_id, "shadow", { actor_role: "model_owner", reason: "draft", at: T0 });
  const content = { model_card: { markdown: CARD }, exclusions: ART.exclusions, source_hierarchy: ART.source_hierarchy, fixtures: fixturesArtifact, confidence_rules: ART.confidence_rules };
  for (const [k, c] of Object.entries(content)) await recordArtifact(db, v.version_id, k, c, { author_role: "risk_research", at: T0 });
  const missing = await gateMissing(db, v.version_id);
  check("all five artifacts pass structurally; only reviewer sign-off is missing", missing.length === 5 && missing.every((m) => m.endsWith("(no reviewer sign-off)")), missing);
  let err = null;
  try { await transition(db, v.version_id, "canary", { actor_role: "model_owner", reason: "attempt", at: T0, gate: gateFor(db) }); } catch (e) { err = e; }
  check("promotion refused while the gate is not passed", err?.code === "gate_not_passed", err?.message);
}
check("card claims no price view, valuation or safety", !/price target|fair value is|\bis safe\b|worth \$/i.test(CARD));

// ── S05-056: token-level observations stay out of the collection rating ──
{
  const ev = (d) => evaluateNftCollection(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const base = ev(healthy("col_tl"));
  const withItem = ev(healthy("col_tl", { bids: { ...healthy("x").bids, levels: [...healthy("x").bids.levels,
    { price: 50, quantity: 30, token_id: "7" }, { price: 40, quantity: 30, trait: "gold" }, { price: 30, quantity: 30, scope: "item" }] } }));
  const dim = (e) => JSON.stringify(e.dimensions.find((d) => d.key === "bid_depth"));
  check("S05-056: offers on one token, a trait or an item scope do not count as collection depth",
    dim(withItem) === dim(base) && JSON.stringify(withItem.factors.bid_depth.depth) === JSON.stringify(base.factors.bid_depth.depth) && withItem.factors.bid_depth.item_bids_excluded === 3, withItem.factors.bid_depth);
  check("S05-056: a level marked collection scope is collection depth", !isItemBid({ price: 1, quantity: 1, scope: "collection" }) && isItemBid({ price: 1, quantity: 1, token_id: 0 }));
  const onlyItem = ev(healthy("col_ti", { bids: { ...healthy("x").bids, levels: [{ price: 50, quantity: 30, token_id: "7" }] } }));
  check("S05-056: a book holding only item offers is \"no executable collection bid\", not deep", onlyItem.factors.bid_depth.state === "observed_none", onlyItem.factors.bid_depth);
}

// ── S05-058: bid depth states size, age and observation method ────────────
{
  const ev = (d) => evaluateNftCollection(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const b = ev(healthy("col_bm")).factors.bid_depth;
  check("S05-058: bid depth is reported per size with the method, observation time and age",
    b.depth.map((x) => x.quantity).join() === FIXTURE_PARAMS.bids.quantities.join() && b.method === "order_book_snapshot" && b.observed_at === healthy("x").bids.as_of &&
    b.age_seconds === (Date.parse(AS_OF) - Date.parse(healthy("x").bids.as_of)) / 1000, b);
  const un = ev(healthy("col_bu", { bids: { ...healthy("x").bids, method: undefined } }));
  check("S05-058: an unstated method is published as null, noted, and lowers confidence",
    un.factors.bid_depth.method === null && un.notes.includes("bid_depth_method_unstated") && un.confidence_level !== ev(healthy("col_bm")).confidence_level, { f: un.factors.bid_depth.method, c: un.confidence_level });
  const odd = ev(healthy("col_bo", { bids: { ...healthy("x").bids, method: "floor_price" } }));
  check("S05-058: a method outside the list (e.g. a floor price) is not accepted as a bid observation method", odd.factors.bid_depth.method === null && odd.notes.includes("bid_depth_method_unstated") && BID_METHODS.join() === "order_book_snapshot,marketplace_offers_api");
  const none = ev(healthy("col_bn", { bids: { ...healthy("x").bids, levels: [] } }));
  check("S05-058: \"no executable bid\" also carries the method and age", none.factors.bid_depth.state === "observed_none" && none.factors.bid_depth.method === "order_book_snapshot" && Number.isFinite(none.factors.bid_depth.age_seconds));
}

// ── S05-059: sparse or sampled holder data ─────────────────────────────────
{
  const ev = (d) => evaluateNftCollection(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const full = ev(healthy("col_hf"));
  const fc = full.factors.ownership_concentration;
  check("S05-059: holder data covering the whole supply is a census: coverage 1, nothing unseen, confidence not lowered for it",
    fc.supply_coverage === 1 && fc.items_unseen === 0 && fc.top_share_upper_bound === fc.top_share && !full.notes.includes("holder_coverage_partial"), fc);
  // Only 300 of the 1,000-item supply seen: 10 holders of 30 (top share 0.1 of what was seen).
  const sparseH = { ...healthy("x").holders, balances: Array.from({ length: 10 }, (_, i) => ({ holder: `0xs${i}`, count: 30, kind: "eoa" })) };
  const sp = ev(healthy("col_hs", { holders: sparseH }));
  const c = sp.factors.ownership_concentration;
  check("S05-059: sparse holder data reports coverage and unseen items and lowers confidence",
    c.supply_coverage === 0.3 && c.items_unseen === 700 && sp.notes.includes("holder_coverage_partial") && sp.confidence_level !== full.confidence_level, c);
  check("S05-059: severity uses the upper bound (unseen items could be one holder), never the favourable seen-only share",
    c.top_share === 0.1 && c.top_share_upper_bound === 0.7 &&
    sp.dimensions.find((d) => d.key === "ownership_concentration").severity === Math.min(100, Math.round(0.7 / FIXTURE_PARAMS.concentration.full_severity_top_share * 100)), c);
  const sample = ev(healthy("col_hm", { holders: { ...healthy("x").holders, method: "sample" } }));
  check("S05-059: a sample is not a census: noted and confidence lowered even with full coverage",
    sample.factors.ownership_concentration.sampled === true && sample.notes.includes("holder_sample_not_census") && sample.confidence_level !== full.confidence_level);
  const nosupply = ev(healthy("col_hn", { supply: undefined }));
  check("S05-059: with the supply unknown, coverage is unknown and confidence is lowered",
    nosupply.factors.ownership_concentration?.supply_coverage == null && (nosupply.notes.includes("holder_coverage_partial") || nosupply.factors.ownership_concentration?.state !== "assessed"), nosupply.factors.ownership_concentration);
}

// ── S05-060: a sale or bid recorded twice is counted once ──────────────────
{
  const ev = (d) => evaluateNftCollection(d, FIXTURE_PARAMS, { as_of: AS_OF });
  const base = healthy("col_dup_base");
  const dup = healthy("col_dup", { sales: { ...base.sales, trades: [...base.sales.trades, ...base.sales.trades.slice(0, 10).map((t) => ({ ...t }))] } });
  const f = (e) => e.factors.sales_activity;
  check("duplicate sale records: raw and filtered volume equal the de-duplicated series, with the duplicates counted",
    f(ev(dup)).raw.volume === f(ev(base)).raw.volume && f(ev(dup)).filtered.trades === f(ev(base)).filtered.trades && f(ev(dup)).duplicate_records_removed === 10,
    { dup: f(ev(dup)).raw, base: f(ev(base)).raw });
  const tx = [{ tx_hash: "0x1", log_index: 0, token_id: 1, t: AS_OF, price: 2, buyer: "a", seller: "b", venue: "v" },
    { tx_hash: "0x1", log_index: 0, token_id: 1, t: AS_OF, price: 2.0000001, buyer: "a", seller: "b", venue: "v2" },
    { tx_hash: "0x1", log_index: 1, token_id: 2, t: AS_OF, price: 2, buyer: "a", seller: "b", venue: "v" }];
  const d = dedupeSales(tx);
  check("duplicate sale records: one transaction log reported by two venues is one sale; another log in the same transaction is not a duplicate",
    d.unique.length === 2 && d.duplicates === 1);
  check("duplicate sale records: two genuine sales of one token at different times both count",
    dedupeSales([{ token_id: 5, t: "2026-11-01T00:00:00.000Z", price: 1, buyer: "a", seller: "b", venue: "v" }, { token_id: 5, t: "2026-11-02T00:00:00.000Z", price: 1, buyer: "a", seller: "b", venue: "v" }]).unique.length === 2);
  const once = bidDepth([{ order_id: "o1", price: 2, quantity: 3 }, { order_id: "o2", price: 1.5, quantity: 3 }], [5]);
  const twice = bidDepth([{ order_id: "o1", price: 2, quantity: 3 }, { order_id: "o1", price: 2, quantity: 3 }, { order_id: "o2", price: 1.5, quantity: 3 }], [5]);
  check("repeated bid: the same order listed twice does not deepen the book", JSON.stringify(once) === JSON.stringify(twice) && twice[0].value === 2 * 3 + 1.5 * 2, twice);
}

// ── raw and wash-filtered sales keep separate provenance (queue S05-33) ─────
{
  const f = FIXTURES.find((x) => x.id === "minor_wash");
  const sales = (P) => evaluateNftCollection(f.dossier, P, { as_of: AS_OF }).factors.sales_activity;
  const a = sales(FIXTURE_PARAMS);
  check("sales: the raw series names its source, as-of and record count; the filtered series names its derivation",
    a.raw.provenance?.kind === "source_records" && a.raw.provenance.source === f.dossier.sales.source && a.raw.provenance.as_of === f.dossier.sales.as_of
    && a.filtered.provenance?.kind === "derived" && a.filtered.provenance.derived_from === "raw" && a.filtered.provenance.filters.length > 0
    && a.filtered.provenance.removed === a.raw.provenance.records - a.filtered.trades, { raw: a.raw.provenance, filtered: a.filtered.provenance });
  const P2 = { ...FIXTURE_PARAMS, wash: { ...FIXTURE_PARAMS.wash, zero_fee_min_price: FIXTURE_PARAMS.wash.zero_fee_min_price * 2 } };
  const b = sales(P2);
  check("sales: changing a filter parameter changes only the filtered series' provenance, never the raw series'",
    JSON.stringify(b.raw.provenance) === JSON.stringify(a.raw.provenance) && b.filtered.provenance.parameters.zero_fee_min_price === P2.wash.zero_fee_min_price
    && a.filtered.provenance.parameters.zero_fee_min_price === FIXTURE_PARAMS.wash.zero_fee_min_price);
  check("sales: the filtered series claims no source of its own", !("source" in a.filtered.provenance) && !("as_of" in a.filtered.provenance));
}

// ── #621 robustness regressions (point in time, redelivery) ─────────────────
// Synthetic variants of fixture dossiers; the relational versions run in test/validation-class-robustness.mjs.
{
  const whale = FIXTURES.find((f) => f.id === "one_holder").dossier.holders.balances;
  check("#621: an identical holder row delivered twice counts once", holderConcentration([whale[0], ...whale]).top_share === holderConcentration(whale).top_share);
  // Owner decision 2026-12-23 (#192): one holder with two counts withholds the figure.
  const base = healthy("col_two_counts");
  const [b0] = base.holders.balances.filter((b) => b.kind === "eoa");
  const withRow = (row) => run({ ...base, holders: { ...base.holders, balances: [...base.holders.balances, row] } });
  const split = withRow({ ...b0, count: b0.count + 1 });
  check("#192: one holder with two counts is conflicting, gives no share and is not rated", split.ev.factors.ownership_concentration.state === "conflicting" && split.ev.factors.ownership_concentration.reason === "holder_counts_disagree"
    && !("top_share" in split.ev.factors.ownership_concentration) && split.dec?.state !== "rated" && split.dec?.reasons.includes("sources_in_conflict"), [split.ev.factors.ownership_concentration, split.dec?.reasons]);
  const agree = withRow({ ...b0, source: "second_source" });
  check("#192: a second source with the same count changes nothing", JSON.stringify(agree.ev.factors.ownership_concentration) === JSON.stringify(run(base).ev.factors.ownership_concentration), agree.ev.factors.ownership_concentration);
  const h = healthy("col_late");
  const late = (f) => ({ ...f, as_of: "2026-12-02T00:00:00.000Z" });
  const ev = evaluateNftCollection({ ...h, sales: late(h.sales), holders: late(h.holders), bids: late(h.bids), metadata: late(h.metadata) }, FIXTURE_PARAMS, { as_of: AS_OF });
  check("#621: sales, holder, bid and metadata observations dated after the evaluation time are absent",
    ev.dimensions.every((d) => d.state === "insufficient"), ev.dimensions);
  const fl = floorView([{ source: "late", as_of: "2026-12-02T00:00:00.000Z", floor: 9 }], { has_sales: true, as_of: AS_OF, max_age_days: 2 });
  check("#621: a floor dated after the evaluation time is unavailable", fl[0].state === "unavailable" && fl[0].reason === "observed_after_evaluation_time", fl);
}

// ── review state of an exclusion (#172, #192) ───────────────────────────────
{
  const spam = FIXTURES.find((f) => evaluateNftCollection(f.dossier, FIXTURE_PARAMS, { as_of: AS_OF }).subject_state === "excluded").dossier;
  const review = (r) => evaluateNftCollection({ ...spam, review: r }, FIXTURE_PARAMS, { as_of: AS_OF }).review;
  check("#192: an exclusion nobody reviewed says unreviewed", review(undefined).state === "unreviewed" && review(undefined).reviewed_at === null, review(undefined));
  check("#192: a review state with no date is not accepted as a review", review({ state: "confirmed" }).state === "unreviewed", review({ state: "confirmed" }));
  const ok = review({ state: "confirmed", reviewed_at: "2026-11-20T00:00:00.000Z", reviewer_role: "nft-steward" });
  check("#192: a recorded review keeps its state, date and role", ok.state === "confirmed" && ok.reviewed_at === "2026-11-20T00:00:00.000Z" && ok.reviewer_role === "nft-steward", ok);
  check("#192: a review recorded after the evaluation time is not known yet", review({ state: "confirmed", reviewed_at: "2027-01-01T00:00:00.000Z" }).state === "unreviewed", null);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
