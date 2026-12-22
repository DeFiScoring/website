// assets/js/pro/news-impact.js
// ----------------------------------------------------------------------------
// Map a disputed claim to affected holdings and carry corrections (#855).
// Pure: no DOM, no network, and no inference: nothing here starts a model
// call, and an article change only marks what needs review.
//
//   affectedHoldings(book, subject, at)          → holdings reached through time-bounded edges, each once
//   applyClaim(claim, book, at)                  → effective vs proposed impacts; HF moves only on an admitted fact
//   sideBySide(statement, observation)           → issuer statement next to the independent observation, labelled
//   applyCorrection(records, correction)         → drafts flagged, approved versions linked, restricted replay revoked
//   incidentState({ claims, book, at })          → the portfolio incident view, or the no-news state
//   newsIncidentAttachment(view, { book_id })    → a dated Pro report section
//
// book: { holdings: [{ id, label, value: "d", kind, protocol_hf?: "d" }],
//         edges: [{ from, to, valid_from, valid_to? }] }   subject → … → holding id
// claim: { claim_id, subject, kind: issuer_change|rumor|editorial|proposal|onchain_fact,
//          status: proposed|effective|retracted, admitted: bool, deterministic: bool,
//          effect?: { price_factor: "d" }, independent_evidence, dissent: [..], observed_at }
// ----------------------------------------------------------------------------

import { sha256Hex } from "./canon.js";

const live = (e, at) => e.valid_from <= at && (!e.valid_to || at < e.valid_to);
const S = 10n ** 18n;
const dec = (x) => { if (typeof x !== "string" || !/^-?\d+(\.\d+)?$/.test(x)) return null; const neg = x[0] === "-"; const [i, f = ""] = (neg ? x.slice(1) : x).split("."); const v = BigInt(i) * S + BigInt((f + "0".repeat(18)).slice(0, 18)); return neg ? -v : v; };
const str = (v, dp = 2) => { const neg = v < 0n; let a = neg ? -v : v; const u = 10n ** BigInt(18 - dp); a = (a + u / 2n) / u; const s = a.toString().padStart(dp + 1, "0"); return `${neg ? "-" : ""}${s.slice(0, -dp)}.${s.slice(-dp)}`; };

/**
 * Holdings that look through to `subject` at `at`, with every path. A holding
 * reached by two paths is listed once, and its value is counted once.
 */
export function affectedHoldings(book, subject, at) {
  const edges = book.edges.filter((e) => live(e, at));
  const ids = new Set(book.holdings.map((h) => h.id));
  const paths = new Map();
  const walk = (node, path) => {
    if (path.length > 12 || path.slice(0, -1).includes(node)) return;
    if (ids.has(node)) { if (!paths.has(node)) paths.set(node, []); paths.get(node).push(path); return; }
    for (const e of edges.filter((x) => x.from === node)) walk(e.to, [...path, e.to]);
  };
  walk(subject, [subject]);
  const holdings = book.holdings.filter((h) => paths.has(h.id)).map((h) => ({ ...h, paths: paths.get(h.id) }));
  const total = holdings.reduce((s, h) => s + (dec(h.value) ?? 0n), 0n);
  return { subject, at, holdings, exposure_value: str(total), counted_once: true };
}

/** Only an admitted, deterministic, effective fact changes a valuation or a protocol HF. */
export function applyClaim(claim, book, at) {
  const reach = affectedHoldings(book, claim.subject, at);
  const changes = claim.status === "effective" && claim.admitted === true && claim.deterministic === true && claim.kind !== "rumor" && claim.kind !== "editorial";
  const factor = dec(claim.effect?.price_factor ?? "1");
  const rows = reach.holdings.map((h) => {
    const before = dec(h.value);
    const after = changes && factor !== null ? (before * factor) / S : before;
    const hf = h.protocol_hf ? dec(h.protocol_hf) : null;
    return {
      holding: h.id, label: h.label, paths: h.paths.map((p) => p.join(" → ")),
      value_before: str(before), value_after: str(after),
      hf_before: hf === null ? null : str(hf, 4), hf_after: hf === null ? null : str(changes && factor !== null ? (hf * factor) / S : hf, 4),
    };
  });
  const why = changes ? "Admitted, deterministic and in effect." : claim.kind === "rumor" || claim.kind === "editorial" ? `A ${claim.kind} never changes a valuation or a health factor.`
    : claim.status !== "effective" ? `${claim.status[0].toUpperCase()}${claim.status.slice(1)}, not in effect.` : "Not an admitted deterministic fact.";
  return { claim_id: claim.claim_id, applied: changes, reason: why, effective_impacts: changes ? rows : [], proposed_impacts: changes ? [] : rows, exposure_value: reach.exposure_value };
}

/** The issuer statement next to the independent observation. Gaps are labelled, never filled. */
export function sideBySide(statement, observation) {
  const side = (x, who) => {
    if (!x) return { who, state: "absent", label: "No source", value: null };
    if (x.text_denied) return { who, state: "withheld", label: "Text withheld: no right to show it", value: x.value ?? null, window: x.window || null, at: x.at || null };
    return { who, state: x.confirmed ? "confirmed" : "unconfirmed", label: x.confirmed ? "Confirmed" : "Unconfirmed figure", value: x.value ?? null, window: x.window || null, at: x.at || null, text: x.text || null };
  };
  const a = side(statement, "Issuer statement"), b = side(observation, "Independent observation");
  const notes = [];
  if (a.window && b.window && a.window !== b.window) notes.push(`Different time windows: ${a.window} vs ${b.window}. Not compared as one figure.`);
  return { rows: [a, b], notes };
}

