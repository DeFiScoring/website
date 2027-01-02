// Attached report sections (#811, #813, #814, #815).
//
// A section built on another screen — an alert case's incident record, a
// protocol dossier's evidence, a class section, a look-through — is frozen
// into the report revision and printed in PDF, CSV and JSON with its dates,
// evidence ids and withholding reasons. Synthetic fixtures only; no network.
// Run: node test/pro-attachments.mjs
import { buildRevision, verifyRevision } from "../assets/js/pro/revision.js";
import { previewModel, defaultLayout, computedFacts } from "../assets/js/pro/composer.js";
import { attachedRowText, toJSON, toCSV, parseCSV, toPrintHTML, verifyExport } from "../assets/js/pro/export.js";
import { createCaseBook } from "../assets/js/pro/alert-cases.js";
import { buildDossier, evidenceSection } from "../assets/js/pro/dossier.js";
import { classSection, comparePeers, CLASS_TEMPLATES } from "../assets/js/pro/asset-sections.js";
import { lookThroughClaims, availability, applyWaterfall } from "../assets/js/pro/exposure.js";
import { TEMPLATES } from "../assets/js/pro/library.js";
import {
  incidentAttachment, protocolAttachment, classAttachment, lookthroughAttachment, attachmentDraft, attachmentHandoff, toIso,
} from "../assets/js/pro/attachments.js";
import {
  CASE_EVENTS, CASE_DELIVERIES, INBOX_BOOK, DOSSIER_INPUT, DOSSIERS, RESEARCH_AT, CLASS_SUBJECTS, CLASS_PEERS, LOOKTHROUGH,
} from "../assets/js/pro/screen-samples.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}

const BOOK = INBOX_BOOK.book_id;
const CUTOFF = "2026-12-10T13:00:00Z";
const REVIEW = TEMPLATES.find((t) => t.id === "personal_risk_review").sections;
const render = (input, sections = REVIEW) => {
  const r = buildRevision(input);
  if (!r.ok) return { r };
  const model = previewModel(r.revision, defaultLayout(sections), { audience: "owner" });
  return { r, model, json: toJSON(model), csv: toCSV(model), html: toPrintHTML(model) };
};

/* ---------------- backwards compatibility ---------------- */
{
  const base = { book_id: BOOK, audience: "owner", currency: "USD", cutoff: CUTOFF, observed_at: CUTOFF, model: { id: "m", version: "1" },
    positions: [{ id: "x", status: "assessed", value: "10" }] };
  const a = buildRevision(base).revision, b = buildRevision({ ...base, attachments: [] }).revision;
  check("a revision without attachments keeps its digest (empty list = absent)", a.digest === b.digest && !("attachments" in a));
}

/* ---------------- #811 incident ---------------- */
const cb = createCaseBook();
for (const e of CASE_EVENTS) cb.ingest(e);
const caseId = cb.all()[0].id;
for (const d of CASE_DELIVERIES) await cb.deliver(caseId, { ...d.destination, send: async () => d.result }, { at: d.at, quiet: d.quiet });
cb.ack(caseId, "you", "2026-12-10T12:45:00Z");
cb.assign(caseId, "analyst-2", "you", "2026-12-10T12:46:00Z");
const inc = incidentAttachment(cb.reportSection(caseId), { book_id: BOOK });
{
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [inc] }));
  check("#811 incident: revision built and verifies", R.r.ok && verifyRevision(R.r.revision).ok, R.r);
  check("#811 incident: renders in the Incidents section", R.model.attachments.length === 1 && R.model.attachments[0].section === "incidents" && R.model.sections.some((s) => s.id === "incidents"));
  check("#811 PDF: original fire time and its evidence id", R.html.includes("10 Dec 2026, 10:00 UTC") && R.html.includes("ev_10_00"));
  check("#811 PDF: the change explanation (replacement after reorg, original time kept)", /Evidence replaced \(original time kept\)/.test(R.html) && R.html.includes("The network replaced the block it was in") && R.html.includes("ev_12_40"));
  check("#811 PDF: the monitoring gap stays after recovery", /Monitoring gap — nothing checked/.test(R.html) && R.html.includes("The source was out of date") && !R.html.includes("stale_source") && /interrupted 1 time/.test(R.html));
  check("#811 PDF: false recovery, reassignment and blocked delivery are listed", /false recovery/.test(R.html) && /analyst-2 \(by you\)/.test(R.html) && /Delivery to webhook/.test(R.html) && />Blocked</.test(R.html));
  check("#811 PDF: no stub line when a case is attached", !/Incidents recorded in this revision/.test(R.html));
  const rows = parseCSV(R.csv).filter((r) => r.record_type === "attachment_row");
  check("#811 CSV: one row per item with time, state, evidence and reason", rows.length === inc.rows.length && rows.some((r) => r.as_of === "2026-12-10T12:40:00Z" && r.reason === "reorg" && /evidence=ev_12_40/.test(r.detail)), rows.slice(0, 3));
  const j = JSON.parse(R.json);
  check("#811 JSON: the attachment travels whole", j.attachments?.[0]?.rows.length === inc.rows.length && j.attachments[0].kind === "incident");
  check("JSON and CSV seals verify with attachments", verifyExport(R.json).ok && verifyExport(R.csv).ok);
  check("attachments are part of the computed facts", computedFacts(R.model).includes(inc.id));
  // Tamper: edit one frozen row.
  const t = JSON.parse(JSON.stringify(R.r.revision)); t.attachments[0].rows[0].value = "edited";
  check("editing a frozen attachment breaks the revision digest", !verifyRevision(t).ok);
}

