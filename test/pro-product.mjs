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
import { buildDossier, affectedPositions, controlFact, openBook, evidenceSection, AUDIT_NOTE, DIMENSIONS } from "../assets/js/pro/dossier.js";
import { DOSSIERS, DOSSIER_BOOKS, RESEARCH_AT } from "../assets/js/pro/screen-samples.js";
import { controlState, validateControlObservation, CONTROL_FACET_NAMES, PROXY_PATTERNS } from "../worker/lib/deployment-evidence.js";
import { classSection, comparePeers, CLASS_TEMPLATES } from "../assets/js/pro/asset-sections.js";
import { lookThroughClaims, applyWaterfall, availability } from "../assets/js/pro/exposure.js";
import { saveReturn, resumeReturn, switchWorkspace, inviteState, notesFor, consentCenter, draftLocationLabel, currencyOnReturn, dataRightsReceipt, teamRoster, notificationSettings, enterpriseSignInReadiness } from "../assets/js/pro/scope.js";
import { DELETION_SCENARIOS } from "../assets/js/pro/screen-samples.js";
import { memoryStorage } from "../assets/js/pro/library.js";
import { comparisonRows, reportButton, billingState, requestOnce, seatState, aiUsage } from "../assets/js/pro/plans.js";
import { PLAN_FIXTURES, ADMISSION } from "../assets/js/pro/screen-samples.js";
import { planStateOf, EVALUATED_FIELDS } from "../assets/js/pro/capabilities.js";
import { dateText, codeText, percentText, moneyText, healthText, marketText, isReview } from "../assets/js/pro/readable.js";
import { can } from "../assets/js/pro/capabilities.js";
import { sourceCatalog, requestControl, incidentClosure, CONTROLS_LIVE } from "../assets/js/pro/admin-console.js";
import { publicStatus, correctionsView, scoreDisplay, correctionLink, recoveryFor, RECOVERY_STATES } from "../assets/js/pro/trust.js";
import { previewModel, defaultLayout } from "../assets/js/pro/composer.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const NOW = "2026-12-10T12:00:00Z";

/* ============ #809 shell ============ */
const nav = navFor({ signedIn: true, flags: { pro_reports: true } });
check("#809 five primary destinations, Reports one action away", nav.map((n) => n.label).join() === "Overview,Portfolio Heatmap,Alerts,Reports,More" && nav.find((n) => n.id === "reports").path === "/dashboard/reports/");
const titleOf = (p) => /^dashboard_title: (.+)$/m.exec(fs.readFileSync(new URL(`..${p === "/dashboard/" ? "/dashboard/index" : p.slice(0, -1)}.html`, import.meta.url), "utf8"))[1];
check("#809 each label is the title of the page it opens; More opens the sidebar, not a page", nav.every((n) => (n.id === "more" ? !n.path && n.opens === "defi-sidebar" : titleOf(n.path) === n.label)), nav);
const barSource = fs.readFileSync(new URL("../_includes/dashboard/pro-shell.html", import.meta.url), "utf8");
check("#809 the bottom bar has the same labels and paths", nav.every((n) => barSource.includes(`<span>${n.label}</span>`) && (!n.path || barSource.includes(`href="${n.path}"`))) && [...barSource.matchAll(/<li/g)].length === nav.length);
check("#809 dates, codes and figures are words for a reader", dateText("2026-12-10T11:58:00Z") === "10 Dec 2026, 11:58 UTC" && dateText("2026-06-01") === "1 Jun 2026" && dateText("soon") === "soon" && codeText("no_price") === "No price available" && codeText("some_new_code") === "Some new code" && percentText("0.7529") === "75.3%" && percentText("0.64") === "64%" && moneyText("1234567.5") === "1,234,567.50 USD" && healthText("0.99999") === "0.99" && healthText("1.0625") === "1.06" && marketText("aave-v3:base") === "Aave V3 on Base");
check("#809 review controls need ?review=1", isReview("?review=1") && !isReview("?review=0") && !isReview("") && !isReview(undefined));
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
for (const [first, note] of [["recovered", /fired again after recovery/], ["retracted", /earlier firing was retracted/]]) {
  const b = createCaseBook(), at = (h) => `2026-12-10T${h}:00:00Z`, ev = (kind, t) => b.ingest({ rule_id: "r", subject: "s", kind, at: t, observed_at: t, evidence_id: t });
  const id = ev("fired", at("10")).case_id; b.ack(id, "analyst1", at("10")); ev(first, at("11"));
  const again = ev("fired", at("14")), c = b.get(id);
  check(`#811 a new firing hours after "${first}" opens the case again and needs a new acknowledgement`,
    again.state === "open" && c.state === "open" && c.ack === null && c.earlier_acks[0].by === "analyst1" && note.test(c.events.at(-1).note), c);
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
{
  const mk = "aave-v3:ethereum", ledger = (...rows) => { const L = createLedger("0xm"); for (const [kind, result, at] of rows) L.record({ kind, market: mk, from: "2026-01-01", to: at, result, at }); return L.marketCoverage([mk])[0]; };
  const both = [["borrowing", "observed", "2026-12-01"], ["liquidation", "observed_zero", "2026-12-02"]];
  check("#812 borrowing found and no liquidations is an assessed market, never a true zero", ledger(...both).state === "assessed" && ledger(...both.slice().reverse()).state === "assessed", ledger(...both));
  const liq = ledger(["liquidation", "observed_zero", "2026-12-01"]);
  check("#812 no liquidations alone does not say there was no borrowing", liq.state === "unknown" && liq.reason === "borrowing_not_scanned", liq);
  const later = ledger(["borrowing", "observed_zero", "2026-12-01"], ["borrowing", "partial", "2026-12-05"]);
  check("#812 a later partial read leaves the last complete result and its date, and is shown", later.state === "observed_zero" && later.last_success === "2026-12-01" && later.reason === "later_read_partial", later);
  const early = ledger(["borrowing", "failed", "2026-11-01"], ["borrowing", "observed", "2026-12-01"]);
  check("#812 a failed read before the last success is not reported as later", early.state === "assessed" && early.reason === undefined, early);
  const june = createLedger("0xj"); june.setContext({ context: "eoa", at: "2026-06-01" });
  const vague = createLedger("0xv"); vague.setContext({ context: "eoa", at: "2026-01-01" }); vague.setContext({ context: "unknown", at: "2026-05-01" }); vague.setContext({ context: "eoa", at: "2026-06-01" });
  check("#812 a window is comparable only when the account type is known for all of it",
    [createLedger("0xn"), june].every((L) => L.comparable("2026-01-01", "2026-12-01").reason === "execution_context_unknown") && june.comparable("2026-07-01", "2026-12-01").ok
    && !vague.comparable("2026-02-01", "2026-12-01").ok && vague.comparable("2026-05-15", "2026-05-20").reason === "execution_context_unknown" && vague.comparable("2026-07-01", "2026-12-01").ok);
}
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
  liquidity: { at: "2026-12-09", tvl: "100000000", available_withdrawals: "12000000", credit_limits: "5000000", debt_outstanding: "60000000", sources: [{ tvl: "100000000" }, { tvl: "98000000" }] },
  audits: [{ ref: "AUD-1", date: "2025-12-01", implementation: "0ximplA" }],
}, { at: "2026-12-10" });
check("#813 changed implementation: old and new intervals, stale assurance withheld", d.deployments[0].effective_to === "2026-11-01" && d.current_implementation === "0ximplB" && d.assessments[0].status === "withheld");
check("#813 proposed threshold distinct from effective", d.parameters.map((p) => p.state).join() === "effective,proposed");
check("#813 TVL separate from withdrawals, credit limits and debt; conflicts flagged", d.liquidity.tvl === null && d.liquidity.available_withdrawals && d.liquidity.credit_limits && d.liquidity.debt_outstanding && d.conflicts[0].field === "tvl");
check("#813 audit reference never implies safety", d.audits[0].covers_current === false && /not a general safety guarantee/.test(AUDIT_NOTE));
check("#813 unknown applicability and ownership uncertainty flagged", d.dimensions.every((x) => x.applicability === "unknown") && d.ownership_concentration.state === "uncertain");
const books = [{ id: "bk_mine", members: ["me"], positions: [{ id: "p1", market: "syn-lend:weth" }] }, { id: "bk_theirs", members: ["other"], positions: [{ id: "p9", market: "syn-lend:weth" }] }];
const aff = affectedPositions({ market: "syn-lend:weth", at: NOW, kind: "parameter_change" }, books, "me");
check("#813 protocol event opens only the viewer's affected book; no account info otherwise", aff.affected.length === 1 && aff.affected[0].book_id === "bk_mine" && !JSON.stringify(aff).includes("bk_theirs") && affectedPositions({ market: "syn-lend:weth" }, books, "nobody").affected.length === 0);
check("#813 dated evidence section for a report", evidenceSection(d, { cutoff: "2026-12-10" }).cutoff === "2026-12-10" && evidenceSection(d, { cutoff: "2026-12-10T00:00:00Z" }).parameters.some((p) => /not in effect/.test(p.label)));

