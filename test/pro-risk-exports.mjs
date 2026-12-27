// R15/R16 sections in the shared Pro report export (#783, #784).
//
// The frozen treasury schedule and performance attribution sections
// (worker/lib/risk/pro-report-sections.js) travel through the same revision,
// preview, print-to-PDF, CSV and JSON path as every other report section
// (assets/js/pro/risk-sections.js → revision.js attachments → export.js).
// Every material figure must agree between the frozen section and all three
// outputs; a tampered output must be caught. Synthetic fixtures only; no network.
// Run: node test/pro-risk-exports.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { previewModel, defaultLayout, moveSection, computedFacts } from "../assets/js/pro/composer.js";
import { toCSV, toPrintHTML, parseCSV, verifyExport, filenameFor } from "../assets/js/pro/export.js";
import { attachmentDraft } from "../assets/js/pro/attachments.js";
import { treasuryAttachment, performanceAttachment, reconcileSectionExports, sectionValues, ratioText } from "../assets/js/pro/risk-sections.js";
import { fxTreasuryAttachment } from "../assets/js/pro/risk-sections.js";
import { fxTreasurySection, correctSection, freePreview, rowsCsv } from "../worker/lib/risk/pro-report-sections.js";
import { obligationView } from "../worker/lib/risk/fx-treasury.js";
import * as S from "./lib/pro-risk-samples.mjs";
import { buildAll, OUT_DIR } from "../scripts/build-pro-risk-samples.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const rowsOf = (csv, id) => parseCSV(csv).filter((r) => (r.id || "").startsWith(id + "#"));
const rowByLabel = (csv, id, label) => rowsOf(csv, id).find((r) => (r.detail || "").startsWith(label));

/* ---------------- every specimen reconciles across all three formats ---------------- */
const SPECIMENS = S.specimens();
for (const [name, sections] of Object.entries(SPECIMENS)) {
  const atts = sections.map((s) => (s.kind === "treasury_schedule" ? S.T(s) : S.P(s)));
  const R = S.renderReport(atts);
  check(`${name}: revision builds and verifies`, R.r.ok && verifyRevision(R.r.revision).ok, R.r);
  if (!R.r.ok) continue;
  check(`${name}: sections print in the Exposure section of the body`, R.model.attachments.length === atts.length && R.model.attachments.every((a) => a.section === "exposure"));
  sections.forEach((s, i) => {
    const rec = reconcileSectionExports(s, atts[i], R);
    check(`${name} (${s.kind}): ${rec.checked} material values identical in frozen section, JSON, CSV and print`, rec.ok && rec.checked >= 7, rec.mismatches);
  });
  check(`${name}: JSON and CSV seals verify offline`, verifyExport(R.json).ok && verifyExport(R.csv).ok);
  check(`${name}: filename carries no book, wallet or person identifier`, !/book|north|sample/i.test(filenameFor(R.model, "csv")), filenameFor(R.model, "csv"));
}