/* ---------------- refusals ---------------- */
{
  const bad = (patch) => buildRevision(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [{ ...inc, ...patch }] }));
  check("an attachment dated after the report cutoff is refused", bad({ as_of: "2026-12-11T00:00:00Z" }).error === "attachment_after_cutoff");
  check("a row dated after the cutoff is refused", bad({ rows: [{ label: "x", at: "2026-12-11T00:00:00Z" }] }).error === "attachment_row_after_cutoff");
  check("another book's section is refused", bad({ book_id: "bk_other" }).error === "attachment_other_book");
  check("an unknown kind is refused", bad({ kind: "score" }).error === "attachment_unknown_kind");
  check("an undated attachment is refused", bad({ as_of: "yesterday" }).error === "attachment_undated");
  check("an unknown row field (e.g. a computed total) is refused", bad({ rows: [{ label: "x", total: "1" }] }).error === "attachment_row_unknown_field");
  check("an empty attachment is refused", bad({ rows: [] }).error === "attachment_empty");
  check("duplicate ids are refused", buildRevision(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [inc, inc] })).error === "attachment_duplicate_id");
  check("a source route outside the site is dropped", buildRevision(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [{ ...inc, source_route: "//evil.test/x" }] })).revision.attachments[0].source_route === null);
}

/* ---------------- #813 protocol evidence ---------------- */
const dossier = buildDossier(DOSSIER_INPUT, { at: RESEARCH_AT });
const prot = protocolAttachment(evidenceSection(dossier, { cutoff: RESEARCH_AT }), { book_id: BOOK });
{
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [prot] }));
  check("#813 in a report, sources in dispute are withheld with the reason, and each parameter names its market", prot.rows.filter((r) => r.label === "Price source of syn-lend:dai").map((r) => `${r.state}|${r.reason}`).join() === "conflicting|Sources disagree,conflicting|Sources disagree" && prot.rows.find((r) => r.label === "Parameter Liquidation threshold, syn-lend:usdc")?.value === "0.90" && !prot.rows.some((r) => /Second lending pool/.test(r.label)));
  check("#813 protocol evidence: revision built, dated at the dossier cutoff", R.r.ok && prot.as_of === "2026-12-10T00:00:00Z");
  check("#813 renders in the appendix with its date and source route", R.model.attachments[0].section === "appendix" && /as of 10 Dec 2026, 00:00 UTC · from \/dashboard\/dossiers\/#protocol/.test(R.html));
  check("#813 stale assessment withheld; proposed threshold not in effect", prot.rows.some((r) => /Assessment as1/.test(r.label) && r.state === "withheld") && prot.rows.some((r) => r.state === "proposed" && r.reason === "Proposed — not in effect"));
  check("#813 TVL, available withdrawals, credit limits and debt are separate rows", ["TVL", "Available withdrawals", "Credit limits", "Debt outstanding"].every((l) => prot.rows.filter((r) => r.label === l).length === 1));
  check("#813 audit does not cover the current version; no safety claim", prot.rows.some((r) => r.state === "does_not_cover_current_version") && /not a general safety guarantee/.test(prot.notes.join(" ")) && !/\bsafe\b/i.test(JSON.stringify(prot.rows)));
  const row = (a, l) => a.rows.find((r) => r.label === l);
  check("#813 price sources, readings, contracts and controls are rows with their own dates", row(prot, "Utilization, syn-lend:weth").value === "83.3 %" && row(prot, "Utilization, syn-lend:weth").at === "2026-12-09T00:00:00Z" && /feed-B/.test(R.html) && row(prot, "Lending pool: timelock delay").value === "86400 seconds (24 hours)" && row(prot, "Price adapter: timelock delay").state === "none" && row(prot, "Lending pool: pause power").state === "unknown");
  check("#813 what sources dispute has no value in the report", ["Utilization, syn-lend:usdc", "Lending pool: multisig threshold"].every((l) => row(prot, l).value == null && row(prot, l).state === "withheld" && /disagree/.test(row(prot, l).reason)));
  const other = (k) => protocolAttachment(evidenceSection(buildDossier(DOSSIERS[k], { at: RESEARCH_AT }), { cutoff: RESEARCH_AT }), { book_id: BOOK });
  check("#813 a section of each family builds a revision and prints", Object.keys(DOSSIERS).every((k) => { const x = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [other(k)] })); return x.r.ok && x.html.includes(DOSSIERS[k].protocol); }));
  check("#813 a figure that does not apply says so, and is not unknown or zero", row(other("dex"), "Debt outstanding").state === "does_not_apply" && row(other("dex"), "Debt outstanding").value == null && row(other("dex"), "Available withdrawals").state === "unknown");
  check("#813 a dimension without evidence is named in the report", row(other("staking"), "Risk dimension: slashing conditions").reason === "No evidence");
  check("#813 conflicting TVL sources are listed", prot.rows.some((r) => r.state === "conflicting" && /100000000 vs 98000000/.test(r.value)));
}

