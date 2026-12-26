// assets/js/pro/scheduled-draft.js
// ----------------------------------------------------------------------------
// A draft that a schedule prepared (#782). The server knows its period, book
// and template and holds no figures, so the report is built here from figures
// saved on this device. Used by the Worker (what a schedule may name), the
// report-periods page and the Reports page. Pure: no page, no requests.
//
//   layoutId(sections)             a saved section order as a template id, or null when it is not allowed
//   templateOf(id)                 → { id, label, sections, scenarios, own } | null
//   withScenarios(sections, input) the sections, with the scenarios a multi-wallet book brings
//   layoutOf(draft)                the section order of a saved report
//   figuresFor(drafts, prepared)   → { inside, other }   saved figures of the draft's book, newest first, one per book;
//                                  sample pages and reports without positions are never figures
//   beforeClose(source, prepared)  → { days, early }    whole days from the figures to the end of the period; early: nearer its start
//   buildScheduled(prepared, source, { inside })   a new draft for the library
// ----------------------------------------------------------------------------

import { draftFromView, TEMPLATES } from "./library.js";
import { SECTION_IDS } from "./revision.js";
import { periodOf } from "./periods.js";

/** The book of a schedule that is not for a client: the member's own. */
export const PERSONAL = "personal";
// A client's book has a server id (a UUID). Figures under one are never taken for the member's own book.
const CLIENT_BOOK = /^bk_[0-9a-f]{8}-[0-9a-f-]{27}$/;
// The books of the sample pages (screen-samples.js, flow-sample.js, sample.js); test/client-work.mjs checks they match.
const SAMPLE_BOOKS = ["bk_sample", "bk_ex104"];

// A layout is spelled out in the id, so a schedule stores it where it stores a built-in template's id.
const OWN = "layout/1:";
const REQUIRED = TEMPLATES.find((t) => t.id === "blank").sections;

export function layoutId(sections) {
  const ok = Array.isArray(sections) && sections.length <= SECTION_IDS.length && new Set(sections).size === sections.length
    && sections.every((s) => SECTION_IDS.includes(s)) && REQUIRED.every((s) => sections.includes(s));
  return ok ? OWN + sections.join(",") : null;
}

export function templateOf(id) {
  const built = TEMPLATES.find((t) => t.id === id);
  if (built) return { ...built, own: false };
  if (typeof id !== "string" || !id.startsWith(OWN)) return null;
  const sections = id.slice(OWN.length).split(",");
  return layoutId(sections) === id ? { id, label: "Your own layout", sections, scenarios: [], own: true } : null;
}

/** A book of several wallets with scenarios shows them after its loans. */
export function withScenarios(sections, input) {
  const i = sections.indexOf("loans");
  return input?.wallet_scope && input.scenarios?.length && i >= 0 && !sections.includes("scenarios") ? sections.toSpliced(i + 1, 0, "scenarios") : sections;
}

export function layoutOf(draft) {
  const sections = draft?.layout?.sections;
  return Array.isArray(sections) ? sections.filter((s) => s !== "notes" || draft.layout.notes_enabled !== false) : null;
}

const bounds = (p) => { const end = Date.parse(p.cutoff); return { end, start: Date.parse(periodOf(end - 1, p.cadence, p.tz).cutoff) }; };

export function beforeClose(source, prepared) {
  const { start, end } = bounds(prepared), at = Date.parse(source.input.cutoff);
  return { days: Math.floor((end - at) / 864e5), early: at - start < end - at };
}

export function figuresFor(drafts, prepared) {
  const { start, end } = bounds(prepared);
  const mine = (id) => (prepared.book_id === PERSONAL ? typeof id === "string" && !CLIENT_BOOK.test(id) && !SAMPLE_BOOKS.includes(id) : id === prepared.book_id);
  const at = (d) => Date.parse(d.input.cutoff);
  const rows = drafts.filter((d) => d.input && Array.isArray(d.input.positions) && d.input.positions.length > 0 && Number.isFinite(at(d)) && mine(d.input.book_id)).sort((a, b) => at(b) - at(a));
  const newest = (list) => [...new Map(list.slice().reverse().map((d) => [d.input.book_id, d])).values()].sort((a, b) => at(b) - at(a));
  return { inside: newest(rows.filter((d) => at(d) > start && at(d) <= end)), other: newest(rows.filter((d) => !(at(d) > start && at(d) <= end))) };
}

/** Figures of a closed period make a dated historical report, never a current one.
 *  Figures and their exclusions carry over with their own date. Notes, approval and history of the earlier report do not. */
export function buildScheduled(prepared, source, { inside }) {
  const t = templateOf(prepared.template_id);
  if (!t) return null;
  const input = { ...JSON.parse(JSON.stringify(source.input)), notes: [], parent_revision: null, ...(inside && { mode: "historical" }) };
  const draft = draftFromView({ source: "schedule", route: "/dashboard/report-periods/", book_id: input.book_id, cutoff: input.cutoff, selected: source.scope?.subjects || [], excluded: source.scope?.excluded || [] },
    { template: t.id, name: `${t.label} · ${inside ? prepared.period_key : input.cutoff.slice(0, 10)}` });
  return { ...draft, template_id: t.id, input, layout: { sections: t.own ? t.sections.slice() : withScenarios(t.sections.slice(), input), notes_enabled: t.sections.includes("notes"), ...(inside && { settings: { period: prepared.period_key } }) } };
}
