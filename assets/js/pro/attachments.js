// assets/js/pro/attachments.js
// ----------------------------------------------------------------------------
// Turn a section built on another screen into a report attachment (#811,
// #813, #814, #815). The attachment is frozen into the report revision
// (revision.js, `attachments`): rows are the text the source screen showed,
// dated, with their evidence id and withholding reason. Nothing is recomputed
// in the report. Pure: no DOM, no network.
//
//   incidentAttachment(section, { book_id })          from alert-cases reportSection()
//   protocolAttachment(section, { book_id })          from dossier evidenceSection()
//   classAttachment(section, { book_id, peers })      from asset-sections classSection() (+ comparePeers())
//   lookthroughAttachment(lt, { book_id, at, availability, waterfall })   from exposure.js
//   attachmentFor(attachment, { audience, restricted, hideValues, redactions })   what one reader may see of it
//   attachmentDraft({ book_id, cutoff, attachments }) → revision input for a report draft
//   attachmentHandoff({ source, route, book_id, cutoff, attachments }) → report-handoff/1
// ----------------------------------------------------------------------------

import { sha256Hex } from "./canon.js";
import { controlText } from "./dossier.js";
import { codeText as words } from "./readable.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A date-only value is read as the start of that UTC day; anything else is passed through. */
export const toIso = (v) => (v == null ? null : DATE.test(String(v)) ? `${v}T00:00:00Z` : String(v));
const latest = (times) => times.filter(Boolean).map(toIso).sort().pop() || null;
const idFor = (kind, parts) => `att_${kind}_${sha256Hex(JSON.stringify(parts)).slice(0, 16)}`;

/** #811: the original event, the timeline, gaps, retraction or replacement, deliveries. */
export function incidentAttachment(s, { book_id }) {
  const rows = [
    { label: "Original event", value: s.rule_id, state: "fired", at: toIso(s.original_event.at), evidence_id: s.original_event.evidence_id },
    ...s.timeline.map((e) => ({ label: `Event: ${e.kind}`, value: e.note || null, state: e.kind, at: toIso(e.at), evidence_id: e.evidence_id || null, reason: e.reason || null })),
    ...s.unreported_gaps.map((g) => ({ label: "Monitoring gap — nothing checked", value: `${g.from} to ${g.to ?? "still open"}`, state: "not_monitored", at: toIso(g.from), reason: g.reason || null })),
    ...(s.retraction ? [{ label: "Evidence retracted", value: s.retraction.evidence_id || null, state: "retracted", at: toIso(s.retraction.at), reason: s.retraction.reason || null }] : []),
    ...(s.replacement ? [{ label: "Evidence replaced (original time kept)", value: `${s.replacement.replaces} → ${s.replacement.evidence_id || "replacement"}`, state: "replaced", at: toIso(s.replacement.at), evidence_id: s.replacement.evidence_id || null, reason: s.replacement.reason }] : []),
    ...(s.acknowledgment ? [{ label: "Acknowledged", value: s.acknowledgment.by, state: "acknowledged", at: toIso(s.acknowledgment.at) }] : []),
    ...s.assignments.map((a) => ({ label: "Assigned", value: `${a.to}${a.by ? ` (by ${a.by})` : ""}`, state: "assigned", at: toIso(a.at) })),
    ...s.deliveries.map((d) => ({ label: `Delivery to ${d.destination}`, value: null, state: d.outcome, at: toIso(d.at), reason: d.reason || null })),
  ].map(clean);
  const as_of = latest(rows.map((r) => r.at));
  return {
    id: idFor("incident", [book_id, s.case_id, as_of]), kind: "incident", book_id, as_of,
    title: `Incident ${s.case_id}: ${s.rule_id} on ${s.subject}`, source_route: "/dashboard/inbox/#cases", rows,
    notes: [...s.explanation, `Case state at ${as_of}: ${s.state}. ${s.delivered_count} delivery receipt(s) confirmed.`],
  };
}