{
  const later = buildDossier({ ...DOSSIER_INPUT, incidents: [{ title: "Oracle paused", at: "2026-09-01" }], deployments: [...DOSSIER_INPUT.deployments, { implementation: "0ximplC", effective_from: "2027-01-15" }],
    parameters: [...DOSSIER_INPUT.parameters, { name: "Liquidation threshold", value: "0.70", proposed_at: "2026-12-01", effective_at: "2027-01-01" }] }, { at: RESEARCH_AT });
  const a = protocolAttachment(evidenceSection(later, { cutoff: RESEARCH_AT }), { book_id: BOOK });
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [a] }));
  check("#813 a scheduled upgrade or parameter does not stop the report; its start is written out and marked not in effect",
    R.r.ok && /from 2027-01-15/.test(R.html) && /Scheduled — not in effect, starts 2027-01-01/.test(R.html) && a.rows.every((r) => r.at == null || r.at <= a.as_of), R.r.error);
  check("#813 the section lists each version with its interval, and the incidents", ["from 2026-01-01 to 2026-11-01", "from 2026-11-01 to 2027-01-15", "Oracle paused"].every((x) => R.html.includes(x)));
  check("#813 a figure whose sources disagree is withheld in the report too", a.rows.some((r) => r.label === "TVL" && r.value == null && r.state === "withheld"));
}