/* ---------------- multi-currency annex (#829) ---------------- */
{
  const at = "2026-12-01T00:00:00Z", as_of = "2026-12-01T00:00:00Z", CUT = Date.parse(S.renderReport([S.T(S.treasuryBaseline())]).r.revision.cutoff);
  const bill = (id, ccy, amount) => ({ id, ccy, amount, due_local: { date: "2026-12-03", time: "17:00", tz: "America/New_York" } });
  const route = { id: "wire", tz: "America/New_York", cutoff: "15:00", credit_time: "17:00", min_bd: 0, max_bd: 1, calendar: { holidays: [] }, guaranteed: false };
  const rate = (as_of, bid, version) => ({ pair: "EUR/USD", bid, ask: "1.12", as_of, version, executable: true });
  const rates = [rate("2026-11-28T00:00:00Z", "1.08", "FX-28NOV"), rate("2026-11-30T00:00:00Z", "1.10", "FX-30NOV")];
  const paid = (id, ccy, amount) => ({ id, ccy, amount, credited_at: "2026-11-27T10:00:00Z" });
  const payroll = bill("Payroll", "USD", "5000"), vendor = bill("Vendor", "EUR", "2000"), rent = bill("Rent", "EUR", "70");
  const legs = [paid("USD balance", "USD", "2000"), paid("EUR balance", "EUR", "1000"), { id: "Wire", ccy: "USD", amount: "700", instruction_at: "2026-11-30T15:00:00Z", route }];
  const views = [
    obligationView(payroll, legs, rates, { at: "2026-11-29T00:00:00Z" }),
    obligationView(payroll, legs, rates, { at: "2026-11-29T00:00:00Z", rate_view: "restated", restated_at: at }),
    obligationView(vendor, [paid("EUR reserve", "EUR", "800"), paid("CHF receipt", "CHF", "300")], rates, { at }),
    obligationView(rent, [paid("USD cash", "USD", "100")], rates, { at }),
  ];
  const ctx = { as_of, obligations: [payroll, vendor, rent], evidence_ids: ["ev_sample_bank_1"] };
  const s = fxTreasurySection(views, ctx), a = fxTreasuryAttachment(s, { book_id: S.BOOK }).attachment, R = S.renderReport([a]);
  const cell = (label) => rowByLabel(R.csv, a.id, label);
  check("#829 the report builds, and every figure is the same in the frozen annex, JSON, CSV and print", CUT >= Date.parse(at) && R.r.ok && reconcileSectionExports(s, a, R).ok && reconcileSectionExports(s, a, R).checked > 40, R.r.ok ? reconcileSectionExports(s, a, R).mismatches : R.r);
  check("#829 original and restated rates stand side by side: 2,000 + 1,000 EUR at 1.08 and at 1.10",
    cell("Payroll · original rates · spendable").value === "3080" && cell("Payroll · original rates · shortfall").value === "1920" && cell("Payroll · restated rates · spendable").value === "3100" && /FX-28NOV/.test(cell("Payroll · original rates · from EUR balance").reason) && /FX-30NOV/.test(cell("Payroll · restated rates · from EUR balance").reason));
  check("#829 a conditional receipt is shown and never spendable", cell("Payroll · restated rates · conditional").value === "700" && /not spendable/.test(cell("Payroll · restated rates · conditional").status));
  check("#829 without a rate the shortfall is withheld with its reason, not zero", !cell("Vendor · original rates · shortfall").value && cell("Vendor · original rates · shortfall").status === "withheld" && /no fx route/.test(cell("Vendor · original rates · from CHF receipt").reason), cell("Vendor · original rates · shortfall"));
  check("#829 an exact fraction stays exact with its rounded text", /: 625\/7$/.test(cell("Rent · original rates · settled").detail) && /about 89\.29 \(rounded\)/.test(cell("Rent · original rates · settled").reason), cell("Rent · original rates · settled"));
  check("#829 no row is a total across currencies, and the notes say so", R.html.includes("Amounts in different currencies are not added up") && !/total/i.test(a.rows.map((r) => r.label).join()));
  const tampered = { ...R, csv: R.csv.replace("3080", "3081") };
  check("#829 one changed figure in the CSV is caught", R.csv !== tampered.csv && !reconcileSectionExports(s, a, tampered).ok);
  const refuses = (v, c) => { try { fxTreasurySection(v, c); return null; } catch (e) { return e.message; } };
  check("#829 refused: a repeated obligation, one without its bill, a rate dated after the annex, no date, nothing in it",
    /does not reconcile/.test(refuses([views[0], views[0]], ctx)) && /no single obligation/.test(refuses(views, { ...ctx, obligations: [payroll] })) && /dated after/.test(refuses(views, { ...ctx, as_of: "2026-11-29T12:00:00Z" })) && /time it was frozen/.test(refuses(views, { ...ctx, as_of: null })) && /at least one/.test(refuses([], ctx)));
  const fixed = correctSection(s, ({ revises }) => fxTreasurySection(views.slice(0, 2), { ...ctx, evidence_ids: ["ev_sample_bank_2"] }, { revises }));
  check("#829 a correction names the annex it replaces", fixed.linked && fxTreasuryAttachment(fixed.current, {}).attachment.rows.at(-1).reason.includes(s.section_hash));
  check("#829 another kind of section is refused, and the free preview has no amount", fxTreasuryAttachment(S.treasuryBaseline()).reason === "wrong_section_kind" && !/\d/.test(freePreview("fx_treasury_annex").value) && rowsCsv(s).split("\n").length === 6);
}