{ // Gaps found by an independent review (2026-12-27).
  const input = {
    protocol: "syn-lend", kind: "lending",
    deployments: [{ implementation: "C", effective_from: "2027-01-15" }, { implementation: "A", effective_from: "2026-01-01" }, { implementation: "B", effective_from: "2026-11-01" }],
    assessments: [{ id: "old", implementation: "A", date: "2026-06-01" }, { id: "now", implementation: "B", date: "2026-11-05" }, { id: "none", date: "2026-11-06" }, { id: "later", implementation: "B", date: "2026-12-20" }],
    parameters: [{ name: "LT", value: "0.80", effective_at: "2026-01-01" }, { name: "LT", value: "0.78", effective_at: "2026-10-01" }, { name: "LT", value: "0.70", proposed_at: "2026-12-01", effective_at: "2027-01-01" }, { name: "Cap", value: "5", effective_at: "2026-02-01" }],
    liquidity: { at: "2026-12-09", tvl: "10", debt_outstanding: "6", sources: [{ tvl: "10" }, { tvl: "9" }] },
    audits: [{ ref: "AUD-9", date: "2025-12-01" }], incidents: [{ title: "Oracle paused", at: "2026-09-01" }],
  };
  const at = (day, over = {}) => buildDossier({ ...input, ...over }, { at: day });
  const x = at("2026-12-10");
  check("#813 a scheduled upgrade: the running version is current, the coming one is scheduled", x.deployments.map((v) => `${v.implementation}:${v.state}`).join() === "A:superseded,B:current,C:scheduled" && x.current_implementation === "B" && at("2027-01-15T00:00:00Z").current_implementation === "C");
  check("#813 one value of a parameter is in effect; earlier ones are replaced, a later one is scheduled", x.parameters.map((p) => p.state).join() === "replaced,effective,scheduled,effective" && at("2026-05-01").parameters.map((p) => p.state).join() === "effective,scheduled,effective", x.parameters);
  check("#813 an assessment or audit that names no version covers none, and one dated later is not shown", x.assessments.map((a) => `${a.id}:${a.reason}`).join() === "old:implementation_changed_since_assessment,now:null,none:implementation_unknown" && !x.audits[0].covers_current
    && at("2026-12-10", { deployments: [{ effective_from: "2026-01-01" }] }).assessments.every((a) => a.status === "withheld"), x.assessments);
  check("#813 where sources disagree no figure is shown; one source alone is", x.liquidity.tvl === null && x.liquidity.debt_outstanding === "6");
  check("#813 incidents are on the timeline in order of time", x.control_timeline.map((e) => e.at).join() === "2026-01-01,2026-01-01,2026-02-01,2026-09-01,2026-10-01,2026-11-01,2027-01-01,2027-01-15" && x.control_timeline[3].kind === "incident", x.control_timeline);
  let threw = null; try { evidenceSection(x, { cutoff: "2026-10-15" }); } catch (e) { threw = e.name; }
  const early = evidenceSection(at("2026-10-15"), { cutoff: "2026-10-15" });
  check("#813 a section for an earlier cutoff is refused from a later dossier, and built at that date it shows the version of then", threw === "TypeError" && early.implementation === "A" && early.deployments[1].state === "scheduled");
  const member = openBook("bk_mine", books, "me", { market: "syn-lend:weth" });
  check("#813 a book opens for its member with the affected position marked, and for nobody else", member.positions[0].affected === true && openBook("bk_theirs", books, "me", {}) === null && openBook("bk_mine", books, "nobody", {}) === null && openBook("bk_absent", books, "me", {}) === null);
}

