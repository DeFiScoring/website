// Product implementation contracts (#809–#820): shell and return paths, risk
// inbox and stress, alert cases, wallet coverage ledger, protocol dossiers,
// class sections, look-through exposure, scope preservation, plans, admin
// console and trust center. Synthetic fixtures; no network.
import fs from "node:fs";
import { navFor, safeReturn, SAMPLE_PORTFOLIO, watchVsOwn, RETAINED } from "../assets/js/pro/shell.js";
import { buildInbox, parseShock, stressPosition, comparisonDraft } from "../assets/js/pro/inbox.js";
import { buildRevision } from "../assets/js/pro/revision.js";
import { offeredRules, createCaseBook } from "../assets/js/pro/alert-cases.js";
import { createLedger } from "../assets/js/pro/coverage-ledger.js";
import { buildDossier, affectedPositions, evidenceSection, AUDIT_NOTE } from "../assets/js/pro/dossier.js";
import { classSection, comparePeers, CLASS_TEMPLATES } from "../assets/js/pro/asset-sections.js";
import { lookThroughClaims, applyWaterfall, availability } from "../assets/js/pro/exposure.js";
import { saveReturn, resumeReturn, switchWorkspace, inviteState, notesFor, consentCenter, draftLocationLabel, currencyOnReturn, dataRightsReceipt, teamRoster, notificationSettings, enterpriseSignInReadiness } from "../assets/js/pro/scope.js";
import { DELETION_SCENARIOS } from "../assets/js/pro/screen-samples.js";
import { memoryStorage } from "../assets/js/pro/library.js";
import { comparisonRows, reportButton, billingState, requestOnce, seatState, aiUsage } from "../assets/js/pro/plans.js";
import { PLAN_FIXTURES } from "../assets/js/pro/screen-samples.js";
import { planStateOf, EVALUATED_FIELDS } from "../assets/js/pro/capabilities.js";
import { can } from "../assets/js/pro/capabilities.js";
import { sourceCatalog, requestControl, incidentClosure, promoteModel, rollbackModel, usageView, supportView, ADMIN_DESTINATIONS, destinationAccess, CONTROLS_LIVE } from "../assets/js/pro/admin-console.js";
import { publicStatus, scoreDisplay, correctionLink, recoveryFor, RECOVERY_STATES } from "../assets/js/pro/trust.js";
import { previewModel, defaultLayout } from "../assets/js/pro/composer.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const NOW = "2026-12-10T12:00:00Z";

/* ============ #809 shell ============ */
const nav = navFor({ signedIn: true, flags: { pro_reports: true } });
check("#809 five primary destinations, Reports one action away", nav.map((n) => n.label).join() === "Overview,Positions,Alerts,Reports,More" && nav.find((n) => n.id === "reports").path === "/dashboard/reports/");
check("#809 flag off: Reports hidden, legacy entries unchanged", !navFor({ signedIn: true }).some((n) => n.id === "reports") && navFor({}).find((n) => n.id === "overview").path === "/dashboard/");
check("#809 signed out: Reports points to plan info, not a gated page", navFor({ signedIn: false, flags: { pro_reports: true } }).find((n) => n.id === "reports").path.startsWith("/pricing/"));
check("#809 safe return keeps route and filters", safeReturn("/dashboard/portfolio/?chain=base#row-3") === "/dashboard/portfolio/?chain=base#row-3");
check("#809 unsafe returns fall back", ["https://evil.test/", "//evil.test/x", "javascript:alert(1)", "/\\evil", "/admin/", "/api/v1/x"].every((x) => safeReturn(x) === "/dashboard/"));
check("#809 sample portfolio is labelled simulated with coverage", SAMPLE_PORTFOLIO.simulated && /simulated/.test(SAMPLE_PORTFOLIO.label) && SAMPLE_PORTFOLIO.coverage === "1 of 3 assessed");
check("#809 typed address watch is distinct from ownership", watchVsOwn({}).kind === "watch" && watchVsOwn({ verified_link: true }).kind === "linked");
check("#809 ten RWA destinations retained", RETAINED.filter((p) => /rwa|issuer|custody|oracle|liquidity|legal|yield|audit-toolkit|portfolio-rwa/.test(p)).length === 10 && RETAINED.every((p) => fs.existsSync(new URL(`..${p === "/methodology/" ? "/methodology.md" : p.replace(/\/$/, ".html")}`, import.meta.url))));

/* ============ #810 inbox and stress ============ */
const legs = (c, d) => [
  { id: "c", kind: "collateral", value: c, liquidation_threshold: "0.8", status: "assessed" },
  { id: "d", kind: "debt", value: d, status: "assessed" },
];
const obs = [
  { id: "p1", label: "Aave WETH/USDC", status: "assessed", owner: "me", legs: legs("12500", "8000"), last_trusted_at: NOW },
  { id: "p2", label: "Unknown token", status: "missing", reason: "no_price", legs: [] },
  { id: "p3", label: "Unsupported market", status: "unsupported", reason: "market_not_covered", legs: [] },
];
const ib = buildInbox(obs);
check("#810 1 assessed, 1 missing, 1 unsupported; queues equally present", ib.risk.length === 1 && ib.data_quality.length === 2 && ib.counts.label === "1 of 3 assessed" && !ib.complete);
const ibf = buildInbox(obs, { filter: { status: "assessed" } });
check("#810 filters never make the total look complete", ibf.shown === 1 && !ibf.complete && /Showing 1 of 3\. 1 of 3 assessed/.test(ibf.summary));
const outage = buildInbox([{ ...obs[0], source_state: "outage", last_observation: { at: "2026-12-09T00:00:00Z", health_factor: "1.25" } }]);
check("#810 source outage removes the current value, keeps the dated observation", outage.data_quality[0].current === null && outage.data_quality[0].dated.health_factor === "1.25");
check("#810 shock input parses −15%, -15 and -0.15 alike", ["−15%", "-15", "-0.15", " -15 % "].every((x) => parseShock(x) === "-0.15") && parseShock("abc") === null && parseShock("-150%") === null);
const s15 = stressPosition(obs[0], "-0.15"), s20 = stressPosition(obs[0], "-0.20"), s21 = stressPosition(obs[0], "-0.21");
check("#810 −15%: HF 1.0625, $500 buffer", s15.health_factor === "1.0625" && s15.buffer === "500" && s15.status === "above_threshold");
check("#810 −20%: at threshold; below it a scenario breach", s20.status === "at_threshold" && s21.status === "scenario_breach");
const df = stressPosition({ id: "p4", legs: legs("1000", "0") }, "-0.5");
check("#810 debt-free never displays infinity", df.status === "no_debt" && df.health_factor === null && !/Infinity|∞/.test(JSON.stringify(df)));
const draftIn = comparisonDraft(obs[0], [{ id: "s15", shock: "-0.15", label: "−15%" }], { book_id: "bk_me", cutoff: "2026-12-10T00:00:00Z" });
const frozen = buildRevision(draftIn).revision;
obs[0].legs[0].value = "9000"; // the live view changes afterwards
check("#810 saved comparison keeps its cutoff and frozen evidence after the live scenario changes", frozen.cutoff === "2026-12-10T00:00:00Z" && frozen.lending.s15[0].health_factor === "1.0625" && draftIn.positions[0].value === "12500");
check("#810 draft carries no other book's context", draftIn.book_id === "bk_me" && !JSON.stringify(draftIn).includes("bk_other"));