/**
 * A correction: affected drafts are flagged for review, approved historical
 * versions are left unchanged and linked to a dated correction record, and
 * assistant results built from restricted material are revoked from replay.
 */
export function applyCorrection(records, correction) {
  const hit = (r) => (r.claim_ids || []).includes(correction.claim_id);
  const out = records.map((r) => {
    if (!hit(r)) return r;
    if (r.type === "draft") return { ...r, needs_review: true, correction_ids: [...(r.correction_ids || []), correction.correction_id] };
    if (r.type === "approved_version") return { ...r, correction_links: [...(r.correction_links || []), { correction_id: correction.correction_id, at: correction.at, note: "Correction issued after this version was approved. The version itself is unchanged." }] };
    if (r.type === "assistant_result") {
      if (correction.restricted || r.uses_restricted) return { ...r, replay: "revoked", revoked_at: correction.at, revoked_reason: correction.restricted ? "source restricted by the correction" : "built from restricted material" };
      return { ...r, correction_ids: [...(r.correction_ids || []), correction.correction_id] };
    }
    return r;
  });
  const record = { correction_id: correction.correction_id, claim_id: correction.claim_id, at: correction.at, affected: records.filter(hit).map((r) => r.id).sort(), lawful_record: !correction.erase_required };
  return { records: out, record, inference_calls: 0 };
}

/** The portfolio incident view. With no admitted news the monitoring and deterministic reports stay usable. */
export function incidentState({ claims = [], book, at }) {
  const admitted = claims.filter((c) => c.admitted);
  if (!admitted.length) {
    return { state: "no_news", message: "No admitted news for this book. Monitoring and deterministic reports are unaffected.", monitoring: "running", deterministic_reports: "usable", incidents: [], inference_calls: 0 };
  }
  const incidents = admitted.map((c) => ({
    claim_id: c.claim_id, subject: c.subject, kind: c.kind, status: c.status, observed_at: c.observed_at,
    independent_evidence: c.independent_evidence ?? 0, dissent: c.dissent || [], challenge: c.challenge || null,
    impact: applyClaim(c, book, at),
  }));
  return { state: "incidents", incidents, monitoring: "running", deterministic_reports: "usable", inference_calls: 0 };
}

/** An article change marks the incidents that cite it for review. It never starts inference. */
export function onArticleChanged(view, article_id) {
  const marked = view.incidents.filter((i) => (i.sources || []).includes(article_id)).map((i) => i.claim_id);
  return { marked_for_review: marked, inference_calls: 0 };
}

const NEWS_REPORT_ROUTE = "/dashboard/dossiers/#news";
const evidenceRow = (item) => ({ label: item.title, state: "admitted evidence", at: item.first_observed_at, evidence_id: item.item_id, reason: item.attribution ?? null, value: null });

/** Recheck stored dossier rows against current export rights without modifying the frozen draft. */
export function reviewNewsReportSection(section, admittedEvidence) {
  if (section.kind !== "news_incident" || section.source_route !== NEWS_REPORT_ROUTE) return section;
  const byId = new Map(admittedEvidence.map((item) => [item.item_id, item]));
  const rows = section.rows.flatMap((row) => {
    const item = byId.get(row.evidence_id);
    return item && row.state === "admitted evidence" && row.label === item.title && row.at === item.first_observed_at ? [evidenceRow(item)] : [];
  });
  const withheld = rows.length < section.rows.length;
  return {
    ...section,
    rows: rows.length ? rows : [{ label: "No news evidence cleared for redistribution", state: "withheld", at: section.as_of }],
    notes: withheld ? ["Some rows lack current redistribution permission or individual evidence references. Open News impact to build a new section."] : [],
  };
}

/** A dated Pro report section for the incident view (report attachment kind `news_incident`). */
export function newsIncidentAttachment(view, { book_id, at, comparison = null, evidence = [] }) {
  const rows = [];
  for (const i of view.incidents || []) {
    rows.push({ label: `Claim ${i.claim_id} on ${i.subject}`, value: null, state: `${i.kind}, ${i.status}`, at: i.observed_at, reason: `${i.independent_evidence} independent observation(s)${i.dissent.length ? `; dissent: ${i.dissent.join("; ")}` : ""}` });
    for (const r of [...i.impact.effective_impacts.map((x) => ({ ...x, eff: true })), ...i.impact.proposed_impacts.map((x) => ({ ...x, eff: false }))]) {
      rows.push({ label: `${r.eff ? "Effective" : "Proposed — not applied"}: ${r.label}`, value: r.eff ? r.value_after : r.value_before, state: r.eff ? "effective" : "proposed", at: i.observed_at, reason: r.eff ? null : i.impact.reason });
    }
    rows.push({ label: "Exposure through all paths (each holding once)", value: i.impact.exposure_value, state: "exposure", at: i.observed_at });
  }
  for (const s of comparison?.rows || []) rows.push({ label: s.who, value: s.value, state: s.label, at: s.at || null, reason: s.window ? `window ${s.window}` : null });
  for (const item of evidence) rows.push(evidenceRow(item));
  if (!rows.length) rows.push({ label: "No admitted news", value: null, state: "no_news", at, reason: view.message || null });
  const clean = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])));
  return {
    id: `att_news_incident_${sha256Hex(JSON.stringify([book_id, at, clean.map((r) => r.label)])).slice(0, 16)}`,
    kind: "news_incident", book_id, as_of: at, title: "News and corrections affecting this book", source_route: NEWS_REPORT_ROUTE, rows: clean,
    notes: ["Only admitted, deterministic facts in effect change a valuation or a health factor. Proposed impacts are shown, not applied.", ...(view.message ? [view.message] : []), ...(comparison?.notes || [])],
  };
}
