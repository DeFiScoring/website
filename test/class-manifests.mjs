/* Evidence manifests for the RWA, stablecoin, native, NFT and derivative class cards (#182, after #402's
 * protocol-token manifest). For each class: every required factor has an entry; each
 * required entry is load-bearing (removing its observation stops the rating); fixture
 * references resolve; every entry states source, freshness parameter, lawful availability
 * and confidence effect, and still has a blocking gap; coverage records withhold when a
 * required observation is unavailable or expired. Synthetic only.
 * Standalone: `node test/class-manifests.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decide } from "../worker/lib/asset-bands.js";
import { manifestProblems, manifestGaps, uncoveredFactors, coverageRecord } from "../worker/lib/evidence-manifest.js";
import * as RWA from "../worker/lib/class-rwa.js";
import * as STB from "../worker/lib/class-stablecoin.js";
import * as NAT from "../worker/lib/class-native.js";
import * as rwaFx from "./fixtures/class-rwa/dossiers.mjs";
import * as stbFx from "./fixtures/class-stablecoin/dossiers.mjs";
import * as natFx from "./fixtures/class-native/networks.mjs";
import * as NFT from "../worker/lib/class-nft.js";
import * as DRV from "../worker/lib/class-derivative.js";
import * as nftFx from "./fixtures/class-nft/collections.mjs";
import * as drvFx from "./fixtures/class-derivative/positions.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const M = JSON.parse(fs.readFileSync(path.join(root, "docs/models/evidence-manifest.json"), "utf8"));
const OK = { gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 };

const rated = {
  rwa: (d) => { const ev = RWA.evaluateRwa(d, rwaFx.FIXTURE_PARAMS, { as_of: rwaFx.AS_OF }); const i = RWA.toDecideInput(ev, { as_of: rwaFx.AS_OF, ...OK }); return !!i && decide(i, rwaFx.DECIDE_PARAMS).state === "rated"; },
  stablecoin: (d) => {
    const ev = STB.evaluateStablecoin(d, stbFx.FIXTURE_PARAMS, { as_of: stbFx.AS_OF, hybrid_rules: stbFx.HYBRID_RULES });
    if (!(ev.group && ev.subject_state === "assessable")) return false;
    return decide(STB.toDecideInput(ev, { as_of: stbFx.AS_OF, ...OK }), stbFx.DECIDE_PARAMS(ev.group, STB.DIMENSIONS[ev.group].required)).state === "rated";
  },
  native_crypto: (d) => { const ev = NAT.evaluateNative(d, natFx.FIXTURE_PARAMS, { as_of: natFx.AS_OF }); const i = NAT.toDecideInput(ev, { as_of: natFx.AS_OF, ...OK }); return !!i && decide(i, natFx.DECIDE_PARAMS).state === "rated"; },
  nft_collection: (d) => { const ev = NFT.evaluateNftCollection(d, nftFx.FIXTURE_PARAMS, { as_of: nftFx.AS_OF }); const i = NFT.toDecideInput(ev, { as_of: nftFx.AS_OF, ...OK }); return !!i && decide(i, nftFx.DECIDE_PARAMS).state === "rated"; },
  // The registry edges and the underlying ratings are inputs beside the position, so the baseline carries all three.
  derivative_position: ({ edges, ratings, ...p }) => { const ev = DRV.evaluatePosition(p, { edges: edges || [], ratings, P: drvFx.FIXTURE_PARAMS, as_of: drvFx.AS_OF }); const i = DRV.toDecideInput(ev, { as_of: drvFx.AS_OF, ...OK }); return !!i && decide(i, drvFx.DECIDE_PARAMS).state === "rated"; },
};
const fixtureIds = {
  rwa: rwaFx.FIXTURES.map((f) => f.id), stablecoin: stbFx.FIXTURES.map((f) => f.id), native_crypto: natFx.FIXTURES.map((f) => f.id),
  nft_collection: nftFx.FIXTURES.map((f) => f.id), derivative_position: drvFx.FIXTURES.map((f) => f.id),
};
/** Remove the observation an entry names from a dossier (top-level key, or one factor's evidence items). */
function without(d, e) {
  const c = structuredClone(d);
  const m = /^evidence\[factor=(\w+)\]$/.exec(e.dossier_path);
  if (m) { c.evidence = c.evidence.filter((x) => x.factor !== m[1]); return c; }
  const [head, sub] = e.dossier_path.replace(/\[\]$/, "").split(".");
  const key = head.replace(/\[\]$/, "");
  if (sub) { if (c[key]) delete c[key][sub.replace(/\[\]$/, "")]; } else delete c[key];
  return c;
}
const baseline = {
  rwa: rwaFx.FIXTURES.find((f) => f.id === "complete_recent").dossier,
  stablecoin: { fiat: stbFx.FIXTURES.find((f) => f.id === "fiat_ok").dossier, crypto: stbFx.FIXTURES.find((f) => f.id === "crypto_ratio_breach").dossier },
  native_crypto: natFx.pos(),
  nft_collection: nftFx.healthy(),
  derivative_position: Object.fromEntries([["receipt", "receipt_savings"], ["lst", "lst_native"], ["lp", "lp_two_leg"], ["bridged", "bridged_canonical"]]
    .map(([t, id]) => [t, { ...drvFx.FIXTURES.find((f) => f.id === id).position, edges: drvFx.EDGES, ratings: drvFx.RATINGS }])),
};
const required = {
  rwa: RWA.FACTOR_GROUPS,
  stablecoin: [...new Set(Object.values(STB.DIMENSIONS).flatMap((g) => [...g.required, ...g.optional]))],
  native_crypto: NAT.FACTOR_GROUPS,
  nft_collection: NFT.DIMENSIONS,
  derivative_position: DRV.DIMENSIONS,
};