/* ============ #811 alert cases ============ */
const rules = offeredRules("compound-v3");
check("#811 unsupported protocol events disabled with a reason", rules.find((r) => r.id === "oracle_deviation").enabled === false && /cannot fire/.test(rules.find((r) => r.id === "oracle_deviation").reason) && rules.find((r) => r.id === "hf_below").enabled);
const cb = createCaseBook();
const e = (kind, at, extra = {}) => ({ rule_id: "hf_below", subject: "p1", kind, at, observed_at: at, evidence_id: `ev_${at}`, ...extra });
const c1 = cb.ingest(e("fired", "2026-12-10T10:00:00Z"));
const c2 = cb.ingest(e("fired", "2026-12-10T10:05:00Z"));
check("#811 duplicate updates one case", c1.case_id === c2.case_id && cb.all().length === 1);
const quiet = await cb.deliver(c1.case_id, { id: "email", send: async () => "accepted" }, { at: "2026-12-10T03:00:00Z", quiet: { tz: "UTC", start: 22 * 60, end: 7 * 60 } });
check("#811 quiet hours suppress delivery, the record stays", quiet.receipt.outcome === "suppressed_quiet_hours" && cb.get(c1.case_id).events.length === 2);
const blocked = await cb.deliver(c1.case_id, { id: "webhook", blocked: true, send: async () => "accepted" }, { at: NOW });
check("#811 a blocked destination never records a successful send", blocked.receipt.outcome === "blocked" && cb.reportSection(c1.case_id).delivered_count === 0);
check("#811 an accepted send is a delivery receipt", (await cb.deliver(c1.case_id, { id: "email", send: async () => "accepted" }, { at: NOW })).receipt.outcome === "delivered");
cb.ingest(e("recovered", "2026-12-10T11:00:00Z"));
cb.ingest(e("fired", "2026-12-10T11:05:00Z"));
check("#811 false recovery reopens the case with an explanation", cb.get(c1.case_id).state === "open" && cb.get(c1.case_id).events.some((x) => /false recovery/.test(x.note || "")));
cb.ingest(e("interrupted", "2026-12-10T11:30:00Z", { reason: "stale_source" }));
cb.ingest(e("resumed", "2026-12-10T12:30:00Z"));
cb.assign(c1.case_id, "analyst2", "analyst1", NOW); cb.ack(c1.case_id, "analyst2", NOW);
cb.ingest(e("replaced", "2026-12-10T12:40:00Z", { replaces: "ev_2026-12-10T10:00:00Z", reason: "reorg" }));
const sec = cb.reportSection(c1.case_id);
check("#811 stale source gap preserved after recovery; reassignment and reorg replacement in the section",
  sec.unreported_gaps.length === 1 && sec.unreported_gaps[0].to === "2026-12-10T12:30:00Z" && sec.assignments.length === 1 && sec.replacement.reason === "reorg" &&
  sec.original_event.at === "2026-12-10T10:00:00Z" && sec.explanation.length === 2);
for (const r of rules.filter((x) => x.enabled)) {
  const b = createCaseBook();
  const f = b.ingest({ rule_id: r.id, subject: "s", kind: "fired", at: NOW, observed_at: NOW, evidence_id: "ev" });
  const rec = b.ingest({ rule_id: r.id, subject: "s", kind: "recovered", at: LATER(), observed_at: LATER(), evidence_id: "ev2" });
  check(`#811 rule ${r.id}: producer → firing → recovery fixture`, f.ok && rec.ok && b.get(f.case_id).state === "recovering");
}
function LATER() { return "2026-12-10T13:00:00Z"; }