{ // Price sources, readings, contracts and controls joined to the dossier.
  const build = (k, over = {}, at = RESEARCH_AT) => buildDossier({ ...DOSSIERS[k], ...over }, { at });
  const L = build("lending"), dim = (x, id) => x.dimensions.find((d) => d.id === id);
  check("#813 there is a sample for each market family, with that family's dimensions only", Object.keys(DIMENSIONS).every((k) => DOSSIERS[k]?.kind === k && build(k).dimensions.map((d) => d.id).join() === DIMENSIONS[k].join()));
  const weth = (at) => build("lending", {}, at).oracles.filter((o) => o.market === "syn-lend:weth").map((o) => `${o.source}:${o.state}`).join();
  check("#813 a changed price source closes the old interval of that market only", weth("2026-11-19") === "feed-A:current,feed-B:scheduled" && weth("2026-11-20") === "feed-A:superseded,feed-B:current" && L.oracles.find((o) => o.market === "syn-lend:usdc").effective_to === null);
  const use = L.measures.filter((m) => m.dimension === "utilization");
  check("#813 two readings at one time that differ give no value; one alone does", use[0].value === "83.3" && use[1].value === null && use[1].state === "conflicting" && use[1].values.join() === "61.0,64.5", use);
  const m = (rows) => build("vault", { measures: rows.map((r) => ({ dimension: "pending_exits", source: "s", ...r })) }).measures;
  check("#813 a newer reading replaces an older one without a conflict, and a later one is not known yet", m([{ value: "1", at: "2026-12-02" }, { value: "2", at: "2026-12-05", source: "t" }, { value: "3", at: "2026-12-11" }]).map((x) => `${x.value}:${x.state}`).join() === "2:measured");
  check("#813 a reading from before the current version says so; one on its first day does not", m([{ value: "1", at: "2026-11-30" }])[0].state === "before_current_version" && m([{ value: "1", at: "2026-12-01" }])[0].state === "measured");
  check("#813 a dimension without evidence is unknown, never zero", dim(build("staking"), "validator_concentration").evidence.length === 0 && dim(build("staking"), "validator_concentration").applicability === "unknown");
  check("#813 evidence for a dimension recorded as not applicable is a conflict", dim(build("dex"), "oracle").contradicted && !dim(L, "oracle").contradicted && !dim(build("dex", { oracles: [] }), "oracle").contradicted);
  check("#813 a proposed or scheduled value is never evidence for its dimension", dim(L, "liquidation_params").evidence.map((e) => e.value).join() === "0.80,0.90" && dim(build("vault"), "caps").evidence.map((e) => e.value).join() === "25000000");
  check("#813 TVL is evidence for no dimension", Object.keys(DOSSIERS).every((k) => { const x = build(k, { conflicts: [] }); return !JSON.stringify(x.dimensions).includes(`"${DOSSIERS[k].liquidity.tvl}"`); }));

  // The browser reads control records by the rules of the #506 module. Same records, same answer.
  const full = (o) => ({ protocol_id: "prt_sample", chain_id: "eip155:1", address: "0x" + "a1".repeat(20), ...o });
  const all = Object.values(DOSSIERS).flatMap((x) => x.controls.map((o) => ({ ...o, address: x.contracts.find((c) => c.id === o.contract)?.address })));
  const bad = all.flatMap((o) => { const { contract, ...rec } = o; return validateControlObservation({ ...full(rec), address: o.address, protocol_id: "prt_00000000000000000000000000" }).problems.filter((p) => p !== "protocol_id_not_prt"); });
  check("#813 every sample control is a valid #506 observation of a listed contract", !bad.length && all.every((o) => o.address && CONTROL_FACET_NAMES.includes(o.facet)) && Object.values(DOSSIERS).every((x) => x.contracts.every((c) => PROXY_PATTERNS.includes(c.proxy_pattern))), bad);
  const states = [["value", 4], ["value", 3], ["none", null], ["unknown", null]], days = ["2026-12-01", "2026-12-02"], differ = [];
  let cases = 0;
  const obs = (i, src, day, closes) => ({ contract: "c", facet: "signer_count", value_state: states[i][0], value: states[i][1], observed_at: `${day}T00:00:00Z`, recorded_at: `${day}T01:00:00Z`, source_class: "chain_state", source_ref: src, ...(closes ? { closes_prior: true } : {}) });
  for (const at of ["2026-11-30T00:00:00Z", "2026-12-01T12:00:00Z", "2026-12-03T00:00:00Z"]) for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) for (const src of ["r1", "r2"]) for (const d1 of days) for (const closes of [false, true]) {
    const rows = [obs(a, "r1", d1), obs(b, src, "2026-12-02", closes)], mine = controlFact(rows, at), theirs = controlState(rows, { as_of: at }); cases++;
    if (mine.state !== theirs.state || (mine.value ?? null) !== (theirs.value ?? null)) differ.push([rows.map((r) => [r.value_state, r.value, r.source_ref, r.observed_at, r.closes_prior]), at, mine.state, theirs.state]);
  }
  check(`#813 the screen and the #506 module agree on ${cases} combinations of two observations`, cases === 384 && !differ.length, differ.slice(0, 3));
  const fact = (k, contract, facet) => build(k).controls.find((c) => c.contract === contract && c.facet === facet);
  check("#813 absent, not assessed, in dispute and changed stay four different things", fact("lending", "feed", "timelock_delay").state === "none" && fact("lending", "pool", "pause_power").state === "unknown" && fact("lending", "pool", "multisig_threshold").state === "conflicting" && fact("lending", "pool", "timelock_delay").value === 86400);
  const events = L.control_timeline.filter((e) => e.kind === "control_observed").map((e) => e.detail);
  check("#813 a shortened delay is two events, a dispute between sources one, and the unknown none", events.filter((e) => /timelock delay: \d/.test(e)).length === 2 && events.filter((e) => /multisig threshold/.test(e)).join() === "Lending pool, multisig threshold: Withheld: sources disagree" && !events.some((e) => /pause/.test(e)), events);
  check("#813 a contract whose proxy state is not recorded is unknown, not fixed", build("lending", { contracts: [{ id: "x", role: "X" }] }).contracts[0].proxy_pattern === "unknown" && L.contracts[2].implementation === "not_applicable");

  // Found by an independent check (2027-01-02): in each of these the dossier said more than its records show.
  const dai = (x) => x.oracles.filter((o) => o.market === "syn-lend:dai").map((o) => `${o.source}:${o.state}`).join(), ev = (x, id) => dim(x, id).evidence;
  check("#813 two price sources for one market from one date: neither is current, and the evidence has no value", dai(L) === "feed-D:conflicting,feed-E:conflicting" && ev(L, "oracle").filter((e) => e.market === "syn-lend:dai").map((e) => [e.value, e.state, e.values.join()].join("|")).join() === "|conflicting|feed-D,feed-E", ev(L, "oracle"));
  const src = (rows) => build("dex", { oracles: rows.map(([source, effective_from]) => ({ market: "m:x", source, effective_from })) }).oracles.map((o) => `${o.source}:${o.state}:${o.effective_to}`).join();
  check("#813 one source given twice is no dispute; a later source ends an old dispute; a coming one is scheduled", src([["a", "2026-01-01"], ["a", "2026-01-01T00:00:00Z"]]) === "a:current:null" && src([["a", "2026-01-01"], ["b", "2026-01-01"], ["c", "2026-02-01"]]) === "a:superseded:2026-02-01,b:superseded:2026-02-01,c:current:null" && src([["a", "2027-01-01"], ["b", "2027-01-01"]]) === "a:scheduled:null,b:scheduled:null");
  check("#813 two implementations from one date: the version is unknown, and nothing is covered by it", (() => { const x = build("vault", { deployments: [{ implementation: "P", effective_from: "2026-01-01" }, { implementation: "Q", effective_from: "2026-01-01" }], assessments: [{ id: "a", implementation: "Q", date: "2026-02-01" }] }); return x.current_implementation === null && x.assessments[0].status === "withheld"; })());
  check("#813 a superseded or scheduled price source is no evidence", ev(L, "oracle").filter((e) => e.market === "syn-lend:weth").map((e) => e.value).join() === "feed-B" && ev(build("lending", {}, "2026-11-19"), "oracle").filter((e) => e.market === "syn-lend:weth").map((e) => e.value).join() === "feed-A");

  check("#813 a parameter of one market does not replace that of another", L.parameters.filter((p) => p.effective_at).map((p) => `${p.market}:${p.value}:${p.state}`).join() === "syn-lend:weth:0.80:effective,syn-lend:usdc:0.90:effective");
  const par = build("vault", { parameters: ["5", "6", "6"].map((value) => ({ name: "Deposit cap", value, effective_at: "2026-05-01", dimension: "caps" })) });
  check("#813 two values of one parameter from one date: neither is in effect", par.parameters.every((p) => p.state === "conflicting") && ev(par, "caps").map((e) => [e.value, e.values.join()].join("|")).join() === "|5,6" && /Withheld/.test(evidenceSection(par, { cutoff: RESEARCH_AT }).parameters[0].label), ev(par, "caps"));

  for (const k of ["tvl", "available_withdrawals", "credit_limits", "debt_outstanding"]) {
    const x = build("lending", { liquidity: { at: "2026-12-09", [k]: "10", sources: [{ [k]: "10" }, { [k]: "99" }] } }), id = { available_withdrawals: "liquidity_available", credit_limits: "credit_limits", debt_outstanding: "debt_outstanding" }[k];
    check(`#813 two sources that differ about ${k} give no figure and no measured evidence`, x.liquidity[k] === null && x.conflicts.map((c) => c.field).join() === k && (!id || ev(x, id).map((e) => [e.value, e.state].join("|")).join() === "|conflicting"), x.liquidity);
  }
  check("#813 the sample vault shows such a dispute", build("vault").liquidity.available_withdrawals === null && build("vault").conflicts[0].values.join() === "3000000,2600000");

  const old = build("lending", {}, "2026-01-01");
  check("#813 a dossier of 1 January holds no contract record, version or figure from later", !old.contracts.length && !JSON.stringify(old.contracts).includes("0ximplB") && old.liquidity.tvl === null && old.liquidity.available_withdrawals === null && !old.conflicts.length && !ev(old, "liquidity_available").length, [old.contracts, old.liquidity]);
  check("#813 a contract recorded after the dossier's date is not in the sample", DOSSIERS.lending.contracts.some((c) => c.id === "pool-2") && !L.contracts.some((c) => c.id === "pool-2"));
  const con = (over, at) => build("lending", { contracts: [{ id: "pool", role: "P", proxy_pattern: "transparent", implementation: "0ximplB", observed_at: "2026-10-15", ...over }] }, at).contracts[0];
  check("#813 a version that is not in effect at the date is unknown, one that is shows, and a record without a date proves nothing", con({}, "2026-10-20").implementation === "unknown" && con({}).implementation === "0ximplB" && con({ implementation: "0ximplA" }).implementation === "unknown" && con({ observed_at: undefined }).implementation === "unknown" && con({ observed_at: undefined, proxy_pattern: "not_a_proxy" }).proxy_pattern === "unknown" && con({ implementation: "0xother" }).implementation === "0xother");
  check("#813 figures without a date are unknown; what does not apply still says so", (() => { const x = build("dex", { liquidity: { tvl: "5", not_applicable: ["credit_limits"] } }); return x.liquidity.tvl === null && x.figures_not_applicable.join() === "credit_limits"; })());

  const u = m([{ value: "83", unit: "%", at: "2026-12-02" }, { value: "83", unit: "bps", at: "2026-12-02", source: "t" }])[0];
  check("#813 83 % and 83 bps are not one reading", u.value === null && u.state === "conflicting" && u.values.join() === "83 %,83 bps", u);
  const cur = (rows, over = {}) => dim(build("vault", { controls: rows.map(([facet, value, o = {}]) => ({ contract: "vault", facet, value_state: value === null ? "none" : "value", value, observed_at: "2026-12-02T00:00:00Z", recorded_at: "2026-12-02T01:00:00Z", source_ref: "r1", ...o })), ...over }), "curator_authority");
  const gone = cur([["admin_role", null]]), none = cur([["admin_role", null]], { applicability: { curator_authority: "not_applicable" } });
  check("#813 a curator role that was checked and is absent is said, and agrees with “does not apply”", gone.evidence.map((e) => `${e.value}|${e.state}`).join() === "None — checked and absent|absent" && !none.contradicted && cur([["admin_role", "k"]], { applicability: { curator_authority: "not_applicable" } }).contradicted, gone);
  check("#813 only the admin role speaks for the curator", cur([["upgrade_authority", "k"], ["timelock_delay", 5]]).evidence.length === 0);
  const two = cur([["admin_role", "k", { holder_type: "eoa" }], ["admin_role", "k", { holder_type: "multisig", source_ref: "r2" }]]);
  check("#813 two sources that differ only about the kind of holder are in dispute, and the dispute is shown", two.evidence.map((e) => `${e.value}|${e.state}`).join() === "null|conflicting", two);
  check("#813 an event of protocol “acme” does not touch a market of protocol “acme:v2”", affectedPositions({ protocol: "acme" }, [{ id: "b", members: ["me"], positions: [{ id: "x", market: "acme:v2:weth" }, { id: "y", market: "acme:weth" }, { id: "z", market: "acme" }] }], "me").affected.map((a) => a.position_id).join() === "y");

  const hit = (k, test, who = "you") => affectedPositions(build(k).control_timeline.find(test), DOSSIER_BOOKS, who).affected.map((a) => a.position_id).join();
  check("#813 an event of one market touches that market; one of the protocol touches all of its markets and no other protocol's", hit("lending", (e) => e.kind === "price_source" && e.detail === "feed-B") === "p1" && hit("lending", (e) => e.detail === "0ximplB") === "p1,p2" && hit("dex", (e) => e.kind === "implementation") === "p3" && hit("vault", (e) => e.kind === "implementation") === "");
  check("#813 no event of any sample shows a viewer without access anything", Object.keys(DOSSIERS).every((k) => build(k).control_timeline.every((e) => { const a = affectedPositions(e, DOSSIER_BOOKS, "nobody"); return !a.affected.length && !/bk_|"p\d"/.test(JSON.stringify(a)); })));
  check("#813 an event that names neither market nor protocol touches nothing", affectedPositions({}, DOSSIER_BOOKS, "you").affected.length === 0 && openBook("bk_sample", DOSSIER_BOOKS, "you", undefined).positions.every((p) => !p.affected));
}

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
{
  // Missing is not zero: a position nobody could read never comes back as a complete value (#815).
  const A = { ETH: { price: "2000" } }, eth = { to: "ETH", units: "1", kind: "principal" };
  const one = (w, h = {}) => { try { return lookThroughClaims([{ id: "h", wrapper: "v", units: "10", ...h }], { v: w }, A); } catch (e) { return { threw: e.message, unresolved: [] }; } };
  const gap = (r, reason) => r.conclusion === "withheld" && r.unresolved.length === 1 && r.unresolved[0].reason === reason && r.unresolved[0].holding === "h" && r.nav === "0";
  const cases = [
    ["a wrapper with no legs", one({ total_units: "10", legs: [] }), "no_legs"],
    ["a wrapper whose legs were not read", one({ total_units: "10" }), "no_legs"],
    ["a wrapper with no supply", one({ total_units: "0", legs: [eth] }), "no_supply"],
    ["a wrapper whose supply was not read", one({ total_units: null, legs: [eth] }), "no_supply"],
    ["more units than the wrapper issued", one({ total_units: "10", legs: [eth] }, { units: "20" }), "units_exceed_supply"],
    ["a holding whose units were not read", one({ total_units: "10", legs: [eth] }, { units: null }), "no_units"],
    ["a leg whose units were not read", one({ total_units: "10", legs: [{ ...eth, units: null }] }), "no_units"],
    ["a leg of a kind this trace does not know", one({ total_units: "10", legs: [{ ...eth, kind: "queued_exit" }] }), "unknown_kind"],
  ];
  for (const [name, r, reason] of cases) check(`${name} is unresolved value, never zero or cash`, gap(r, reason), r);
  const mixed = one({ total_units: "10", legs: [eth, { ...eth, units: null }] });
  check("the legs that were read still count beside the one that was not", mixed.nav === "2000" && mixed.conclusion === "withheld", mixed);
  const zero = one({ total_units: "10", legs: [{ ...eth, units: "0" }] });
  check("a leg read as zero is a known zero", zero.nav === "0" && zero.conclusion === "complete", zero);
}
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
  ctx.flags = { pro_reports: true };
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
  check("#817 seats never decide personal reports (the resolver does not read them)", !EVALUATED_FIELDS.some((f) => /seat/i.test(f)) && can({ account: { id: "u", plan: "plus" }, flags: { pro_reports: true }, seats: { total: 5, used: 9 } }, "create").ok === true);
  check("#817 AI usage not offered on Pro, separate note that reports use no AI", aiUsage(null).state === "not_offered" && /built without AI/.test(aiUsage(null).note));
  check("#817 AI usage within allowance: remaining and no extra charge", (() => { const a = aiUsage({ included: 200, used: 57 }); return a.state === "available" && a.remaining === 143 && a.cost === "none"; })());
  check("#817 AI usage beyond allowance with no unit price: cost unknown, never zero", (() => { const a = aiUsage({ included: 200, used: 230 }); return a.state === "exhausted" && a.extra === 30 && a.cost === "unknown"; })());
  check("#817 AI usage beyond allowance with a unit price: exact integer cost", aiUsage({ included: 200, used: 230, unit_cost_nano: 2_000_000 }).cost.nano_usd === 60_000_000);
  check("#817 unreadable AI usage pauses the assistant only", (() => { const a = aiUsage({ included: 200 }); return a.state === "unknown" && /reports are unaffected/.test(a.message); })());
  check("#817 AI exhausted does not disable report creation", reportButton({ account: { id: "u", plan: "plus", plan_status: "active" }, flags: { pro_reports: true }, ai: { included: 200, used: 999 } }).enabled === true);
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
    ["Free", "Solo Pro", "Plus", "Enterprise, restricted source", "Pro, downgraded", "Pro, restored after a lapse", "Pro, suspended", "Pro, trial ending", "Pro, renewal cancelled", "Pro, issued-copy allowance exhausted", "Pro, invoice status unknown", "Plus team, all seats in use, assistant over allowance", "Plan record unreadable"].every((l) => PLAN_FIXTURES.some((f) => f.label === l)));
}