// ── 1. shape, coverage, references ──────────────────────────────────────────
check("manifest is well-formed with the new fields", manifestProblems(M).length === 0, manifestProblems(M));
for (const cls of ["rwa", "stablecoin", "native_crypto", "nft_collection", "derivative_position"]) {
  const es = M.entries.filter((e) => e.class_label === cls);
  check(`${cls}: every factor group / dimension has an entry`, uncoveredFactors(M, cls, required[cls]).length === 0, uncoveredFactors(M, cls, required[cls]));
  check(`${cls}: every fixture reference resolves to an existing synthetic fixture`, es.every((e) => { const [f, id] = e.fixture.split("#"); return fs.existsSync(path.join(root, f)) && fixtureIds[cls].includes(id); }), es.map((e) => e.fixture));
  check(`${cls}: every card reference exists`, es.every((e) => fs.existsSync(path.join(root, e.card))));
  check(`${cls}: every entry states sources, freshness parameter, lawful availability and confidence effect`,
    es.every((e) => e.source_classes.length && "freshness_param" in e && e.availability && e.confidence_effect));
  check(`${cls}: a non-null freshness parameter names a parameter that exists (null) in the draft`, es.filter((e) => e.freshness_param).every((e) => {
    const draft = JSON.parse(fs.readFileSync(path.join(root, `docs/models/classes/${{ rwa: "rwa", stablecoin: "stablecoin", native_crypto: "native", nft_collection: "nft", derivative_position: "derivative" }[cls]}/params.draft.json`), "utf8"));
    const p = draft.params || draft;
    const walk = (o, ks) => ks.reduce((x, k) => (x && typeof x === "object" ? x[k] : undefined), o);
    const paths = e.freshness_param.includes("<group>") ? STB.PEER_GROUPS.filter((g) => walk(p, ["peer_groups", g, ...e.freshness_param.split(".").slice(2)]) !== undefined).map((g) => ["peer_groups", g, ...e.freshness_param.split(".").slice(2)]) : [e.freshness_param.split(".")];
    return paths.length && paths.every((ks) => walk(p, ks) === null);
  }));
  check(`${cls}: every entry still has a blocking gap (licence, budget, collector)`, manifestGaps({ entries: es }).length === es.length);
  check(`${cls}: curated inputs are records with as-of, review-by, source and author role`,
    es.filter((e) => e.collector.kind === "curated_record").every((e) => JSON.stringify(e.curated_record_fields) === JSON.stringify(["as_of", "review_by", "source", "author_role"])));
}

// ── 2. entries are load-bearing (the facts test) ────────────────────────────
check("baselines are rated before anything is removed",
  rated.rwa(baseline.rwa) && rated.stablecoin(baseline.stablecoin.fiat) && rated.stablecoin(baseline.stablecoin.crypto) && rated.native_crypto(baseline.native_crypto)
  && rated.nft_collection(baseline.nft_collection) && Object.values(baseline.derivative_position).every(rated.derivative_position));