/* ============ #812 coverage ledger ============ */
const fixtures = {
  "aave-only": "aave-v3:ethereum", "compound-only": "compound-v3:ethereum", "spark-only": "spark:ethereum", "morpho-only": "morpho-blue:ethereum",
};
for (const [name, market] of Object.entries(fixtures)) {
  const L = createLedger("0xsyn");
  L.record({ kind: "borrowing", market, from: "2026-01-01", to: "2026-12-01", result: "observed", at: NOW });
  const cov = L.marketCoverage();
  check(`#812 ${name}: one market assessed, every other unknown`, cov.filter((c) => c.state === "assessed").length === 1 && cov.filter((c) => c.state === "unknown").length === cov.length - 1);
}
const cold = createLedger("0xcold");
check("#812 cold address: all unknown, no HF, no reassuring badge", cold.marketCoverage().every((c) => c.state === "unknown" && !c.health_factor && !c.badge));
const part = createLedger("0xpart");
part.record({ kind: "borrowing", market: "aave-v3:ethereum", from: "2026-01-01", to: "2026-06-01", result: "partial", at: NOW });
check("#812 partial scan stays unknown", part.marketCoverage().find((c) => c.market === "aave-v3:ethereum").reason === "partial_scan");
check("#812 unsupported deployment shows unknown coverage", cold.marketCoverage().find((c) => c.market === "aave-v3:base").reason === "deployment_not_admitted");
const zero = createLedger("0xz");
zero.record({ kind: "borrowing", market: "spark:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed_zero", at: NOW });
check("#812 observed zero is distinct from unknown", zero.marketCoverage().find((c) => c.market === "spark:ethereum").state === "observed_zero");
const L2 = createLedger("0xlp");
L2.setLp("lp0", "active"); for (let i = 1; i < 20; i++) L2.setLp(`lp${i}`, "unchecked");
L2.record({ kind: "first_seen", market: null, from: "2025-03-01", to: "2025-03-01", result: "observed", at: NOW });
L2.record({ kind: "allowance", market: "aave-v3:ethereum", from: "2026-01-01", to: "2026-12-01", result: "observed", at: NOW, spender: "0xspender" });
L2.setContext({ context: "eoa", at: "2025-03-01" });
L2.setContext({ context: "delegated", at: "2026-05-01", version: "v1" });
L2.setContext({ context: "delegated", at: "2026-06-01", version: "v2" });
const sm = L2.summary();
check("#812 1 LP active plus 19 unchecked = 1 known active, 19 unknown", sm.lp.label === "1 known active, 19 unknown");
check("#812 first seen never becomes wallet creation", /not wallet creation/.test(sm.first_seen.label));
check("#812 allowances read-only; delegation version history recorded", sm.allowances.every((a) => a.read_only) && sm.contexts.length === 3);
check("#812 execution-context change invalidates a comparison", !L2.comparable("2026-01-01", "2026-12-01").ok && L2.comparable("2026-07-01", "2026-12-01").ok);
check("#812 monitored address is not verified ownership; history never complete", sm.address_kind === "monitored_address" && sm.history_complete === false);
// Counts and omission reasons match the Pro preview.
const ledgerRows = L2.marketCoverage().map((c) => ({ id: c.market, kind: "holding", status: c.state === "assessed" || c.state === "observed_zero" ? "assessed" : "missing", reason: c.reason, value: "0" }));
const lrev = buildRevision({ book_id: "bk_l", audience: "owner", currency: "USD", cutoff: NOW, observed_at: NOW, model: { id: "ledger", version: "1" }, positions: ledgerRows }).revision;
const lprev = previewModel(lrev, defaultLayout(), {});
check("#812 ledger counts and omission reasons equal the Pro preview", lprev.coverage.missing === sm.omissions.length && lprev.exclusions.every((x) => sm.omissions.some((o) => o.market === x.position_id && o.reason === x.reason)));

/* ============ #813 dossiers ============ */
const d = buildDossier({
  protocol: "syn-lend", kind: "lending",
  deployments: [{ implementation: "0ximplA", effective_from: "2026-01-01" }, { implementation: "0ximplB", effective_from: "2026-11-01" }],
  assessments: [{ id: "as1", implementation: "0ximplA", date: "2026-06-01" }],
  parameters: [{ name: "LT", value: "0.8", effective_at: "2026-01-01" }, { name: "LT", value: "0.75", proposed_at: "2026-12-05" }],
  liquidity: { tvl: "100000000", available_withdrawals: "12000000", credit_limits: "5000000", debt_outstanding: "60000000", sources: [{ tvl: "100000000" }, { tvl: "98000000" }] },
  audits: [{ ref: "AUD-1", date: "2025-12-01", implementation: "0ximplA" }],
}, { at: "2026-12-10" });
check("#813 changed implementation: old and new intervals, stale assurance withheld", d.deployments[0].effective_to === "2026-11-01" && d.current_implementation === "0ximplB" && d.assessments[0].status === "withheld");
check("#813 proposed threshold distinct from effective", d.parameters.map((p) => p.state).join() === "effective,proposed");
check("#813 TVL separate from withdrawals, credit limits and debt; conflicts flagged", d.liquidity.tvl !== d.liquidity.available_withdrawals && d.liquidity.credit_limits && d.liquidity.debt_outstanding && d.conflicts[0].field === "tvl");
check("#813 audit reference never implies safety", d.audits[0].covers_current === false && /not a general safety guarantee/.test(AUDIT_NOTE));
check("#813 unknown applicability and ownership uncertainty flagged", d.dimensions.every((x) => x.applicability === "unknown") && d.ownership_concentration.state === "uncertain");
const books = [{ id: "bk_mine", members: ["me"], positions: [{ id: "p1", market: "syn-lend:weth" }] }, { id: "bk_theirs", members: ["other"], positions: [{ id: "p9", market: "syn-lend:weth" }] }];
const aff = affectedPositions({ market: "syn-lend:weth", at: NOW, kind: "parameter_change" }, books, "me");
check("#813 protocol event opens only the viewer's affected book; no account info otherwise", aff.affected.length === 1 && aff.affected[0].book_id === "bk_mine" && !JSON.stringify(aff).includes("bk_theirs") && affectedPositions({ market: "syn-lend:weth" }, books, "nobody").affected.length === 0);
check("#813 dated evidence section for a report", evidenceSection(d, { cutoff: "2026-12-10" }).cutoff === "2026-12-10" && evidenceSection(d, { cutoff: "x" }).parameters.some((p) => /not in effect/.test(p.label)));