/* ============ #818 admin sources ============ */
const admission = JSON.parse(fs.readFileSync(new URL("./fixtures/pro-admin/admission.json", import.meta.url), "utf8"));
const cat = sourceCatalog(admission);
check("#818 25 production candidates and two test modes agree with the admission file", cat.length === 27 && cat.filter((c) => ["cloudflare_managed_rpc", "blocked_candidate"].includes(c.kind)).length === admission.production_candidates && cat.filter((c) => ["simulated_node", "test_chain"].includes(c.kind)).length === admission.test_modes && cat.every((c, i) => c.decision === admission.networks[i].decision));
{
  // The decision record is the source (#785); the console only rewords it.
  const record = JSON.parse(fs.readFileSync(new URL("../docs/decisions/cloudflare-network-admission.json", import.meta.url), "utf8"));
  const WORD = { "candidate-only": "pending", blocked: "denied", admitted: "admitted" };
  const want = record.production.map((p) => [p.slug, WORD[p.decision]]);
  const got = cat.filter((c) => c.decision !== "test_only").map((c) => [c.network, c.decision]);
  check("#818 the 25 candidates and their decisions are the ones in the #785 decision record", want.length === 25 && JSON.stringify(got) === JSON.stringify(want), { got, want });
  check("#818 the screen shows the same list as the tested file", JSON.stringify(ADMISSION) === JSON.stringify(admission));
}
check("#818 production controls off; no network can be enabled", CONTROLS_LIVE === false && cat.every((c) => c.enable_allowed === false));
const state = { admission, requests: new Map(), audit: [] };
const op = { id: "op1", role: "operator", elevated_until: "2026-12-10T13:00:00Z" };
const rv = { id: "rv1", role: "reviewer" };
check("#818 cannot enable a denied network or route around policy", requestControl(state, { id: "1", action: "enable", network: "base", actor: op, now: NOW }).status === "denied" && requestControl(state, { id: "2", action: "replay", network: "base", actor: op, reviewer: rv, blocks: 10, now: NOW }).reason === "network_not_admitted");
check("#818 denied role and expired elevation", requestControl(state, { id: "3", action: "freeze", network: "ethereum", actor: { id: "v", role: "ops_viewer" }, now: NOW }).reason === "role_not_permitted" && requestControl(state, { id: "4", action: "freeze", network: "ethereum", actor: { ...op, elevated_until: "2026-12-10T11:00:00Z" }, reviewer: rv, now: NOW }).reason === "elevation_expired");
for (const [name, until] of [["expired five hours ago in another time zone", "2026-12-10T17:00:00+10:00"], ["the word never", "never"], ["missing", undefined], ["exactly now", NOW]]) {
  check(`#818 elevation ${name} is refused`, requestControl(state, { id: "e-" + name, action: "freeze", network: "ethereum", actor: { ...op, elevated_until: until }, reviewer: rv, now: NOW }).reason === "elevation_expired");
}
check("#818 a current elevation written in another time zone is accepted", requestControl(state, { id: "e-ok", action: "freeze", network: "ethereum", actor: { ...op, elevated_until: "2026-12-10T08:00:00-05:00" }, reviewer: rv, now: NOW }).status === "accepted_fixture_only");
const rep = requestControl(state, { id: "5", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 500, now: NOW });
check("#818 bounded replay on a test mode, fixture-only; duplicate request returns the same result", rep.status === "accepted_fixture_only" && requestControl(state, { id: "5", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 500, now: NOW }).duplicate && requestControl(state, { id: "6", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 50000, now: NOW }).reason === "replay_unbounded");
{
  // Same id, different request: never answered with request 5's approval.
  const base5 = { id: "5", action: "replay", network: "simulator", actor: op, reviewer: rv, blocks: 500, now: NOW };
  const rows = state.audit.length;
  const reused = [
    ["another actor", { actor: { ...op, id: "op2" } }], ["an actor with no role", { actor: { id: "v", role: "ops_viewer" } }],
    ["a different range", { blocks: 9000 }], ["another reviewer", { reviewer: { ...rv, id: "rv2" } }], ["a phone", { from_mobile: true }],
  ].map(([name, change]) => [name, requestControl(state, { ...base5, ...change })]);
  for (const [name, r] of reused) check(`#818 a used request id from ${name} is refused, not answered as a duplicate`, r.status === "denied" && r.reason === "request_id_reused" && !r.duplicate, r);
  check("#818 every reused id leaves its own audit row", state.audit.length === rows + reused.length);
  check("#818 the first request's result is kept", requestControl(state, base5).duplicate === true && requestControl(state, base5).status === "accepted_fixture_only");
}
check("#818 mobile acknowledgment separate from reviewed high-impact actions", requestControl(state, { id: "7", action: "acknowledge", network: "ethereum", actor: op, now: NOW, from_mobile: true }).status === "acknowledged" && requestControl(state, { id: "8", action: "freeze", network: "ethereum", actor: op, reviewer: rv, now: NOW, from_mobile: true }).status === "denied");
check("#818 self-review refused", requestControl(state, { id: "9", action: "freeze", network: "ethereum", actor: op, reviewer: { id: "op1", role: "reviewer" }, now: NOW }).reason === "independent_review_required");
const inc = incidentClosure({ id: "inc1", kind: "fork", network: "simulator", opened_at: NOW, closed_at: LATER(), operator_ref: "audit:op:1", reviewer_ref: "audit:rv:1",
  affected: [{ generation: "gen-1", original: "a".repeat(64), replacement: "b".repeat(64) }] });