for (const e of M.entries.filter((x) => x.class_label === "rwa" && x.id !== "rwa.gate_events")) {
  check(`rwa: removing ${e.id} (${e.dossier_path}) stops the rating`, !rated.rwa(without(baseline.rwa, e)));
}
for (const e of M.entries.filter((x) => x.class_label === "native_crypto")) {
  check(`native: removing ${e.id} (${e.dossier_path}) stops the rating`, !rated.native_crypto(without(baseline.native_crypto, e)));
}
for (const e of M.entries.filter((x) => x.class_label === "nft_collection")) {
  check(`nft: removing ${e.id} (${e.dossier_path}) stops the rating`, !rated.nft_collection(without(baseline.nft_collection, e)));
}
for (const e of M.entries.filter((x) => x.class_label === "derivative_position")) for (const t of DRV.POSITION_TYPES) {
  const needed = !e.applies_to || e.applies_to.includes(t);
  check(`derivative: ${e.id} is ${needed ? "" : "not "}needed for ${t}, as the entry says`, rated.derivative_position(without(baseline.derivative_position[t], e)) === !needed);
}
check("derivative: applies_to matches the evaluator's applicability matrix", M.entries.filter((e) => e.class_label === "derivative_position" && DRV.FACTORS.includes(e.factor))
  .every((e) => DRV.POSITION_TYPES.every((t) => DRV.APPLICABILITY[t][e.factor] === (!e.applies_to || e.applies_to.includes(t)))));
{
  const ids = (position_type) => coverageRecord(M, "derivative_position", "s", {}, { as_of: drvFx.AS_OF, position_type }).inputs.map((i) => i.id).sort().join();
  check("derivative: coverage asks a pool position for its pool state, not for an edge or a discount series", ids("lp") === "drv.counterparty,drv.pool_state,drv.underlying_ratings", ids("lp"));
  check("derivative: with no position type every input is required", ids(undefined).split(",").length === M.entries.filter((e) => e.class_label === "derivative_position").length);
}
for (const [id, base] of [["stb.prices", "fiat"], ["stb.attestations", "fiat"], ["stb.redemption", "fiat"], ["stb.collateral", "crypto"], ["stb.reference", "fiat"]]) {
  const e = M.entries.find((x) => x.id === id);
  check(`stablecoin: removing ${id} (${e.dossier_path}) stops the rating`, !rated.stablecoin(without(baseline.stablecoin[base], e)));
}
for (const id of ["stb.freeze", "stb.oracle"]) {
  const e = M.entries.find((x) => x.id === id);
  check(`stablecoin: ${id} is optional and its entry says so`, /optional/.test(e.confidence_effect) && STB.PEER_GROUPS.every((g) => !STB.DIMENSIONS[g].required.includes(e.factor)));
}
check("rwa: gate events absent are not read as 'none' (entry says so)", /unknown is not 'none'/.test(M.entries.find((x) => x.id === "rwa.gate_events").confidence_effect));