/* ============ #814 class sections ============ */
const ev = (value, extra = {}) => ({ value, at: "2026-12-01", evidence_id: `ev_${value}`, ...extra });
const subj = {
  native: { id: "NAT", class: "native", method_version: "1", evidence: { issuance_schedule: ev("fixed"), holder_concentration: ev("0.4"), governance_power: ev("token-vote") } },
  stablecoin: { id: "STB", class: "stablecoin", method_version: "1", evidence: { reserve: ev("x", { state: "disputed" }), redemption_terms: ev("T+1", { kind: "issuer_claim" }), peg_deviation: ev("0.001"), attestation: ev("2026-11", { expires_at: "2026-11-30" }) } },
  collateral: { id: "COL", class: "collateral", method_version: "1", evidence: { oracle_source: ev("chainlink-syn"), oracle_freshness: ev("3600", { state: "stale" }), liquidity_depth: ev("2000000"), haircut: ev("0.1") } },
  rwa: { id: "RWA", class: "rwa", method_version: "1", evidence: { issuer: ev("Issuer One"), legal_review: ev("opinion-1", { kind: "legal_review" }), issuer_claim: ev("1:1", { kind: "issuer_claim" }), redemption_window: ev("x", { state: "locked" }), holder_eligibility: ev("accredited") } },
  nft: { id: "NFT", class: "nft", method_version: "1", evidence: { floor: ev("2", { state: "thin_market" }), sales_volume: ev("3"), unique_buyers: ev("2"), trait_rarity: ev("n/a") } },
};
const reasons = { native: "missing", stablecoin: "disputed", collateral: "stale", rwa: "locked", nft: "thin_market" };
for (const k of Object.keys(CLASS_TEMPLATES)) {
  const s = classSection(subj[k], { cutoff: "2026-12-10" });
  const shown = s.fields.find((f) => f.status === "shown");
  const withheld = s.fields.find((f) => f.reason === reasons[k]);
  check(`#814 ${k}: one field traced to dated evidence, one withheld with its reason`, shown && shown.evidence_id && shown.at && withheld && withheld.text);
}
check("#814 legal review, issuer claims and measurements kept apart", (() => { const s = classSection(subj.rwa, { cutoff: "2026-12-10" }); return s.groups.legal_review.join() === "legal_review" && s.groups.issuer_claim.join() === "issuer_claim" && !s.groups.measured.includes("legal_review"); })());
check("#814 rights withhold a field", classSection(subj.native, { cutoff: "2026-12-10", rights: ["supply"] }).fields.filter((f) => f.reason === "rights").length === 3);
const peers = [
  { id: "A", class: "stablecoin", method_version: "2", score: 80 }, { id: "B", class: "stablecoin", method_version: "2", score: 75 },
  { id: "C", class: "stablecoin", method_version: "2", score: 70 }, { id: "D", class: "stablecoin", method_version: "2", score: 60, delisted_at: "2026-10-01" },
  { id: "E", class: "rwa", method_version: "1", score: 90 }, { id: "F", class: "stablecoin", method_version: "1", score: 99 },
  { id: "G", class: "stablecoin", method_version: "2", score: 50, listed_from: "2027-01-01" },
];
const pc = comparePeers(peers, { cutoff: "2026-12-10" });
check("#814 four comparable peers ranked; incompatible methods unranked; accession by cutoff", pc.ranked.map((r) => r.id).join() === "A,B,C,D" && pc.unranked.map((u) => `${u.id}:${u.reason}`).sort().join() === "E:incompatible_method,F:incompatible_method,G:not_listed_at_cutoff");
check("#814 delisted history kept and marked; no aggregate", pc.ranked.find((r) => r.id === "D").delisted === "2026-10-01" && pc.aggregate === null);
check("#814 RWA export keeps its existing local toolkit", fs.existsSync(new URL("../assets/js/rwa-audit-toolkit.js", import.meta.url)));

/* ============ #815 exposure ============ */
const wrappers = {
  stratA: { total_units: "100", legs: [{ to: "W", units: "50" }, { to: "USDC", units: "50" }] },
  stratB: { total_units: "200", legs: [{ to: "W", units: "100" }, { to: "loopX", units: "100" }] },
  W: { total_units: "1000", capacity: { exit_per_day: "10000", asset: "ETH" }, legs: [{ to: "ETH", units: "1000" }] },
  loopX: { total_units: "10", legs: [{ to: "loopY", units: "10" }] },
  loopY: { total_units: "10", legs: [{ to: "loopX", units: "10" }] },
};
const lt = lookThroughClaims([{ id: "h1", wrapper: "stratA", units: "10" }, { id: "h2", wrapper: "stratB", units: "20" }], wrappers, { ETH: { price: "2000" }, USDC: { price: "1" } });
const eth = lt.by_asset.find((a) => a.asset === "ETH");
check("#815 wrapper shared by two strategies: common asset counted once by share", eth.units === "15" && eth.paths === 2 && lt.nav === "30005");
check("#815 shared capacity shown once, not additive", lt.shared_capacity.length === 1 && lt.shared_capacity[0].shared_by.join() === "h1,h2");
check("#815 cyclic position is unresolved and stops the conclusion", lt.unresolved.some((u) => u.reason === "cycle") && lt.conclusion === "withheld" && /unresolved/.test(lt.nav_label));
const wf = applyWaterfall([{ id: "senior", principal: "800" }, { id: "junior", principal: "200" }], "250");
check("#815 junior exhaustion before senior loss", wf.tranches[1].exhausted && wf.tranches[1].loss === "200" && wf.tranches[0].loss === "50");
const lt2 = lookThroughClaims([{ id: "h", wrapper: "pos", units: "1" }], { pos: { total_units: "1", legs: [
  { to: "ETH", units: "1" }, { to: "ETH", units: "2", kind: "pending_withdrawal" }, { to: "USDC", units: "30", kind: "fee_receivable" },
  { to: "USDC", units: "100", kind: "margin_restricted" }, { to: "SYN", units: "5", status: "inaccessible", reason: "leg_inaccessible" },
] } }, { ETH: { price: "2000" }, USDC: { price: "1" } });
const av = availability(lt2.rows);
check("#815 pending withdrawal, LP fees and restricted margin are never cash now", av.available_now === "2000" && av.pending === "4000" && av.receivable === "30" && av.restricted === "100");
check("#815 inaccessible leg stops its conclusion", lt2.conclusion === "withheld" && lt2.unresolved[0].reason === "leg_inaccessible");
check("#815 rows carry units, path and kind for table and PDF reconstruction", lt2.rows.every((r) => r.units && r.path.length && r.kind));