check("#818 fork incident to closure: affected generations, both checksums, audit refs", inc.closable && inc.affected_reports[0].original_sha256 && inc.affected_reports[0].replacement_sha256 && inc.audit_refs.reviewer);
check("#818 stale-source incident not closable until replaced and reviewed", !incidentClosure({ id: "i2", kind: "stale_source", affected: [{ generation: "g", original: "c".repeat(64) }], operator_ref: "x" }).closable);
{
  const whole = { id: "i3", kind: "fork", operator_ref: "audit:op:1", reviewer_ref: "audit:rv:1", affected: [{ generation: "g", original: "a".repeat(64), replacement: "b".repeat(64) }] };
  check("#818 control: a complete incident closes", incidentClosure(whole).closable === true);
  for (const [name, change] of [["nothing affected", { affected: [] }], ["a replacement identical to the original", { affected: [{ generation: "g", original: "a".repeat(64), replacement: "a".repeat(64) }] }],
    ["no operator on record", { operator_ref: null }], ["one person as operator and reviewer", { reviewer_ref: "audit:op:1" }]]) check(`#818 incident with ${name} is not closable`, incidentClosure({ ...whole, ...change }).closable === false);
}
check("#818 audit has no credential or raw input", !JSON.stringify(state.audit).match(/secret|token|key|0x[0-9a-f]{40}/i));

