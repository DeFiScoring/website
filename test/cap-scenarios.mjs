// Named capitalization scenarios (#168), run across stage boundaries.
//
// Every assertion states its mode:
//   real          every stage it reads is production code (cap-math #163, netting #164)
//   fixture-only  at least one stage is this file's reference model. The real
//                 module for that stage is on main now, and test/cap-scenarios-api.mjs
//                 runs the same scenarios through it (named per stage below)
//   skipped       needs the /api/v1 responses, which this file does not build;
//                 checked integrated by test/cap-scenarios-api.mjs and never
//                 counted as a pass here
//
// Every scenario runs in input order, in shuffled order and with every event
// replayed twice, and must publish byte-identical snapshots. One mutant per
// scenario (a deliberately broken pipeline) must fail that scenario and no
// other one.
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { circulatingCapUsd, CAP_STATUS, CAP_MATH_VERSION } from "../worker/lib/cap-math.js";
import { nettedUniverse, NETTING_RULES_VERSION, REASONS } from "../worker/lib/supply-netting.js";
import { nftIndicativeCohort } from "../worker/lib/cohort-transforms.js";
import * as UV from "./fixtures/cap/universe.mjs";

const { T0, T1, T2, DAY, L, C, Dp } = UV;

// ---- stages ------------------------------------------------------------------------
const exists = (rel) => existsSync(new URL(rel, import.meta.url));
export const STAGES = {
  registry:      { mode: "fixture-only", blocker: "reference model; real: worker/lib/registry-lifecycle.js (#152) on the #150 tables, integrated in cap-scenarios-api.mjs", probe: "../worker/lib/registry-lifecycle.js" },
  observations:  { mode: "fixture-only", blocker: "reference model; real: worker/lib/observations.js (#160), freshness.js (#146), integrated in cap-scenarios-api.mjs" },
  sourcePolicy:  { mode: "fixture-only", blocker: "reference model; real: worker/lib/source-policy.js (#161), integrated in cap-scenarios-api.mjs" },
  netting:       { mode: "real", module: "worker/lib/supply-netting.js (#164)" },
  arithmetic:    { mode: "real", module: "worker/lib/cap-math.js (#163)" },
  inclusion:     { mode: "fixture-only", blocker: "reference model; real: worker/lib/inclusion.js (#153), integrated in cap-scenarios-api.mjs" },
  nftCohort:     { mode: "real", module: "worker/lib/cohort-transforms.js nftIndicativeCohort (#172)" },
  snapshot:      { mode: "fixture-only", blocker: "reference model; real: worker/lib/rank-snapshot.js (#165), integrated in cap-scenarios-api.mjs" },
  api:           { mode: "skipped", blocker: "/api/v1 responses (#157, #166) and the NFT indicative measure (#172), checked integrated in cap-scenarios-api.mjs" },
};
for (const s of Object.values(STAGES)) if (s.probe) s.present = exists(s.probe);