/** #813: implementation, assessments, parameters (proposed is never effective), liquidity figures, audits, price sources, readings, contracts and controls, conflicts. */
export function protocolAttachment(s, { book_id }) {
  const L = s.liquidity || {};
  const rows = [
    { label: "Current implementation", value: s.implementation, state: s.implementation ? "current" : "unknown" },
    // A row's own time never lies after the section's. A later start is written out as text.
    ...s.deployments.map((x) => ({ label: `Implementation ${x.implementation}`, value: `from ${x.effective_from} to ${x.effective_to ?? "—"}`, state: x.state, at: x.state === "scheduled" ? null : toIso(x.effective_from), reason: x.state === "scheduled" ? "Scheduled — not in effect" : x.state === "conflicting" ? "Sources disagree" : null })),
    ...s.incidents.map((x) => ({ label: "Incident", value: x.title, state: x.state ?? "reported", at: toIso(x.at) })),
    ...s.assessments.map((a) => ({ label: `Assessment ${a.id} (${a.implementation})`, value: a.date, state: a.status, at: toIso(a.date), reason: a.reason || null })),
    ...s.parameters.map((p) => ({ label: `Parameter ${[p.name, p.market].filter(Boolean).join(", ")}`, value: p.value, state: p.state, at: toIso(p.state === "scheduled" ? p.proposed_at : p.effective_at || p.proposed_at),
      reason: p.state === "effective" ? null : p.state === "scheduled" ? `${p.label}, starts ${p.effective_at}` : p.label })),
    ...[["tvl", "TVL"], ["available_withdrawals", "Available withdrawals"], ["credit_limits", "Credit limits"], ["debt_outstanding", "Debt outstanding"]]
      .map(([k, label]) => ({ label, value: L[k] ?? null, state: L[k] != null ? "reported" : s.figures_not_applicable?.includes(k) ? "does_not_apply" : s.conflicts.some((c) => c.field === k) ? "withheld" : "unknown", reason: L[k] == null && s.conflicts.some((c) => c.field === k) ? "Sources disagree" : null })),
    ...s.audits.map((a) => ({ label: `Audit ${a.ref}`, value: a.date, state: a.covers_current ? "covers_current_version" : "does_not_cover_current_version", at: toIso(a.date) })),
    ...(s.oracles ?? []).map((o) => ({ label: `Price source of ${o.market}`, value: `${o.source}, from ${o.effective_from} to ${o.effective_to ?? "—"}`, state: o.state, at: o.state === "scheduled" ? null : toIso(o.effective_from), reason: o.state === "scheduled" ? "Scheduled — not in effect" : o.state === "conflicting" ? "Sources disagree" : null })),
    ...(s.measures ?? []).map((m) => ({ label: [words(m.dimension), m.market, m.detail].filter(Boolean).join(", "), value: m.value == null ? null : [m.value, m.unit].filter(Boolean).join(" "), state: m.state === "conflicting" ? "withheld" : m.state, at: toIso(m.at),
      reason: m.state === "conflicting" ? `Sources disagree: ${m.values.join(" vs ")}` : m.state === "before_current_version" ? "Measured before the current version" : null })),
    ...(s.contracts ?? []).map((c) => ({ label: `Contract: ${c.role}`, value: c.implementation === "unknown" || c.implementation === "not_applicable" ? null : c.implementation, state: c.proxy_pattern === "not_a_proxy" ? "not_a_proxy" : c.implementation === "unknown" ? "unknown" : "proxy", at: toIso(c.observed_at),
      reason: c.proxy_pattern === "unknown" ? "Not known whether it can be replaced" : null })),
    ...(s.controls ?? []).map((c) => ({ label: `${c.role}: ${words(c.facet).toLowerCase()}`, value: c.state === "value" ? controlText(c.facet, c) : null, state: c.state === "value" ? "reported" : c.state === "conflicting" ? "withheld" : c.state, at: toIso(c.observed_at), reason: c.state === "value" ? null : controlText(c.facet, c) })),
    ...(s.dimensions ?? []).filter((d) => d.contradicted || d.applicability === "unknown" || !d.has_evidence && d.applicability !== "not_applicable").map((d) => ({ label: `Risk dimension: ${words(d.id).toLowerCase()}`, value: null, state: d.contradicted ? "conflicting" : "unknown",
      reason: d.contradicted ? "Recorded as not applicable, but there is evidence for it" : d.applicability === "unknown" ? `Not known whether it applies${d.has_evidence ? "" : ", and no evidence"}` : "No evidence" })),
    ...(s.ownership_concentration ? [{ label: "Admin and ownership concentration", value: s.ownership_concentration.value ?? null, state: s.ownership_concentration.state, reason: s.ownership_concentration.reason ? words(s.ownership_concentration.reason) : null }] : []),
    ...s.conflicts.map((c) => ({ label: `Conflicting sources: ${c.field}`, value: c.values.join(" vs "), state: "conflicting" })),
  ].map(clean);
  return {
    id: idFor("protocol", [book_id, s.protocol, s.cutoff]), kind: "protocol_evidence", book_id, as_of: toIso(s.cutoff),
    title: `Protocol evidence: ${s.protocol}`, source_route: "/dashboard/dossiers/#protocol", rows,
    notes: [L.note, s.audits[0]?.note].filter(Boolean),
  };
}

/** #814: every template field shown with its dated evidence or withheld with its reason; peers ranked only when comparable. */
export function classAttachment(s, { book_id, peers = null }) {
  const rows = s.fields.map((f) => f.status === "shown"
    ? { label: f.field.replace(/_/g, " "), value: f.value, state: f.kind || "measured", at: toIso(f.at), evidence_id: f.evidence_id }
    : { label: f.field.replace(/_/g, " "), value: null, state: "withheld", at: toIso(f.at), evidence_id: f.evidence_id || null, reason: f.text });
  if (peers) {
    for (const r of peers.ranked) rows.push({ label: `Peer ${r.id}`, value: `rank ${r.rank} of ${peers.ranked.length}`, state: r.delisted ? `delisted ${r.delisted}` : "ranked" });
    for (const u of peers.unranked) rows.push({ label: `Peer ${u.id}`, value: null, state: "unranked", reason: u.reason.replace(/_/g, " ") + (u.detail ? ` (${u.detail})` : "") });
  }
  return {
    id: idFor("class", [book_id, s.subject, s.cutoff]), kind: "class_section", book_id, as_of: toIso(s.cutoff),
    title: `${s.label}: ${s.subject}`, source_route: "/dashboard/dossiers/#class", rows: rows.map(clean),
    notes: [`Model ${s.model}. Legal review, issuer claims and measurements are listed separately and never combined.`, ...(peers ? ["No aggregate across classes or methods is produced."] : [])],
  };
}