/* ============ #819 role-specific administration ============ */
{
  const R = await import("../assets/js/pro/admin-roles.js");
  const X = await import("../assets/js/pro/admin-samples.js");
  const { MATRIX } = await import("../worker/lib/permissions.js");
  const T = X.ADMIN_NOW, later = "2026-12-15T14:00:00Z", past = "2026-12-15T11:00:00Z";
  const sess = (role, id = "x1", until = later) => ({ id, role, authenticated_until: until });
  const all = R.ADMIN_DESTINATIONS, staff = Object.keys(R.STAFF_ROLES), needsRows = all.filter((x) => x.columns.length);

  // Destinations against the coverage register and /admin/, not against this module's own list.
  const register = JSON.parse(fs.readFileSync(new URL("../docs/design/issue-713/coverage.json", import.meta.url), "utf8")).entries;
  const wanted = register.filter((e) => /^U(02[7-9]|03[0-3]|18[6-9]|19[0-4])$/.test(e.id)).sort((a, b) => a.id.localeCompare(b.id));
  check("#819 the 16 destinations have the register's ids and names", wanted.length === 16 && all.map((x) => `${x.id} ${x.label}`).join() === wanted.map((e) => `${e.id} ${e.surface}`).join(), all.map((x) => x.label));
  const adminTabs = [...fs.readFileSync(new URL("../admin/index.html", import.meta.url), "utf8").matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);
  check("#819 U027–U033 are the tabs of /admin/", all.filter((x) => x.area === "Administration").map((x) => x.slug).join() === adminTabs.join(), adminTabs);
  const wider = all.flatMap((x) => Object.keys(x.access).filter((r) => x.permission && R.STAFF_ROLES[r].matrix && !MATRIX[R.STAFF_ROLES[r].matrix].includes(x.permission)).map((r) => `${x.id}:${r}`));
  check("#819 no role opens a view that worker/lib/permissions.js denies it", wider.length === 0, wider);
  check("#819 no role both sees billing in full and releases models", staff.every((r) => !(all.some((x) => x.access[r] === "act") && all.some((x) => x.access[r] === "full"))));

  const bad = [];
  for (const x of all) for (const r of [...staff, "member", "toString", undefined]) {
    const st = R.destinationAccess(x.id, sess(r), { now: T }).state, want = Object.hasOwn(x.access, r ?? "") ? "permitted" : "denied";
    if (st !== want) bad.push(`${x.id} ${r} ${st}`);
    for (const until of [past, null, "2026-12-15T13:00:00+05:00"]) if (R.destinationAccess(x.id, sess(r, "x1", until), { now: T }).state !== "reauth") bad.push(`${x.id} ${r} old session ${until}`);
  }
  check(`#819 all ${all.length} destinations × roles: permitted, denied and re-authentication (an offset time is compared as an instant)`, bad.length === 0, bad.slice(0, 5));
  check("#819 every destination has both a permitted and a denied role; an unknown one is not found; no session means sign in", all.every((x) => staff.some((r) => x.access[r]) && staff.some((r) => !x.access[r])) && R.destinationAccess("U999", sess("owner"), { now: T }).state === "not_found" && R.destinationAccess("U027", null, { now: T }).state === "reauth");
  check("#819 every destination has its own empty text, and an unavailable or loading answer shows no rows", new Set(all.map((x) => x.empty)).size === 16 && all.every((x) => {
    const s = sess(Object.keys(x.access)[0]);
    return R.destinationView(x.id, s, { rows: [] }, { now: T }).message === x.empty && [["unavailable", {}], ["loading", { rows: [{ name: "old" }] }]].every(([load, dt]) => { const v = R.destinationView(x.id, s, dt, { now: T, load }); return v.state === load && !v.rows; }) && R.destinationView(x.id, s, null, { now: T }).state === "unavailable";
  }));
  const shown = needsRows.flatMap((x) => Object.keys(x.access).map((r) => R.destinationView(x.id, sess(r), X.ADMIN_DATA[x.id], { now: T })));
  check("#819 every view shows its as-of time and coverage", shown.every((v) => v.state === "ready" && v.as_of && v.coverage));
  check("#819 no view passes a field it does not list, such as a book id", !/bk_hidden|positions/.test(JSON.stringify(shown)));
  const full = (o) => /[0-9a-f]{12,}/i.test(JSON.stringify(o));
  check("#819 references are masked for every role except full billing access", shown.filter((v) => v.level !== "full").every((v) => !full(v)) && full(R.destinationView("U028", sess("finance"), X.ADMIN_DATA.U028, { now: T })));
  check("#819 a missing price or invoice reads Not recorded, never 0", R.destinationView("U028", sess("finance"), X.ADMIN_DATA.U028, { now: T }).rows[2][2] === "Not recorded");
  check("#819 maskRef hides short values completely", R.maskRef("0x12345678") === "••••" && R.maskRef("0x1234567890abcdef") === "0x••••cdef" && R.maskRef(null) === "Not recorded");

  // Time-limited grants.
  const g = (o) => R.requestGrant({ requester: "sup1", role: "support", view: "U028", ticket: "SUP-208", approver: "rev1", now: T, ...o });
  check("#819 a grant needs a case, a second person, a grantable view and at most 30 minutes",
    [[{ ticket: "" }, "case_required"], [{ approver: null }, "second_person_required"], [{ approver: "sup1" }, "self_approval"], [{ view: "U190" }, "view_not_grantable"], [{ role: "publisher" }, "view_not_grantable"], [{ minutes: 31 }, "too_long"], [{ minutes: NaN }, "too_long"], [{ now: "soon" }, "request_incomplete"]].every(([o, why]) => g(o).reason === why));
  const grant = g().grant, open = (s, now) => R.destinationAccess("U028", s, { now, grants: [grant] }).state;
  check("#819 a grant opens one view for one person and ends by itself", R.destinationAccess("U028", sess("support", "sup1"), { now: T }).state === "denied" && open(sess("support", "sup1"), T) === "permitted" && open(sess("support", "sup2"), T) === "denied" && open(sess("support", "sup1"), "2026-12-15T12:31:59Z") === "permitted" && open(sess("support", "sup1"), "2026-12-15T12:32:00Z") === "denied" && !full(R.destinationView("U028", sess("support", "sup1"), X.ADMIN_DATA.U028, { now: T, grants: [grant] })));

  const [c1, c2] = X.SUPPORT_CASES, sc = (c, o) => R.supportCase(c, { now: T, role: "support", actor: "sup1", ...o });
  check("#819 support sees a masked scope and redacted text", sc(c1).ok && !/0x1234567890|@example/.test(JSON.stringify(sc(c1))) && sc(c1).scope[0] === "0x••••5678" && /removed/.test(sc(c1).subject));
  check("#819 support access stops at the time limit, for another agent, for a closed case and for other roles", sc(c2).reason === "case_access_expired" && sc(c1, { actor: "sup2" }).reason === "not_assigned" && sc({ ...c1, closed_at: T }).reason === "case_closed" && sc(c1, { role: "finance" }).reason === "role_not_permitted" && sc({ ...c1, access_until: "2026-12-15T13:00:00+05:00" }).reason === "case_access_expired");

  // Release rehearsal.
  const who = { p1: { id: "pub1", role: "publisher" }, p2: { id: "pub2", role: "publisher" }, a: { id: "aud1", role: "auditor" } };
  const run = (steps, start = R.createRelease(X.RELEASE)) => steps.reduce((acc, [action, p, candidate, extra]) => { const r = R.releaseStep(acc.state, { action, actor: who[p], candidate, now: T, ...extra }); return { state: r.state, out: [...acc.out, r.reason ?? "ok"] }; }, { state: start, out: [] });
  const done = run([["propose", "p1", "hf-demo.2"], ["promote", "p2", "hf-demo.2"], ["approve", "p1", "hf-demo.2"], ["approve", "a", "hf-demo.2"], ["approve", "p2", "hf-demo.2"], ["promote", "p1", "hf-demo.2"], ["promote", "p2", "hf-demo.2"]]);
  check("#819 rehearsal: a candidate needs a second publisher, and the proposer can neither approve nor promote it", done.out.join() === "ok,second_approval_required,self_promotion,role_not_permitted,ok,self_promotion,ok" && done.state.active === "hf-demo.2" && done.state.previous === "hf-demo.1", done.out);
  check("#819 the history holds every attempt in order, refused ones included, with who, when and why", done.state.audit.length === 7 && done.state.audit.every((a, i) => a.seq === i + 1 && a.at === T && a.actor && a.action && a.target) && done.state.audit.filter((a) => a.result === "refused").map((a) => a.reason).join() === "second_approval_required,self_promotion,role_not_permitted,self_promotion");
  check("#819 the person who prepared a version cannot approve it, whoever proposed it", run([["propose", "p1", "hf-demo.2c"], ["approve", "p2", "hf-demo.2c"]]).out.join() === "ok,self_promotion");
  check("#819 expired validation, expired override and an open exception stop a proposal", run([["propose", "p1", "hf-demo.2d"], ["propose", "p1", "hf-demo.2e"], ["propose", "p1", "hf-demo.2b"]]).out.join() === "validation_expired,override_expired,blocked_by_exception");
  check("#819 evidence that expires while the release waits stops the approval and the promotion", run([["propose", "p1", "hf-demo.2"], ["approve", "p2", "hf-demo.2", { now: "2027-03-01T00:00:00Z" }], ["approve", "p2", "hf-demo.2"], ["promote", "p2", "hf-demo.2", { now: "2027-03-02T00:00:00Z" }]]).out.join() === "ok,validation_expired,ok,validation_expired");
  check("#819 an unknown preparer or an unreadable expiry blocks a release", R.releaseBlockers({ validation: { expires_at: "soon" } }, T).join() === "preparer_unknown,validation_expired" && R.releaseBlockers({ registered_by: "a" }, T).join() === "validation_missing");
  const deny = run([["propose", "p1", "hf-demo.2"], ["deny", "p2", "hf-demo.2"], ["deny", "p2", "hf-demo.2", { reason: "Coverage too low" }], ["approve", "p2", "hf-demo.2"], ["propose", "p1", "hf-demo.2"]]);
  check("#819 a denied release needs a reason and cannot be approved or proposed again", deny.out.join() === "ok,reason_required,ok,release_denied,release_denied" && deny.state.active === "hf-demo.1" && deny.state.audit[2].reason === "Coverage too low", deny.out);
  const back = run([["rollback_confirm", "p1"], ["rollback_propose", "p2"], ["rollback_propose", "p2", undefined, { reason: "Stale results" }], ["rollback_confirm", "p2"], ["rollback_confirm", "p1"], ["rollback_propose", "p1", undefined, { reason: "again" }], ["propose", "p1", "hf-demo.2"]], done.state);
  check("#819 rollback needs a reason and a second publisher, restores the earlier version and cannot repeat", back.out.join() === "nothing_to_confirm,reason_required,ok,self_approval,ok,no_previous_version,version_rolled_back" && back.state.active === "hf-demo.1", back.out);
  const race = run([["propose", "p1", "hf-demo.2"], ["approve", "p2", "hf-demo.2"]]).state;
  check("#819 an approval does not carry over to another active version or past a waiting rollback", R.releaseStep({ ...race, active: "other" }, { action: "promote", actor: who.p2, candidate: "hf-demo.2", now: T }).reason === "active_version_changed" && run([["rollback_propose", "p1", undefined, { reason: "x" }], ["promote", "p2", "hf-demo.2"]], race).out[1] === "rollback_waiting");
  check("#819 a release step does not change its input and refuses unknown versions, actions and times", (() => { const s0 = R.createRelease(X.RELEASE), before = JSON.stringify(s0); R.releaseStep(s0, { action: "propose", actor: who.p1, candidate: "hf-demo.2", now: T }); return JSON.stringify(s0) === before && run([["propose", "p1", "toString"], ["publish", "p1", "hf-demo.2"], ["propose", "p1", "hf-demo.2", { now: "" }]]).out.join() === "unknown_version,unknown_action,time_unknown"; })());

  // Usage and cost.
  const U = (id, level = "full") => R.usageReport(X.USAGE_SCENARIOS.find((s) => s.id === id).record, level);
  // By hand: 41.2 M ms × USD 0.20/M = 8.24; 18.5 GB-days × 0.02 = 0.37; 2.5 M × 0.40/M = 1.00; total 9.61.
  check("#819 known prices add up exactly (USD 9.61 by hand); USD 2.39 is left of USD 12.00", R.usd(U("available").total.nano) === "USD 9.61" && U("available").total.state === "known" && R.usd(U("available").budget.remaining_nano) === "USD 2.39");
  check("#819 a line without a price is unknown, the total is a lower bound and the budget left is uncertain", U("uncertain").lines[3].cost.state === "unknown" && U("uncertain").total.state === "at_least" && U("uncertain").budget.state === "uncertain" && U("uncertain").budget.remaining_nano === undefined && U("uncertain").projection.state === "unknown");
  check("#819 exhausted and unset budgets", U("exhausted").budget.state === "exhausted" && U("exhausted").projection.state === "reached" && U("not_set").budget.state === "not_set");
  // 14.5 days cost 9.61, so 12.00 is reached after 18.106 days: 19 December.
  check("#819 the projection reaches the limit on 2026-12-19 by straight line", U("available").projection.state === "reaches_limit" && U("available").projection.on === "2026-12-19", U("available").projection);
  check("#819 research sees quantities with cost hidden, not zero; other levels get nothing", U("available", "quantities").lines.every((l) => l.quantity > 0 && l.cost.state === "hidden") && !/nano/.test(JSON.stringify(U("available", "quantities"))) && ["masked", null].every((l) => U("available", l).state === "denied") && R.usageReport(null, "full").state === "unavailable");
  check("#819 a negative, fractional or missing number is unknown, not a cost", [{ quantity: -1 }, { price_nano: -5 }, { price_nano: 0.5 }, { per: 0 }, { quantity: undefined }].every((o) => R.usageReport({ lines: [{ name: "a", quantity: 1, per: 1, price_nano: 1, unit: "x", ...o }] }, "full").lines[0].cost.state === "unknown") && R.usageReport({ lines: [] }, "full").total.state === "unknown");
  check("#819 plan expiry: ending, later, ended and unknown, with masked references", R.expiryProjection([...X.EXPIRING, { ref: "acct_000000000000000000000000000000ff", plan: "Pro", ends_at: "2026-12-01T00:00:00Z" }], { now: T }).map((e) => e.state).join() === "ending,later,unknown,ended" && R.expiryProjection(X.EXPIRING, { now: T })[0].days_left === 5 && !full(R.expiryProjection(X.EXPIRING, { now: T })));

  const fin = (id) => ({ id, role: "finance" }), p0 = { draft: null }, on = { enabled: true };
  const dr = R.draftPolicy(p0, { actor: fin("f1"), field: "monthly_limit_usd", value: 100, now: T }, on);
  check("#819 the policy editor is off by default and refuses drafts and approvals", R.POLICY_EDITOR_ENABLED === false && R.draftPolicy(p0, { actor: fin("f1"), field: "monthly_limit_usd", value: 100, now: T }).reason === "editor_disabled" && R.approvePolicy(dr.state, { actor: fin("f2") }).reason === "editor_disabled");
  check("#819 when enabled, a second financial admin approves and nothing is applied", dr.ok && R.approvePolicy(dr.state, { actor: fin("f1") }, on).reason === "self_approval" && R.approvePolicy(dr.state, { actor: fin("f2") }, on).state.draft.applied === false && R.draftPolicy(p0, { actor: { id: "a", role: "auditor" }, field: "monthly_limit_usd", value: 1, now: T }, on).reason === "role_not_permitted" && R.draftPolicy(p0, { actor: fin("f1"), field: "other", value: 1, now: T }, on).reason === "value_invalid");
}