/* ============ #816 scope ============ */
const st = memoryStorage();
saveReturn(st, { account_id: "a", workspace_id: "w1", path: "/dashboard/reports/?draft=1", filters: { period: "2026-12" }, focus: "draft-1", now: NOW });
check("#816 interrupted login restores the permitted path after recheck", (await resumeReturn(st, { account_id: "a", workspace_id: "w1", now: NOW, check: async () => ({ ok: true }) })).path === "/dashboard/reports/?draft=1");
saveReturn(st, { account_id: "a", workspace_id: "w1", path: "/dashboard/reports/", now: NOW });
check("#816 switched workspace: no restore", (await resumeReturn(st, { account_id: "a", workspace_id: "w2", now: NOW, check: async () => ({ ok: true }) })).restored === false);
saveReturn(st, { account_id: "a", workspace_id: "w1", path: "/dashboard/reports/", now: NOW });
check("#816 removed reviewer: access recheck denies restore", (await resumeReturn(st, { account_id: "a", workspace_id: "w1", now: NOW, check: async () => ({ ok: false, reason: "role_removed" }) })).reason === "role_removed");
check("#816 expired invite", inviteState({ expires_at: "2026-12-01T00:00:00Z" }, { now: NOW }).state === "expired");
check("#816 viewer opening staff notes receives none", notesFor("client_viewer", [{ id: "n" }]).length === 0 && notesFor("reviewer", [{ id: "n" }]).length === 1);
check("#816 workspace switch drops private state", Object.keys(switchWorkspace({ workspace_id: "w1", drafts_cache: 1, preview: 1, staff_notes: 1, ai_state: 1, theme: "x" }, "w2")).sort().join() === "theme,workspace_id");
const exR = buildRevision({ book_id: "b", audience: "owner", currency: "EUR", cutoff: NOW, observed_at: NOW, model: { id: "m", version: "1" }, positions: [{ id: "x", status: "assessed", value: "1" }] }).revision;
check("#816 FX withheld when the dated rate is missing", exR.state === "withheld" && exR.qualifications.some((q) => q.code === "fx_unknown"));
check("#816 local vs synced drafts labelled", draftLocationLabel({ storage: "local" }) === "Only on this device" && draftLocationLabel({ storage: "synced" }) === "Synced to your account");
const cc = consentCenter([{ receipt_id: "r1", scope: "client_share", granted_at: "2026-12-01", revoked_at: "2026-12-05" }, { receipt_id: "r2", scope: "ai", granted_at: "2026-12-01" }]);
check("#816 sharing and AI withdrawn separately with receipts and retention text", cc.find((c) => c.scope === "client_share").granted === false && cc.find((c) => c.scope === "ai").granted === true && cc.every((c) => c.retention) && cc.find((c) => c.scope === "client_share").effect === "subsequent requests are refused");

/* #816 account center (S04 gap-fill) */
{
  const R = { EUR: { rate: "0.95", as_of: "2026-12-10T08:00:00Z" }, GBP: { rate: "0.80", as_of: "2026-12-08T08:00:00Z" }, JPY: { rate: "150", as_of: "2026-12-11T08:00:00Z" } };
  check("#816 FX on return: USD needs no rate", currencyOnReturn({}, R, NOW).fx === "not_needed");
  check("#816 FX on return: a dated rate within 24h is used with its date", (() => { const c = currencyOnReturn({ currency: "eur" }, R, NOW); return c.fx === "dated" && c.currency === "EUR" && c.as_of === R.EUR.as_of; })());
  check("#816 FX on return: no rate → withheld, the currency label is kept, no USD fallback", (() => { const c = currencyOnReturn({ currency: "CHF" }, R, NOW); return c.fx === "withheld" && c.reason === "no_dated_rate" && c.currency === "CHF" && /not shown in USD/.test(c.message); })());
  check("#816 FX on return: a stale rate is withheld", currencyOnReturn({ currency: "GBP" }, R, NOW).reason === "rate_stale");
  check("#816 FX on return: a rate dated after now is withheld", currencyOnReturn({ currency: "JPY" }, R, NOW).reason === "rate_after_now");
  check("#816 FX on return: an undated or zero rate is withheld", currencyOnReturn({ currency: "EUR" }, { EUR: { rate: "0.95" } }, NOW).fx === "withheld" && currencyOnReturn({ currency: "EUR" }, { EUR: { rate: "0", as_of: NOW } }, NOW).fx === "withheld");
  const [complete, restricted, partial, unavailable] = DELETION_SCENARIOS.map((d) => dataRightsReceipt("deletion", { status: d.status, body: d.body, holds: d.holds, now: NOW }));
  check("#816 deletion receipts: complete, restricted, partial and unavailable are distinct states", complete.state === "complete" && restricted.state === "restricted" && partial.state === "partial" && unavailable.state === "unavailable");
  check("#816 restricted deletion: receipt id, what was removed, what is kept with its date and reason, and a challenge path", !!restricted.receipt_id && restricted.deleted.users === 1 && restricted.kept[0].until === "2027-06-30" && /retention/.test(restricted.kept[0].reason) && restricted.challenge.href === "/dashboard/report-issue/");
  check("#816 partial deletion (207) names what failed and says the sign-in was kept for a retry", partial.failed.includes("alert_rules") && /retry/.test(partial.message));
  check("#816 unavailable deletion says nothing was deleted", /Nothing was deleted/.test(unavailable.message) && !unavailable.receipt_id);
  check("#816 retained aggregates from the Worker's notes appear as kept", complete.kept.some((k) => k.category === "aggregates" && /no wallet address/.test(k.reason)));
  check("#816 no receipt claims a downloaded file was deleted", [complete, restricted, partial].every((r) => /cannot reach or delete them/.test(r.kept_on_devices)) && [complete, restricted, partial, unavailable].every((r) => !/downloaded (file|copy|copies) (was|were|is|are) (deleted|removed)/i.test(JSON.stringify(r))));
  check("#816 signed-out deletion changes nothing", dataRightsReceipt("deletion", { status: 401 }).state === "sign_in_required");
  check("#816 export ready and unavailable", dataRightsReceipt("export", { status: 200, body: {}, now: NOW }).state === "ready" && dataRightsReceipt("export", { status: 500, now: NOW }).state === "unavailable");
  check("#816 correction is routed to a challenge on the report version", dataRightsReceipt("correction", {}).next.href === "/dashboard/report-issue/");
  const members = [{ id: "o", role: "owner", email: "owner@example.test" }, { id: "a", role: "analyst", email: "analyst@example.test" }, { id: "r", role: "reviewer", email: "rev@example.test", removed_at: "2026-12-09" }, { id: "c", role: "client_viewer", email: "c@example.test", invited: true }];
  const asAnalyst = teamRoster(members, { viewer: "a" }), asOwner = teamRoster(members, { viewer: "o" });
  check("#816 team: analyst sees masked emails except their own; owner sees all", asAnalyst.can_manage === false && asAnalyst.rows.find((m) => m.id === "o").email === "o•••@example.test" && asAnalyst.rows.find((m) => m.id === "a").email === "analyst@example.test" && asOwner.rows.every((m) => m.email.includes("@") && !m.email.includes("•")));
  check("#816 team: removed reviewer and pending invite have their own states", asOwner.rows.find((m) => m.id === "r").state === "removed" && asOwner.rows.find((m) => m.id === "c").state === "invited");
  check("#816 team: an unknown viewer manages nothing and sees no full email", (() => { const t = teamRoster(members, { viewer: "zz" }); return !t.can_manage && t.rows.every((m) => m.email.includes("•")); })());
  const ccOn = consentCenter([{ scope: "ai", receipt_id: "r1", granted_at: "2026-01-01" }]);
  const ccOff = consentCenter([{ scope: "ai", receipt_id: "r1", granted_at: "2026-01-01", revoked_at: "2026-12-01" }]);
  check("#816 notifications: the AI digest follows the AI consent and says why it is off", notificationSettings({ ai_digest: true }, ccOn).find((n) => n.id === "ai_digest").on === true && (() => { const d = notificationSettings({ ai_digest: true }, ccOff).find((n) => n.id === "ai_digest"); return d.on === false && d.available === false && /withdrawn/.test(d.reason); })());
  check("#816 notifications: withdrawing AI leaves the other channels unchanged", notificationSettings({}, ccOff).filter((n) => n.id !== "ai_digest").every((n) => n.on === true));
  check("#816 company sign-in: never enabled; not ready until all three items; email recovery owner required", enterpriseSignInReadiness({ domain_verified: true, roles_mapped: true, recovery_owners: 0 }).state === "not_ready" && enterpriseSignInReadiness({ domain_verified: true, roles_mapped: true, recovery_owners: 1 }).state === "ready_for_review" && [enterpriseSignInReadiness({}), enterpriseSignInReadiness({ domain_verified: true, roles_mapped: true, recovery_owners: 2 })].every((x) => x.enabled === false));
}

