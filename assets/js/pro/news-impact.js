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
import { itemTimes } from "./news-sources.js";
import { asKnown, groupByOrigin } from "./claim-groups.js";

const parseWhen = (value) => Date.parse(itemTimes({ first_observed_at: value }).first_observed_at);
const EFFECTIVE_KINDS = new Set(["issuer_change", "onchain_fact"]);
const S = 10n ** 18n;
const dec = (x) => { if (typeof x !== "string" || !/^-?\d+(\.\d{1,18})?$/.test(x)) return null; const neg = x[0] === "-"; const [i, f = ""] = (neg ? x.slice(1) : x).split("."); const v = BigInt(i) * S + BigInt(f.padEnd(18, "0")); return neg ? -v : v; };
const str = (v, dp = 2) => { const neg = v < 0n; let a = neg ? -v : v; const u = 10n ** BigInt(18 - dp); a = (a + u / 2n) / u; const s = a.toString().padStart(dp + 1, "0"); return `${neg ? "-" : ""}${s.slice(0, -dp)}.${s.slice(-dp)}`; };

/**
 * Holdings that look through to `subject` at `at`, with every path. A holding
 * reached by two paths is listed once, and its value is counted once. The walk
 * continues through a holding, so a loan backed by a held vault share is found.
 * An edge whose dates cannot be read, or one id with two values, makes the
 * result partial.
 */
export function affectedHoldings(book, subject, at) {
  const cutoff = parseWhen(at);
  const edges = new Map();
  const undatedFrom = new Set();
  for (const edge of book.edges) {
    if (!Number.isFinite(parseWhen(edge.valid_from)) || (edge.valid_to != null && !Number.isFinite(parseWhen(edge.valid_to)))) undatedFrom.add(edge.from);
    if (!(parseWhen(edge.valid_from) <= cutoff) || (edge.valid_to != null && !(cutoff < parseWhen(edge.valid_to)))) continue;
    if (!edges.has(edge.from)) edges.set(edge.from, new Set());
    edges.get(edge.from).add(edge.to);
  }
  const byId = new Map();
  for (const holding of book.holdings) {
    const seen = byId.get(holding.id);
    byId.set(holding.id, seen && dec(seen.value) !== dec(holding.value) ? { ...seen, value: null } : seen ?? holding);
  }
  const paths = new Map();
  let truncated = false, undated = false;
  const walk = (node, path) => {
    if (path.slice(0, -1).includes(node)) return;
    if (path.length > 12) { truncated = true; return; }
    if (undatedFrom.has(node)) undated = true;
    if (byId.has(node)) { if (!paths.has(node)) paths.set(node, []); paths.get(node).push(path); }
    for (const next of edges.get(node) || []) walk(next, [...path, next]);
  };
  if (Number.isFinite(cutoff)) walk(subject, [subject]);
  const holdings = [...byId.values()].filter((h) => paths.has(h.id)).map((h) => ({ ...h, paths: paths.get(h.id) }));
  const total = holdings.reduce((s, h) => s + (dec(h.value) ?? 0n), 0n);
  const unpriced = holdings.filter((h) => dec(h.value) === null).map((h) => h.id);
  const coverage = !Number.isFinite(cutoff) ? "unavailable" : unpriced.length || truncated || undated ? "partial" : "complete";
  return { subject, at, holdings, exposure_value: coverage !== "unavailable" && (!holdings.length || unpriced.length < holdings.length) ? str(total) : null,
    coverage, unpriced, counted_once: true };
}

/** Only an admitted, deterministic, effective fact changes a valuation or a protocol HF. */
export function applyClaim(claim, book, at) {
  const reach = affectedHoldings(book, claim.subject, at);
  const cutoff = parseWhen(at);
  const factor = dec(claim.effect?.price_factor);
  const dated = parseWhen(claim.observed_at) <= cutoff && parseWhen(claim.effective_at) <= cutoff;
  const changes = claim.status === "effective" && claim.admitted === true && claim.deterministic === true && EFFECTIVE_KINDS.has(claim.kind)
    && dated && factor !== null && factor > 0n;
  const rows = reach.holdings.map((h) => {
    const before = dec(h.value);
    const after = changes && before !== null ? (before * factor) / S : before;
    const hf = dec(h.protocol_hf);
    const hfAfter = changes && hf !== null && h.hf_sensitive_subject === claim.subject ? (hf * factor) / S : hf;
    return {
      holding: h.id, label: h.label, wallet: h.wallet_alias ?? null,
      paths: h.paths.map((path) => path.map((node) => book.node_labels?.[node] ?? node).join(" → ")),
      value_before: before === null ? null : str(before), value_after: after === null ? null : str(after),
      hf_before: hf === null ? null : str(hf, 4), hf_after: hfAfter === null ? null : str(hfAfter, 4),
    };
  });
  const why = changes ? "Admitted, deterministic and in effect." : claim.kind === "rumor" || claim.kind === "editorial" ? `A ${claim.kind} never changes a valuation or a health factor.`
    : claim.status === "proposed" ? "Proposed, not in effect." : claim.status !== "effective" ? "Claim is not in effect."
    : !dated ? "Observation or effective date is unknown or after this cutoff."
    : "No admitted deterministic valuation change is available.";
  return { claim_id: claim.claim_id, applied: changes, reason: why, effective_impacts: changes ? rows : [], proposed_impacts: changes ? [] : rows,
    exposure_value: reach.exposure_value, coverage: reach.coverage, unpriced: reach.unpriced };
}