/* ============ #816 and #817: checks that failed before DFS-20261222 ============ */
{
  const S = await import("../assets/js/pro/scope.js"), P = await import("../assets/js/pro/plans.js");
  const box = (o) => ({ getItem: () => (typeof o === "string" ? o : JSON.stringify(o)), removeItem() {}, setItem() {} });
  const rec = { account_id: "a", workspace_id: "w", path: "/dashboard/reports/", at: NOW };
  const back = (o, more) => S.resumeReturn(box(typeof o === "string" ? o : { ...rec, ...o }), { account_id: "a", workspace_id: "w", now: NOW, check: async () => ({ ok: true }), ...more });
  check("#816 return baseline is restored", (await back({})).restored === true);
  const refused = await Promise.all([back({ at: undefined }), back({ at: "2030-01-01T00:00:00Z" }), back({ path: "https://evil.test/x" }), back({ path: "/admin/" }), back({ account_id: undefined }, { account_id: undefined }), back('"text"'), back({}, { check: async () => { throw new Error("network"); } })]);
  check("#816 return refused: no or future time, edited path, admin path, signed out, damaged record, failed access check", refused.map((r) => r.reason).join() === "expired,expired,unsafe_path,unsafe_path,not_signed_in,none,access_unconfirmed" && refused.every((r) => r.path === "/dashboard/" && !r.restored), refused);
  check("#816 switching workspace drops private state it does not know by name", JSON.stringify(S.switchWorkspace({ workspace_id: "a", theme: "dark", selected_client: "C-17", return_path: "/x" }, "b")) === '{"theme":"dark","workspace_id":"b"}');
  const inv = (o, x) => S.inviteState({ expires_at: "2027-01-01T00:00:00Z", role: "reviewer", ...o }, { now: NOW, account: "x", ...x }).state;
  check("#816 invitation: used, expired by instant and waiting for a seat", inv({}) === "valid" && inv({ accepted_at: NOW }) === "used" && inv({ expires_at: "2026-12-10T13:00:00+05:00" }) === "expired" && inv({}, { seats: P.seatState({ total: 5, used: 5 }) }) === "waiting_for_seat" && inv({}, { seats: P.seatState({ total: 5, used: 4 }) }) === "valid");
  const team = [{ id: "1", role: "admin", email: "a@x.test", joined_at: "1", removed_at: "2" }, { id: "2", role: "owner", email: "owner@x.test" }, { id: "3", role: "admin", email: "c@x.test", invited: true }];
  check("#816 a removed or not yet joined admin sees no team emails; the owner does", ["1", "3"].every((v) => { const r = S.teamRoster(team, { viewer: v }); return !r.can_manage && !JSON.stringify(r).includes("owner@"); }) && S.teamRoster(team, { viewer: "2" }).can_manage);
  check("#816 a removed reviewer gets no staff notes", S.notesFor("reviewer", [1], { removed_at: NOW }).length === 0 && S.notesFor("reviewer", [1]).length === 1);
  const two = [{ receipt_id: "1", scope: "ai", granted_at: "1" }, { receipt_id: "2", scope: "ai", granted_at: "2" }, { receipt_id: "3", scope: "client_share", granted_at: "1" }];
  const after = S.consentCenter(S.withdrawConsent(two, "ai", NOW));
  check("#816 withdrawing ends every open grant of that permission and no other", after.find((c) => c.scope === "ai").granted === false && after.find((c) => c.scope === "client_share").granted === true && !two[0].revoked_at);
  check("#816 FX is withheld when the clock or the rate cannot be read", S.currencyOnReturn({ currency: "EUR" }, { EUR: { rate: "0.9", as_of: NOW } }, undefined).fx === "withheld" && S.currencyOnReturn({ currency: "EUR" }, { EUR: { rate: Infinity, as_of: NOW } }, NOW).fx === "withheld");
  const del = (status, body) => S.dataRightsReceipt("deletion", { status, body, now: NOW });
  check("#816 an answer that is not 200 or 207 deleted nothing and gives no receipt; an empty 200 is not a success", [400, 403, 429, 500, 503].every((s) => del(s, { success: false }).state === "unavailable" && !del(s, { success: false }).receipt_id) && del(200, {}).state === "unavailable" && del(207, { success: false, deleted: {} }).state === "partial");

  const bill = (o) => P.billingState({ plan: "pro", status: "active", ...o }, { now: NOW });
  check("#817 a plan name from Object.prototype is unknown", bill({ plan: "toString" }).state === "unknown" && bill({ plan: "constructor" }).state === "unknown");
  check("#817 an allowance below zero is exhausted; text or NaN is unknown", bill({ allowance: { remaining: -1 } }).allowance === "exhausted" && ["0", NaN, {}, undefined].every((remaining) => bill({ allowance: { remaining } }).allowance === "unknown"));
  check("#817 a passed trial end or renewal date is said, not counted down or shown as coming", /has passed/.test(bill({ status: "trialing", trial_ends_at: "2026-12-01T00:00:00Z" }).message) && bill({ renews_at: "2026-01-01" }).renewal.kind === "overdue");
  check("#817 assistant usage: negative counts are unknown, and a bad unit price is an unknown cost", P.aiUsage({ included: 10, used: -5 }).state === "unknown" && [NaN, -1, Infinity].every((unit_cost_nano) => P.aiUsage({ included: 1, used: 3, unit_cost_nano }).cost === "unknown"));
  const store = new Map(); let calls = 0;
  const flaky = async () => { if (calls++ === 0) throw new Error("network"); return "ok"; };
  const first = P.requestOnce(store, "k", flaky), same = P.requestOnce(store, "k", flaky);
  await first.result.catch(() => null);
  check("#817 a second click joins the request, and a failed request can be tried again", same.duplicate && calls === 1 && (await P.requestOnce(store, "k", flaky).result) === "ok" && P.requestOnce(store, "k", flaky).duplicate && calls === 2);
  const down = P.planChange("pro", "free");
  check("#817 a downgrade names what ends and what is kept; the reverse adds the same list", down.ends.includes("Create reports") && down.ends.includes("Personal PDF export") && !down.ends.includes("Local RWA toolkit export") && down.keeps.length === 1 && P.planChange("free", "pro").starts.join() === down.ends.join() && P.planChange("pro", "plus").ends.length === 0);
  const ex = PLAN_FIXTURES.find((f) => f.label === "Pro, issued-copy allowance exhausted");
  check("#817 the exhausted fixture really exhausts a metered action, and personal reports stay available", can(ex.ctx, "sign").reason === "quota_exhausted" && can(ex.ctx, "create").ok && can(ex.ctx, "export_pdf").ok);
}

