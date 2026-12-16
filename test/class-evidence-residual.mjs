// Residual class-evidence checks across #171, #172, #187–#192 (issue #200, session S-ce).
//
// Fifty checks: 1–49 are probes below; 50 is the class evidence map
// (docs/validation/class-evidence/2026-12-16.md), checked here for one row per probe.
// Each probe returns { ok, detail }. A probe that fails and is listed in
// KNOWN_GAPS prints a GAP line with the patch or owner item that closes it.
// Any other failure is a FAIL. A listed gap that now passes is also a FAIL, so
// the map and this list stay in step with the code. CE_STRICT=1 turns gaps
// into failures.
//
// Inputs are the synthetic fixtures under test/fixtures/class-*. Optional
// roots (CE_ROOT_<NAME>=<checkout>) rerun every probe against another tree,
// e.g. a PR head or main with the patches applied, and print which gaps that
// tree closes. They never fail the run.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as RF from "./fixtures/class-rwa/dossiers.mjs";
import * as NF from "./fixtures/class-nft/collections.mjs";
import * as SF from "./fixtures/class-stablecoin/dossiers.mjs";
import * as DF from "./fixtures/class-derivative/positions.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.resolve(here, "..");
const STRICT = process.env.CE_STRICT === "1";

/** Gaps found on main (2026-12-16). Value: what closes it. */
export const KNOWN_GAPS = {
  1: "PR #878 (cohort-transforms 2.0.0: chain-observed supply × issuer NAV per token)",
  5: "patches/rwa-evidence-fields.patch (class-rwa.js, owned by #704)",
  6: "patches/rwa-evidence-fields.patch",
  7: "patches/rwa-evidence-fields.patch and patches/stablecoin-evidence-fields.patch",
  8: "patches/rwa-evidence-fields.patch",
  12: "patches/rwa-evidence-fields.patch",
  15: "patches/rwa-evidence-fields.patch",
  18: "PR #878 plus patches/cohort-curated-asof.patch (against #878's head)",
  31: "patches/nft-exclusion-review.patch and patches/cohort-curated-asof.patch",
  38: "patches/derivative-factor-fields.patch (class-derivative.js, owned by #704/#933)",
  39: "patches/derivative-factor-fields.patch",
  41: "patches/derivative-factor-fields.patch",
  42: "patches/derivative-factor-fields.patch",
  45: "patches/stablecoin-evidence-fields.patch (class-stablecoin.js, owned by #704/#933)",
  46: "owner/research: no redemption ladder (amounts, horizon) is defined for #189",
  47: "owner/research: reserve composition is outside the current model (card limits); needs #184 evidence fields",
  48: "owner decision: severity per freeze-power holder (#189 lists capabilities, not who holds them)",
  49: "patches/stablecoin-evidence-fields.patch",
};