// ---- fixture pipeline ---------------------------------------------------------------
const FLOOR_BUDGET_MS = 3 * DAY; // fixture budget; #172/#146 set the real one after baseline measurement The supply is recorded once per collection, so it has its own limit.
const sha = (s) => createHash("sha256").update(s).digest("hex");
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",")}}`;
  return JSON.stringify(v);
}

function lifecycleAt(st, assetId, asOf, m) {
  let status = "active";
  for (const e of st.lifecycle) if (e.assetId === assetId && (m.delistRewritesHistory || e.at <= asOf)) status = e.status;
  return status;
}
function tickerOf(st, id) { const n = st.names.filter((x) => x.subject_id === id && x.kind === "ticker"); return n.length ? n[n.length - 1].value : null; }

/** Reference resolver (stands in for #152). */
export function resolveTicker(st, ticker) {
  const ids = [...new Set(st.names.filter((n) => n.kind === "ticker" && n.value.toLowerCase() === ticker.toLowerCase()).map((n) => n.subject_id))].sort();
  return ids.length === 0 ? { status: "not-found" } : ids.length === 1 ? { status: "resolved", id: ids[0] } : { status: "ambiguous", candidates: ids };
}
export function resolveId(st, id, asOf) {
  const a = st.assets.get(id);
  if (!a) return { status: "not-found" };
  const life = lifecycleAt(st, id, asOf, {});
  return { status: life === "active" ? "resolved" : life, id };
}

/** Builds the published snapshot at `asOf`. `m` switches on one mutant. */
export function publish(st, asOf, m = {}) {
  // registry stage: active assets at asOf; delisted ones leave the ranking but stay listed.
  const assets = [], delisted = [];
  for (const a of st.assets.values()) {
    if (a.at > asOf) continue;
    const life = lifecycleAt(st, a.id, asOf, m);
    if (life !== "active") { delisted.push({ assetId: a.id, status: life }); continue; }
    assets.push({ id: a.id, deployments: a.deployments });
  }
  // observation stage
  let supply = st.supply.filter((o) => o.observed_at <= asOf);
  if (m.zeroForMissing) supply = supply.map((o) => (o.status === "unavailable" ? { ...o, status: "observed", base: "0" } : o));
  let relationships = st.relationships;
  if (m.noNetting) relationships = relationships.filter((e) => e.kind !== "bridged_from");
  // source policy: latest price per asset at or before asOf; fiat FX from fiat observations only
  const latest = new Map();
  for (const p of st.prices) if (p.observed_at <= asOf) latest.set(m.tickerKeying ? tickerOf(st, p.assetId) : p.assetId, p);
  const prices = {};
  for (const a of assets) {
    const p = latest.get(m.tickerKeying ? tickerOf(st, a.id) : a.id);
    if (!p) continue;
    const cls = st.assets.get(a.id).classLabel;
    const amount = m.parPricing && cls === "stablecoin" ? "1" : p.amount;
    const entry = { price: { amount, currency: p.currency } };
    if (p.currency !== "USD") {
      const fx = st.fx.filter((f) => f.base === p.currency && f.quote === "USD" && f.observed_at <= asOf).pop();
      if (fx) entry.fx = { base: fx.base, quote: fx.quote, rate: fx.rate, kind: fx.kind, date: fx.date };
    }
    prices[a.id] = entry;
  }
  // netting + arithmetic (real)
  const uni = nettedUniverse(assets, relationships, supply, prices, { asOf });
  // snapshot stage: ranks by the published value (6 dp, half-even), descending;
  // values equal at that precision are broken by canonical ID ascending. This
  // is the #165 tie policy (owner decision 2026-12-16, the same order as
  // worker/lib/rank-snapshot.js TIE_POLICY).
  const pub = (r) => BigInt(r.cap.value.replace(".", ""));
  const ranked = uni.rows.filter((r) => r.inUniverseTotal && r.cap && r.cap.status === CAP_STATUS.computed)
    .sort((a, b) => (pub(a) > pub(b) ? -1 : pub(a) < pub(b) ? 1 : a.assetId < b.assetId ? -1 : 1))
    .map((r, i) => ({ rank: i + 1, assetId: r.assetId, cap: r.cap.value, sortKey: r.cap.sortKey, counted: r.counted, status: r.status,
      observations: r.legs.filter((l) => l.counted).map((l) => ({ deploymentId: l.deploymentId, observedAt: l.observedAt })) }));
  const withheld = uni.rows.filter((r) => !ranked.some((x) => x.assetId === r.assetId))
    .map((r) => ({ assetId: r.assetId, status: r.status, reasons: r.reasons, cap: r.cap ? r.cap.status : null }));
  const legs = Object.fromEntries(uni.rows.map((r) => [r.assetId, { legs: r.legs, excluded: r.excluded, residuals: r.residuals }]));

  // Inclusion policy (reference model, stands in for #153), then the real
  // NFT indicative cohort transform (#172).
  const collections = [], nftObs = [];
  for (const c of st.collections.values()) {
    if (c.at > asOf) continue;
    const sales = st.sales.get(c.id);
    const spam = c.identity !== "resolved" || (c.selfListedFloor && sales && sales.count === "0");
    collections.push({
      id: c.id,
      identity: m.ignoreSpam ? "resolved" : c.identity,
      contract: "0x" + sha(c.id).slice(0, 40),
      inclusion: spam && !m.ignoreSpam ? { status: "excluded", reason: c.identity !== "resolved" ? "identity-unresolved" : "excluded-spam" } : { status: "included" },
    });
    if (st.eligible.has(c.id)) nftObs.push({ subject_id: c.id, kind: "eligible", base: st.eligible.get(c.id), observed_at: c.at, source: "fixture" });
    if (sales) nftObs.push({ subject_id: c.id, kind: "sales", window: sales.window, count: sales.count, observed_at: c.at, source: "fixture" });
  }
  for (const f of st.floors) nftObs.push({ subject_id: f.subject_id, kind: "floor", amount: f.amount, currency: f.currency, observed_at: f.observed_at, source: f.source });
  const cohort = nftIndicativeCohort(collections, nftObs, { asOf, floorBudgetMs: m.ignoreStale ? Number.MAX_SAFE_INTEGER : FLOOR_BUDGET_MS, eligibleBudgetMs: 3650 * DAY });
  const nft = {
    ranked: cohort.ranked.map((r) => ({ collectionId: r.id, measure: r.measure, label: r.label, value: r.value.value, sortKey: r.value.sortKey, floorObservedAt: r.floor.observedAt, status: r.status, rank: r.rank })),
    withheld: cohort.withheld.map((r) => ({ collectionId: r.id, status: r.status, reason: r.reason ?? null,
      ...(r.history ? { history: { floor: r.history.amount, currency: r.history.currency, observedAt: r.history.observedAt } } : {}) })),
    excluded: cohort.excluded.map((r) => ({ collectionId: r.id, reason: r.reason })),
    coverage: cohort.coverage,
  };

  const body = { asOf, rulesVersion: NETTING_RULES_VERSION, capMathVersion: CAP_MATH_VERSION, ranked, withheld, delisted: delisted.sort((a, b) => (a.assetId < b.assetId ? -1 : 1)),
    notInTotal: uni.notInTotal, total: uni.total.value, legs, nft };
  const json = canon(body);
  return { ...body, contentHash: sha(json), json };
}

/** Replays a snapshot from archived inputs: only the events recorded at or before asOf. */
function rebuild(events, asOf, m = {}) {
  // Mutant: the replay reads the current state (the latest event time)
  // instead of the archived as-of state. Feeding later events alone is not
  // enough to break it: the netting kernel already picks observations as of
  // the requested time.
  if (m.replayIgnoresAsOf) return publish(UV.fold(events), Math.max(...events.map((e) => e.at)), m);
  return publish(UV.fold(events.filter((e) => e.at <= asOf)), asOf, m);
}

// ---- scenarios -----------------------------------------------------------------------
const rankOf = (s, id) => (s.ranked.find((r) => r.assetId === id) || {}).rank;
const capOf = (s, id) => (s.ranked.find((r) => r.assetId === id) || {}).cap;

function scenarioEvents(name, seed = 168) { return [...UV.baseUniverse(seed), ...UV.scenarios[name]()]; }

// Each returns a list of [label, stages, condition, detail]. API expectations are
// listed as skipped with the response they will check.
const SCENARIOS = {
  "1-depeg": (ev, m) => {
    const st = UV.fold(ev);
    const s0 = publish(st, T1, m), s1 = publish(st, T1 + 2 * DAY, m);
    return [
      ["stablecoin cap follows the observed price below par (supply × 0.87, exact)", ["observations", "sourcePolicy", "netting", "arithmetic"], capOf(s1, L("STB")) === "870000.000000", capOf(s1, L("STB"))],
      ["before the depeg the cap used the observed 1.0000", ["observations", "sourcePolicy", "arithmetic"], capOf(s0, L("STB")) === "1000000.000000", capOf(s0, L("STB"))],
      ["rank moves with price: above its 900k neighbour before, below after", ["snapshot", "arithmetic"], rankOf(s0, L("STB")) < rankOf(s0, L("NBR")) && rankOf(s1, L("STB")) > rankOf(s1, L("NBR"))],
      ["fiat FX is unaffected: the EUR-priced asset converts at the fiat 1.08, not via the stablecoin", ["sourcePolicy", "arithmetic"], capOf(s1, L("EURX")) === "1080.000000" && capOf(s0, L("EURX")) === "1080.000000", capOf(s1, L("EURX"))],
      ["API: /api/v1/assets/{STB} shows market cap at 0.87 and no par figure under the cap key", ["api"]],
    ];
  },
  "2-duplicate-ticker": (ev, m) => {
    const st = UV.fold(ev);
    const s = publish(st, T1, m);
    const res = resolveTicker(st, "DUP");
    return [
      ["two assets share the ticker but have distinct canonical IDs", ["registry"], L("DUPA") !== L("DUPB") && st.assets.has(L("DUPA")) && st.assets.has(L("DUPB"))],
      ["ticker resolve is ambiguous and lists both, choosing neither", ["registry"], res.status === "ambiguous" && res.candidates.length === 2],
      ["each is priced by its own ID: neither inherits the other's price", ["sourcePolicy", "arithmetic"], capOf(s, L("DUPA")) === "3500.000000" && capOf(s, L("DUPB")) === "20.000000", [capOf(s, L("DUPA")), capOf(s, L("DUPB"))]],
      ["distinct ranks", ["snapshot"], rankOf(s, L("DUPA")) !== rankOf(s, L("DUPB"))],
      ["API: /api/v1/resolve?q=DUP answers ambiguous with both candidates", ["api"]],
    ];
  },
  "3-missing-supply": (ev, m) => {
    const st = UV.fold(ev);
    const s = publish(st, T1, m);
    const base = publish(UV.fold(UV.baseUniverse()), T1, m);
    const w = s.withheld.find((x) => x.assetId === L("MISS"));
    const others = (x) => canon(x.ranked.filter((r) => r.assetId !== L("MISS")).map(({ assetId, cap, rank }) => ({ assetId, cap, rank })));
    return [
      ["asset withheld with a reason, never a zero cap", ["observations", "netting"], w && w.status === "partial" && w.reasons.includes(REASONS.supplyMissing) && !s.ranked.some((r) => r.assetId === L("MISS")), w],
      ["denominator counts it: ranked + withheld covers every listed asset", ["snapshot"], s.ranked.length + s.withheld.length === [...st.assets.values()].filter((a) => a.at <= T1).length],
      ["neighbours unaffected: every other rank and cap equals the universe without it", ["snapshot", "arithmetic"], others(s) === others(base)],
      ["API: /api/v1/rankings shows it withheld, with reason, in the denominator", ["api"]],
    ];
  },
  "4-stale-floor": (ev, m) => {
    const st = UV.fold(ev);
    const fresh = publish(st, T0 + DAY, m), stale = publish(st, T1, m);
    const w = stale.nft.withheld.find((x) => x.collectionId === C("STALE"));
    return [
      ["floor within budget: indicative value = floor × eligible supply (3 × 5000)", ["nftCohort", "arithmetic"], (fresh.nft.ranked.find((r) => r.collectionId === C("STALE")) || {}).value === "15000.000000"],
      ["floor older than budget: indicative value and rank withheld", ["nftCohort"], w && w.status === "stale-floor" && !stale.nft.ranked.some((r) => r.collectionId === C("STALE")), w],
      ["last value kept only as dated history", ["nftCohort"], w && w.history.floor === "3" && w.history.observedAt === T0],
      ["every indicative figure is labelled indicative and is not a capitalization key", ["nftCohort"], [...fresh.nft.ranked, ...stale.nft.ranked].every((r) => r.label === "indicative" && r.measure === "nft_indicative_value")],
      ["API: /api/v1/rankings/nft-indicative shows stale-floor with the dated history", ["api"]],
    ];
  },
  "5-spam-collection": (ev, m) => {
    const st = UV.fold(ev);
    const s = publish(st, T1, m);
    const x = s.nft.excluded.find((e) => e.collectionId === C("SPAMC"));
    return [
      ["excluded by the inclusion policy with a reason", ["inclusion", "nftCohort"], x && (x.reason === "identity-unresolved" || x.reason === "excluded-spam"), x],
      ["absent from the cohort ranking, and so from the cohort total and the coverage numerator", ["inclusion", "nftCohort"], !s.nft.ranked.some((r) => r.collectionId === C("SPAMC"))],
      ["present in the excluded queue; outside the eligible denominator, inside the catalogued count (#167)", ["inclusion", "nftCohort"], s.nft.coverage.excluded >= 1 && s.nft.coverage.ranked + s.nft.coverage.withheld === s.nft.coverage.denominator && s.nft.coverage.denominator + s.nft.coverage.excluded === s.nft.coverage.catalogued && Object.keys(s.nft.coverage.remainder).some((k) => k.startsWith("excluded:"))],
      ["its fabricated floor does not reach the top of the cohort", ["inclusion", "nftCohort"], s.nft.ranked.length > 0 && s.nft.ranked[0].collectionId !== C("SPAMC")],
      ["API: /api/v1/excluded lists it with reason", ["api"]],
    ];
  },
  "6-delisting": (ev, m) => {
    const before = ev.filter((e) => e.key !== "life:DLST:delist");
    const s0Then = publish(UV.fold(before), T1, m);           // published at T1, before the delisting was known
    const st = UV.fold(ev);
    const s0Now = publish(st, T1, m), s1 = publish(st, T2, m);
    return [
      ["past snapshot unchanged: rebuilding T1 after the delisting gives the same content hash", ["registry", "snapshot"], s0Then.contentHash === s0Now.contentHash],
      ["the asset was ranked at T1", ["snapshot"], rankOf(s0Now, L("DLST")) > 0],
      ["later snapshot: it leaves the ranking and is listed as delisted", ["registry", "snapshot"], !rankOf(s1, L("DLST")) && s1.delisted.some((d) => d.assetId === L("DLST") && d.status === "delisted")],
      ["its ID still resolves (status delisted, not a 404)", ["registry"], resolveId(st, L("DLST"), T2).status === "delisted" && resolveId(st, L("DLST"), T1).status === "resolved"],
      ["API: /api/v1/assets/{DLST} answers 200 with status delisted", ["api"]],
    ];
  },
  "7-cross-chain-stablecoin": (ev, m) => {
    const st = UV.fold(ev);
    const s = publish(st, T1, m);
    const x = s.legs[L("XSTB")];
    // The excluded bridged leg is at 18 decimals; the counted legs' largest is 9.
    const want = (1000000n + 250000n + 125000n) * 10n ** 9n;
    const r = s.ranked.find((y) => y.assetId === L("XSTB"));
    const perChain = x.legs.filter((l) => l.counted).reduce((a, l) => a + BigInt(l.supply.base) * 10n ** BigInt(Math.max(0, (r ? r.counted.decimals : 0) - l.supply.decimals)), 0n);
    return [
      ["native legs summed exactly across 6/6/9 decimals", ["netting"], r && r.counted.base === want.toString() && r.counted.decimals === 9, r && r.counted],
      ["bridged leg not double counted: listed as excluded with reason", ["netting"], x.excluded.some((e) => e.leg === "bridged" && e.reason === REASONS.bridgedLeg)],
      ["per-chain coverage sums to the asset total", ["netting"], r && perChain.toString() === r.counted.base],
      ["escrow reconciles with the bridged supply", ["netting"], x.residuals.length === 1 && x.residuals[0].reconciled === true],
      ["the cap is built from the counted supply only (the bridged 40,000 is not in it)", ["netting", "arithmetic"], r && s.notInTotal.every((n) => n.assetId !== L("XSTB")) && BigInt(r.counted.base) === want],
      ["API: /api/v1/assets/{XSTB} lists the bridged leg and per-chain supply", ["api"]],
    ];
  },
  "8-rank-replay": (ev, m) => {
    const st = UV.fold(ev);
    const published = publish(st, T1, m);
    const replay = rebuild(ev, T1, m);
    const planted = ev.map((e) => (e.key === `supply:${Dp("SYN02@eip155:1")}:${T0}` ? { ...e, payload: { ...e.payload, base: e.payload.base + "0" } } : e));
    const changed = rebuild(planted, T1, m);
    const diffRows = published.ranked.map((r) => r.assetId).filter((id) => canon(published.ranked.find((x) => x.assetId === id).counted) !== canon((changed.ranked.find((x) => x.assetId === id) || {}).counted));
    const tie = published.ranked.filter((r) => r.assetId === L("TIEA") || r.assetId === L("TIEB"));
    return [
      ["rebuilding from archived inputs reproduces the content hash, despite a later restatement", ["observations", "snapshot", "netting", "arithmetic"], replay.contentHash === published.contentHash],
      ["a planted input change is detected (hash differs)", ["snapshot"], changed.contentHash !== published.contentHash],
      ["and localized: exactly the changed asset's counted supply differs", ["snapshot", "netting"], diffRows.length === 1 && diffRows[0] === L("SYN02"), diffRows],
      ["an exact tie is ordered by canonical ID, the same in every run", ["snapshot", "arithmetic"], tie.length === 2 && tie[0].cap === tie[1].cap && tie[0].assetId < tie[1].assetId],
      ["every ranked row links to dated observations", ["snapshot"], published.ranked.every((r) => r.observations.length && r.observations.every((o) => Number.isInteger(o.observedAt) && o.observedAt <= T1))],
      ["API: archived snapshot JSON served by /api/v1/rankings/{id}?as_of= matches the content hash", ["api"]],
    ];
  },
  "9-duplicate-ticker-stale-floor": (ev, m) => {
    const st = UV.fold(ev);
    const fresh = publish(st, T0 + DAY, m), s = publish(st, T1, m);
    const res = resolveTicker(st, "TWIN");
    const w = s.nft.withheld.find((x) => x.collectionId === C("STL2"));
    const ok = (x) => x.nft.ranked.find((r) => r.collectionId === C("FRS2"));
    return [
      ["both conditions are in one dataset: a shared ticker and a floor older than budget at T1", ["registry", "nftCohort"], res.status === "ambiguous" && res.candidates.length === 2 && w && w.status === "stale-floor"],
      ["the shared ticker resolves ambiguous while the stale floor is withheld; neither condition masks the other", ["registry", "nftCohort"], res.status === "ambiguous" && !s.nft.ranked.some((r) => r.collectionId === C("STL2"))],
      ["each duplicate is priced by its own ID (1000 × 4 and 1000 × 0.03)", ["sourcePolicy", "arithmetic"], capOf(s, L("TWNA")) === "4000.000000" && capOf(s, L("TWNB")) === "30.000000", [capOf(s, L("TWNA")), capOf(s, L("TWNB"))]],
      ["the stale collection keeps its dated history; the fresh one stays ranked (6 × 700)", ["nftCohort"], w && w.history.floor === "2" && w.history.observedAt === T0 && ok(s) && ok(s).value === "4200.000000"],
      ["before the floor went stale both collections were ranked", ["nftCohort"], fresh.nft.ranked.some((r) => r.collectionId === C("STL2")) && !!ok(fresh)],
      ["API: /api/v1/resolve?q=TWIN is ambiguous and /api/v1/rankings/nft-indicative shows STL2 stale-floor", ["api"]],
    ];
  },
};

// Each mutant must fail exactly the scenarios listed for it.
const MUTANTS = {
  parPricing: "1-depeg",
  tickerKeying: ["2-duplicate-ticker", "9-duplicate-ticker-stale-floor"],
  zeroForMissing: "3-missing-supply",
  ignoreStale: ["4-stale-floor", "9-duplicate-ticker-stale-floor"],
  ignoreSpam: "5-spam-collection",
  delistRewritesHistory: "6-delisting",
  noNetting: "7-cross-chain-stablecoin",
  replayIgnoresAsOf: "8-rank-replay",
};

// ---- runner --------------------------------------------------------------------------
function modeOf(stages) {
  if (stages.some((s) => STAGES[s].mode === "skipped")) return "skipped";
  return stages.every((s) => STAGES[s].mode === "real") ? "real" : "fixture-only";
}
function shuffle(a, seed) { const r = UV.rng(seed); const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }

/** Runs a scenario's assertions; returns { pass, fail, skipped, lines }. */
function runScenario(name, m = {}, ordering = "in-order") {
  let ev = scenarioEvents(name);
  if (ordering === "shuffled") ev = shuffle(ev, 7);
  if (ordering === "replayed-twice") ev = [...ev, ...shuffle(ev, 11)];
  const out = { pass: 0, fail: 0, skipped: 0, lines: [] };
  for (const [label, stages, cond, detail] of SCENARIOS[name](ev, m)) {
    const mode = modeOf(stages);
    if (mode === "skipped") { out.skipped++; out.lines.push({ status: "SKIP", mode, label, blocker: stages.map((s) => STAGES[s].blocker).join("; ") }); continue; }
    if (cond) out.pass++; else out.fail++;
    out.lines.push({ status: cond ? "PASS" : "FAIL", mode, label, detail });
  }
  return out;
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const t0 = process.hrtime.bigint();
console.log("Stages:");
for (const [k, s] of Object.entries(STAGES)) console.log(`  ${k.padEnd(13)} ${s.mode.padEnd(13)} ${s.module || s.blocker}${s.probe ? ` (module ${s.present ? "present; this file keeps its reference model" : "absent on this branch"})` : ""}`);

const tally = { real: 0, "fixture-only": 0, skipped: 0 };
for (const name of Object.keys(SCENARIOS)) {
  console.log(`\n── scenario ${name}`);
  const r = runScenario(name);
  for (const l of r.lines) {
    tally[l.mode]++;
    if (l.status === "SKIP") { console.log(`SKIP  [skipped] ${l.label}  (not run here: ${l.blocker})`); continue; }
    check(`[${l.mode}] ${name}: ${l.label}`, l.status === "PASS", l.detail);
  }
  // Order independence and idempotency: identical published snapshots.
  const hashes = ["in-order", "shuffled", "replayed-twice"].map((o) => {
    const ev = o === "in-order" ? scenarioEvents(name) : o === "shuffled" ? shuffle(scenarioEvents(name), 7) : [...scenarioEvents(name), ...scenarioEvents(name)];
    const st = UV.fold(ev);
    return [T1, T2].map((t) => publish(st, t).contentHash).join("/");
  });
  check(`[fixture-only] ${name}: in-order, shuffled and replayed-twice publish identical snapshots`, new Set(hashes).size === 1, hashes);
  const again = ["shuffled", "replayed-twice"].map((o) => runScenario(name, {}, o)).every((x) => x.fail === 0);
  check(`[fixture-only] ${name}: every assertion also passes on shuffled and replayed-twice input`, again);
}

console.log("\n── mutation check: each broken pipeline fails exactly its own scenario");
for (const [mut, t] of Object.entries(MUTANTS)) {
  const target = [t].flat();
  const failing = Object.keys(SCENARIOS).filter((n) => runScenario(n, { [mut]: true }).fail > 0);
  check(`mutant ${mut} fails exactly ${target.join(" and ")}`, failing.join(",") === target.join(","), failing);
}

// ---- cross-cutting -----------------------------------------------------------------------
{
  const all = Object.keys(SCENARIOS).map((n) => publish(UV.fold(scenarioEvents(n)), T2));
  check("[fixture-only] no snapshot publishes a fabricated zero: every ranked cap and indicative value is > 0",
    all.every((s) => s.ranked.every((r) => r.cap !== "0.000000") && s.nft.ranked.every((r) => r.value !== "0.000000")));
  check("[real] every snapshot carries the netting rules and cap-math versions",
    all.every((s) => s.rulesVersion === NETTING_RULES_VERSION && s.capMathVersion === CAP_MATH_VERSION));
  check("[fixture-only] snapshot invariants: ranks are 1..n, unique, ordered by published value then canonical ID",
    all.every((s) => s.ranked.every((r, i) => { if (r.rank !== i + 1 || i === 0) return r.rank === i + 1; const p = BigInt(s.ranked[i - 1].cap.replace(".", "")), c = BigInt(r.cap.replace(".", "")); return p > c || (p === c && s.ranked[i - 1].assetId < r.assetId); })));
  check("[fixture-only] base universe has no accidental ties (so only scenario 8 tests tie-breaking)",
    (() => { const s = publish(UV.fold(UV.baseUniverse()), T1); return new Set(s.ranked.map((r) => r.sortKey)).size === s.ranked.length; })());
  const a = UV.baseUniverse(168), b = UV.baseUniverse(168), c = UV.baseUniverse(169);
  check("[fixture-only] generator: same seed → identical events; different seed → different", canon(a) === canon(b) && canon(a) !== canon(c));
}
{
  const manifest = JSON.parse(readFileSync(new URL("./fixtures/cap/manifest.json", import.meta.url), "utf8"));
  const bad = manifest.files.filter((f) => sha(readFileSync(new URL(`./fixtures/cap/${f.path}`, import.meta.url))) !== f.sha256);
  check("dataset manifest: every file hash matches (the dataset was not altered)", bad.length === 0, bad.map((f) => f.path));
  check("dataset manifest: provenance synthetic, and it states no customer wallet or verified incident is described",
    manifest.provenance === "synthetic" && /no customer wallet/i.test(manifest.statement) && /no verified production incident/i.test(manifest.statement));
  check("dataset manifest names every scenario", Object.keys(SCENARIOS).every((n) => manifest.scenarios.includes(n)));
}

const ms = Number(process.hrtime.bigint() - t0) / 1e6;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nAssertion modes: real ${tally.real}, fixture-only ${tally["fixture-only"]}, skipped ${tally.skipped} (API stage, run integrated in cap-scenarios-api.mjs)`);
console.log(`Runtime: ${ms.toFixed(0)} ms (budget to be set after baseline measurement)`);
console.log(`${results.length - failed}/${results.length} passed, ${tally.skipped} skipped`);
process.exit(failed ? 1 : 0);
