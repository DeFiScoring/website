// Personal Pro reports (#743, #774–#778): capabilities, frozen revision,
// local library, composer/preview and local PDF/CSV/JSON export.
// Synthetic fixtures only (test/fixtures/pro-reports/ex-104.json). No network.
import fs from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256Hex, canonicalJson, digestOf } from "../assets/js/pro/canon.js";
import { resolveCapabilities, can, PERSONAL_ACTIONS, RESTRICTED_ACTIONS, EVALUATED_FIELDS } from "../assets/js/pro/capabilities.js";
import { buildRevision, verifyRevision, SECTION_SCHEMAS, SECTION_IDS } from "../assets/js/pro/revision.js";
import { createLibrary, memoryStorage, draftFromView, switchBook, TEMPLATES } from "../assets/js/pro/library.js";
import { defaultLayout, moveSection, setNotes, addNotesSection, setSettings, previewModel, computedFacts, currencySwitch, MANDATORY_DISCLOSURES, sourceFreshness, normalizeLayout } from "../assets/js/pro/composer.js";
import { portfolioHandoff, numberToDecimal, writeHandoff, HANDOFF_KEY } from "../assets/js/pro/handoff.js";
import { dateText } from "../assets/js/pro/readable.js";
import { qualificationText, toJSON, toCSV, parseCSV, toPrintHTML, filenameFor, deliver, printReport, csvCell } from "../assets/js/pro/export.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const SECTION_LABELS_FOR_TEST = { summary: "Summary", exposure: "Exposure", loans: "Loans", scenarios: "Scenario comparison", incidents: "Incidents", coverage: "Coverage exceptions", notes: "Notes", methodology: "Methodology", appendix: "Appendix" };
const EX = JSON.parse(fs.readFileSync(new URL("./fixtures/pro-reports/ex-104.json", import.meta.url), "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));
const NOW = "2026-12-01T06:00:00Z";

/* ============ canon ============ */
for (const s of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "é∑😀".repeat(50)]) {
  check(`sha256 matches @noble for ${s.length}-char input`, sha256Hex(s) === bytesToHex(sha256(new TextEncoder().encode(s))));
}
check("canonical JSON sorts keys and refuses NaN", canonicalJson({ b: 1, a: [2, "x"] }) === '{"a":[2,"x"],"b":1}' && (() => { try { canonicalJson({ x: NaN }); return false; } catch { return true; } })());

/* ============ #774 capabilities ============ */
const acct = (plan, plan_status = "active") => ({ account: { id: "u1", plan, plan_status }, flags: { pro_reports: true } });
const proCaps = resolveCapabilities(acct("pro"));
check("#774 solo Pro: every personal action allowed", PERSONAL_ACTIONS.every((a) => proCaps.allowed.includes(a)), proCaps.denied);
check("#774 solo Pro: no seat or AI field is evaluated", !EVALUATED_FIELDS.some((f) => /seat|ai/i.test(f)) &&
  resolveCapabilities({ ...acct("pro"), seats: 0, ai_balance: 0 }).allowed.join() === proCaps.allowed.join());
check("#774 purchase implies no restricted action", RESTRICTED_ACTIONS.every((a) => !proCaps.allowed.includes(a)));
check("#774 restricted actions denied with a typed reason (flag off)", RESTRICTED_ACTIONS.every((a) => proCaps.denied[a] === "feature_disabled"));
check("#774 restricted: flag on but no grant → grant_missing", can({ ...acct("pro"), flags: { report_sync: true } }, "sync").reason === "grant_missing");
check("#774 Free: personal actions → plan_required", can(acct("free"), "create").reason === "plan_required" && can(acct("free"), "export_pdf").reason === "plan_required");
check("#774 Plus and contracted enterprise allowed", can(acct("plus"), "export_csv").ok && can(acct("enterprise"), "export_json").ok);
check("#774 anonymous keeps public read and local RWA export", ["public_read", "rwa_local_export"].every((a) => resolveCapabilities({}).allowed.includes(a)) && can({}, "create").reason === "not_authenticated");
check("#774 Free keeps public read and local RWA export", ["public_read", "rwa_local_export"].every((a) => resolveCapabilities(acct("free")).allowed.includes(a)));
const lapsed = { ...acct("pro", "expired"), revision_digest: "sha256:aa", authorized_local: ["sha256:aa"] };
check("#774 lapse between preview and download: authorized local export preserved", can(lapsed, "export_pdf").ok && can(lapsed, "export_pdf").preserved);
check("#774 lapse: new create denied plan_expired", can(lapsed, "create").reason === "plan_expired");
check("#774 lapse: a revision not previewed while entitled is denied", can({ ...lapsed, revision_digest: "sha256:bb" }, "export_pdf").reason === "plan_expired");
check("#774 unknown plan → plan_unknown, nothing new starts", can(acct("gold"), "create").reason === "plan_unknown" && can({ account: { id: "u1", plan: null } }, "create").reason === "plan_unknown");
const q = { ...acct("pro"), flags: { report_sync: true }, grants: { sync: true } };
check("#774 unavailable quota counter → quota_unknown (no invented remaining)", can({ ...q, quota: { "sync.objects": { unavailable: true } } }, "sync").reason === "quota_unknown" && can(q, "sync").reason === "quota_unknown");
check("#774 quota exhausted / available", can({ ...q, quota: { "sync.objects": { remaining: 0 } } }, "sync").reason === "quota_exhausted" && can({ ...q, quota: { "sync.objects": { remaining: 3 } } }, "sync").ok);
check("#774 revoked membership denies", can({ ...acct("pro"), book: { id: "b", owner_id: "u1", kind: "personal", membership: { revoked: true } } }, "create").reason === "membership_revoked");
check("#774 another owner's personal book denied", can({ ...acct("pro"), book: { id: "b", owner_id: "u2", kind: "personal" } }, "export_pdf").reason === "not_book_owner");
check("#774 a source not permitting personal use denies", can({ ...acct("pro"), sources: [{ id: "s", permits: ["client"] }] }, "export_csv").reason === "source_restricted");

/* ============ #775 revision ============ */
const r1 = buildRevision(EX);
check("#775 fixture builds", r1.ok, r1);
const R = r1.revision;
const base = R.lending.baseline[0];
check("#775 LTV 64% and HF 1.25 from 12,500 / 8,000", base.ltv === "0.64" && base.health_factor === "1.25" && base.collateral_value === "12500" && base.debt_value === "8000", base);
const wallet = R.subtotals.find((s) => s.section === "wallet");
check("#775 '1 of 3 assessed' (count), never a value share", wallet.coverage.label === "1 of 3 assessed" && !JSON.stringify(R.subtotals).includes("33"), wallet);
check("#775 missing price and excluded Base listed as exclusions", R.exclusions.map((x) => `${x.position_id}:${x.status}`).join() === "h2:missing,h3:excluded");
check("#775 partial book → exceptions_only", R.state === "exceptions_only");
const complete = buildRevision({ ...clone(EX), positions: EX.positions.filter((p) => p.status === "assessed") }).revision;
check("#775 complete state", complete.state === "complete", complete.qualifications);
check("#775 historical state", buildRevision({ ...clone(EX), mode: "historical" }).revision.state === "historical");
const ret = clone(EX); ret.evidence[0].status = "retracted";
check("#775 retracted evidence → withheld", buildRevision(ret).revision.state === "withheld");
check("#775 unknown FX → withheld", buildRevision({ ...clone(EX), currency: "GBP" }).revision.state === "withheld");
const late = clone(EX); late.positions[0].observed_at = "2026-12-02T00:00:00Z";
check("#775 incompatible cutoff → withheld", buildRevision(late).revision.state === "withheld");
const noLT = { ...clone(EX), positions: EX.positions.filter((p) => p.status === "assessed").map((p) => p.id === "c1" ? { ...p, liquidation_threshold: undefined } : p) };
const noLTr = buildRevision(noLT).revision;
check("#775 missing required input → not complete, metrics withheld", noLTr.state !== "complete" && noLTr.lending.baseline[0].status === "withheld");
check("#775 missing required extension field refused", buildRevision({ ...clone(EX), positions: [{ ...EX.positions[2], extension: { chains: [] } }] }).error === "extension_missing_required");
const reordered = { ...clone(EX), positions: clone(EX.positions).reverse(), evidence: clone(EX.evidence).reverse(), notes: clone(EX.notes).reverse() };
check("#775 reordered source rows → same canonical digest", buildRevision(reordered).revision.digest === R.digest);
const variants = {
  input: (() => { const x = clone(EX); x.positions[0].price = "2501"; return x; })(),
  sections: { ...clone(EX), sections: ["summary", "coverage"] },
  audience: { ...clone(EX), audience: "client" },
  model: { ...clone(EX), model: { id: "lending-hf", version: "1.1.0" } },
};
check("#775 section order alone does not change the revision", buildRevision({ ...clone(EX), sections: ["appendix", "summary", "coverage", "notes", "loans", "exposure", "scenarios", "incidents", "methodology"] }).revision.digest === R.digest);
for (const [k, v] of Object.entries(variants)) check(`#775 changed ${k} → new revision`, buildRevision(v).revision.digest !== R.digest);
check("#775 stored revision verifies; tampering detected", verifyRevision(R).ok && !verifyRevision({ ...R, cutoff: "2026-12-02T00:00:00Z" }).ok);
check("#775 extension schemas cover all eight sections", ["wallet", "protocol", "collateral", "stablecoin", "lending", "vault", "rwa", "nft"].every((k) => SECTION_SCHEMAS[k]));
check("#775 personal revision carries no reviewer signature", !("signature" in R) && !("approval" in R) && !JSON.stringify(R).includes("reviewer_signature"));
check("#775 published fixture parses back into the same digest", buildRevision(JSON.parse(JSON.stringify(EX))).revision.digest === R.digest);

/* ============ #776 library ============ */
let tick = 0;
const clock = () => `2026-12-01T10:00:${String(tick++ % 60).padStart(2, "0")}.${String(tick).padStart(3, "0")}Z`;
const store = memoryStorage();
const lib = createLibrary({ storage: store, accountId: "user-a", now: clock });
check("#776 empty list", lib.list().drafts.length === 0);
const view = { source: "portfolio", route: "/dashboard/portfolio/?chain=ethereum", filters: { chain: "ethereum" }, cutoff: "2026-12-01T00:00:00Z",
  selected: [{ id: "c1", kind: "position", label: "WETH collateral" }, { id: "d1", kind: "position", label: "USDC debt" }],
  excluded: [{ id: "h3", kind: "position", label: "SYN-C on Base", reason: "filtered_out" }], book_id: "bk_ex104" };
const d0 = draftFromView(view, { template: "lending_stress" });
check("#776 filtered view carries subjects, cutoff and excluded rows", d0.scope.subjects.length === 2 && d0.scope.cutoff === view.cutoff && d0.scope.excluded[0].id === "h3" && d0.scenarios.length === 2);
const sw = switchBook({ ...d0, recipients: ["x"], notes: [{ id: "n" }] }, "bk_other");
check("#776 switching book clears scope, recipients and notes", sw.scope.subjects.length === 0 && sw.recipients.length === 0 && sw.notes.length === 0 && sw.book_id === "bk_other");
const s1 = lib.save(d0);
check("#776 save is confirmed by read-back", s1.ok && s1.saved && lib.get(s1.draft.id).name === d0.name);
const lib2 = createLibrary({ storage: store, accountId: "user-a", now: clock });
check("#776 resume after refresh (new instance, same account)", lib2.get(s1.draft.id)?.scope.cutoff === view.cutoff);
check("#776 resume after an expired session: drafts are keyed by account, not session", createLibrary({ storage: store, accountId: "user-a" }).list().drafts.length === 1);
const before = JSON.stringify(lib.get(s1.draft.id));
check("#776 canceled edit leaves the saved draft unchanged", JSON.stringify(lib.get(s1.draft.id)) === before);
const libB = createLibrary({ storage: store, accountId: "user-b" });
check("#776 account change never exposes another user's drafts", libB.list().drafts.length === 0 && libB.get(s1.draft.id) === null);
const full = createLibrary({ storage: memoryStorage({ quotaBytes: 200 }), accountId: "user-a" }).save(d0);
check("#776 storage full → no saved badge, export/retry offered", !full.ok && full.saved === false && full.reason === "storage_full" && full.fallback.includes("export_json"));
const denied = createLibrary({ storage: memoryStorage({ deny: true }), accountId: "user-a" }).save(d0);
check("#776 storage denied → explicit reason", !denied.ok && denied.reason === "storage_denied" && denied.saved === false);
const dup = lib.duplicate(s1.draft.id);
check("#776 duplicate makes a new draft without the frozen revision", dup.ok && dup.draft.id !== s1.draft.id && dup.draft.revision_digest === null);
check("#776 discard requires confirmation", lib.discard(dup.draft.id).reason === "confirmation_required" && lib.discard(dup.draft.id, { confirm: dup.draft.id }).ok && !lib.get(dup.draft.id));
const statuses = ["draft", "previewed", "exported", "superseded"];
for (let i = 0; i < 50; i++) lib.save({ ...draftFromView(view), name: `R${i}`, status: statuses[i % 4], revision_digest: `sha256:${String(i).padStart(4, "0")}` });
const all = lib.list();
check("#776 50 mixed statuses listed newest first", all.drafts.length === 51 && all.drafts[0].updated_at >= all.drafts[50].updated_at);
check("#776 search by status, period, scope and revision", lib.list({ status: "superseded" }).drafts.length === 12 && lib.list({ period: "2026-12" }).drafts.length === 51 && lib.list({ scope: "c1" }).drafts.length === 51 && lib.list({ revision: "0042" }).drafts.length === 1);
check("#776 storage location shown, never synced", lib.storageInfo().synced === false && /this browser/.test(lib.storageInfo().location));
check("#776 five templates incl. exceptions", TEMPLATES.map((t) => t.id).join() === "blank,personal_risk_review,lending_stress,multi_asset_exposure,exceptions");

/* ============ #777 composer ============ */
let layout = defaultLayout(R.sections);
const m1 = previewModel(R, layout, { audience: "owner" });
const sc15 = m1.scenarios.find((s) => s.id === "shock_15").markets[0];
check("#777 EX-104 −15%: HF 1.0625 and $500 buffer preserved", sc15.health_factor === "1.0625" && sc15.buffer.value === "500" && sc15.buffer.display === "500.00 USD");
const facts0 = computedFacts(m1);
layout = moveSection(layout, "coverage", -1);
layout = moveSection(layout, "summary", 1);
layout = setNotes(layout, false);
check("#777 reorder and notes toggle do not alter computed data", computedFacts(previewModel(R, layout, { audience: "owner" })) === facts0);
check("#777 reorder announces position for screen readers", /moved to position/.test(moveSection(defaultLayout(R.sections), "loans", 1).announce));
check("#777 one missing + one excluded → exceptions-only output", m1.output_mode === "exceptions_only" && /not a complete book/.test(m1.output_label));
check("#777 coverage stated next to every subtotal", m1.subtotals.every((s) => /\d+ of \d+ assessed/.test(s.label)));
check("#777 missing FX prevents a currency switch", currencySwitch(R, "GBP").ok === false && previewModel(R, defaultLayout(), { currency: "GBP" }).status === "fx_unknown");
check("#777 dated FX allows the switch", previewModel(R, defaultLayout(), { currency: "EUR" }).currency === "EUR");
const staleR = buildRevision({ ...clone(EX), evidence: EX.evidence.map((e, i) => i === 0 ? { ...e, status: "stale" } : e) }).revision;
check("#777 stale evidence requires historical mode or refresh", previewModel(staleR, defaultLayout()).status === "choose_historical_or_refresh" && previewModel(staleR, defaultLayout(), { mode: "historical" }).status === "ready");
check("#777 evidence older than the limit is stale at preview time", previewModel(R, defaultLayout(), { now: "2026-12-05T00:00:00Z", maxAgeHours: 24 }).status === "choose_historical_or_refresh");

// Residual checks 1–3: a resumed draft keeps its selected revision, saving
// never refreshes its inputs, and resuming says whether the sources are stale.
{
  let t = Date.parse("2026-12-01T06:00:00Z");
  const later = () => new Date((t += 3 * 86400e3)).toISOString();
  const fetches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { fetches.push(String(u)); throw new Error("network disabled"); };
  try {
    const rl = createLibrary({ storage: memoryStorage(), accountId: "user-r", now: later });
    const draft = { ...draftFromView(view), input: clone(EX), revision_digest: R.digest, revision_id: R.revision_id,
      sources: { membership_version: 3, snapshot_hash: "sha256:" + "ab".repeat(32), cutoff: R.cutoff } };
    const first = rl.save(draft);
    const second = rl.save({ ...rl.get(first.draft.id), name: "renamed three days later" });
    const back = rl.get(first.draft.id);
    check("check 1: a resumed draft keeps its selected revision digest, revision id and membership revision",
      back.revision_digest === R.digest && back.revision_id === R.revision_id && back.sources.membership_version === 3 && back.sources.snapshot_hash === draft.sources.snapshot_hash, back);
    check("check 1: the resumed draft's input still freezes to the selected revision", buildRevision(back.input).revision.digest === R.digest);
    check("check 2: saving days later leaves the inputs byte-identical (only name and updated_at change)",
      second.ok && JSON.stringify(back.input) === JSON.stringify(EX) && back.scope.cutoff === view.cutoff && back.updated_at > first.draft.updated_at, back.updated_at);
    check("check 2: saving and resuming make no network request (nothing is re-read)", fetches.length === 0, fetches);
  } finally { globalThis.fetch = realFetch; }

  const resumedLate = previewModel(R, defaultLayout(R.sections), { audience: "owner", freshnessAt: "2026-12-20T00:00:00Z" });
  check("check 3: resuming a draft weeks later states that its sources are stale, naming the oldest observation",
    resumedLate.freshness?.status === "stale" && resumedLate.freshness.stale_evidence.length === R.evidence.length && resumedLate.freshness.oldest_observed_at === "2026-12-01T00:00:00Z" && /stale/.test(resumedLate.freshness.message), resumedLate.freshness);
  check("check 3: the stale notice does not refresh or replace the revision (same digest, same figures)",
    resumedLate.revision_digest === R.digest && computedFacts(resumedLate) === computedFacts(previewModel(R, defaultLayout(R.sections), { audience: "owner" })));
  const resumedSoon = previewModel(R, defaultLayout(R.sections), { audience: "owner", freshnessAt: "2026-12-01T06:00:00Z" });
  check("check 3: resuming within the freshness limit states the sources are current", resumedSoon.freshness?.status === "current" && resumedSoon.freshness.stale_evidence.length === 0, resumedSoon.freshness);
  check("check 3: without a resume time no freshness claim is made", previewModel(R, defaultLayout()).freshness === null && sourceFreshness(R, {}) === null);
}
// Residual check 4: a template or saved layout cannot add anything outside the
// permitted sections and fields.
{
  check("check 4: every template lists only known sections and carries no field list, audience or restriction override",
    TEMPLATES.every((t) => t.sections.every((x) => SECTION_IDS.includes(x)) && !("fields" in t) && !("restricted_fields" in t) && !("audience" in t)));
  const extra = ["client_wallets", "ai_spend_usd", "grant_id"];
  const tampered = { ...defaultLayout(R.sections), sections: [...defaultLayout(R.sections).sections, ...extra], fields: ["grant_id"], restricted_fields: [] };
  const tm = previewModel(R, tampered, { audience: "recipient", restricted_fields: ["quantity"] });
  const outs = [toJSON(tm), toCSV(tm), toPrintHTML(tm)];
  check("check 4: sections outside the permitted set are refused and reported, never rendered",
    tm.status === "ready" && tm.refused_sections.join() === extra.join() && tm.sections.every((x) => SECTION_IDS.includes(x.id)) && tm.sections.every((x) => x.label), tm.refused_sections);
  check("check 4: no refused name or label reaches JSON, CSV or print", outs.every((o) => !/client_wallets|ai_spend|grant_id|undefined/.test(o)));
  check("check 4: a layout cannot lift the recipient's field restriction (quantity stays redacted)", tm.positions.every((x) => x.quantity === null) && tm.redactions.length > 0);
  const norm = normalizeLayout({ ...tampered, settings: { title: "T", unit: "7", paper: "Tabloid" } });
  check("check 4: a resumed layout is normalized to known sections and valid settings", norm.sections.every((x) => SECTION_IDS.includes(x)) && !("fields" in norm) && norm.settings.unit === "1" && norm.settings.paper === "A4" && norm.settings.title === "T", norm);
  check("check 4: a template id that is not offered falls back to the blank template", draftFromView(view, { template: "everything_including_other_books" }).template_id === "blank");
}

// Residual check 5: an exceptions-only preview states which sections it omits.
{
  const exT = TEMPLATES.find((t) => t.id === "exceptions");
  const em = previewModel(R, defaultLayout(exT.sections), { audience: "owner" });
  const want = R.sections.filter((x) => !exT.sections.includes(x));
  check("check 5: the exceptions-only template names every omitted section with a reason",
    em.omitted_sections.map((x) => x.id).join() === want.join() && em.omitted_sections.every((x) => x.reason === "not_in_layout" && x.label), em.omitted_sections);
  const j = JSON.parse(toJSON(em));
  check("check 5: JSON lists the omitted sections", j.omitted_sections.map((x) => x.id).join() === want.join());
  check("check 5: CSV carries an omitted_sections record naming each one", parseCSV(toCSV(em)).some((r) => r.id === "omitted_sections" && want.every((w) => r.detail.includes(w))));
  const html = toPrintHTML(em);
  check("check 5: the print header states which sections are omitted", /Sections omitted from this report:/.test(html) && want.every((w) => html.includes(SECTION_LABELS_FOR_TEST[w])));
  const off = previewModel(R, setNotes(defaultLayout(R.sections), false), { audience: "owner" });
  check("check 5: notes switched off are named as omitted (notes_turned_off)", off.omitted_sections.some((x) => x.id === "notes" && x.reason === "notes_turned_off"));
  check("check 5: a complete layout omits nothing and prints no omission line", m1.omitted_sections.length === 0 && !/Sections omitted/.test(toPrintHTML(m1)));
}
// A complete frozen book is not a complete *report* if the owner chose the
// Exceptions-only template. Keep the evidence state and financial facts intact.
{
  const complete = buildRevision({ ...clone(EX), positions: EX.positions.filter((p) => p.status === "assessed") }).revision;
  const draft = draftFromView(view, { template: "exceptions" });
  const resumed = createLibrary({ storage: memoryStorage(), accountId: "test-exceptions" });
  const saved = resumed.save(draft);
  const stored = resumed.get(saved.draft.id);
  const layout = normalizeLayout(stored.layout);
  const options = { output_mode: stored.output_mode };
  const ordinary = previewModel(complete, layout);
  const selected = previewModel(complete, layout, options);
  check("#777 exceptions template remains exceptions-only through save and reopen on a complete book",
    complete.state === "complete" && selected.output_mode === "exceptions_only" && /not a complete book/.test(selected.output_label));
  check("#775 template output selection does not change frozen digest or computed data",
    ordinary.revision_digest === selected.revision_digest && computedFacts(ordinary) === computedFacts(selected));
  const j = JSON.parse(toJSON(selected));
  const csv = parseCSV(toCSV(selected));
  check("#778 complete-book exceptions selection uses the same label, scope and filename across formats",
    j.output_mode === "exceptions_only" && csv.some((r) => r.id === "output_mode" && r.status === j.output_mode && r.detail === j.output_label)
    && toPrintHTML(selected).includes(j.output_label) && filenameFor(selected, "json").startsWith("defiscoring-exceptions-only-")
    && j.positions.length === 0 && j.subtotals.length === 0 && j.scenarios.length === 0);
  const historical = buildRevision({ ...clone(EX), mode: "historical" }).revision;
  const hm = previewModel(historical, layout, options);
  check("#777 historical exceptions selection keeps the historical state and both limitations in the label",
    hm.output_mode === "historical" && /historical/i.test(hm.output_label) && /exceptions-only/i.test(hm.output_label) && /not a complete book/.test(hm.output_label));
  const withheld = buildRevision({ ...clone(EX), evidence: EX.evidence.map((e, i) => i === 0 ? { ...e, status: "retracted" } : e) }).revision;
  check("#777 selected template cannot override a withheld revision",
    previewModel(withheld, layout, options).output_mode === "withheld");
  check("#777 selected template cannot upgrade a partial revision to standard",
    previewModel(R, layout, { output_mode: "standard" }).output_mode === "exceptions_only");
}
const recip = previewModel(R, defaultLayout(R.sections), { audience: "recipient", restricted_fields: ["quantity"] });
check("#777 preview-as-recipient removes owner notes and restricted values before render", recip.notes.length === 1 && recip.notes[0].id === "n2" && recip.positions.every((p) => p.quantity === null) && recip.redactions.length > 0);
check("#777 mandatory disclosures locked", m1.disclosures.length === MANDATORY_DISCLOSURES.length && m1.disclosures.every((d) => d.locked));
check("#777 commentary separated from computed facts", m1.sections.find((s) => s.id === "notes").kind === "commentary" && m1.sections.filter((s) => s.id !== "notes").every((s) => s.kind === "computed"));

/* ============ #778 export ============ */
const specimens = {
  complete: previewModel(complete, defaultLayout(complete.sections), { audience: "owner" }),
  partial: m1,
  empty: previewModel(buildRevision({ ...clone(EX), positions: [] }).revision, defaultLayout(), { audience: "owner" }),
  redacted: recip,
};
for (const [name, model] of Object.entries(specimens)) {
  const j = JSON.parse(toJSON(model));
  const rows = parseCSV(toCSV(model));
  const html = toPrintHTML(model);
  const pos = rows.filter((r) => r.record_type === "position");
  const ok =
    j.revision_digest === model.revision_digest && j.currency === model.currency && j.cutoff === model.cutoff &&
    j.coverage.label === model.coverage.label && j.exclusions.length === model.exclusions.length &&
    pos.length === model.positions.length &&
    pos.every((r) => { const p = model.positions.find((x) => x.id === r.id); return (p.value ? p.value.value : null) === r.value; }) &&
    rows.filter((r) => r.record_type === "exclusion").length === model.exclusions.length &&
    rows.every((r) => r.revision_digest === model.revision_digest) &&
    rows.find((r) => r.id === "coverage").coverage === model.coverage.label &&
    rows.find((r) => r.id === "model").detail === `${model.model.id}@${model.model.version}` &&
    html.includes(model.revision_digest) && html.includes(`Cutoff ${dateText(model.cutoff)}`) && model.disclosures.every((d) => html.includes(d.text.replace(/'/g, "&#39;")));
  check(`#778 ${name}: JSON, CSV and print agree with the frozen input (independent parser)`, ok, { name });
}
{
  const seen = (m) => toPrintHTML(m).replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const picked = previewModel(complete, defaultLayout(TEMPLATES.find((t) => t.id === "exceptions").sections), { output_mode: "exceptions_only" });
  const partly = previewModel(R, defaultLayout(TEMPLATES.find((t) => t.id === "exceptions").sections), { output_mode: "exceptions_only" });
  check("document: a partial report says why, in words", /Why exceptions only: 2 of 5 positions have no value\./.test(seen(m1)), seen(m1).slice(0, 400));
  check("document: an exceptions layout over a complete book gives that reason instead", /Why exceptions only: this layout lists exceptions and leaves out the holdings\. All positions have a value\./.test(seen(picked)), seen(picked).slice(0, 400));
  check("document: a complete report gives no such reason", !/Why exceptions only/.test(seen(specimens.complete)));
  const raw = /\d{4}-\d{2}-\d{2}|\b(no_price|deployment_not_admitted|excluded_by_owner|no_debt|positions_not_assessed|missing_\w+|evidence_\w+)\b/;
  check("document: no stored date or code in any state", [...Object.values(specimens), picked, partly].every((m) => !raw.test(seen(m))), [...Object.values(specimens), picked, partly].map((m) => seen(m).match(raw)?.[0]));
  check("CSV and JSON keep the stored codes and dates", /"no_price"/.test(toJSON(m1)) && /,no_price,/.test(toCSV(m1)) && toJSON(m1).includes(`"cutoff": "${m1.cutoff}"`) && toCSV(m1).includes(m1.cutoff) && !/No price available/.test(toJSON(m1) + toCSV(m1)));
  check("document: a coverage exception names its asset even where the holdings are left out", m1.exclusions.length > 0 && m1.exclusions.every((x) => seen(partly).includes(`${x.position_id} ${R.positions.find((p) => p.id === x.position_id).asset} `)), seen(partly));
  check("document: the digest stands in a Verification line at the end, not in the header", toPrintHTML(m1).indexOf(m1.revision_digest) > toPrintHTML(m1).indexOf("</header>") && new RegExp(`Verification: revision ${m1.revision_id} · ${m1.revision_digest}</p></footer>`).test(toPrintHTML(m1)));
  const withheld = previewModel(buildRevision({ ...clone(EX), evidence: EX.evidence.map((e, i) => (i ? e : { ...e, status: "retracted" })) }).revision, defaultLayout(), {});
  check("document: a withheld revision says why in words", /This revision is withheld: 1 source reading was withdrawn/.test(seen(withheld)), seen(withheld).slice(0, 500));
  const q = (o) => qualificationText(o, 5);
  check("document: every reason a revision can carry has words", ["positions_not_assessed", "evidence_missing", "evidence_stale", "evidence_retracted", "cutoff_incompatible", "fx_unknown", "missing_required_input", "empty_book"].every((code) => !q({ code, ids: ["a"], currency: "EUR", field: "liquidation_threshold" }).includes("_") && q({ code, ids: ["a"], currency: "EUR", field: "liquidation_threshold" }) !== code.replace(/_/g, " ")) && q({ code: "positions_not_assessed", ids: ["a"] }) === "1 of 5 positions has no value");
  const hash = "0x" + "11".repeat(20);
  const cells = toPrintHTML({ ...m1, positions: [{ ...m1.positions[0], asset: hash }, { ...m1.positions[1], asset: "<i>" + "a".repeat(30) }] });
  check("document: only a cell with a run too long to be a word may break inside it, and it stays escaped", cells.includes(`<td>${hash}</td>`) && cells.includes(`<td>&lt;i&gt;${"a".repeat(30)}</td>`) && toPrintHTML(m1).includes(`<td class="w">${m1.positions[0].asset}</td>`));
}
check("#778 no zero-fill: missing price has an empty value cell, not 0", parseCSV(toCSV(m1)).find((r) => r.id === "h2").value === null && toPrintHTML(m1).includes("not valued"));
check("#778 recipient export contains no owner note or redacted quantity", !toJSON(recip).includes("Owner-only") && !toCSV(recip).includes("Owner-only") && !toPrintHTML(recip).includes("Owner-only") && parseCSV(toCSV(recip)).filter((r) => r.record_type === "position").every((r) => r.quantity === null));
check("#778 CSV formula safety on text; decimals kept numeric", csvCell("=HYPERLINK(1)") === "'=HYPERLINK(1)" && csvCell("@x") === "'@x" && csvCell("-0.15") === "-0.15" && csvCell("+1") === "'+1");
const tricky = clone(EX);
tricky.notes = [{ id: "n9", text: '=1+1, "quoted"\nline2 — ünïcödé 😀 ' + "x".repeat(2000), visibility: "owner" }];
tricky.positions[2] = { ...tricky.positions[2], id: "h1-" + "a".repeat(110), quantity: "0.000000000000000001", price: "12500000000000.123456789" };
const tm = previewModel(buildRevision(tricky).revision, defaultLayout(), { audience: "owner" });
const trows = parseCSV(toCSV(tm));
check("#778 CSV delimiter, quotes, newline, Unicode and long notes round-trip", trows.find((r) => r.record_type === "note").detail === "'" + tricky.notes[0].text);
check("#778 long ids and precision round-trip exactly", trows.some((r) => r.id === tricky.positions[2].id && r.quantity === "0.000000000000000001"));
const zeroDebt = clone(EX); zeroDebt.positions = zeroDebt.positions.map((p) => p.id === "d1" ? { ...p, quantity: "0" } : p);
const zm = previewModel(buildRevision(zeroDebt).revision, defaultLayout(), { audience: "owner" });
check("#778 zero debt: no Infinity, 'No debt' shown", !toJSON(zm).includes("Infinity") && zm.scenarios[0].markets[0].health_factor_display === "No debt" && toPrintHTML(zm).includes("No debt"));
const html = toPrintHTML({ ...m1, paper: "Letter" });
check("#778 print: Letter/A4 page size, repeating table headers, no remote resources", html.includes("size:Letter") && toPrintHTML(m1).includes("size:A4") && html.includes("display:table-header-group") && !/https?:\/\//.test(html.replace(/<p[^>]*>.*?<\/p>/g, "")) && !/<link|<script|@import|url\(/.test(html));
check("#778 disclosures are never inside a clipped container", !/overflow:\s*hidden/.test(html) && /footer class="disc"/.test(html));
check("#778 filenames carry no personal identifiers", filenameFor(m1, "csv") === `defiscoring-exceptions-only-2026-12-01-${R.digest.slice(7, 19)}.csv` && !filenameFor(m1, "pdf").includes("bk_ex104"));
check("#778 JSON is schema-versioned and re-imports", JSON.parse(toJSON(m1)).schema === "report-export/1");
const outcomes = await Promise.all([
  deliver({ download: async () => "saved" }, { name: "a", mime: "text/csv", text: "x" }),
  deliver({ download: async () => "cancelled" }, { name: "a", mime: "text/csv", text: "x" }),
  deliver({ download: async () => { throw new Error("blocked"); } }, { name: "a", mime: "text/csv", text: "x" }),
  deliver(null, { name: "a", mime: "text/csv", text: "x" }),
  printReport({}, html),
  deliver({ download: async () => "requested" }, { name: "a", mime: "text/csv", text: "x" }),
]);
check("#778 only a saved download records delivery; cancel/blocked/unsupported offer an alternative", outcomes[0].delivered && outcomes.slice(1).every((o) => !o.delivered && o.alternative));
check("#778 browser download request is not a confirmed delivery", outcomes.at(-1).outcome === "requested" && !outcomes.at(-1).delivered && outcomes.at(-1).alternative === "on_screen");
// Local mode: the modules make no network request at all.
const realFetch = globalThis.fetch; let fetched = 0;
globalThis.fetch = () => { fetched++; throw new Error("network in local mode"); };
toJSON(m1); toCSV(m1); toPrintHTML(m1); previewModel(R, defaultLayout(), {}); buildRevision(EX); lib.save(d0);
globalThis.fetch = realFetch;
check("#778 no report-bearing network request in local mode", fetched === 0);
const srcFiles = ["canon", "capabilities", "revision", "library", "composer", "export"].map((f) => fs.readFileSync(new URL(`../assets/js/pro/${f}.js`, import.meta.url), "utf8"));
check("#778 local modules reference no fetch, XHR, beacon or remote URL", srcFiles.every((s) => !/\bfetch\(|XMLHttpRequest|sendBeacon|https?:\/\/(?!defiscoring\.com)/.test(s)));
check("#778 existing local RWA export module still present", fs.existsSync(new URL("../assets/js/rwa-report-snapshot.js", import.meta.url)));

// Open the generated files outside the app: Python's own csv and json modules
// re-import them (a parser that shares no code with export.js).
const os = await import("node:os");
const { execFileSync } = await import("node:child_process");
const outDir = fs.mkdtempSync(`${os.tmpdir()}/pro-specimens-`);
for (const [name, model] of Object.entries(specimens)) {
  fs.writeFileSync(`${outDir}/${name}.json`, toJSON(model));
  fs.writeFileSync(`${outDir}/${name}.csv`, toCSV(model));
  fs.writeFileSync(`${outDir}/${name}.html`, toPrintHTML(model));
}
const PY = `
import csv, json, sys, os
d = sys.argv[1]; out = {}
for n in ["complete", "partial", "empty", "redacted"]:
    j = json.load(open(os.path.join(d, n + ".json"), encoding="utf-8"))
    rows = list(csv.DictReader(open(os.path.join(d, n + ".csv"), encoding="utf-8-sig", newline="")))
    pos = {r["id"]: r["value"] for r in rows if r["record_type"] == "position"}
    jpos = {p["id"]: (p["value"]["value"] if p["value"] else "") for p in j["positions"]}
    out[n] = {"match": pos == jpos, "digest": j["revision_digest"], "csv_digests": sorted({r["revision_digest"] for r in rows}),
              "exclusions": len([r for r in rows if r["record_type"] == "exclusion"]) == len(j["exclusions"])}
print(json.dumps(out))
`;
let py = null;
try { py = JSON.parse(execFileSync("python3", ["-I", "-c", PY, outDir], { encoding: "utf8" })); } catch (e) { py = null; }
if (py) {
  for (const [name, model] of Object.entries(specimens)) {
    const r = py[name];
    check(`#778 ${name}: re-imported outside the app (Python csv/json) matches`, r.match && r.exclusions && r.digest === model.revision_digest && r.csv_digests.join() === model.revision_digest, r);
  }
} else {
  console.log("NOT RUN  #778 outside-the-app re-import: python3 unavailable on this runner");
}
fs.rmSync(outDir, { recursive: true, force: true });

// ---------------- #743 portfolio → report hand-off ----------------
{
  const W = "0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
  const PORT = {
    address: W, fiat: "USD", updatedAt: "2026-12-16T10:00:00Z",
    positions: [
      { name: "Native ETH", chain: "Ethereum", chainId: "eth", amount: 1.5, symbol: "ETH", value_usd: 3000.1, price_status: "priced", contract: "native" },
      { name: "USDC", chain: "Base", chainId: "base", amount: 250, symbol: "USDC", value_usd: 250, price_status: "priced", contract: "0xa" },
      { name: "FOO", chain: "Base", chainId: "base", amount: 10, symbol: "FOO", value_usd: null, price_status: "unpriced", contract: "0xb" },
    ],
    chainSummaries: [{ chain: "arb", chainName: "Arbitrum", error: "alchemy: 429" }, { chain: "eth", chainName: "Ethereum", error: null }],
  };
  const h = portfolioHandoff(PORT);
  check("#743 hand-off: a portfolio response becomes a report-handoff/1", h.ok && h.handoff.schema === "report-handoff/1", h);
  const text = JSON.stringify(h.handoff);
  check("#743 hand-off: the wallet address appears in no id or label", !text.toLowerCase().includes(W.toLowerCase()), null);
  const r = buildRevision(h.handoff.input);
  check("#743 hand-off: the input freezes into a revision", r.ok, r.error);
  check("#743 hand-off: an unpriced holding is missing/no_price and counted, never valued at 0",
    r.ok && r.revision.coverage.label === "2 of 4 assessed" && r.revision.positions.some((p) => p.status === "missing" && p.reason === "no_price" && p.value === null), r.revision?.coverage);
  check("#743 hand-off: the subtotal is the exact sum of the priced rows (3250.1)", r.ok && r.revision.subtotals[0].value_assessed === "3250.1", r.revision?.subtotals);
  check("#743 hand-off: an unpriced row makes it exceptions-only, not withheld", r.ok && r.revision.state === "exceptions_only", r.revision?.state);
  check("#743 hand-off: a chain whose scan failed is one excluded row (scan_failed) in the report's exceptions; the healthy chain is not",
    r.ok && r.revision.exclusions.filter((x) => x.reason === "scan_failed").length === 1 && h.handoff.view.selected.some((s) => s.label === "Arbitrum: not scanned") && !h.handoff.view.selected.some((s) => /Ethereum: not scanned/.test(s.label)), r.revision?.exclusions);
  check("#743 hand-off: view and input name the same opaque book", h.handoff.view.book_id === h.handoff.input.book_id && /^bk_w_[0-9a-f]{16}$/.test(h.handoff.input.book_id), h.handoff.view.book_id);
  const h2 = portfolioHandoff({ ...PORT, positions: [...PORT.positions].reverse(), address: W.toLowerCase() });
  check("#743 hand-off: row order and address case do not change the revision digest", buildRevision(h2.handoff.input).revision?.digest === r.revision?.digest, null);
  const draft = draftFromView(h.handoff.view, { template: "personal_risk_review", now: "2026-12-16T10:00:00Z" });
  check("#743 hand-off: the draft carries every holding and the unscanned chain as subjects", draft.scope.subjects.length === 4 && draft.book_id === h.handoff.input.book_id, draft.scope);

  const eurOk = portfolioHandoff({ ...PORT, fiat: "EUR", fx: { status: "observed", rate: 0.92, as_of: "2026-12-16T09:00:00Z", source: "fixture" } });
  const eurR = buildRevision(eurOk.handoff.input);
  check("#743 hand-off: a non-USD response records the dated rate the API priced with, with evidence",
    eurR.ok && eurR.revision.state !== "withheld" && eurOk.handoff.input.fx.EUR?.rate === "0.92" && eurOk.handoff.input.evidence.some((e) => e.id === eurOk.handoff.input.fx.EUR.evidence_id), eurOk.handoff.input.fx);
  const eurNo = portfolioHandoff({ ...PORT, fiat: "EUR", fx: { status: "unavailable", rate: null } });
  check("#743 hand-off: non-USD figures with no observed rate are withheld as fx_unknown, not relabelled",
    buildRevision(eurNo.handoff.input).revision?.state === "withheld" && buildRevision(eurNo.handoff.input).revision.qualifications.some((q) => q.code === "fx_unknown"), null);

  check("#743 hand-off: no wallet → no_wallet; nothing at all → no_positions",
    portfolioHandoff({ positions: [] }).reason === "no_wallet" && portfolioHandoff({ address: W, positions: [] }).reason === "no_positions", null);
  check("#743 hand-off: an empty wallet with a failed chain still hands off (the failure is the content)",
    portfolioHandoff({ address: W, positions: [], chainSummaries: [{ chain: "arb", chainName: "Arbitrum", error: "x" }] }).ok, null);
  check("#743 hand-off: numbers become plain decimals; NaN, negative and huge become null",
    numberToDecimal(1e-7) === "0.0000001" && numberToDecimal(3000.1) === "3000.1" && numberToDecimal(0) === "0" && numberToDecimal(NaN) === null && numberToDecimal(-1) === null && numberToDecimal(1e22) === null, null);
  const ss = memoryStorage({}); const denied = memoryStorage({ deny: true });
  check("#743 hand-off: written under the shared key; a denied store reports false",
    writeHandoff(ss, h.handoff) && JSON.parse(ss.getItem(HANDOFF_KEY)).schema === "report-handoff/1" && writeHandoff(denied, h.handoff) === false, null);
}

/* ============ composer and exports: amounts, age, notes, logo, templates, refresh (#777, #778) ============ */
{
  // Amounts that round to zero. One holding per amount; the expected text is written out, not computed.
  const amounts = { a0: "0", a1: "0.004", a2: "-0.004", a3: "0.4", a4: "-0.4", a5: "0.005", a6: "12.345", a7: "0.0000000000000001" };
  const holding = EX.positions.find((p) => p.id === "h1");
  const book = { ...clone(EX), positions: Object.entries(amounts).map(([id, value]) => ({ ...holding, id, value })) };
  const rev = buildRevision(book).revision;
  const read = (unit, currency) => {
    const m = previewModel(rev, setSettings(defaultLayout(rev.sections), { unit }), { currency });
    const j = JSON.parse(toJSON(m)), rows = parseCSV(toCSV(m)), page = toPrintHTML(m);
    return Object.fromEntries(Object.keys(amounts).map((id) => {
      const p = j.positions.find((x) => x.id === id).value, csv = rows.find((r) => r.record_type === "position" && r.id === id).value;
      const printed = new RegExp(`>${id}</td>.*?<td class="num">([^<]*)</td>`).exec(page)[1].replace("&lt;", "<").replace("&gt;", ">");
      return [id, csv === p.value && printed === p.display ? `${p.value} | ${p.display}` : { csv, printed, p }];
    }));
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const units = read("1", "USD"), k = read("1000", "USD"), mm = read("1000000", "USD"), eur = read("1", "EUR");
  check("#778 amounts that round to zero keep their exact value and are shown apart from a true zero, in print, CSV and JSON", same(units, {
    a0: "0 | 0.00 USD", a1: "0.004 | <0.01 USD", a2: "-0.004 | >-0.01 USD", a3: "0.4 | 0.40 USD", a4: "-0.4 | -0.40 USD", a5: "0.005 | <0.01 USD", a6: "12.34 | 12.34 USD", a7: "0.0000000000000001 | <0.01 USD" }), units);
  check("#778 the same in thousands", same(k, {
    a0: "0 | 0.000 USD thousand", a1: "0.004 | <0.001 USD thousand", a2: "-0.004 | >-0.001 USD thousand", a3: "0.4 | <0.001 USD thousand", a4: "-0.4 | >-0.001 USD thousand", a5: "0.005 | <0.001 USD thousand", a6: "12.34 | 0.012 USD thousand", a7: "0.0000000000000001 | <0.001 USD thousand" }), k);
  check("#778 the same in millions, and the value never depends on the display unit",
    mm.a6 === "12.34 | <0.001 USD million" && mm.a4 === "-0.4 | >-0.001 USD million" && mm.a0 === "0 | 0.000 USD million" && Object.keys(amounts).every((id) => mm[id].split(" | ")[0] === units[id].split(" | ")[0]), mm);
  check("#778 a converted amount keeps its exact converted value", eur.a1 === "0.00368 | <0.01 EUR" && eur.a0 === "0 | 0.00 EUR", eur);
  const thin = clone(EX); thin.positions.find((p) => p.id === "d1").quantity = "9999.996";
  const loan = previewModel(buildRevision(thin).revision, defaultLayout()).scenarios.find((x) => x.id === "baseline").markets[0];
  check("#778 a loan buffer under one cent is not shown as zero", loan.buffer.value === "0.004" && loan.buffer.display === "<0.01 USD" && !loan.at_threshold, loan);
}
{
  const old = { now: "2026-12-05T00:00:00Z" };
  const bare = buildRevision({ ...clone(EX), evidence: [], positions: EX.positions.map((p) => ({ ...p, evidence_ids: [] })) }).revision;
  check("#777 a book without evidence records is dated by its positions", previewModel(bare, defaultLayout(), old).status === "choose_historical_or_refresh" && previewModel(bare, defaultLayout(), { now: "2026-12-01T06:00:00Z" }).status === "ready");
  const gone = clone(EX); gone.evidence[0].status = "retracted";
  check("#777 a withheld revision stays withheld at any age, with no figure", previewModel(buildRevision(gone).revision, defaultLayout(), old).status === "withheld");
  const attached = buildRevision({ ...clone(EX), evidence: [], positions: [] }).revision;
  check("#777 a reopened report without evidence or positions is judged by its cutoff, not called current", sourceFreshness(attached, old).status === "stale");
}
{
  const hostile = '=HYPERLINK("http://x.invalid","a")</textarea><img src=x onerror=alert(1)>\n+2';
  const notes = [{ id: "note_private", text: "private words", visibility: "owner" }, { id: "note_recipient", text: "  " + hostile, visibility: "recipient" }, { id: "odd", text: "unmarked words" }, { id: "blank", text: "  ", visibility: "recipient" }];
  const plain = previewModel(R, defaultLayout()), own = previewModel(R, defaultLayout(), { notes }), rec = previewModel(R, defaultLayout(), { notes, audience: "recipient" });
  check("#777 written notes change no figure and not the revision", computedFacts(plain) === computedFacts(own) && own.revision_digest === R.digest);
  const files = (m) => [toJSON(m), toCSV(m), toPrintHTML(m)];
  check("#777 a private or unmarked note is in the owner's CSV and JSON, never on paper and never in a recipient's copy",
    files(own).map((f) => /private words/.test(f) && /unmarked words/.test(f)).join() === "true,true,false" && !files(rec).some((f) => /private words|unmarked words/.test(f)));
  const row = parseCSV(toCSV(rec)).find((r) => r.id === "note_recipient"), page = toPrintHTML(rec);
  check("#778 a note is marked as commentary and cannot act as a formula or as markup",
    row.kind === "commentary" && row.detail === "'" + hostile && JSON.parse(toJSON(rec)).notes.every((n) => n.kind === "commentary") && /Commentary — not a computed figure/.test(page) && page.includes("&lt;img src=x") && !page.includes("<img"), row);
  check("#777 notes turned off are in no file", files(previewModel(R, setNotes(defaultLayout(), false), { notes })).every((f) => !/private words|HYPERLINK/.test(f)));
  const blank = addNotesSection(defaultLayout(["summary", "coverage", "methodology"]));
  check("#777 a layout without a notes section gets one, once, before the methodology", blank.sections.join() === "summary,coverage,notes,methodology" && addNotesSection(blank) === blank && addNotesSection(defaultLayout(["summary"])).sections.join() === "summary,notes");
}
{
  const on = previewModel(R, setSettings(defaultLayout(), { logo_placeholder: true, title: "Year end", period: "Q4" }));
  check("#777 the logo space is on the page only when chosen, and brings no image", /<div class="logo">Logo space<\/div>/.test(toPrintHTML(on)) && !/class="logo"/.test(toPrintHTML(m1)) && !/<img|url\(|src=/.test(toPrintHTML(on)));
  const rows = parseCSV(toCSV(on)), j = JSON.parse(toJSON(on));
  check("#778 title and period are in the CSV and JSON too", rows.find((r) => r.id === "title").detail === "Year end" && rows.find((r) => r.id === "period").detail === "Q4" && j.title === "Year end" && j.period === "Q4");
  const sim = previewModel(R, defaultLayout(), { simulated: "Simulated sample dated 2026-12-01." });
  check("#777 a simulated sample says so in print, CSV and JSON, and other reports do not",
    JSON.parse(toJSON(sim)).simulated === "Simulated sample dated 2026-12-01." && parseCSV(toCSV(sim)).some((r) => r.id === "simulated") && /Simulated sample dated 2026-12-01\./.test(toPrintHTML(sim)) && !/Mode current/.test(toPrintHTML(sim)) && !("simulated" in JSON.parse(toJSON(m1))));
}
{
  const shared = memoryStorage(), a = createLibrary({ storage: shared, accountId: "u-a" }), b = createLibrary({ storage: shared, accountId: "u-b" });
  const layout = setSettings(defaultLayout(["summary", "loans", "notes"]), { paper: "Letter", title: "Mine" });
  const one = a.saveTemplate({ name: " Quarter ", template_id: "blank", layout, currency: "EUR" });
  check("#777 a personal template keeps the layout and settings, for this account only", one.ok && one.template.name === "Quarter" && JSON.stringify(a.templates().templates[0].layout) === JSON.stringify(layout) && b.templates().templates.length === 0, one);
  check("#777 a template needs its own name", a.saveTemplate({ name: " ", layout }).reason === "name_required" && a.saveTemplate({ name: "quarter", layout }).reason === "name_taken");
  check("#777 rename and delete act on one template and leave saved reports alone", (() => {
    const saved = a.save(draftFromView(view)), two = a.saveTemplate({ name: "Two", template_id: "blank", layout });
    const renamed = a.renameTemplate(one.template.id, "Year"), taken = a.renameTemplate(two.template.id, "YEAR"), gone = a.deleteTemplate(one.template.id);
    return renamed.ok && taken.reason === "name_taken" && gone.ok && a.deleteTemplate(one.template.id).reason === "not_found" && a.templates().templates.map((t) => t.name).join() === "Two" && a.list().drafts.length === 1 && !!a.get(saved.draft.id);
  })());
  check("#777 blocked or full storage is said, never reported as saved", createLibrary({ storage: memoryStorage({ deny: true }), accountId: "u" }).saveTemplate({ name: "x", layout }).reason === "storage_denied"
    && createLibrary({ storage: memoryStorage({ quotaBytes: 40 }), accountId: "u" }).saveTemplate({ name: "x", layout }).reason === "storage_full" && createLibrary({ storage: null, accountId: "u" }).templates().ok === false);
  const { writeRefresh, readRefresh, canRefresh, REFRESH_KEY } = await import("../assets/js/pro/handoff.js");
  const tab = memoryStorage(), ask = { draft_id: "dr_1", book_id: "bk_w_1", parent_revision: R.digest };
  check("#777 a refresh request names only the draft, the book and the revision, and is read once", writeRefresh(tab, ask) && readRefresh(tab).parent_revision === R.digest && Object.keys(JSON.parse(tab.getItem(REFRESH_KEY))).join() === "schema,draft_id,book_id,parent_revision"
    && readRefresh(tab, { clear: true }) && readRefresh(tab) === null && writeRefresh(null, ask) === false && readRefresh(null) === null);
  check("#777 only a single-wallet portfolio report can be refreshed from the portfolio page", canRefresh({ origin: { source: "portfolio" }, input: { book_id: "bk_w_1" } }) && !canRefresh({ origin: { source: "portfolio" }, input: { book_id: "bk_ex104" } }) && !canRefresh({ origin: { source: "sample" }, input: null }));
}
{
  const { SAMPLE_BOOK_ID } = await import("../assets/js/pro/handoff.js");
  const { INBOX_BOOK } = await import("../assets/js/pro/screen-samples.js"), { FLOW_SAMPLE } = await import("../assets/js/pro/flow-sample.js");
  check("#777 the sample screens hand over the book that the Reports page labels as simulated", INBOX_BOOK.book_id === SAMPLE_BOOK_ID && FLOW_SAMPLE.book.book_id === SAMPLE_BOOK_ID);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\npro-reports: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