const load = async (root, rel) => import(pathToFileURL(path.join(root, rel)).href);
async function mods(root) {
  return {
    root,
    rwa: await load(root, "worker/lib/class-rwa.js"),
    nft: await load(root, "worker/lib/class-nft.js"),
    sc: await load(root, "worker/lib/class-stablecoin.js"),
    dv: await load(root, "worker/lib/class-derivative.js"),
    lt: await load(root, "worker/lib/lookthrough.js"),
    ct: await load(root, "worker/lib/cohort-transforms.js"),
    bands: await load(root, "worker/lib/asset-bands.js"),
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────
const DAY = 86400000;
const res = (ok, detail) => ({ ok: !!ok, detail });
const all = (parts) => { const bad = Object.entries(parts).filter(([, v]) => !v).map(([k]) => k); return res(!bad.length, bad.length ? `unmet: ${bad.join("; ")}` : Object.keys(parts).join("; ")); };
const swap = (factor, fn) => (list) => list.map((e) => (e.factor === factor ? fn(e) : e));
const rwaEval = (M, d) => M.rwa.evaluateRwa(d, RF.FIXTURE_PARAMS, { as_of: RF.AS_OF });
const dimOf = (ev, key) => (ev.dimensions || []).find((d) => d.key === key);
const rwaDecide = (M, ev) => {
  const inp = M.rwa.toDecideInput(ev, { as_of: RF.AS_OF, gate_passed: true, model_state: "active", coverage: 1, sources: 3, history_days: 60 });
  return inp && M.bands.decide(inp, RF.DECIDE_PARAMS);
};
const nftEval = (M, d) => M.nft.evaluateNftCollection(d, NF.FIXTURE_PARAMS, { as_of: NF.AS_OF });
const scEval = (M, d) => M.sc.evaluateStablecoin(d, SF.FIXTURE_PARAMS, { as_of: SF.AS_OF, hybrid_rules: SF.HYBRID_RULES });
const scFix = (id) => SF.FIXTURES.find((f) => f.id === id).dossier;
const dvEval = (M, p) => M.dv.evaluatePosition(p, { edges: DF.EDGES, ratings: DF.RATINGS, P: DF.FIXTURE_PARAMS, as_of: DF.AS_OF });
const dvFix = (id) => DF.FIXTURES.find((f) => f.id === id).position;
const LIMITS = { max_depth: DF.FIXTURE_PARAMS.traversal.max_depth, max_steps: DF.FIXTURE_PARAMS.traversal.max_steps };

// Cohort (#171/#172) observation builders. Times are integers (ms), as the transforms expect.
const T0 = Date.UTC(2026, 11, 1);
const steward = (review_date = T0 - 5 * DAY) => ({ steward_role: "rwa-steward", document_ref: "synthetic-doc/register-1", review_date });
const v2 = (M) => typeof M.ct.tokenizationType === "function"; // cohort-transforms 2.x (#878)
const num = (x) => Number(x?.value ?? x);

/** One RWA asset, both cohort-transform versions. kind: distributed | represented. */
function rwaInput(M, id, kind, { curatedSupply = false, navDays = 1, typeReview, supply = "1000", nav = "1.01", price = "1.02" } = {}) {
  if (v2(M)) {
    const asset = { id, tokenizationType: kind, typeEvidence: steward(typeReview) };
    const obs = [
      { subject_id: id, kind: "supply", supply: { base: supply, decimals: 0 }, observed_at: T0 - DAY, source: "synthetic_chain", evidence: "synthetic-read/1", ...(curatedSupply ? { curated: steward() } : {}) },
      { subject_id: id, kind: "nav", navPerToken: { amount: nav, currency: "USD" }, valuation_date: T0 - navDays * DAY, observed_at: T0 - navDays * DAY + 3600e3, source: "synthetic_issuer", evidence: "synthetic-doc/nav" },
      { subject_id: id, kind: "price", price: { amount: price, currency: "USD" }, observed_at: T0 - DAY, source: "synthetic_venue", evidence: "synthetic-read/price" },
    ];
    return { asset, obs };
  }
  const asset = { id, measures: ["distributed", "represented", "nav"] };
  const obs = [
    { subject_id: id, kind: "distributed", supply: { base: supply, decimals: 0 }, price: { amount: price, currency: "USD" }, observed_at: T0 - DAY, source: "synthetic_chain", evidence: "synthetic-read/1", ...(curatedSupply ? { curated: steward() } : {}) },
    { subject_id: id, kind: "represented", amount: { value: "1200", currency: "USD" }, observed_at: T0 - DAY, curated: steward(typeReview) },
    { subject_id: id, kind: "nav", amount: { value: "1010", currency: "USD" }, valuation_date: T0 - navDays * DAY, observed_at: T0 - navDays * DAY + 3600e3, source: "synthetic_issuer", evidence: "synthetic-doc/nav" },
  ];
  return { asset, obs };
}
/** The NAV-ranked row for an asset, whichever version. */
function navRow(M, id, opts = {}) {
  const { asset, obs } = rwaInput(M, id, "distributed", opts);
  return v2(M) ? M.ct.rwaRow(asset, obs, { asOf: T0, navBudgetMs: 10 * DAY }) : M.ct.rwaRow(asset, "nav", obs, { asOf: T0, navBudgetMs: 10 * DAY });
}

// NFT cohort observations
const nftObs = (id, { floorAt = T0 - 3600e3, eligible = "1000", sales = { count: "12", volume: { amount: "24", currency: "USD" } }, bids = [{ price: "1.9", quantity: "3" }] } = {}) => [
  { subject_id: id, kind: "floor", amount: "2", currency: "USD", observed_at: floorAt, source: "synthetic_market" },
  ...(eligible == null ? [] : [{ subject_id: id, kind: "eligible", base: eligible, definition: "nft_eligible", observed_at: T0 - DAY, source: "synthetic_registry" }]),
  ...(sales ? [{ subject_id: id, kind: "sales", window: "P30D", ...sales, observed_at: T0 - 3600e3, source: "synthetic_market" }] : []),
  ...(bids ? [{ subject_id: id, kind: "bids", levels: bids, currency: "USD", observed_at: T0 - 3600e3, source: "synthetic_market" }] : []),
];
const nftCol = (id, over = {}) => ({ id, identity: "resolved", contract: "0xc0", tokenRange: null, inclusion: { status: "included" }, ...over });

// ── probes 1–49 ─────────────────────────────────────────────────────────────
export const PROBES = [
  // RWA (#171 cohorts, #190 class model)
  [1, "#171", "RWA distributed measures use the issued-unit denominator", (M) => {
    if (!v2(M)) {
      const { asset, obs } = rwaInput(M, "rwa_a", "distributed");
      const r = M.ct.rwaRow(asset, "distributed", obs, { asOf: T0 });
      return res(false, `cohort-transforms ${M.ct.COHORT_TRANSFORMS_VERSION}: distributed = supply × market price (${r.value?.value}); #171 decision is chain-observed supply × issuer NAV per token`);
    }
    const ok = M.ct.rwaRow(rwaInput(M, "rwa_a", "distributed").asset, rwaInput(M, "rwa_a", "distributed").obs, { asOf: T0 });
    const cur = rwaInput(M, "rwa_b", "distributed", { curatedSupply: true });
    const bad = M.ct.rwaRow(cur.asset, cur.obs, { asOf: T0 });
    return all({ "value = 1000 issued units × NAV 1.01": num(ok.value) === 1010, "supply units shown": ok.supply?.base === "1000",
      "platform-reported supply refused for distributed": bad.status === "withheld" && /chain-observed/.test(bad.reason) });
  }],
  [2, "#171", "represented measures distinguish legal claims from token balances", (M) => {
    if (v2(M)) {
      const r = rwaInput(M, "rwa_r", "represented", { curatedSupply: true });
      const row = M.ct.rwaRow(r.asset, r.obs, { asOf: T0 });
      const d = rwaInput(M, "rwa_d", "distributed", { curatedSupply: true });
      return all({ "represented units come from the register with a document": row.supply?.curated?.documentRef === "synthetic-doc/register-1",
        "type itself carries evidence": !!row.typeEvidence?.documentRef,
        "distributed refuses register-reported units": M.ct.rwaRow(d.asset, d.obs, { asOf: T0 }).status === "withheld" });
    }
    const { asset, obs } = rwaInput(M, "rwa_r", "represented");
    const rep = M.ct.rwaRow(asset, "represented", obs, { asOf: T0 });
    const cur = rwaInput(M, "rwa_d", "distributed", { curatedSupply: true });
    const dist = M.ct.rwaRow(cur.asset, "distributed", cur.obs, { asOf: T0 });
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    return all({ "represented is a documented register amount": rep.curated?.documentRef === "synthetic-doc/register-1" && rep.supply === undefined,
      "distributed refuses register amounts": dist.status === "withheld" && dist.reason === "distributed-must-be-chain-observed",
      "class model keeps distributed and represented apart": ev.display.size.distributed === 1_000_000 && ev.display.size.represented === 1_200_000 });
  }],
  [3, "#171/#190", "NAV-ranked RWA results disclose valuation age", (M) => {
    const r = navRow(M, "rwa_n");
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    return all({ "row carries valuation date": Number.isInteger(r.valuationDate ?? r.nav?.valuationDate), "row carries NAV age": r.navAgeMs === DAY,
      "class display carries nav_age_days": ev.display.nav_age_days === 1 });
  }],
  [4, "#171/#190", "stale NAV cannot appear as current valuation evidence", (M) => {
    const r = navRow(M, "rwa_s", { navDays: 20 });
    const coh = v2(M) ? M.ct.rankCohort("rwa-distributed", [r]) : M.ct.rankCohort("rwa-nav", [r]);
    const ev = rwaEval(M, RF.FIXTURES.find((f) => f.id === "nav_stale").dossier);
    return all({ "row is stale-nav with no value": r.status === "stale-nav" && !r.value, "dated history kept": !!r.history?.valuationDate,
      "not ranked, not in total": coh.ranked.length === 0 && coh.total === null,
      "class NAV dimension stale": dimOf(ev, "nav_valuation")?.state === "stale", "NAV-derived size withheld": ev.display.size.nav_total === null && !!ev.display.nav_total_withheld });
  }],
  [5, "#190", "RWA classes preserve legal priority differences", (M) => {
    const sev = ["senior_secured", "senior_unsecured", "subordinated", "equity_like"].map((p) => {
      const ev = rwaEval(M, RF.complete(`rwa_${p}`, {}, swap("legal_claim", (e) => ({ ...e, finding: { ...e.finding, position: p } }))));
      return { p, d: dimOf(ev, "legal_claim") };
    });
    return all({ "severity strictly ordered by priority": sev.every((s, i) => i === 0 || s.d.severity > sev[i - 1].d.severity),
      "the dimension names the priority it read": sev.every((s) => s.d.position === s.p) });
  }],
  [6, "#190", "issuer and custodian are distinct entities", (M) => {
    const ok = rwaEval(M, RF.complete("rwa_ok"));
    const same = rwaEval(M, RF.FIXTURES.find((f) => f.id === "same_entity").dossier);
    const unk = rwaEval(M, RF.FIXTURES.find((f) => f.id === "issuer_unknown").dossier);
    const noCust = rwaEval(M, RF.complete("rwa_nocust", { entities: { issuer: "ent_issuer_1", custodians: [] } }));
    const nc = dimOf(noCust, "issuer_custodian");
    return all({ "independent roles flagged false": dimOf(ok, "issuer_custodian")?.independence_flag === false,
      "same entity flagged": dimOf(same, "issuer_custodian")?.independence_flag === true,
      "issuer name is not an entity": unk.subject_state === "unassigned",
      "no custodian entity is not read as independent": nc?.state !== "assessed" || nc.severity !== RF.FIXTURE_PARAMS.issuer_custodian.independent_severity });
  }],
  [7, "#190/#189", "reserve evidence names its reporting period and scope", (M) => {
    const withP = rwaEval(M, RF.complete("rwa_p", {}, swap("reserve_attestation", (e) => ({ ...e, finding: { ...e.finding, period_end: RF.daysBefore(25) } }))));
    const a = dimOf(withP, "reserve_attestation")?.attestation;
    const noP = rwaEval(M, RF.complete("rwa_ok"));
    const sc = scEval(M, { ...scFix("fiat_ok"), attestations: [{ date: SF.hoursBefore(20 * 24), type: "attestation", source: "synthetic_attestor" }] });
    const r = sc.features.reserve || {};
    return all({ "RWA: period_end and scope shown": a?.period_end === RF.daysBefore(25) && a?.scope === "holdings",
      "RWA: an unstated period is flagged": noP.notes.includes("attestation_period_unstated"),
      "stablecoin: period and scope fields present (null when unstated)": "period_end" in r && "scope" in r,
      "stablecoin: unstated period/scope flagged": (r.missing || []).includes("period_end") && (r.missing || []).includes("scope") });
  }],
  [8, "#190/#189", "reserve attestations are not presented as audits unless the source says so", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    const a = dimOf(ev, "reserve_attestation");
    const untyped = rwaEval(M, RF.complete("rwa_untyped", {}, swap("reserve_attestation", (e) => ({ ...e, finding: { ...e.finding, type: undefined } }))));
    const sc = scEval(M, scFix("fiat_ok"));
    return all({ "RWA: type shown as the document states (attestation)": a?.attestation?.type === "attestation",
      "RWA: audit severity used only for type audit": a?.severity === RF.FIXTURE_PARAMS.attestation.type_severity.attestation,
      "RWA: unstated type is never the audit severity": dimOf(untyped, "reserve_attestation")?.severity !== RF.FIXTURE_PARAMS.attestation.type_severity.audit,
      "stablecoin: type carried from the document": sc.features.reserve?.latest?.type === "attestation" });
  }],
  [9, "#190", "settlement delays are represented in the RWA evidence", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    const s = dimOf(ev, "settlement");
    const missing = rwaEval(M, RF.complete("rwa_nodays", {}, swap("settlement", (e) => ({ ...e, finding: { restricted: false } }))));
    return all({ "severity from settlement days (2 × 5)": s?.severity === 10, "terms link the document": s?.terms?.document_ref?.startsWith("synthetic-doc/"),
      "missing days never defaulted": dimOf(missing, "settlement")?.state === "insufficient" && dimOf(missing, "settlement").missing_indicators?.includes("settlement_days") });
  }],
  [10, "#190", "redemption gates and suspension rights remain visible", (M) => {
    const used = rwaEval(M, RF.FIXTURES.find((f) => f.id === "gate_used").dossier);
    const right = rwaEval(M, RF.complete("rwa_right", {}, swap("gates_recourse", (e) => ({ ...e, finding: { ...e.finding, gate_right: true } }))));
    const unstated = rwaEval(M, RF.complete("rwa_gu", {}, swap("gates_recourse", (e) => ({ ...e, finding: { recourse: "claim_on_fund_assets" } }))));
    return all({ "gate used: counted and severe": dimOf(used, "gates_recourse")?.gate_events_in_window === 1 && dimOf(used, "gates_recourse").severity === 85,
      "gate right alone visible in severity": dimOf(right, "gates_recourse")?.severity === RF.FIXTURE_PARAMS.gates.right_severity,
      "unstated gate right is insufficient": dimOf(unstated, "gates_recourse")?.missing_indicators?.includes("gate_right") });
  }],
  [11, "#190", "recourse claims link to dated source material", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    const t = dimOf(ev, "gates_recourse")?.terms;
    const chain = rwaEval(M, RF.complete("rwa_chain", {}, swap("gates_recourse", (e) => ({ ...e, source_class: "node_rpc" }))));
    return all({ "terms carry document_ref and document_date": !!t?.document_ref && !!t?.document_date,
      "chain read is not a recourse term": dimOf(chain, "gates_recourse")?.state === "insufficient" && chain.ignored_evidence.some((x) => x.reason === "terms_need_documentary_source") });
  }],
  [12, "#190", "off-chain evidence has a reviewer and review date", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    const nobody = rwaEval(M, RF.complete("rwa_norev", {}, swap("settlement", (e) => ({ ...e, reviewers: [] }))));
    return all({ "subject review date shown": ev.display.reviewed_at === RF.daysBefore(10) && !!ev.display.next_review_at,
      "item with no reviewer is not read": dimOf(nobody, "settlement")?.state !== "assessed" });
  }],
  [13, "#190", "missing legal evidence reduces coverage as specified", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_nolegal", {}, (l) => l.filter((e) => e.factor !== "legal_claim")));
    const dec = rwaDecide(M, ev);
    return all({ "legal dimension insufficient": dimOf(ev, "legal_claim")?.state === "insufficient",
      "not rated: required_dimension_insufficient": dec && dec.state !== "rated" && dec.reasons.includes("required_dimension_insufficient") });
  }],
  [14, "#190/#171", "RWA corrections preserve the earlier reported value", (M) => {
    const corrected = RF.complete("rwa_corr", {}, (l) => [...l, { ...l.find((e) => e.factor === "nav_valuation"), id: "e_nav_corr", document_date: RF.daysBefore(0.5), finding: { nav_source: "published_report", frequency_days: 1, valuation_at: RF.daysBefore(1), restates: "e_nav" } }]);
    const ev = rwaEval(M, corrected);
    const nav = dimOf(ev, "nav_valuation");
    const a = navRow(M, "rwa_c");
    const { asset, obs } = rwaInput(M, "rwa_c", "distributed");
    const fix = obs.map((o) => (o.kind === "nav" ? { ...o, observed_at: T0 - 60e3, ...(v2(M) ? { navPerToken: { amount: "1.00", currency: "USD" } } : { amount: { value: "1000", currency: "USD" } }) } : o));
    const all2 = [...obs, ...fix.filter((o) => o.kind === "nav")];
    const before = v2(M) ? M.ct.rwaRow(asset, all2, { asOf: T0 - 120e3 }) : M.ct.rwaRow(asset, "nav", all2, { asOf: T0 - 120e3 });
    const after = v2(M) ? M.ct.rwaRow(asset, all2, { asOf: T0 }) : M.ct.rwaRow(asset, "nav", all2, { asOf: T0 });
    return all({ "both items kept in the evidence ids": nav?.evidence_ids?.includes("e_nav") && nav.evidence_ids.includes("e_nav_corr"),
      "snapshot before the correction reproduces the earlier value": num(before.value) === num(a.value) && num(after.value) === 1000 });
  }],
  [15, "#190", "a tokenized share is not mistaken for direct ownership", (M) => {
    const ev = rwaEval(M, RF.complete("rwa_ok"));
    const l = dimOf(ev, "legal_claim");
    const mism = rwaEval(M, RF.complete("rwa_mis", {}, swap("legal_claim", (e) => ({ ...e, finding: { ...e.finding, instrument: "direct_claim" } }))));
    return all({ "legal dimension names the instrument": l?.instrument === "fund_share",
      "instrument contradicting the structure is not assessed": dimOf(mism, "legal_claim")?.state !== "assessed" });
  }],
  [16, "#171/#164", "multiple claims on the same underlying are not counted twice", (M) => {
    const a = rwaInput(M, "rwa_x", "distributed"), b = rwaInput(M, "rwa_y", "distributed");
    if (v2(M)) {
      const stable = { ...b.asset, assetClass: "stablecoin" };
      const out = M.ct.rwaCohorts([a.asset, stable], [...a.obs, ...b.obs], { asOf: T0, navBudgetMs: 10 * DAY });
      const c = out.cohorts["rwa-distributed"];
      return all({ "stablecoin-RWA left to the fungible total": c.ranked.length === 1 && c.coverage.inTotal === 1, "one cohort per asset": !out.cohorts["rwa-represented"].ranked.length });
    }
    const out = M.ct.rwaCohorts([a.asset, { ...b.asset, inFungibleTotal: true }], [...a.obs, ...b.obs], { asOf: T0, navBudgetMs: 10 * DAY });
    const c = out.cohorts["rwa-nav"];
    return all({ "asset in the fungible total ranked but not summed": c.ranked.length === 2 && c.coverage.inTotal === 1 && c.coverage.notInTotal === 1,
      "no cross-measure total": !("total" in out) });
  }],
  [17, "#171/#167", "each RWA cohort reports its own denominator", (M) => {
    const a = rwaInput(M, "rwa_1", "distributed"), b = rwaInput(M, "rwa_2", "represented"), c = rwaInput(M, "rwa_3", "distributed", { navDays: 30 });
    const out = M.ct.rwaCohorts([a.asset, b.asset, c.asset], [...a.obs, ...b.obs, ...c.obs], { asOf: T0, navBudgetMs: 10 * DAY });
    const cs = Object.values(out.cohorts);
    return all({ "every cohort has coverage.denominator": cs.every((x) => Number.isInteger(x.coverage.denominator)),
      "denominators differ by cohort content": new Set(cs.map((x) => `${x.cohort}:${x.coverage.denominator}`)).size === cs.length });
  }],
  [18, "#171/#167", "cohort inclusion can be reconstructed as of the snapshot date", (M) => {
    const late = rwaInput(M, "rwa_late", v2(M) ? "represented" : "distributed", { typeReview: T0 + 5 * DAY });
    const at = (asOf) => (v2(M) ? M.ct.rwaRow(late.asset, late.obs, { asOf }) : M.ct.rwaRow(late.asset, "represented", late.obs, { asOf }));
    const r = at(T0);
    const early = v2(M) ? M.ct.rwaRow(late.asset, late.obs, { asOf: T0 - 3 * DAY }) : M.ct.rwaRow(late.asset, "nav", late.obs, { asOf: T0 - 3 * DAY });
    return all({ "observation after the snapshot is not used": early.status !== "computed" || early.valuationDate < T0 - 3 * DAY,
      "steward evidence reviewed after the snapshot does not include the asset": !["computed", "curated"].includes(r.status) });
  }],

  // NFT (#172 cohort, #192 class model)
  [19, "#192/#172", "NFT collection identity is separate from token identity", (M) => {
    const ev = nftEval(M, NF.healthy());
    const itemBid = nftEval(M, NF.healthy("col_ib", { bids: { ...NF.healthy().bids, levels: [{ price: 5, quantity: 50, token_id: 7 }, ...NF.healthy().bids.levels] } }));
    const rows = [nftCol("col_s1", { tokenRange: [0, 999] }), nftCol("col_s2", { tokenRange: [1000, 1999] })].map((c) => M.ct.nftRow(c, nftObs(c.id), { asOf: T0 }));
    return all({ "subject is the collection": ev.scope === "collection" && ev.statement === M.nft.COLLECTION_STATEMENT,
      "token bids are not collection depth": itemBid.factors.bid_depth.item_bids_excluded === 1,
      "shared contract → two identities": rows[0].identity.contract === rows[1].identity.contract && rows[0].identity.tokenRange !== rows[1].identity.tokenRange && rows.every((r) => r.status === "computed") });
  }],
  [20, "#192", "collection metadata changes are dated and attributable", (M) => {
    const ev = nftEval(M, NF.healthy("col_m", { metadata: { source: "synthetic_source", as_of: NF.daysFrom(-1), storage: "mutable_host", controller: "eoa", upgradeable: true } }));
    const undated = nftEval(M, NF.healthy("col_u", { metadata: { storage: "onchain", controller: "none" } }));
    const f = ev.factors.metadata_mutability;
    return all({ "dated with source": f.as_of === NF.daysFrom(-1) && f.source === "synthetic_source", "controller named": f.controller === "eoa",
      "undated metadata not assessed": undated.factors.metadata_mutability.state === "insufficient" });
  }],
  [21, "#192", "wash-trading sensitivity is reported with its method", (M) => {
    const s = nftEval(M, NF.FIXTURES.find((x) => x.id === "minor_wash").dossier).factors.sales_activity;
    return all({ "raw and filtered both shown": !!s.raw && !!s.filtered, "gap reported": Number.isFinite(s.gap),
      "filters and parameters named": s.filtered?.provenance?.filters?.length === 4 && !!s.filtered.provenance.parameters });
  }],
  [22, "#192/#172", "executed sales are separated from listings and bids", (M) => {
    const ev = nftEval(M, NF.healthy());
    const row = M.ct.nftRow(nftCol("col_x"), nftObs("col_x"), { asOf: T0 });
    return all({ "class: floors are labelled ask floors, apart from sales": ev.display.floors.every((x) => /ask floor/.test(x.label)) && ev.factors.sales_activity.raw.provenance.kind === "source_records",
      "class: bids a separate dimension": !!ev.factors.bid_depth.depth,
      "cohort: floor, sales and bids are separate parts": !!row.floor && row.sales.status === "observed" && row.bids.status === "observed" });
  }],
  [23, "#192/#172", "bid depth is tied to a defined execution size", (M) => {
    const d = nftEval(M, NF.healthy()).factors.bid_depth;
    const row = M.ct.nftRow(nftCol("col_b"), nftObs("col_b"), { asOf: T0 });
    return all({ "class: one row per stated quantity (≥3)": d.depth.length >= 3 && d.depth.every((x) => Number.isInteger(x.quantity)),
      "class: reference quantity named": d.reference?.quantity === NF.FIXTURE_PARAMS.bids.reference_quantity,
      "cohort: depth per stated level with quantity": row.bids.depth.every((x) => x.level && x.quantity != null) && row.bids.absorbableFloorSales != null });
  }],
  [24, "#172", "floor prices with no eligible supply are withheld", (M) => {
    const none = M.ct.nftRow(nftCol("col_n"), nftObs("col_n", { eligible: null }), { asOf: T0 });
    const zero = M.ct.nftRow(nftCol("col_z"), nftObs("col_z", { eligible: "0" }), { asOf: T0 });
    const c = M.ct.rankCohort("nft-indicative", [none, zero]);
    return all({ "no-eligible-supply, no value": [none, zero].every((r) => r.status === "no-eligible-supply" && !r.value), "not ranked": c.ranked.length === 0 && c.coverage.withheld === 2 });
  }],
  [25, "#172", "eligible NFT supply rules are documented", (M) => {
    const p = path.join(M.root, "docs/methodology/nft-indicative-cohort.md");
    const t = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    const row = M.ct.nftRow(nftCol("col_e"), nftObs("col_e"), { asOf: T0 });
    return all({ "methodology file exists (#172 names it)": !!t, "defines eligible supply incl. burned and locked tokens": /eligible supply/i.test(t) && /burn/i.test(t) && /lock/i.test(t),
      "row states the definition used": row.eligibleSupply?.definition === "nft_eligible" });
  }],
  [26, "#172/#192", "spam and suspected wash activity affect eligibility explicitly", (M) => {
    const spam = M.ct.nftRow(nftCol("col_sp", { inclusion: { status: "excluded", reason: "spam-lookalike" } }), nftObs("col_sp"), { asOf: T0 });
    const look = nftEval(M, NF.healthy("col_look", { identity: { ...NF.healthy().identity, lookalike_of: "col_healthy" } }));
    const wash = nftEval(M, NF.FIXTURES.find((x) => x.id === "wash_pair").dossier);
    return all({ "cohort: spam excluded with reason": spam.status === "excluded-spam" && spam.reason === "spam-lookalike",
      "class: lookalike excluded": look.subject_state === "excluded" && look.reason === "spam_or_lookalike",
      "class: wash-sensitive sales withheld, not scored": wash.factors.sales_activity.state === "wash_sensitive",
      "cohort: wash flag reserved (null until #113)": M.ct.nftRow(nftCol("col_w"), nftObs("col_w"), { asOf: T0 }).sales.washTradingFlag === null });
  }],
  [27, "#192/#172", "thin trading cannot imply reliable floor valuation", (M) => {
    const inactive = nftEval(M, NF.healthy("col_thin", { sales: { ...NF.healthy().sales, lifetime_trades: 3 } }));
    const dormant = nftEval(M, NF.healthy("col_dorm", { sales: { ...NF.healthy().sales, trades: [] } }));
    const row = M.ct.nftRow(nftCol("col_t"), nftObs("col_t", { sales: { count: "0" } }), { asOf: T0 });
    return all({ "below activity minimum excluded": inactive.subject_state === "excluded" && inactive.reason === "inactive_below_minimum",
      "no window sales: high severity, stated": dormant.factors.sales_activity.state === "observed_none" && /No executed sale/.test(dormant.factors.sales_activity.statement),
      "cohort: zero sales labelled indicative, sales observed-zero": row.label === "indicative" && row.sales.status === "observed-zero" });
  }],
  [28, "#192/#172", "stale collection metadata is not treated as fresh evidence", (M) => {
    const ev = nftEval(M, NF.healthy("col_old", { metadata: { source: "s", as_of: NF.daysFrom(-40), storage: "onchain", controller: "none" } }));
    const row = M.ct.nftRow(nftCol("col_sf"), nftObs("col_sf", { floorAt: T0 - 5 * DAY }), { asOf: T0, floorBudgetMs: 2 * DAY });
    return all({ "class: metadata stale": ev.factors.metadata_mutability.state === "stale", "cohort: stale floor withheld with history": row.status === "stale-floor" && !row.value && !!row.history });
  }],
  [29, "#192", "NFT ownership concentration uses a stated denominator", (M) => {
    const f = nftEval(M, NF.healthy()).factors.ownership_concentration;
    return all({ "items counted": f.items_counted === 1000, "excluded escrow items stated": f.items_excluded === 50, "supply coverage stated": f.supply_coverage === 1, "unseen items stated": f.items_unseen === 0 });
  }],
  [30, "#192/#172", "collection and token views do not mix their metrics", (M) => {
    const h = M.nft.holdingsFigure(3, 2.5);
    const c = M.ct.rankCohort("nft-indicative", [M.ct.nftRow(nftCol("col_v"), nftObs("col_v"), { asOf: T0 })]);
    let threw = false;
    try { M.ct.rankCohort("nft-indicative", [{ id: "x", measure: "circulating_cap", status: "computed" }]); } catch { threw = true; }
    return all({ "wallet figure labelled count × collection figure": /collection figure/.test(h.label) && h.statement === M.nft.COLLECTION_STATEMENT,
      "cohort labelled indicative": c.label === "indicative", "a fungible row cannot enter the NFT cohort": threw });
  }],
  [31, "#172/#192", "excluded collections retain a reason and review state", (M) => {
    const row = M.ct.nftRow(nftCol("col_ex", { inclusion: { status: "excluded", reason: "spam-lookalike", review_state: "confirmed", reviewed_at: T0 - DAY, reviewer_role: "nft-steward" } }), nftObs("col_ex"), { asOf: T0 });
    const ev = nftEval(M, NF.healthy("col_lk", { identity: { ...NF.healthy().identity, lookalike_of: "col_healthy" }, review: { state: "confirmed", reviewed_at: NF.daysFrom(-2), reviewer_role: "nft-steward" } }));
    return all({ "cohort: reason kept": row.reason === "spam-lookalike", "cohort: review state kept": row.review?.state === "confirmed",
      "class: reason kept": ev.reason === "spam_or_lookalike", "class: review state kept": ev.review?.state === "confirmed" });
  }],
  [32, "#172", "NFT price corrections preserve prior snapshot values", (M) => {
    const obs = [...nftObs("col_c"), { subject_id: "col_c", kind: "floor", amount: "1.5", currency: "USD", observed_at: T0 - 60e3, source: "synthetic_market", corrects: T0 - 3600e3 }];
    const before = M.ct.nftRow(nftCol("col_c"), obs, { asOf: T0 - 120e3 });
    const after = M.ct.nftRow(nftCol("col_c"), obs, { asOf: T0 });
    return all({ "snapshot before the correction keeps floor 2": before.floor.amount === "2" && num(before.value) === 2000, "after: corrected floor": after.floor.amount === "1.5" });
  }],
  [33, "#172/#192", "NFT cohort output distinguishes indicative values from executed sales", (M) => {
    const row = M.ct.nftRow(nftCol("col_i"), nftObs("col_i"), { asOf: T0 });
    return all({ "value is nft_indicative_value, labelled": row.value.measure === "nft_indicative_value" && row.label === "indicative",
      "sales are counts and volumes, not a value": row.sales.count === "12" && row.sales.volume?.amount === "24" && !("value" in row.sales) });
  }],

  // Derivative / look-through (#191)
  [34, "#191", "derivative positions expose the underlying look-through path", (M) => {
    const ev = dvEval(M, { subject_id: "ast_wsteth", position_type: "lst", factors: { counterparty: DF.F.queue5, slashing: DF.F.slashOk, depeg: DF.F.depegOk } });
    const lt = M.lt.lookThrough([{ position_id: "prt_1", asset_id: "ast_a", quantity: "1", value: "100", source_id: "s", chain: "ethereum" }],
      { ast_a: { relation: "wraps", to: [{ asset_id: "ast_b", share: "1", as_of: "2026-11-30", source: "s", status: "observed" }] } });
    return all({ "class: weights carry edge paths": ev.weights?.[0]?.paths?.[0]?.length === 2, "portfolio: legs carry path and lineage": lt.legs[0]?.path?.join(">") === "ast_a>ast_b" && lt.legs[0].lineage.length === 1 });
  }],
  [35, "#191", "nested positions terminate at the configured depth limit", (M) => {
    const r = M.dv.resolve("ast_d1", M.dv.lookthroughIndex(DF.EDGES, DF.AS_OF), LIMITS);
    const g = {}; for (let i = 0; i < 7; i++) g[`ast_n${i}`] = { to: [{ asset_id: `ast_n${i + 1}`, share: "1", status: "observed" }] };
    const lt = M.lt.lookThrough([{ position_id: "prt_1", asset_id: "ast_n0", quantity: "1", value: "10", source_id: "s", chain: "ethereum" }], g, { maxDepth: 3 });
    return all({ "class: unresolved_depth lists edges": r.state === "unresolved_depth" && r.edges.length === 5, "portfolio: depth guard, value kept opaque": lt.guards.max_depth_hit && lt.totals.opaque === "10" });
  }],
  [36, "#191", "cyclic positions are detected and reported", (M) => {
    const ev = dvEval(M, { subject_id: "ast_loop_a", position_type: "receipt", factors: {} });
    const lt = M.lt.lookThrough([{ position_id: "prt_1", asset_id: "ast_a", quantity: "1", value: "10", source_id: "s", chain: "ethereum" }],
      { ast_a: { to: [{ asset_id: "ast_b", share: "1", status: "observed" }] }, ast_b: { to: [{ asset_id: "ast_a", share: "1", status: "observed" }] } });
    return all({ "class: unresolved_loop with edges": ev.subject_state === "unresolved_loop" && ev.edges.length === 2, "portfolio: cycle reported": lt.guards.cycles.length === 1 });
  }],
  [37, "#191", "shared underlying exposure is counted once where required", (M) => {
    const idx = M.dv.lookthroughIndex(DF.EDGES, DF.AS_OF);
    const p = M.dv.attributeExposure(DF.PORTFOLIO, idx, LIMITS);
    const c = M.dv.cohortSupply(DF.COHORT, idx, LIMITS);
    return all({ "portfolio equals hand figure": JSON.stringify(p.exposure) === JSON.stringify(DF.PORTFOLIO_HAND) && p.deduplicated.length >= 1,
      "cohort canonical and claims equal hand figure": JSON.stringify(c.canonical) === JSON.stringify(DF.COHORT_HAND.canonical) && JSON.stringify(c.claims) === JSON.stringify(DF.COHORT_HAND.claims) });
  }],
  [38, "#191", "leverage measures state their numerator and denominator", (M) => {
    const ev = dvEval(M, { subject_id: "ast_susdc", position_type: "receipt", factors: { counterparty: DF.F.instant, leverage: DF.F.loop, depeg: DF.F.depegOk } });
    const l = ev.factors.leverage;
    return all({ "leverage value": l.leverage === 2.734375, "numerator and denominator named": !!l.basis?.numerator && !!l.basis?.denominator });
  }],
  [39, "#191", "slashing risk is linked to the relevant staking relationship", (M) => {
    const ev = dvEval(M, dvFix("lst_native"));
    const s = ev.factors.slashing;
    return all({ "slashing assessed": s.state === "assessed", "names the staking edge(s)": Array.isArray(s.staking_edges) && s.staking_edges.length === 1 });
  }],
  [40, "#191", "LST depeg evidence is separate from validator evidence", (M) => {
    const ev = dvEval(M, dvFix("lst_native"));
    const noDepeg = dvEval(M, { ...dvFix("lst_native"), factors: { ...dvFix("lst_native").factors, depeg: undefined } });
    return all({ "separate factors, own sources": ev.factors.depeg.source && ev.factors.slashing.source && ev.factors.depeg.observations > 0,
      "missing depeg leaves slashing untouched": noDepeg.factors.depeg.state === "insufficient" && noDepeg.factors.slashing.state === "assessed" });
  }],
  [41, "#191", "LP positions identify both pool assets and the valuation source", (M) => {
    const lp = dvFix("lp_two_leg");
    const ev = dvEval(M, { ...lp, pool: { ...lp.pool, source: "synthetic_pool_read", as_of: DF.daysFrom(-1) } });
    return all({ "two legs named": ev.weights.map((w) => w.subject_id).sort().join(",") === "ast_eth,ast_usdc",
      "valuation source and time stated": ev.valuation?.source === "synthetic_pool_read" && ev.valuation?.method === "pool_state" });
  }],
  [42, "#191", "bridged positions identify the bridge dependency", (M) => {
    const ev = dvEval(M, { subject_id: "ast_weth_l2", position_type: "bridged", factors: { counterparty: DF.F.instant, depeg: DF.F.depegOk, bridge: { ...DF.F.bridgeOk, bridge_id: "ent_bridge_1" } } });
    return all({ "path goes through a bridged_from edge": ev.weights?.[0]?.paths?.[0]?.length === 1, "bridge factor assessed": ev.factors.bridge.state === "assessed",
      "bridge identified": ev.factors.bridge.bridge_id === "ent_bridge_1" && ev.factors.bridge.bridge_edges?.length === 1 });
  }],
  [43, "#191", "counterparty evidence is not inferred solely from a ticker", (M) => {
    const tick = dvEval(M, { subject_id: "ast_x", position_type: "receipt", underlying: "USDC", factors: { counterparty: DF.F.instant } });
    const noFact = dvEval(M, { subject_id: "ast_susdc", position_type: "receipt", factors: { leverage: DF.F.noLeverage, depeg: DF.F.depegOk } });
    return all({ "ticker underlying excluded": tick.subject_state === "excluded" && tick.reason === "underlying_by_ticker",
      "no dated counterparty fact → insufficient": noFact.factors.counterparty.state === "insufficient" });
  }],

  // Stablecoins (#189)
  [44, "#189", "stablecoin classes do not mix fiat-backed and algorithmic peers", (M) => {
    const ids = SF.FIXTURES.map((f) => ({ f, ev: scEval(M, f.dossier) })).filter((x) => x.ev.group);
    const v = M.sc.crossGroupView(ids.map((x) => ({ ...x.ev, subject_id: x.f.id })));
    const hyb = M.sc.assignGroup({ reserve_model: "hybrid" }, {});
    return all({ "each item names one group": v.every((r) => M.sc.PEER_GROUPS.includes(r.group)), "fiat and algorithmic both present, never ranked together": new Set(v.map((r) => r.group)).size >= 2 && v.every((r) => !("rank" in r)),
      "unruled hybrid unassigned": hyb.state === "group_unassigned" });
  }],
  [45, "#189", "peg deviation records its observation window", (M) => {
    const ev = scEval(M, scFix("fiat_ok"));
    const w = ev.features.peg?.window;
    return all({ "window start and end recorded": !!w?.start && w?.end === SF.AS_OF, "window length matches parameter": w && (Date.parse(w.end) - Date.parse(w.start)) / 1000 === SF.FIXTURE_PARAMS.groups.fiat_backed.peg.window_seconds });
  }],
  [46, "#189", "redemption depth is tied to a specified amount and horizon", (M) => {
    const ev = scEval(M, scFix("fiat_ok"));
    const r = ev.features.redemption || {};
    return res(Array.isArray(r.depth) && r.depth.every((x) => x.amount != null && x.horizon), "redemption reads access and suspensions only; no depth by amount and horizon");
  }],
  [47, "#189", "reserve liquidity distinguishes liquid from restricted assets", (M) => {
    const ev = scEval(M, scFix("fiat_ok"));
    const r = ev.features.reserve || {};
    return res(r.composition && "liquid" in r.composition && "restricted" in r.composition, "reserve evidence reads date and type only; composition is not read (card: limits)");
  }],
  [48, "#189", "issuer and custodian freeze powers are separately represented", (M) => {
    const d = { ...scFix("fiat_ok"), freeze: { source: "synthetic_issuer_filing", as_of: SF.hoursBefore(48), capability: true, holders: [{ role: "issuer", power: "blacklist" }, { role: "custodian", power: "account_freeze" }], events: [] } };
    const f = scEval(M, d).features.freeze || {};
    return all({ "freeze holders kept by role": Array.isArray(f.holders) && f.holders.length === 2 && f.holders.some((h) => h.role === "custodian"),
      "severity per role": Number.isFinite(f.severity_by_role?.issuer) && Number.isFinite(f.severity_by_role?.custodian) });
  }],
  [49, "#189", "oracle dependence is shown beside stablecoin evidence", (M) => {
    const crypto = SF.FIXTURES.find((f) => f.dossier.oracle);
    const ev = scEval(M, crypto.dossier);
    const o = ev.features.oracle;
    return all({ "oracle dimension present": !!dimOf(ev, "oracle_dependence"), "dependencies listed with source and as-of": Array.isArray(o?.dependencies) && !!o.source && !!o.as_of });
  }],
];