/* ---------------- R15 figures named by the issue ---------------- */
{
  const s = S.treasuryBaseline(), a = S.T(s), R = S.renderReport([a]);
  check("#783 payroll 80,000 covered by settled funds", rowByLabel(R.csv, a.id, "payroll · covered").value === "80000" && rowByLabel(R.csv, a.id, "payroll · covered").status === "settled");
  check("#783 debt 60,000 due day 3 is short 30,000", rowByLabel(R.csv, a.id, "debt · shortfall").value === "30000" && rowByLabel(R.csv, a.id, "debt · shortfall").status === "short");
  check("#783 UTC and local cutoff, settlement time zone and policy version in the export",
    rowByLabel(R.csv, a.id, "debt · amount due").reason.includes("2026-12-03 17:00 America/New_York") && rowByLabel(R.csv, a.id, "debt · amount due").reason.includes("2026-12-03T22:00:00.000Z")
    && rowsOf(R.csv, a.id)[0].reason.includes("policy prio_sample_1"));
  check("#783 evidence IDs and the inactive scenario receipt's exclusion are exported", R.csv.includes("evidence=ev_sample_bank_1") && R.csv.includes("evidence=ev_sample_ledger_1") && /Excluded: rcpt_day4_moved/.test(R.csv) && R.csv.includes("scenario_inactive"));
  check("#783 print states that no payment, withdrawal or transfer is initiated", R.html.includes("No payment, withdrawal or transfer is initiated"));

  const sc = S.treasuryScenario(), ac = S.T(sc), Rc = S.renderReport([ac]);
  check("#783 scenario: moving the day-4 receipt clears the debt shortfall only in the labelled scenario",
    rowByLabel(Rc.csv, ac.id, "debt · shortfall").value === "0" && Rc.html.includes("Hypothetical scenario &quot;receipt_moved_earlier&quot;. The recorded schedule is unchanged.")
    && rowByLabel(R.csv, a.id, "debt · shortfall").value === "30000");
  check("#783 scenario and baseline are different frozen sections with different digests", sc.section_hash !== s.section_hash && Rc.model.revision_digest !== R.model.revision_digest);

  const su = S.treasuryUnknownCapacity(), au = S.T(su), Ru = S.renderReport([au]);
  check("#783 unknown capacity: the shortfall is exported as a 0–80,000 range, never a single settled figure",
    rowByLabel(Ru.csv, au.id, "bill_ops · shortfall, lowest").value === "0" && rowByLabel(Ru.csv, au.id, "bill_ops · shortfall, highest").value === "80000"
    && /between 0 and 80000/.test(rowByLabel(Ru.csv, au.id, "bill_ops · shortfall").reason) && !rowsOf(Ru.csv, au.id).some((r) => r.status === "settled"));

  const c = S.treasuryCorrection(), acor = S.T(c.current), Rcor = S.renderReport([acor]);
  check("#783 correction: a linked revision with the new shortfall; the original section is unchanged",
    c.linked && rowByLabel(Rcor.csv, acor.id, "debt · shortfall").value === "25000" && rowByLabel(Rcor.csv, acor.id, "Frozen section hash").reason === `${c.current.section_hash}; revises ${s.section_hash}`
    && rowByLabel(R.csv, a.id, "debt · shortfall").value === "30000");
}

/* ---------------- R16 figures named by the issue ---------------- */
{
  const s = S.performanceComplete(), a = S.P(s), R = S.renderReport([a]);
  check("#784 bridge: opening 100, gain 20, deposit 900, loss -102, closing 918",
    ["Opening value|100", "Investment gain|20", "External flow: deposit|900", "Investment loss|-102", "Closing value|918"].every((p) => { const [l, v] = p.split("|"); return rowByLabel(R.csv, a.id, l)?.value === v; }));
  check("#784 the exported bridge reconciles: 100 + 20 + 900 − 102 = 918 (from the CSV, exactly)",
    ["Opening value", "Investment gain", "External flow: deposit", "Investment loss"].reduce((t, l) => t + BigInt(rowByLabel(R.csv, a.id, l).value), 0n) === BigInt(rowByLabel(R.csv, a.id, "Closing value").value));
  const pnl = rowByLabel(R.csv, a.id, "Investor outcome"), twr = rowByLabel(R.csv, a.id, "Strategy return");
  check("#784 investor outcome -82 (money) and strategy 2/25 (time-weighted) have separate labels and denominators",
    pnl.value === "-82" && pnl.status === "money" && twr.detail.endsWith(": 2/25") && twr.status === "ratio" && /exactly \+8%/.test(twr.reason) && pnl.reason !== twr.reason);
  check("#784 the ratio is never written into the money column", twr.value == null);
  check("#784 closed LP: 107 owed, 60 collected, 47 outstanding", rowByLabel(R.csv, a.id, "LP principal and fees owed").value === "107" && rowByLabel(R.csv, a.id, "LP actually collected").value === "60" && rowByLabel(R.csv, a.id, "LP outstanding").value === "47");
  check("#784 print carries the no-guarantee disclaimer and the denominator explanation", R.html.includes("no return is guaranteed and no investment action is taken") && R.html.includes("different denominators"));
  check("#784 benchmark, FX version and window are exported", R.csv.includes("benchmark bm_sample_1") && R.csv.includes("FX fx_sample_1") && R.csv.includes("Window 2026-11-01 to 2026-11-30"));

  const p = S.performancePartial(), ap = S.P(p), Rp = S.renderReport([ap]);
  const closing = rowByLabel(Rp.csv, ap.id, "Closing value");
  check("#784 partial price: closing is withheld as a missing mark, never a zero", closing.value == null && closing.status === "withheld" && /never zero/.test(closing.reason));
  check("#784 partial price: the affected ranking is suspended and the unpriced position excluded", /Ranking suspended: portfolio rank/.test(Rp.csv) && Rp.csv.includes("pos_sample_unpriced") && Rp.csv.includes("no_price"));
  check("#784 partial price: no time-weighted figure is printed", rowByLabel(Rp.csv, ap.id, "Strategy return").status === "withheld" && !/exactly/.test(Rp.html));

  const f = S.performanceFxCorrection(), af = S.P(f.current), Rf = S.renderReport([af]);
  check("#784 a revised FX rate is a linked correction, not a silent replacement",
    f.linked && Rf.csv.includes("FX fx_sample_2") && rowByLabel(Rf.csv, af.id, "Frozen section hash").reason === `${f.current.section_hash}; revises ${s.section_hash}` && R.csv.includes("FX fx_sample_1"));
}