/* ---------------- #814 class sections ---------------- */
for (const k of Object.keys(CLASS_TEMPLATES)) {
  const s = classSection(CLASS_SUBJECTS[k], { cutoff: RESEARCH_AT });
  const a = classAttachment(s, { book_id: BOOK });
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [a] }));
  const shown = a.rows.find((r) => r.state !== "withheld");
  const withheld = a.rows.find((r) => r.state === "withheld");
  check(`#814 ${k}: one field with dated evidence, one withheld with its reason, both in the PDF`,
    R.r.ok && shown.evidence_id && shown.at && withheld.reason && R.html.includes(shown.evidence_id) && R.html.includes(withheld.reason.replace(/'/g, "&#39;")), { shown, withheld });
}
{
  const s = classSection(CLASS_SUBJECTS.stablecoin, { cutoff: RESEARCH_AT });
  const a = classAttachment(s, { book_id: BOOK, peers: comparePeers(CLASS_PEERS, { cutoff: RESEARCH_AT }) });
  check("#814 peers: comparable ranked, incompatible and not-yet-listed unranked with reasons, delisted marked",
    a.rows.filter((r) => r.state === "ranked" || /^delisted/.test(r.state || "")).length === 4 && a.rows.some((r) => r.label === "Peer D" && r.state === "delisted 2026-10-01")
    && a.rows.filter((r) => r.state === "unranked").map((r) => r.label).sort().join() === "Peer E,Peer F,Peer G");
  check("#814 no aggregate across classes", /No aggregate/.test(a.notes.join(" ")) && !a.rows.some((r) => /aggregate|average|total/i.test(r.label)));
  const rwa = classAttachment(classSection(CLASS_SUBJECTS.rwa, { cutoff: RESEARCH_AT }), { book_id: BOOK });
  check("#814 RWA: legal review, issuer claim and measurement keep separate states", ["legal_review", "issuer_claim", "measured"].every((st) => rwa.rows.some((r) => r.state === st)));
}

/* ---------------- #815 look-through ---------------- */
{
  const lt = lookThroughClaims(LOOKTHROUGH.shared.holdings, LOOKTHROUGH.shared.wrappers, LOOKTHROUGH.assets);
  const a = lookthroughAttachment(lt, { book_id: BOOK, at: RESEARCH_AT, waterfall: applyWaterfall(LOOKTHROUGH.tranches, LOOKTHROUGH.loss) });
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [a] }));
  check("#815 shared wrapper: ETH counted once with both paths; capacity shown once", R.r.ok && a.rows.filter((r) => /^ETH · principal/.test(r.label)).length === 1 && /via 2 path/.test(a.rows.find((r) => /^ETH/.test(r.label)).state) && a.rows.filter((r) => /Shared exit capacity/.test(r.label)).length === 1);
  check("#815 cycle is unresolved and the NAV conclusion withheld", a.rows.some((r) => r.state === "unresolved" && r.reason === "cycle") && a.rows.find((r) => /Net asset value/.test(r.label)).state === "withheld");
  check("#815 junior tranche exhausted before senior loss", a.rows.find((r) => r.label === "Tranche junior").state === "exhausted" && a.rows.find((r) => r.label === "Tranche senior").value === "50");
  const lt2 = lookThroughClaims(LOOKTHROUGH.claims.holdings, LOOKTHROUGH.claims.wrappers, LOOKTHROUGH.assets);
  const b = lookthroughAttachment(lt2, { book_id: BOOK, at: RESEARCH_AT, availability: availability(lt2.rows) });
  const v = (l) => b.rows.find((r) => r.label === l)?.value;
  check("#815 pending, receivable and restricted are never cash available now", v("Available now") === "2000" && v("Pending (not cash now)") === "4000" && v("Receivable (not cash now)") === "30" && v("Restricted (not cash now)") === "100");
  check("#815 inaccessible leg stops the conclusion in the report", b.rows.some((r) => r.reason === "leg_inaccessible") && b.rows.find((r) => /Net asset value/.test(r.label)).state === "withheld");
  const csv = parseCSV(render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [b] })).csv).filter((r) => r.record_type === "attachment_row");
  check("#815 CSV: units, path and kind are reconstructable row by row", csv.some((r) => /ETH · pending withdrawal/.test(r.detail) && r.value === "4000") && csv.some((r) => /Unresolved: pos → SYN/.test(r.detail)));
}