// ── run ─────────────────────────────────────────────────────────────────────
async function runAll(M) {
  const out = new Map();
  for (const [n, issue, title, fn] of PROBES) {
    let r;
    try { r = fn(M); } catch (e) { r = res(false, `threw: ${e.message}`); }
    out.set(n, { n, issue, title, ...r });
  }
  return out;
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let pass = 0, fail = 0, gaps = 0;
  const check = (name, cond, detail) => { if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); } };
  const main = await runAll(await mods(MAIN));
  for (const r of main.values()) {
    const known = KNOWN_GAPS[r.n];
    if (r.ok && known) check(`${r.n}. ${r.title} (${r.issue})`, false, `listed as a gap but passes: remove it from KNOWN_GAPS and the map`);
    else if (r.ok) check(`${r.n}. ${r.title} (${r.issue})`, true);
    else if (known && !STRICT) { gaps++; console.log(`GAP   ${r.n}. ${r.title} (${r.issue}) — ${r.detail} → ${known}`); }
    else check(`${r.n}. ${r.title} (${r.issue})`, false, r.detail);
  }
  check(`probes cover checks 1–49 once each`, PROBES.map((p) => p[0]).join() === Array.from({ length: 49 }, (_, i) => i + 1).join());

  // 50. The class evidence map has one row per check and lists every gap.
  const MAP = path.join(MAIN, "docs/validation/class-evidence/2026-12-16.md");
  const map = fs.existsSync(MAP) ? fs.readFileSync(MAP, "utf8") : "";
  const rows = new Map([...map.matchAll(/^\| (\d+) \| [^|]+\| ([^|]+)\|/gm)].map((m) => [Number(m[1]), m[2].trim()]));
  check("50. class evidence map: a row for each of checks 1–50", Array.from({ length: 50 }, (_, i) => i + 1).every((n) => rows.has(n)), [...rows.keys()].length);
  check("50. map verdicts match the probes on main", [...main.values()].every((r) => (r.ok ? rows.get(r.n) === "pass" : rows.get(r.n)?.startsWith("gap"))),
    [...main.values()].filter((r) => (r.ok ? rows.get(r.n) !== "pass" : !rows.get(r.n)?.startsWith("gap"))).map((r) => `${r.n}:${rows.get(r.n)}`));
  check("50. map links every patch it names", [...map.matchAll(/patches\/([a-z0-9-]+\.patch)/g)].every((m) => fs.existsSync(path.join(path.dirname(MAP), "patches", m[1]))));

  // Other trees: informational only.
  for (const [k, root] of Object.entries(process.env).filter(([k]) => k.startsWith("CE_ROOT_"))) {
    if (!fs.existsSync(path.join(root, "worker/lib/class-rwa.js"))) { console.log(`NOT RUN  ${k}: no checkout at ${root}`); continue; }
    const other = await runAll(await mods(root));
    const closed = [...other.values()].filter((r) => r.ok && !main.get(r.n).ok).map((r) => r.n);
    const opened = [...other.values()].filter((r) => !r.ok && main.get(r.n).ok).map((r) => `${r.n} (${r.detail})`);
    const still = [...other.values()].filter((r) => !r.ok && !main.get(r.n).ok).map((r) => r.n);
    console.log(`INFO  ${k}: closes [${closed.join(", ")}]; still open [${still.join(", ")}]${opened.length ? `; REGRESSES ${opened.join("; ")}` : ""}`);
  }
  console.log(`\n${pass}/${pass + fail} passed, ${gaps} gaps${STRICT ? " (strict)" : ""}`);
  process.exit(fail ? 1 : 0);
}