/* ---------------- tampering is caught ---------------- */
{
  const [tb, pc] = SPECIMENS["combined-review"];
  const at = S.T(tb), ap = S.P(pc), R = S.renderReport([at, ap]);
  const swapCsvValue = (csv, label, from, to) => csv.split("\r\n").map((l) => (l.includes(label) ? l.replace(`,${from},`, `,${to},`) : l)).join("\r\n");
  const badCsv = swapCsvValue(R.csv, "debt · shortfall", "30000", "3000");
  const rc = reconcileSectionExports(tb, at, { ...R, csv: badCsv });
  check("a CSV shortfall edited from 30000 to 3000 fails reconciliation (named row) and the seal", !rc.ok && rc.mismatches.some((m) => m.format === "csv" && m.label === "debt · shortfall (USD)" && m.got === "3000" && m.want === "30000") && verifyExport(badCsv).reason === "modified", rc.mismatches);
  // Two values swapped between rows: each value still appears in the file, so only a row-level check catches it.
  const lines = R.csv.split("\r\n");
  const iCov = lines.findIndex((l) => l.includes("debt · covered"));
  const amtLine = lines.findIndex((l) => l.includes("debt · amount due"));
  const sw = lines.slice(); sw[amtLine] = lines[amtLine].replace(",60000,USD", ",30000,USD"); sw[iCov] = lines[iCov].replace(",30000,USD", ",60000,USD");
  const rsw = reconcileSectionExports(tb, at, { ...R, csv: sw.join("\r\n") });
  check("amount due and covered swapped between rows (both values still present) fails reconciliation", !rsw.ok && rsw.mismatches.filter((m) => m.format === "csv" && m.field === "value").length === 2, rsw.mismatches);
  const badJson = R.json.replace('"value": "918"', '"value": "981"');
  const rj = reconcileSectionExports(pc, ap, { ...R, json: badJson });
  check("a JSON closing value edited from 918 to 981 fails reconciliation and the seal", !rj.ok && rj.mismatches.some((m) => m.format === "json" && m.label === "Closing value (USD)" && m.got === "981") && verifyExport(badJson).reason === "modified", rj.mismatches);
  const badHtml = R.html.replace(/<tr><td class="w">LP outstanding \(USD\)<\/td><td class="num">47<\/td>/, "<tr><td>LP outstanding (USD)</td><td>—</td>");
  const rh = reconcileSectionExports(pc, ap, { ...R, html: badHtml });
  check("a print page missing LP outstanding 47 fails reconciliation", badHtml !== R.html && !rh.ok && rh.mismatches.some((m) => m.format === "print" && m.label === "LP outstanding (USD)" && m.got === "—"), rh.mismatches);
  const rmiss = reconcileSectionExports(tb, at, { json: "{}", csv: "\ufeffrecord_type\r\n", html: "" });
  check("an export without the section is reported missing in every format", ["json", "csv", "print"].every((f) => rmiss.mismatches.some((m) => m.format === f && m.reason === "missing")));
  check("completeness uses whole numbers: a frozen 300 is not found inside 3000 or 30000", reconcileSectionExports({ ...tb, rows: [{ ...tb.rows[1], shortfall: "300", shortfall_low: "300", shortfall_high: "300" }] }, at, R).mismatches.some((m) => m.format === "section" && m.value === "300"));
  const dropped = { ...at, rows: at.rows.filter((r) => !r.label.startsWith("debt · shortfall")) };
  check("an adapter that dropped a material row fails completeness", reconcileSectionExports(tb, dropped, R).mismatches.some((m) => m.format === "section" && m.key === "debt.shortfall"));
}