/* ============ #817 plans ============ */
const cmp = comparisonRows();
const row = (a) => cmp.rows.find((r) => r.action === a);
check("#817 report creation and personal PDF/CSV/JSON are explicit Pro benefits", ["create", "export_pdf", "export_csv", "export_json"].every((a) => row(a).cells.pro === "included" && row(a).cells.free === "no"));
check("#817 restricted features shown as separate permissions; full Enterprise label", row("sign").cells.enterprise === "separate" && cmp.plans.find((p) => p.id === "enterprise").label === "Enterprise");
check("#817 local exports remain available on every plan", ["free", "pro", "plus", "enterprise"].every((p) => row("rwa_local_export").cells[p] === "included"));
for (const [label, ctx] of [["Free", { account: { id: "u", plan: "free" } }], ["solo Pro", { account: { id: "u", plan: "pro" } }], ["Plus", { account: { id: "u", plan: "plus" } }], ["restricted enterprise", { account: { id: "u", plan: "enterprise" }, sources: [{ id: "s", permits: ["client"] }] }]]) {
  const plan = ctx.account.plan;
  const tableSays = row("create").cells[plan] === "included";
  const btn = reportButton(ctx).enabled;
  const server = can(ctx, "create").ok;
  check(`#817 ${label}: comparison, report button and permission check agree`, ctx.sources ? (btn === server && !server) : (tableSays === btn && btn === server));
}
check("#817 downgrade, suspension, unknown invoice and exhausted allowance states", billingState({ plan: "pro", status: "canceled" }, { now: NOW }).state === "downgraded" && billingState({ plan: "pro", status: "suspended" }, { now: NOW }).state === "suspended" && billingState({ plan: "pro", status: "active", invoice_status: "weird" }, { now: NOW }).invoice === "unknown" && billingState({ plan: "pro", status: "active", allowance: { remaining: 0 } }, { now: NOW }).allowance === "exhausted" && billingState({ plan: "zzz" }, { now: NOW }).state === "unknown");
const once = new Map(); let ran = 0;
requestOnce(once, "k1", () => ++ran); requestOnce(once, "k1", () => ++ran);
check("#817 duplicate request runs once", ran === 1);
check("#817 no paid operation starts from a disabled capability", reportButton({ account: { id: "u", plan: "pro", plan_status: "suspended" } }).enabled === false);