/* ---------------- what a recipient may see ---------------- */
{
  const lt = lookThroughClaims(LOOKTHROUGH.shared.holdings, LOOKTHROUGH.shared.wrappers, LOOKTHROUGH.assets);
  const look = lookthroughAttachment(lt, { book_id: BOOK, at: RESEARCH_AT });
  const flow = { id: "att_flow_x", kind: "flow_trace", book_id: BOOK, as_of: toIso(RESEARCH_AT), title: "Wallet flows traced to receipts", rows: [{ label: "2026-12-01 Swap: gave (AAA)", value: "731.25", state: "swap" }], notes: ["Amounts are token units."] };
  const incident = { ...inc, rows: [...inc.rows, { label: "Event: note", value: "call the client on Monday", state: "event" }, { label: "Person: member-one", state: "acknowledged" }, { label: "Person: member-two", state: "assigned" }, { label: "Delivery to ops-room", state: "delivered" }] };
  const input = attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [incident, look, flow] }), r = buildRevision(input);
  const files = (opts) => { const m = previewModel(r.revision, defaultLayout(REVIEW), opts); return { m, all: toJSON(m) + toCSV(m) + toPrintHTML(m) }; };
  const own = files({ audience: "owner" }), rec = files({ audience: "recipient" }), units = files({ audience: "recipient", restricted_fields: ["quantity"] }), none = files({ audience: "recipient", restricted_fields: ["value"] });
  const inside = ["call the client on Monday", "member-one", "member-two", "ops-room"], amounts = look.rows.map((x) => /^(\S+) units via/.exec(x.state || "")?.[1]).filter(Boolean);
  check("the owner's copy keeps the whole incident record and the look-through units", r.ok && inside.every((t) => own.all.includes(t)) && amounts.length > 0 && own.m.redactions.length === 0, [r, own.m?.redactions]);
  check("a recipient's PDF, CSV and JSON have no internal note, person or delivery address, and say how much was left out", !inside.some((t) => rec.all.includes(t)) && rec.m.redactions.length >= 4 && /withheld from this audience/.test(toPrintHTML(rec.m)), rec.m.redactions);
  check("the incident itself stays readable for the recipient", rec.m.attachments.find((x) => x.kind === "incident").rows.some((x) => /^Interruption/.test(x.label) || x.state === "event") && rec.m.attachments.length === 3);
  const shownLook = units.m.attachments.find((x) => x.kind === "lookthrough"), shownFlow = units.m.attachments.find((x) => x.kind === "flow_trace");
  check("withheld quantities are withheld in attached sections too: look-through units and flow amounts, paths kept", shownLook.rows.every((x) => !/^[\d.]+ units/.test(x.state || "")) && shownLook.rows.some((x) => /^units withheld, via \d+ path/.test(x.state || "")) && !units.all.includes("731.25") && shownFlow.rows[0].reason === "restricted", [shownLook.rows, shownFlow.rows]);
  check("withheld values take every attached figure, unit and note with them", none.m.attachments.every((x) => x.rows.every((y) => y.value == null && !/^[\d.]+ units/.test(y.state || "")) && x.notes.length === 0) && !none.all.includes("731.25"), none.m.attachments);
  check("the frozen revision is unchanged by what a reader may see", verifyRevision(r.revision).ok !== false && JSON.stringify(r.revision.attachments).includes("ops-room"));
}

/* ---------------- layout and hand-off ---------------- */
{
  const R = render(attachmentDraft({ book_id: BOOK, cutoff: CUTOFF, attachments: [prot] }), ["summary", "coverage", "methodology"]);
  check("a layout without the appendix leaves the section out and says so", R.model.attachments.length === 0 && R.model.omitted_sections.some((s) => s.id === "appendix"));
  const h = attachmentHandoff({ source: "research", route: "/dashboard/dossiers/", book_id: BOOK, cutoff: CUTOFF, attachments: [prot, inc] });
  check("hand-off is a valid report-handoff/1 for this book only", h.schema === "report-handoff/1" && h.view.book_id === h.input.book_id && Array.isArray(h.input.positions) && h.view.selected.length === 2);
  const printed = (label, value) => attachedRowText({ label, value, state: "retracted" }).value;
  check("printed rows: an id stays as stored, a rule and a known code are put in words", printed("Evidence retracted", "ev_10_00") === "ev_10_00" && printed("Contract", "aave_v3_ethereum") === "aave_v3_ethereum" &&
    printed("Original event", "health_factor_below") === "Health factor below" && printed("Liquidity", "source_outage") === "The source did not answer", [printed("Evidence retracted", "ev_10_00"), printed("Original event", "health_factor_below")]);
  check("toIso reads a date as the start of that UTC day", toIso("2026-12-10") === "2026-12-10T00:00:00Z" && toIso("2026-12-10T01:02:03Z") === "2026-12-10T01:02:03Z");
  const twice = attachmentHandoff({ source: "research", route: "/", book_id: BOOK, cutoff: CUTOFF, attachments: [prot] });
  check("the same section added twice has the same id (a duplicate is refused, not doubled)", twice.input.attachments[0].id === prot.id);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\npro-attachments: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