/* ---------------- refusals ---------------- */
{
  const tb = S.treasuryBaseline(), pc = S.performanceComplete();
  check("a USD section is refused in a EUR report (no silent conversion)", treasuryAttachment(tb, { book_id: S.BOOK, report_currency: "EUR" }).reason === "currency_mismatch" && performanceAttachment(pc, { book_id: S.BOOK, report_currency: "EUR", as_of: S.PERF_AS_OF }).reason === "currency_mismatch");
  check("a section that is not frozen (no hash or wrong schema) is refused", treasuryAttachment({ ...tb, section_hash: undefined }).reason === "section_unhashed" && treasuryAttachment({ ...tb, schema: "x" }).reason === "not_a_frozen_section");
  check("a performance section is not accepted as a treasury schedule", treasuryAttachment(pc).reason === "wrong_section_kind");
  check("a performance section without the instant its window was frozen is refused", performanceAttachment(pc, { book_id: S.BOOK }).reason === "section_undated");
  const late = performanceAttachment(pc, { book_id: S.BOOK, as_of: "2026-12-11T00:00:00Z" }).attachment;
  check("a section frozen after the report cutoff cannot join the report", buildRevision(attachmentDraft({ book_id: S.BOOK, cutoff: S.CUTOFF, attachments: [late] })).error === "attachment_after_cutoff");
  const other = treasuryAttachment(tb, { book_id: "book_other" }).attachment;
  check("another book's section cannot join this book's report", buildRevision(attachmentDraft({ book_id: S.BOOK, cutoff: S.CUTOFF, attachments: [other] })).error === "attachment_other_book");
}