/* #817 entitlement-aware account states (S04 gap-fill) */
{
  let threw = null;
  for (const bad of [null, undefined, "pro", 42, {}]) { try { if (billingState(bad, { now: NOW }).state !== "unknown") threw = "not unknown: " + JSON.stringify(bad); } catch (e) { threw = String(e); } }
  check("#817 a missing or unreadable billing record is unknown and never throws", threw === null, threw);
  const unk = billingState(null, { now: NOW });
  check("#817 unknown record keeps local exports and says new work is paused", unk.local_exports_available === true && /paused/.test(unk.message) && unk.invoice === "unknown");
  check("#817 an unrecognised status is unknown, as planStateOf() reads it", billingState({ plan: "pro", status: "incomplete" }, { now: NOW }).state === "unknown" && planStateOf({ id: "u", plan: "pro", plan_status: "incomplete" }) === "unknown");
  check("#817 a missing status is active, as planStateOf() reads it", billingState({ plan: "pro" }, { now: NOW }).state === "active" && planStateOf({ id: "u", plan: "pro" }) === "active");
  const restored = billingState({ plan: "pro", status: "active", restored_at: "2026-12-11T09:00:00Z" }, { now: NOW });
  check("#817 restoration: active again, marked restored, drafts untouched", restored.state === "active" && restored.restored === true && /drafts kept on this device were not changed/.test(restored.message));
  const ends = billingState({ plan: "pro", status: "active", cancel_at_period_end: true, period_end: "2026-12-31" }, { now: NOW });
  check("#817 cancelled renewal shows the end date and days left", ends.renewal.kind === "ends" && ends.renewal.at === "2026-12-31" && ends.renewal.days_left === 21);
  check("#817 cancelled renewal without a period end is unknown, not 'renews'", billingState({ plan: "pro", status: "active", cancel_at_period_end: true }, { now: NOW }).renewal.kind === "unknown");
  check("#817 renewal date and ended state", billingState({ plan: "pro", status: "active", renews_at: "2027-01-10" }, { now: NOW }).renewal.at === "2027-01-10" && billingState({ plan: "pro", status: "canceled" }, { now: NOW }).renewal.kind === "ended");
  const trial = billingState({ plan: "pro", status: "trialing", trial_ends_at: "2026-12-12T12:00:00Z" }, { now: NOW });
  check("#817 expiring trial warns with days left; unknown end date is said", trial.state === "trial" && trial.days_left === 2 && /ends in 2 days/.test(trial.message) && /unknown/.test(billingState({ plan: "pro", status: "trialing" }, { now: NOW }).message));
  check("#817 seats: ok, full, over and unknown", seatState({ total: 5, used: 3 }).available === 2 && seatState({ total: 5, used: 5 }).state === "full" && seatState({ total: 5, used: 7 }).state === "over" && /Nobody is removed automatically/.test(seatState({ total: 5, used: 7 }).message) && seatState({ total: "5", used: 1 }).state === "unknown" && seatState(null).state === "not_applicable");
  check("#817 seats never decide personal reports (the resolver does not read them)", !EVALUATED_FIELDS.some((f) => /seat/i.test(f)) && can({ account: { id: "u", plan: "plus" }, seats: { total: 5, used: 9 } }, "create").ok === true);
  check("#817 AI usage not offered on Pro, separate note that reports use no AI", aiUsage(null).state === "not_offered" && /built without AI/.test(aiUsage(null).note));
  check("#817 AI usage within allowance: remaining and no extra charge", (() => { const a = aiUsage({ included: 200, used: 57 }); return a.state === "available" && a.remaining === 143 && a.cost === "none"; })());
  check("#817 AI usage beyond allowance with no unit price: cost unknown, never zero", (() => { const a = aiUsage({ included: 200, used: 230 }); return a.state === "exhausted" && a.extra === 30 && a.cost === "unknown"; })());
  check("#817 AI usage beyond allowance with a unit price: exact integer cost", aiUsage({ included: 200, used: 230, unit_cost_nano: 2_000_000 }).cost.nano_usd === 60_000_000);
  check("#817 unreadable AI usage pauses the assistant only", (() => { const a = aiUsage({ included: 200 }); return a.state === "unknown" && /reports are unaffected/.test(a.message); })());
  check("#817 AI exhausted does not disable report creation", reportButton({ account: { id: "u", plan: "plus", plan_status: "active" }, ai: { included: 200, used: 999 } }).enabled === true);
  check("#817 two-plan comparison at any pair equals the full table's cells", ["free", "pro", "plus", "enterprise"].every((a) => ["free", "pro", "plus", "enterprise"].every((b) => { const t = comparisonRows([a, b]); return t.plans.length === 2 && t.rows.every((r) => r.cells[a] === row(r.action).cells[a] && r.cells[b] === row(r.action).cells[b]); })));
  // Every screen fixture: the button and the server agree, and billing never contradicts the capability plan state.
  const mismatches = [];
  for (const f of PLAN_FIXTURES) {
    const btn = reportButton(f.ctx).enabled, server = can(f.ctx, "create").ok;
    if (btn !== server) mismatches.push(f.label + ": button/server");
    const bill = billingState(f.billing, { now: NOW });
    const ps = planStateOf(f.ctx.account);
    const billActive = ["active", "trial", "past_due"].includes(bill.state);
    if ((ps === "active") !== billActive) mismatches.push(f.label + `: billing ${bill.state} vs plan ${ps}`);
  }
  check(`#817 all ${PLAN_FIXTURES.length} screen fixtures: button, server and billing state agree`, mismatches.length === 0, mismatches);
  check("#817 fixtures cover Free, solo Pro, Plus, restricted enterprise, downgrade, restoration, suspension, trial, cancelled renewal, exhausted allowance, unknown invoice, seats and unreadable record",
    ["Free", "Solo Pro", "Plus", "Enterprise, restricted source", "Pro, downgraded", "Pro, restored after a lapse", "Pro, suspended", "Pro, trial ending", "Pro, renewal cancelled", "Pro, allowance exhausted", "Pro, invoice status unknown", "Plus team, all seats in use, assistant over allowance", "Plan record unreadable"].every((l) => PLAN_FIXTURES.some((f) => f.label === l)));
}

/* ============ #818 admin sources ============ */
const admission = JSON.parse(fs.readFileSync(new URL("./fixtures/pro-admin/admission.json", import.meta.url), "utf8"));
const cat = sourceCatalog(admission);
check("#818 25 production candidates and two test modes agree with the admission file", cat.length === 27 && cat.filter((c) => ["cloudflare_managed_rpc", "blocked_candidate"].includes(c.kind)).length === admission.production_candidates && cat.filter((c) => ["simulated_node", "test_chain"].includes(c.kind)).length === admission.test_modes && cat.every((c, i) => c.decision === admission.networks[i].decision));
check("#818 production controls off; no network can be enabled", CONTROLS_LIVE === false && cat.every((c) => c.enable_allowed === false));
const state = { admission, requests: new Map(), audit: [] };
const op = { id: "op1", role: "operator", elevated_until: "2026-12-10T13:00:00Z" };
const rv = { id: "rv1", role: "reviewer" };
check("#818 cannot enable a denied network or route around policy", requestControl(state, { id: "1", action: "enable", network: "base", actor: op, now: NOW }).status === "denied" && requestControl(state, { id: "2", action: "replay", network: "base", actor: op, reviewer: rv, blocks: 10, now: NOW }).reason === "network_not_admitted");
check("#818 denied role and expired elevation", requestControl(state, { id: "3", action: "freeze", network: "ethereum", actor: { id: "v", role: "ops_viewer" }, now: NOW }).reason === "role_not_permitted" && requestControl(state, { id: "4", action: "freeze", network: "ethereum", actor: { ...op, elevated_until: "2026-12-10T11:00:00Z" }, reviewer: rv, now: NOW }).reason === "elevation_expired");
const rep = requestControl(state, { id: "5", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 500, now: NOW });
check("#818 bounded replay on a test mode, fixture-only; duplicate request returns the same result", rep.status === "accepted_fixture_only" && requestControl(state, { id: "5", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 500, now: NOW }).duplicate && requestControl(state, { id: "6", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 50000, now: NOW }).reason === "replay_unbounded");
check("#818 mobile acknowledgment separate from reviewed high-impact actions", requestControl(state, { id: "7", action: "acknowledge", network: "ethereum", actor: op, now: NOW, from_mobile: true }).status === "acknowledged" && requestControl(state, { id: "8", action: "freeze", network: "ethereum", actor: op, reviewer: rv, now: NOW, from_mobile: true }).status === "denied");
check("#818 self-review refused", requestControl(state, { id: "9", action: "freeze", network: "ethereum", actor: op, reviewer: { id: "op1", role: "reviewer" }, now: NOW }).reason === "independent_review_required");
const inc = incidentClosure({ id: "inc1", kind: "fork", network: "simulator", opened_at: NOW, closed_at: LATER(), operator_ref: "audit:op:1", reviewer_ref: "audit:rv:1",
  affected: [{ generation: "gen-1", original: "a".repeat(64), replacement: "b".repeat(64) }] });