/** #815: leaf claims by asset and kind, availability split, unresolved legs, shared capacity, tranche losses. */
export function lookthroughAttachment(lt, { book_id, at, availability = null, waterfall = null }) {
  const rows = [
    ...lt.by_asset.map((a) => ({ label: `${a.asset} · ${a.kind.replace(/_/g, " ")}`, value: a.value, state: `${a.units} units via ${a.paths} path(s)` })),
    ...lt.unresolved.map((u) => ({ label: `Unresolved: ${u.path.join(" → ")}`, value: null, state: "unresolved", reason: u.reason })),
    ...lt.shared_capacity.map((c) => ({ label: `Shared exit capacity: ${c.wrapper}`, value: c.exit_per_day, state: `per day in ${c.asset}, shared by ${c.shared_by.join(", ")}`, reason: c.note })),
    ...(availability ? [["available_now", "Available now"], ["pending", "Pending (not cash now)"], ["receivable", "Receivable (not cash now)"], ["restricted", "Restricted (not cash now)"]]
      .map(([k, label]) => ({ label, value: availability[k], state: k })) : []),
    ...(waterfall ? waterfall.tranches.map((t) => ({ label: `Tranche ${t.id}`, value: t.loss, state: t.exhausted ? "exhausted" : "loss allocated", reason: `remaining principal ${t.remaining_principal}` })) : []),
    { label: "Net asset value (assessed legs only)", value: lt.nav, state: lt.conclusion, reason: lt.unresolved.length ? `${lt.unresolved.length} leg(s) unresolved and excluded` : null },
  ].map(clean);
  return {
    id: idFor("lookthrough", [book_id, at, lt.nav]), kind: "lookthrough", book_id, as_of: toIso(at),
    title: "Position look-through", source_route: "/dashboard/dossiers/#exposure", rows,
    notes: [availability?.note, "Each leaf claim is counted once, at the owner's share along each path."].filter(Boolean),
  };
}

const UNITS = /^\S+ units (via .+)$/;

/**
 * The attached section as one reader may see it. A row is text from another screen, so the report's field rules
 * are applied here, on the frozen row: `quantity` covers token amounts, `value` covers every figure and note.
 * Someone other than the owner never gets a case's internal notes, the people working on it or where alerts go.
 * Each thing left out is added to `redactions`.
 */
export function attachmentFor(a, { audience = "owner", restricted = new Set(), hideValues = false, redactions = [] } = {}) {
  const out = [], noAmounts = hideValues || restricted.has("quantity"), left = (i, what) => redactions.push(`${a.id}.${i}.${what}`);
  a.rows.forEach((row, i) => {
    const r = { ...row };
    if (audience !== "owner" && a.kind === "incident") {
      if (r.state === "acknowledged" || r.state === "assigned") { left(i, "person"); return; }
      if (/^Delivery to /.test(r.label)) { r.label = "Delivery"; left(i, "destination"); }
      if (/^Event: /.test(r.label) && r.value != null) { r.value = null; r.reason = "internal note withheld"; left(i, "note"); }
    }
    if (noAmounts && a.kind === "lookthrough" && UNITS.test(r.state || "")) { r.state = r.state.replace(UNITS, "units withheld, $1"); left(i, "quantity"); }
    if (hideValues || (noAmounts && a.kind === "flow_trace")) {
      if (r.value != null) left(i, hideValues ? "value" : "quantity");
      r.value = null; r.reason = "restricted";
    }
    out.push(r);
  });
  return { ...a, rows: out, ...(hideValues && { notes: [] }) };
}

function clean(r) {
  const o = {};
  for (const k of ["label", "value", "state", "at", "evidence_id", "reason"]) if (r[k] != null) o[k] = String(r[k]);
  return o;
}

/** Revision input for a report that carries attached sections and no positions of its own. */
export function attachmentDraft({ book_id, cutoff, attachments }) {
  return JSON.parse(JSON.stringify({
    book_id, audience: "owner", currency: "USD", cutoff: toIso(cutoff), observed_at: toIso(cutoff),
    model: { id: "attached-sections", version: "1.0.0" }, evidence: [], positions: [], scenarios: [],
    attachments,
  }));
}

export function attachmentHandoff({ source, route, book_id, cutoff, attachments }) {
  const input = attachmentDraft({ book_id, cutoff, attachments });
  const view = { source, route, book_id, cutoff: input.cutoff,
    selected: attachments.map((a) => ({ id: a.id, kind: "attached_section", label: a.title })), excluded: [] };
  return { schema: "report-handoff/1", view, input };
}
