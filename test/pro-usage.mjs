// /dashboard/usage/ (#856, #860, #861): the frozen sample equals the usage
// contracts' output, and the view model keeps the rules the screen relies on.
// Synthetic only; no network.
import fs from "node:fs";
import { render as renderSample } from "../scripts/usage-sample.mjs";
import { USAGE_SAMPLE as S } from "../assets/js/pro/usage-sample.js";
import * as V from "../assets/js/pro/usage-view.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  " + String(JSON.stringify(d)).slice(0, 400)}`); };

check("the committed sample is exactly what the generator produces from the contracts",
  fs.readFileSync(new URL("../assets/js/pro/usage-sample.js", import.meta.url), "utf8") === renderSample());
check("the sample is labelled simulated and says nothing is billed", S.simulated === true && /simulated data/.test(S.label) && /nothing is billed/.test(S.label));
check("no address appears in the sample", !/0x[0-9a-f]{40}/i.test(renderSample()));
check("collection stays disabled", S.collection === "collection_disabled");

// #856 plan rights
const rows = V.rightsRows(S.accounts.pro);
const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
check("#856 Pro saves and exports PDF, CSV and JSON with nothing metered",
  ["report_save", "report_export_pdf", "report_export_csv", "report_export_json"].every((a) => byAction[a].uses === "Nothing metered" && !byAction[a].ai), rows);
check("#856 scenarios, alerts and cached results are included", ["deterministic_scenario", "alert_evaluation", "cache_hit"].every((a) => byAction[a].uses === "Nothing metered"));
check("#856 the legacy daily allowance is its own kind, not billed", byAction.legacy_explanation.uses === "Daily allowance" && /Not billed/.test(byAction.legacy_explanation.detail));
check("#856 a hosted run is the only metered action and needs an accepted price", rows.filter((r) => r.ai).map((r) => r.action).join() === "hosted_specialist_run" && /after you accept a price/.test(byAction.hosted_specialist_run.detail));
check("#856 an external assistant's fees are its provider's, never ours", /provider, not DeFi Scoring/.test(byAction.mcp_read.detail) && byAction.mcp_read.uses === "Nothing metered");
check("#856 all six account samples preserve public exports, and restricted personal export is labelled unavailable",
  Object.keys(S.accounts).length === 6 && Object.values(S.accounts).every((a) => a.rights.find((r) => r.action === "anonymous_export").allowed)
  && V.rightsRows(S.accounts.restricted).find((r) => r.action === "report_export_pdf").uses === "Unavailable");
check("#856 the legacy preview data keeps PDF on Plus, while the enabled report data includes it on Pro",
  !S.accounts.pro.legacy_reports.find((r) => r.action === "report_export_pdf").allowed
  && S.accounts.plus.legacy_reports.find((r) => r.action === "report_export_pdf").allowed && byAction.report_export_pdf.allowed);
check("#856 the zero balance sample rejects hosted work without changing the report right",
  S.none.remaining_allowance.nano === "0" && V.acceptanceState(S.none, { now: Date.parse(S.clock), ticked: true }).reason === "insufficient_allowance" && byAction.report_save.allowed);

// #860 quote and acceptance
const now = Date.parse(S.clock);
check("#860 the quote shows estimate 0.0145125 and hard maximum 0.02295", S.quote.estimate.usd === "0.0145125" && S.quote.maximum.usd === "0.02295");
const ql = V.quoteRows(S.quote);
check("#860 each task shows model, rates, estimated and maximum tokens", ql.length === 4 && ql.every((l) => l.model && /per million tokens/.test(l.rates) && /in, .* out/.test(l.max_tokens)), ql[0]);
check("#860 input and output rates show the customer fixture tariff", /USD 1\.0 in \/ 1\.5 out/.test(ql[0].rates) && /USD 1\.75 in \/ 3\.75 out/.test(ql.at(-1).rates));
check("#860 a sub-cent task estimate is labelled, not shown as free", ql.some((l) => l.estimate.note === "less than one cent" && l.estimate.text !== "USD 0"), ql.map((l) => l.estimate));
check("#860 accepting needs the explicit tick", V.acceptanceState(S.quote, { ticked: false, now }).reason === "not_confirmed" && V.acceptanceState(S.quote, { ticked: true, now }).can);
check("#860 a truthy non-boolean is not a tick", V.acceptanceState(S.quote, { ticked: "on", now }).can === false);
check("#860 an expired price cannot be accepted, even ticked", V.acceptanceState(S.quote, { ticked: true, now: Date.parse(S.quote.expires_at) }).reason === "quote_expired");
check("#860 with too little allowance the price cannot be accepted", V.acceptanceState(S.tight, { ticked: true, now }).reason === "insufficient_allowance" && S.tight.smaller_quote && S.none.offer === "included_calculation_only");
check("#860 the contracts refused acceptance when unticked, changed after display, or expired",
  S.acceptance_refusals.unconfirmed === "not_confirmed" && S.acceptance_refusals.changed === "quote_changed_since_shown" && S.acceptance_refusals.expired === "quote_expired");
check("#860 the acceptance names the digest of the quote shown, the maximum and the revision",
  S.acceptance.ref === S.quote_digest && S.acceptance.max_nano === S.quote.maximum.nano && S.acceptance.rate_revision === S.price_book.revision && S.hold.ok);
check("#860 the price is valid 10 min 00 s at the simulated clock", V.expiresIn(S.quote, now) === "10 min 00 s" && V.expiresIn(S.quote, Date.parse(S.quote.expires_at)) === "expired");

// #860 receipt
const rr = V.receiptRows(S.receipt);
check("#860 receipt: three specialists, the shared editor and a waived retry", rr.length === 5 && rr.filter((r) => /specialist$/.test(r.part)).length === 3 && rr.some((r) => r.part === "Shared editor") && rr.some((r) => /Not charged: superseded internal retry/.test(r.note)), rr);
check("#860 receipt: charged 0.0145125, released 0.0084375, on the stated price book",
  S.receipt.billable_total.usd === "0.0145125" && S.receipt.unused_hold.usd === "0.0084375" && S.receipt.final_price_version === S.price_book.revision);
check("#860 reported tokens distinguish each specialist, the editor and a waived attempt", rr[0].input === "2,000" && rr[0].output === "350" && rr.find((row) => row.part === "Shared editor").input === "3,000" && rr.at(-1).input === "—");
check("#860 the smaller quote generates its own sub-cent receipt without an editor", S.smaller.receipt.billable_total.usd === "0.007575" && S.smaller.receipt.billable_total.label === "less than one cent" && S.smaller.receipt.unused_hold.usd === "0.003675" && V.receiptRows(S.smaller.receipt).every((row) => row.part !== "Shared editor"));
check("#860 a fresh quote extends expiry and has its own job", S.renewed.quote.expires_at > S.quote.expires_at && S.renewed.job_id !== S.hold.job_id);
check("#860 history is derived from the ledger and replays the original job", S.history.map((row) => row.state).join() === "refunded,released,uncertain" && S.duplicate_request.replay && S.duplicate_request.job_id === S.hold.job_id);

// #860 statement
const sv = V.statementView(S.statement);
const kinds = sv.lines.map((l) => l.kind);
check("#860 subscription, API quota, held, each run, reversal, credits and invoice are separate lines",
  kinds[0] === "Subscription" && kinds[1] === "API data quota" && kinds[2] === "Held for running AI work" && kinds.includes("Hosted AI run") && kinds.includes("Reversal") && kinds.includes("Credits") && kinds.some((k) => /^Invoice/.test(k)), kinds);
check("#860 the subscription line says it is separate from AI usage", /Separate from AI usage/.test(sv.lines[0].note));
check("#860 a run waiting for reconciliation is held, not charged", /waiting for reconciliation\. It is not charged/.test(sv.lines[2].note), sv.lines[2]);
check("#860 an invoice without an amount is Unavailable, never zero", sv.lines.find((l) => /^Invoice/.test(l.kind)).value === "Unavailable" && /unknown, not zero/.test(sv.lines.find((l) => /^Invoice/.test(l.kind)).note));
check("#860 exact total 0.0135125, rounded once to 0.01", sv.total_exact === "USD 0.0135125" && sv.total_rounded === "USD 0.01");
check("#860 the CSV has the exact and rounded totals", /total_exact,,0\.0135125/.test(S.statement_csv) && /total_rounded,,0\.01/.test(S.statement_csv));
check("#860 the dispute reference is visible on the statement and exported", sv.lines.some((l) => l.kind === "Hosted AI run" && l.note.includes("DSP-SAMPLE-01 · open")) && S.statement_csv.includes("DSP-SAMPLE-01"));
const vv = V.statementView(S.viewer_statement);
check("#860 a report viewer sees no financial detail", vv.ok === false && /Only the payer and finance/.test(vv.message) && !JSON.stringify(S.viewer_statement).includes("nano"));
check("#860 money: a missing amount is Unavailable, never 0", V.moneyText(null).text === "Unavailable" && V.moneyText({ usd: null }).note === "unknown, not zero");

// #860 ceiling
check("#860 ceiling 0.05 with 0.0195125 used; a 0.031 run is refused before any spend", S.ceiling.nano === "50000000" && S.ceiling.used === "19512500" && S.ceiling.probe.result === "over_ceiling_cap");
check("#860 ceiling input parses exactly to nano-USD", V.parseCeiling("0.05", "0").nano === "50000000" && V.parseCeiling("1.000000001", "0").nano === "1000000001");
check("#860 ceiling input refuses zero, negative, exponent, ten decimals and words",
  ["0", "-1", "1e3", "0.0000000001", "five", "", " "].every((t) => V.parseCeiling(t, "0").ok === false));
check("#860 lowering below what is used is allowed and says holds are kept", /stay; no new AI run will start until next month/.test(V.parseCeiling("0.01", S.ceiling.used).note));

// #861 recurring
const r = S.recurring;
check("#861 consent accepted; separate monthly ceiling 0.05, 0.02295 per review", r.acceptance_ok && r.consent.monthly_ceiling === "0.05" && r.consent.max_per_run === "0.02295");
check("#861 two weekly reviews ran; the third was skipped at the ceiling and not billed",
  r.ticks.map((t) => t.action).join() === "reserved,reserved,ai_skipped" && r.ticks[2].reason === "over_ceiling_cap" && r.notices.length === 1 && r.notices[0].billable === false, r.ticks);
check("#861 used this month stays inside the ceiling (0.0459 ≤ 0.05)", r.ceiling_used === "0.0459");
check("#861 the next review is previewed in local time", r.next && r.next.local === "2026-12-28 08:00 Europe/Zurich");
check("#861 the next scheduled check and next affordable review are separate", r.next_affordable.local === "2027-01-04 08:00 Europe/Zurich" && r.consent.maximum_occurrences === 4 && r.consent.full_price_reviews === 2);
check("#861 scheduled drafts stay unissued and unsent and a new price pauses", r.ticks.every((t) => t.draft && t.draft.issued === false && t.draft.sent === false) && r.permission_paused === "permission_withdrawn" && r.price_paused === "price_changed");
check("#861 a pause after a plan change needs reconfirmation to resume", r.paused_example.reason === "plan_downgraded" && r.paused_example.resume_without_reconfirmation === "reconfirmation_required");
check("#861 actions: active → pause/cancel; paused by you → resume/cancel; paused by a change → reconfirm/cancel; cancelled → none",
  V.recurringActions("active").join() === "pause,cancel" && V.recurringActions("paused", "user").join() === "resume,cancel" && V.recurringActions("paused", "plan_downgraded").join() === "reconfirm,cancel" && V.recurringActions("canceled").length === 0);

// shared
check("every reason code shown on this page has plain text", [...Object.values(S.accounts).flatMap((a) => [...a.rights, ...a.legacy_reports].map((x) => x.reason)), ...Object.values(S.acceptance_refusals), S.ceiling.probe.result, ...r.ticks.map((t) => t.reason).filter(Boolean), r.paused_example.reason, S.collection, "not_payer"]
  .every((c) => V.REASON_TEXT[c]), null);
check("the state table covers charged, sub-cent, held, reconciliation, not charged and unavailable", V.STATE_TABLE.map((x) => x.state).join("|") === "Charged|Less than one cent|Held|Waiting for reconciliation|Not charged|Unavailable");
const page = fs.readFileSync(new URL("../dashboard/usage.html", import.meta.url), "utf8");
check("the page is noindex, out of the sitemap, labelled Sample, and loads no remote script", /noindex: true/.test(page) && /sitemap: false/.test(page) && /pr-sample">Sample/.test(page) && !/src="https?:/.test(page));
const app = fs.readFileSync(new URL("../assets/js/pro/usage-app.js", import.meta.url), "utf8");
check("the screen makes no request (no fetch, XHR or beacon)", !/fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(app));
const tables = (page + app).match(/<table class="pr-table[^>]*>/g) || [], sheet = fs.readFileSync(new URL("../assets/css/dashboard.css", import.meta.url), "utf8");
check("every table of the page uses the shared card layout for phones", tables.length === 7 && tables.every((t) => t.includes('class="pr-table defi-cards"')) && /@media \(max-width: 640px\) \{\s+table\.defi-cards /.test(sheet), tables);

console.log(`\npro-usage: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