check("#818 fork incident to closure: affected generations, both checksums, audit refs", inc.closable && inc.affected_reports[0].original_sha256 && inc.affected_reports[0].replacement_sha256 && inc.audit_refs.reviewer);
check("#818 stale-source incident not closable until replaced and reviewed", !incidentClosure({ id: "i2", kind: "stale_source", affected: [{ generation: "g", original: "c".repeat(64) }], operator_ref: "x" }).closable);
check("#818 audit has no credential or raw input", !JSON.stringify(state.audit).match(/secret|token|key|0x[0-9a-f]{40}/i));

/* ============ #819 admin roles ============ */
const model = { id: "m", version: "2", previous: "1", prepared_by: "alice", validation: { expires_at: "2027-01-01" } };
check("#819 preparer cannot promote own model", promoteModel(model, { id: "alice", role: "research_lead" }, { now: NOW }).reason === "self_promotion");
check("#819 candidate promoted by another lead; rollback audited", promoteModel(model, { id: "bob", role: "research_lead" }, { now: NOW }).ok && rollbackModel(model, { id: "bob", role: "research_lead" }, { now: NOW }).audit.to === "1");
check("#819 expired validation, expired override and denied release refused", promoteModel({ ...model, validation: { expires_at: "2026-01-01" } }, { id: "bob", role: "research_lead" }, { now: NOW }).reason === "validation_expired" && promoteModel({ ...model, override: { expires_at: "2026-01-01" } }, { id: "bob", role: "research_lead" }, { now: NOW }).reason === "override_expired" && promoteModel({ ...model, release_denied: true }, { id: "bob", role: "research_lead" }, { now: NOW }).reason === "release_denied");
const uv = usageView([{ account_ref: "acct_1", period: "2026-12", issued_reports: 3, ai_tokens: 0, fee: null, book_id: "bk_secret", positions: [1] }], "finance");
check("#819 finance sees synthetic usage and unknown fees without book details", uv.ok && uv.synthetic && uv.rows[0].fee.state === "unknown" && !JSON.stringify(uv).includes("bk_secret") && usageView([], "support").ok === false);
const sv = supportView({ id: "case1", scope: ["0x1234567890abcdef"], subject: "export failed", access_until: "2026-12-10T13:00:00Z" }, { now: NOW, role: "support" });
check("#819 support sees masked scope with time-limited access", sv.ok && sv.scope[0] === "0x12…ef" && supportView({ id: "c", scope: [], access_until: "2026-12-10T11:00:00Z" }, { now: NOW, role: "support" }).reason === "case_access_expired");
const ids = ADMIN_DESTINATIONS.map((x) => x.id);
check("#819 destinations U027–U033 and U186–U194 all present", ["U027", "U028", "U029", "U030", "U031", "U032", "U033"].every((i) => ids.includes(i)) && Array.from({ length: 9 }, (_, i) => `U${186 + i}`).every((i) => ids.includes(i)));
check("#819 every destination has permitted, denied and reauth routes", ADMIN_DESTINATIONS.every((dd) => {
  const role = dd.roles[0];
  const other = ["operator", "reviewer", "ops_viewer", "research_lead", "research", "finance", "admin", "support"].find((r) => !dd.roles.includes(r));
  return destinationAccess(dd.id, { role, authenticated_until: "2026-12-10T13:00:00Z" }, { now: NOW }).state === "permitted" &&
    destinationAccess(dd.id, { role: other, authenticated_until: "2026-12-10T13:00:00Z" }, { now: NOW }).state === "denied" &&
    destinationAccess(dd.id, { role, authenticated_until: "2026-12-10T11:00:00Z" }, { now: NOW }).state === "reauth";
}));

/* ============ #820 trust center ============ */
const ok = { state: "ok", last_verified_at: "2026-12-10T11:55:00Z" };
const ps = publicStatus({ site: ok, price_feeds: { state: "stopped", since: "2026-12-10T11:00:00Z", last_verified_at: "2026-12-10T10:59:00Z" }, chain_reads: ok, scoring: ok, report_exports: ok }, { now: NOW });
check("#820 healthy site, stopped feed → interruption with last verified time", ps.components.find((c) => c.component === "site").state === "operational" && ps.components.find((c) => c.component === "price_feeds").state === "interrupted" && /Last verified 2026-12-10T10:59:00Z/.test(ps.banner));
const sd = scoreDisplay({ value: 72, as_of: "2026-12-10T10:00:00Z" }, ps);
check("#820 current scores suppressed on cards, charts, badges and embeds", !sd.show_value && sd.surfaces.join() === "card,chart,badge,embed");
check("#820 missing health evidence is unknown, never operational", ps.components.find((c) => c.component === "issued_reports").state === "unknown" && publicStatus({}, { now: NOW }).components.every((c) => c.state === "unknown"));
check("#820 corrected public result links its replacement and states the limitation", /replacement|research/.test(correctionLink({ replaced_by: "asset-1@v2", corrected_at: NOW }).replacement) && /not updated automatically/.test(correctionLink({ replaced_by: "x" }).limitation));
check("#820 public status never reveals a private scope", !JSON.stringify(ps).match(/book|wallet|0x[0-9a-f]{6}/i));
check("#820 reusable recovery states with safe return", ["403", "404", "offline", "stale", "rate_limited", "unsupported", "unavailable", "superseded"].every((c) => RECOVERY_STATES[c]) && recoveryFor(404, { returnTo: "https://evil.test" }).return_to === "/dashboard/" && recoveryFor("weird").code === "unknown");

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-product: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