/* ---------------- presentation never changes figures ---------------- */
{
  const [tb, pc] = SPECIMENS["combined-review"];
  const atts = [S.T(tb), S.P(pc)];
  const r = buildRevision(attachmentDraft({ book_id: S.BOOK, cutoff: S.CUTOFF, attachments: atts })).revision;
  const l1 = defaultLayout(S.SECTIONS), l2 = moveSection(moveSection(l1, "exposure", 1), "methodology", -1);
  const m1 = previewModel(r, l1, { audience: "owner" }), m2 = previewModel(r, l2, { audience: "owner" });
  check("reordering sections leaves computed facts and the digest unchanged", l2.moved && computedFacts(m1) === computedFacts(m2));
  const r2 = buildRevision(attachmentDraft({ book_id: S.BOOK, cutoff: S.CUTOFF, attachments: atts.slice().reverse() })).revision;
  check("attachment order does not change the revision digest", r2.digest === r.digest);
  const noExp = previewModel(r, defaultLayout(["summary", "coverage", "methodology"]), { audience: "owner" });
  check("a layout without Exposure prints no section figures and names Exposure as omitted", noExp.attachments.length === 0 && noExp.omitted_sections.some((s) => s.id === "exposure" && s.reason === "not_in_layout") && /Sections omitted from this report: [^<]*Exposure/.test(toPrintHTML(noExp)));

  // A display unit or currency picked in the layout never rescales or relabels frozen rows.
  const input = attachmentDraft({ book_id: S.BOOK, cutoff: S.CUTOFF, attachments: atts });
  input.fx = { EUR: { rate: "0.9", as_of: "2026-12-10T12:00:00Z" } };
  const rf = buildRevision(input).revision;
  const lu = defaultLayout(S.SECTIONS); lu.settings.unit = "1000";
  const mu = previewModel(rf, lu, { audience: "owner", currency: "EUR" });
  const csv = toCSV(mu);
  const debt = rowByLabel(csv, atts[0].id, "debt · shortfall");
  check("EUR display at unit 1000: frozen rows keep USD at unit 1 in CSV (no 1000× or currency mislabel)", mu.currency === "EUR" && mu.unit === "1000" && debt.value === "30000" && debt.currency === "USD" && debt.unit === "1", debt);
  check("EUR display at unit 1000: JSON states the attachment basis", JSON.parse(JSON.stringify(mu.attachments_basis)).currency === "USD" && /"attachments_basis": \{\s*"currency": "USD",\s*"unit": "1"/.test(JSON.stringify(JSON.parse(S.renderReport(atts).json), null, 2)));
  check("EUR display at unit 1000: print states the frozen basis next to each attached section", /values as frozen in USD, unit 1: not converted to EUR or scaled to unit 1000/.test(toPrintHTML(mu)));
}

/* ---------------- exact ratio text ---------------- */
check("ratioText: 2/25 is exactly +8%", ratioText("2/25") === "exactly +8%");
check("ratioText: -1/10 is exactly -10%; 0.075 is exactly +7.5%", ratioText("-1/10") === "exactly -10%" && ratioText("0.075") === "exactly +7.5%");
check("ratioText: 1/3 is labelled rounded, never exact", ratioText("1/3") === "approximately +33.33% (rounded)");
check("ratioText: unreadable or zero denominators give no text", ratioText("abc") === null && ratioText("1/0") === null && ratioText(null) === null);

/* ---------------- privacy and local-only ---------------- */
{
  const src = fs.readFileSync(path.join(here, "../assets/js/pro/risk-sections.js"), "utf8");
  check("the adapter has no network, storage or DOM access (local-only)", !/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|sessionStorage|document\.|window\./.test(src.replace(/^\s*\/\/.*$/gm, "")));
  const allJson = Object.values(buildAll()).join("\n");
  check("sample exports contain no session, tenant, user or wallet identifiers", !/u_test|t_test|tenant_id|user_id|0x[0-9a-fA-F]{40}|@[a-z]+\.[a-z]/.test(allJson));
  const tb = S.treasuryBaseline();
  const keys = new Set(S.T(tb).rows.flatMap((r) => Object.keys(r)));
  check("attachment rows carry only the six reviewed fields", [...keys].every((k) => ["label", "value", "state", "at", "evidence_id", "reason"].includes(k)), [...keys]);
  check("sectionValues covers every bill amount field of the frozen schedule", tb.rows.every((r) => ["amount", "covered", "shortfall"].every((f) => sectionValues(tb).some((v) => v.key === `${r.bill_id}.${f}`))));
}

/* ---------------- committed fixtures are current ---------------- */
{
  const files = buildAll();
  const stale = Object.entries(files).filter(([n, t]) => !fs.existsSync(path.join(OUT_DIR, n)) || fs.readFileSync(path.join(OUT_DIR, n), "utf8") !== t).map(([n]) => n);
  check(`${Object.keys(files).length} committed export fixtures equal a fresh build`, stale.length === 0, stale);
}

/* ---------------- independent re-import (Python csv and json), when available ---------------- */
{
  const py = spawnSync("python3", ["-I", "-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8" });
  if (py.status !== 0) {
    console.log("SKIP  python3 not available: independent Python re-import not run (labelled, not counted)");
  } else {
    const script = `
import csv, json, sys, io
d = sys.argv[1]
out = {}
for name in ["combined-review"]:
    with open(f"{d}/{name}.csv", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    with open(f"{d}/{name}.json", encoding="utf-8") as f:
        doc = json.load(f)
    vals = {}
    for a in doc["attachments"]:
        for i, r in enumerate(a["rows"]):
            vals[f'{a["id"]}#{i+1}'] = r.get("value")
    csv_vals = {r["id"]: (r["value"] or None) for r in rows if r["record_type"] == "attachment_row"}
    agree = all((csv_vals.get(k) == v) or (v is not None and csv_vals.get(k) is None and not v.replace("-", "", 1).replace(".", "", 1).isdigit()) for k, v in vals.items())
    out[name] = {"rows": len(vals), "agree": agree, "same_keys": set(vals) == set(csv_vals)}
print(json.dumps(out))
`;
    const r = spawnSync("python3", ["-I", "-c", script, OUT_DIR], { encoding: "utf8" });
    let o = null; try { o = JSON.parse(r.stdout); } catch { /* reported */ }
    check("Python csv and json re-import: every attached value agrees between the CSV and JSON fixtures", o?.["combined-review"]?.agree && o["combined-review"].same_keys && o["combined-review"].rows > 20, { o, err: r.stderr });
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-risk-exports: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