/** The issuer statement next to the independent observation. Gaps are labelled, never filled. */
export function sideBySide(statement, observation) {
  const side = (x, who) => {
    if (!x) return { who, state: "absent", label: "No source", value: null };
    const figure = x.confirmed ? "Confirmed" : "Unconfirmed figure";
    const status = x.text_denied ? "Text withheld: no right to show it" : figure;
    return { who, state: x.text_denied ? "withheld" : x.confirmed ? "confirmed" : "unconfirmed", label: status, figure,
      value: x.value ?? null, window: x.window || null, at: x.at || null, published_at: x.published_at ?? null,
      first_observed_at: x.first_observed_at ?? null, text: x.text_denied ? null : x.text || null };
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
  if (!correction.correction_id || !correction.claim_id || !Number.isFinite(parseWhen(correction.at))) throw new TypeError("A correction needs a claim, reference and valid date");
  const hit = (r) => (r.claim_ids || []).includes(correction.claim_id);
  const link = (r, note) => [...(r.correction_links || []), { correction_id: correction.correction_id, at: correction.at, note }];
  const out = records.map((r) => {
    if (!hit(r) || r.correction_ids?.includes(correction.correction_id) || r.correction_links?.some((c) => c.correction_id === correction.correction_id)) return r;
    if (r.type === "draft") return { ...r, needs_review: true, correction_ids: [...(r.correction_ids || []), correction.correction_id] };
    if (r.type === "approved_version") return { ...r, correction_links: link(r, "Correction issued after this version was approved. The version itself is unchanged.") };
    if (r.type === "assistant_result") {
      if (correction.restricted || correction.erase_required || r.uses_restricted || r.replay === "revoked") {
        const reason = r.uses_restricted ? "built from restricted material" : "source rights withdrawn";
        return { ...r, replay: "revoked", revoked_at: r.revoked_at ?? correction.at, revoked_reason: r.revoked_reason ?? reason,
          correction_ids: [...(r.correction_ids || []), correction.correction_id] };
      }
      return { ...r, correction_ids: [...(r.correction_ids || []), correction.correction_id], correction_links: link(r, "Permitted result linked to the dated correction.") };
    }
    return r;
  });
  const record = { correction_id: correction.correction_id, at: correction.at, lawful_record: !correction.erase_required,
    ...(correction.erase_required ? { affected: [] } : { claim_id: correction.claim_id, affected: records.filter(hit).map((r) => r.id).sort() }) };
  return { records: out, record, inference_calls: 0 };
}

/** The portfolio incident view. With no admitted news the monitoring and deterministic reports stay usable. */
export function incidentState({ claims = [], book, at, evidence }) {
  const known = evidence && new Set(asKnown(evidence, at).current || []);
  const admitted = claims.filter((c) => c.admitted && parseWhen(c.observed_at) <= parseWhen(at)
    && (!known || c.sources?.length && c.sources.every((id) => known.has(id))));
  if (!admitted.length) {
    return { state: "no_news", message: "No admitted news for this book. Monitoring and deterministic reports are unaffected.", monitoring: "running", deterministic_reports: "usable", incidents: [], inference_calls: 0 };
  }
  const incidents = admitted.map((c) => ({
    claim_id: c.claim_id, subject: c.subject, kind: c.kind, status: c.status, observed_at: c.observed_at, effective_at: c.effective_at ?? null,
    sources: c.sources || [],
    independent_evidence: evidence ? groupByOrigin(evidence.filter((r) => c.sources.includes(r.report_id))).independent_observations : c.independent_evidence ?? 0,
    dissent: c.dissent || [], challenge: c.challenge || null,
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
  const notes = ["Only admitted, deterministic facts in effect change a valuation or a health factor. Proposed impacts are shown, not applied.", ...(view.message ? [view.message] : []), ...(comparison?.notes || [])];
  return {
    id: `att_news_incident_${sha256Hex(JSON.stringify([book_id, at, clean, notes])).slice(0, 16)}`,
    kind: "news_incident", book_id, as_of: at, title: "News and corrections affecting this book", source_route: NEWS_REPORT_ROUTE, rows: clean,
    notes,
  };
}