/* ============ #820 trust center ============ */
const ok = { state: "ok", last_verified_at: "2026-12-10T11:55:00Z" };
const ps = publicStatus({ site: ok, price_feeds: { state: "stopped", since: "2026-12-10T11:00:00Z", last_verified_at: "2026-12-10T10:59:00Z" }, chain_reads: ok, scoring: ok, report_exports: ok }, { now: NOW });
check("#820 healthy site, stopped feed → interruption with last verified time", ps.components.find((c) => c.component === "site").state === "operational" && ps.components.find((c) => c.component === "price_feeds").state === "interrupted" && /Last verified 2026-12-10T10:59:00Z/.test(ps.banner));
const sd = scoreDisplay({ value: 72, as_of: "2026-12-10T10:00:00Z" }, ps);
check("#820 current scores suppressed on cards, charts, badges and embeds", !sd.show_value && sd.surfaces.join() === "card,chart,badge,embed");
check("#820 missing health evidence is unknown, never operational", ps.components.find((c) => c.component === "issued_reports").state === "unknown" && publicStatus({}, { now: NOW }).components.every((c) => c.state === "unknown"));
check("#820 corrected public result links its replacement and states the limitation", correctionLink({ replaced_by: "asset-1", corrected_at: NOW }).replacement === "/research/asset/?id=asset-1" && correctionLink({ asset_id: "asset-1", replaced_by: "snap 2" }).replacement === "/research/rating/?id=asset-1&snapshot=snap%202" && /not updated automatically/.test(correctionLink({ replaced_by: "x" }).limitation));
const none = publicStatus({ site: ok }, { now: NOW }), slow = publicStatus({ price_feeds: { ...ok, state: "degraded" }, scoring: ok }, { now: NOW });
check("#820 no evidence is not called a pause: the banner says it cannot tell, and scores stay suppressed", none.cause === "unknown" && none.suppress_current_scores && !/paused/i.test(none.banner) && !/paused/i.test(scoreDisplay({ value: 72 }, none).text) && !scoreDisplay({ value: 72 }, none).show_value);
check("#820 a degraded feed is not called a pause either", slow.cause === "degraded" && !/paused/i.test(slow.banner) && /Last verified 2026-12-10T11:55:00Z/.test(slow.banner));
check("#820 all evidence current: no banner", publicStatus({ price_feeds: ok, scoring: ok }, { now: NOW }).banner === null);
{
  const entry = { state: "accepted", field: "display_name", subject: { subject_id: "ast_x" }, recorded_at: NOW, reason_category: "applied-as-requested", reporter_kind: "self-declared-issuer", links: { before: "/api/v1/b", after: "/api/v1/a" } };
  const v = correctionsView({ ok: true, data: [entry], meta: { coverage: { accepted: 2, rejected: 1 } } });
  check("#820 corrections log: a decision in words, with the record before and after", v.state === "list" && v.rows[0].decision === "Corrected" && v.rows[0].field === "Display name" && v.rows[0].reason === "applied as requested" && v.rows[0].before === "/api/v1/b");
  check("#820 corrections log: a shortened list says how many there are", v.text === "The 1 most recent of 3 decisions.", v.text);
  check("#820 corrections log: the reporter is not described", !/issuer|reporter/.test(JSON.stringify(v)));
  check("#820 corrections log: unreadable is never 'no corrections'", [null, { ok: false, error: { kind: "network" } }, { ok: true, data: {} }].every((a) => correctionsView(a).state === "unavailable") && correctionsView({ ok: true, data: [] }).state === "empty");
}
check("#820 public status never reveals a private scope", !JSON.stringify(ps).match(/book|wallet|0x[0-9a-f]{6}/i));
check("#820 reusable recovery states with safe return", ["403", "404", "offline", "stale", "rate_limited", "unsupported", "unavailable", "superseded"].every((c) => RECOVERY_STATES[c]) && recoveryFor(404, { returnTo: "https://evil.test" }).return_to === "/dashboard/" && recoveryFor("weird").code === "unknown");

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-product: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