// ── 3. coverage records withhold on unavailable or expired observations ─────
for (const cls of ["rwa", "stablecoin", "native_crypto", "nft_collection", "derivative_position"]) {
  const ids = M.entries.filter((e) => e.class_label === cls).map((e) => e.id);
  const AS = "2026-12-01T00:00:00.000Z";
  const CHAIN = ["node_rpc", "indexer"];
  const SRC = Object.fromEntries(M.entries.map((e) => [e.id, e.source_classes.find((c) => !CHAIN.includes(c)) || e.source_classes[0]]));
  const EVM = { chain_family: "evm", published_reads: ["evm"] }; // chain-only inputs: a published EVM read (S05-049 is tested separately)
  const all = Object.fromEntries(ids.map((id) => [id, { value: 1, as_of: "2026-11-30T12:00:00.000Z", source_class: SRC[id] }]));
  const budgets = Object.fromEntries(ids.map((id) => [id, 86400]));
  const licences = Object.fromEntries(ids.map((id) => [id, [SRC[id]]])); // fixture only, per source (#195)
  check(`${cls}: all inputs present, licensed and within budget → can_rate`, coverageRecord(M, cls, "s", all, { ...EVM, as_of: AS, budgets, licences }).can_rate);
  check(`${cls}: budgets unset today → never fresh, cannot rate`, !coverageRecord(M, cls, "s", all, { ...EVM, as_of: AS, licences }).can_rate);
  check(`${cls}: no licence record today → every input licence_missing, cannot rate`,
    coverageRecord(M, cls, "s", all, { ...EVM, as_of: AS, budgets }).inputs.every((i) => i.state === "licence_missing"));
  check(`${cls}: any one input without a licence → cannot rate`, ids.every((id) => !coverageRecord(M, cls, "s", all, { ...EVM, as_of: AS, budgets, licences: { ...licences, [id]: false } }).can_rate));
  check(`${cls}: any one input unavailable → cannot rate`, ids.every((id) => !coverageRecord(M, cls, "s", { ...all, [id]: { state: "unavailable" } }, { ...EVM, as_of: AS, budgets, licences }).can_rate));
  check(`${cls}: any one input expired → stale, cannot rate`, ids.every((id) => {
    const r = coverageRecord(M, cls, "s", { ...all, [id]: { value: 1, as_of: "2026-11-01T00:00:00.000Z", source_class: SRC[id] } }, { ...EVM, as_of: AS, budgets, licences });
    return !r.can_rate && r.inputs.find((i) => i.id === id).state === "stale";
  }));
}
check("every class in the manifest header names its card and PR", ["rwa", "stablecoin", "native_crypto", "protocol_token", "nft_collection", "derivative_position"].every((c) => M.classes[c]?.card && /draft \(#\d+\)/.test(M.classes[c].card_status)));

// S05-070: the phases page places every manifest input, licensed ones in the licensed column.
{
  const PH = fs.readFileSync(path.join(root, "docs/models/phases.md"), "utf8");
  const rows = Object.fromEntries(PH.split("\n").filter((l) => /^\| (protocol_token|stablecoin|native_crypto|rwa|nft_collection|derivative_position) \|/.test(l)).map((l) => { const c = l.split("|").map((x) => x.trim()); return [c[1], c.slice(2, 6)]; }));
  const misplaced = M.entries.filter((e) => {
    const r = rows[e.class_label]; if (!r) return true;
    const col = r.findIndex((cell) => cell.includes("`" + e.id + "`"));
    if (col < 0) return true;
    return /licence_required/.test(e.availability) ? col !== 0 : col === 0;
  }).map((e) => e.id);
  check("S05-070: the phases page places every manifest input once, licensed inputs (and only those) in the licensed column", !misplaced.length && Object.keys(rows).length === Object.keys(M.classes).length, misplaced);
  check("S05-070: the phases page makes no coverage claim while every collector is not_built",
    M.entries.every((e) => e.collector.status === "not_built") ? /no claim of coverage is made/.test(PH) && !/\bcovered\b|\d+% coverage/i.test(PH) : true);
}

// ── S05-032: RWA entries match what class-rwa.js reads ──────────────────────
{
  const { SOURCES_BY_FACTOR, RECOURSE_KINDS } = await import("../worker/lib/class-rwa.js");
  const rwa = M.entries.filter((e) => e.class_label === "rwa" && e.id !== "rwa.gate_events" && SOURCES_BY_FACTOR[e.factor]);
  const off = rwa.filter((e) => JSON.stringify(e.source_classes) !== JSON.stringify(SOURCES_BY_FACTOR[e.factor])).map((e) => e.id);
  check("S05-032: every RWA factor entry lists exactly the source classes the evaluator reads (SOURCES_BY_FACTOR)", rwa.length === 6 && off.length === 0, off);
  const by = Object.fromEntries(M.entries.map((e) => [e.id, e]));
  check("S05-032: NAV age entry names valuation time and the disclosed frequency and lag",
    /valuation_at/.test(by["rwa.nav_valuation"].unit) && /frequency_days/.test(by["rwa.nav_valuation"].unit) && /publication_lag_days/.test(by["rwa.nav_valuation"].unit)
    && by["rwa.nav_valuation"].freshness_param === "nav.abstain_age_days" && /disclosed frequency/.test(by["rwa.nav_valuation"].confidence_effect));
  check(`S05-032: recourse entry names gate_right, recourse (${RECOURSE_KINDS.length} kinds) and the effective period`,
    by["rwa.gates_recourse"].observation_type === "redemption_terms" && /gate_right/.test(by["rwa.gates_recourse"].unit) && /RECOURSE_KINDS/.test(by["rwa.gates_recourse"].unit) && /effective_from/.test(by["rwa.gates_recourse"].unit));
  check("S05-032: claim priority entry names the position the severity table reads", by["rwa.legal_claim"].observation_type === "claim_priority_finding" && /finding\.position/.test(by["rwa.legal_claim"].unit));
  check("S05-032: settlement entry names its required indicators and effective period", /settlement_days/.test(by["rwa.settlement"].unit) && /restricted/.test(by["rwa.settlement"].unit) && /effective_until/.test(by["rwa.settlement"].unit));
}

// ── S05-031: stablecoin reserve, peg and redemption entries name fields the evaluator reads ──
{
  const src = fs.readFileSync(path.join(root, "worker/lib/class-stablecoin.js"), "utf8");
  const by = Object.fromEntries(M.entries.map((e) => [e.id, e]));
  const FIELDS = { "stb.prices": ["t", "price", "quote", "venue", "source"], "stb.attestations": ["date", "type", "source"], "stb.redemption": ["access", "suspensions", "source", "as_of"] };
  for (const [id, fields] of Object.entries(FIELDS)) {
    const named = fields.filter((f) => new RegExp(`\\b${f}\\b`).test(by[id]?.unit || ""));
    const read = fields.filter((f) => new RegExp(`\\.${f}\\b`).test(src));
    check(`S05-031: ${id} names every field the evaluator reads (${fields.join(", ")})`, named.length === fields.length && read.length === fields.length, { named, read });
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
