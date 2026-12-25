// Peer-product comparison protocol: scoring, rater agreement, publication
// check and comparative-claim lint (#253). Protocol: docs/validation/benchmark-protocol.md.
//
// Pure and offline. The scorer turns retained, dated evidence for each
// product into a criterion table over a FROZEN cohort manifest (#245). It
// never collects anything: collection happens under the protocol's access
// rules, and only where a terms review permits it.
import { contentHash } from "./canonical.js";

export const PROTOCOL_VERSION = "benchmark-protocol/2-draft";
export const CRITERIA = Object.freeze([
  "coverage", "evidence_accessibility", "freshness", "replay", "warning_precision", "time_to_answer",
]);
export const CELL_STATES = Object.freeze(["assessed", "not_assessed", "not_applicable", "insufficient_data", "disputed"]);

// Rubric criteria: two raters label them independently (protocol section 4).
export const RUBRIC_CRITERIA = Object.freeze(["evidence_accessibility", "replay"]);

const HOUR = 3600000;
// A time in ms, or null. A date with no time counts as the end of that day, so "same day" never proves "before".
const at = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}(T.+(Z|[+-]\d{2}:\d{2}))?$/.test(s)) return null;
  const t = Date.parse(s.length === 10 ? `${s}T23:59:59.999Z` : s);
  return Number.isFinite(t) ? t : null;
};
/** True only when the terms review is dated and earlier than the collection. */
const termsReviewedFirst = (p) => {
  const r = at(p.terms_review?.recorded_at), c = at(p.collected_at);
  return r !== null && c !== null && r < c;
};

// ── exact ratio for cap-weighted coverage (no floats on money, per #163) ─────
const DEC_RE = /^(0|[1-9]\d*)(\.\d+)?$/;
function toScaled(s, scale = 6) {
  if (typeof s !== "string" || !DEC_RE.test(s)) throw new TypeError("cap weight must be an exact decimal string");
  const [i, f = ""] = s.split(".");
  return BigInt(i + (f + "0".repeat(scale)).slice(0, scale));
}
/** num/den as a decimal string with `dp` places, half-up. */
export function ratio(num, den, dp = 6) {
  if (den === 0n) return null;
  const f = 10n ** BigInt(dp);
  const q = (num * f * 2n + den) / (2n * den);
  const s = q.toString().padStart(dp + 1, "0");
  return `${s.slice(0, -dp)}.${s.slice(-dp)}`;
}
function median(xs) {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const cell = (state, extra = {}) => ({ state, ...extra });

/**
 * Score one product against the frozen cohort.
 *   cohort   { manifest_hash, date, subjects: [{ subject_id, cap_usd }] }
 *   product  { id, terms_review: { recorded_at, permitted: [criteria] } | null,
 *              collected_at, evidence: { <criterion>: ... },
 *              rater_reviews: { <rubric criterion>: { a, b, order, third_review } } }
 *   rules    { horizon_hours, min_events }   (fixed before collection)
 */
export function scoreProduct(cohort, product, rules) {
  const cells = {};
  const terms = product.terms_review;
  for (const c of CRITERIA) {
    if (!terms) { cells[c] = cell("not_assessed", { reason: "no_terms_review" }); continue; }
    if (!termsReviewedFirst(product)) { cells[c] = cell("not_assessed", { reason: "terms_review_not_before_collection" }); continue; }
    if (!Array.isArray(terms.permitted) || !terms.permitted.includes(c)) { cells[c] = cell("not_assessed", { reason: "terms_do_not_permit" }); continue; }
    const ev = product.evidence?.[c];
    if (ev === undefined) { cells[c] = cell("not_assessed", { reason: "no_evidence_retained" }); continue; }
    if (ev && ev.not_applicable) { cells[c] = cell("not_applicable", { reason: ev.not_applicable }); continue; }
    cells[c] = withRaters(SCORERS[c](cohort, product, ev, rules), product.rater_reviews?.[c]);
  }
  return { product: product.id, collected_at: product.collected_at, cells };
}

/**
 * Two raters' labels for a rubric cell: { a: { rater, labels }, b: { rater, labels }, order,
 * third_review: { rater, labels } | null }. While they disagree, the cell is disputed and shows no
 * value, until a third person has labelled every disputed item.
 */
function withRaters(c, r) {
  if (!r || c.state !== "assessed") return c;
  const ids = [r.a?.rater, r.b?.rater];
  if (ids.some((x) => typeof x !== "string" || !x) || ids[0] === ids[1]) return { ...c, raters: 1 };
  const g = raterAgreement(r.a.labels ?? {}, r.b.labels ?? {}, { order: r.order });
  if (!g.items) return { ...c, raters: 1 };
  const third = r.third_review;
  const settled = typeof third?.rater === "string" && !!third.rater && !ids.includes(third.rater) && g.disagreements.every((d) => r.order.includes(third.labels?.[d.item]));
  const rated = { raters: 2, agreement_rate: g.agreement_rate };
  if (!g.disagreements.length || settled) return { ...c, ...rated };
  return cell("disputed", { reason: "raters_disagree", ...rated, disputed_items: g.disagreements.map((d) => d.item), evidence_ref: c.evidence_ref });
}
const noItems = (ev) => cell("insufficient_data", { reason: "no_items", evidence_ref: ev.evidence_ref });

const SCORERS = {
  // ev: { rated: [subject_id], evidence_ref }
  coverage(cohort, _p, ev) {
    const ids = new Set(cohort.subjects.map((s) => s.subject_id));
    const rated = new Set(ev.rated.filter((s) => ids.has(s)));
    let num = 0n, den = 0n;
    for (const s of cohort.subjects) { const w = toScaled(s.cap_usd); den += w; if (rated.has(s.subject_id)) num += w; }
    return cell("assessed", {
      value: { entity_share: ratio(BigInt(rated.size), BigInt(ids.size)), cap_weighted_share: ratio(num, den), rated: rated.size, cohort: ids.size },
      evidence_ref: ev.evidence_ref,
    });
  },
  // ev: { items: [{ subject_id, signed_out_reachable, steps }], evidence_ref }
  evidence_accessibility(_c, _p, ev) {
    if (!ev.items.length) return noItems(ev);
    const reach = ev.items.filter((i) => i.signed_out_reachable);
    return cell("assessed", {
      value: { sampled: ev.items.length, reachable_signed_out: reach.length, share: ratio(BigInt(reach.length), BigInt(ev.items.length)), median_steps: median(reach.map((i) => i.steps)) },
      evidence_ref: ev.evidence_ref,
    });
  },
  // ev: { items: [{ subject_id, newest_observation_at }], evidence_ref } — age at collection (#247 latency)
  freshness(_c, p, ev) {
    if (!ev.items.length) return noItems(ev);
    // An unreadable time, or one after the collection, is no age: the item is undated, never the freshest.
    const ages = ev.items.map((i) => (Date.parse(p.collected_at) - Date.parse(i.newest_observation_at)) / HOUR).filter((h) => h >= 0);
    const undated = ev.items.length - ages.length;
    return cell("assessed", {
      value: { sampled: ev.items.length, undated, median_age_hours: median(ages), max_age_hours: ages.length ? Math.max(...ages) : null },
      evidence_ref: ev.evidence_ref,
    });
  },
  // ev: { requests: [{ subject_id, as_of_date, retrieved }], evidence_ref }
  replay(_c, _p, ev) {
    if (!ev.requests.length) return noItems(ev);
    const ok = ev.requests.filter((r) => r.retrieved).length;
    return cell("assessed", { value: { requested: ev.requests.length, retrieved: ok, share: ratio(BigInt(ok), BigInt(ev.requests.length)) }, evidence_ref: ev.evidence_ref });
  },
  // ev: { publishes_dated_history, warnings: [{ subject_id, t }], events: [{ subject_id, start }], evidence_ref }
  warning_precision(_c, _p, ev, rules) {
    if (!ev.publishes_dated_history) return cell("not_assessed", { reason: "no_dated_history_published" });
    const H = rules.horizon_hours * HOUR;
    const hits = ev.warnings.filter((w) => ev.events.some((e) => e.subject_id === w.subject_id && Date.parse(e.start) > Date.parse(w.t) && Date.parse(e.start) - Date.parse(w.t) <= H)).length;
    const counts = { warnings: ev.warnings.length, followed_by_event: hits, events: ev.events.length, horizon_hours: rules.horizon_hours };
    if (!Number.isInteger(rules.min_events) || ev.events.length < rules.min_events) {
      return cell("insufficient_data", { counts, reason: "below_min_events", evidence_ref: ev.evidence_ref });
    }
    if (!ev.warnings.length) return cell("insufficient_data", { counts, reason: "no_warnings", evidence_ref: ev.evidence_ref });
    return cell("assessed", { value: { ...counts, precision: ratio(BigInt(hits), BigInt(ev.warnings.length)) }, evidence_ref: ev.evidence_ref });
  },
  // ev: { sessions: [{ question, seconds, success }], evidence_ref }
  time_to_answer(_c, _p, ev) {
    if (!ev.sessions.length) return noItems(ev);
    const ok = ev.sessions.filter((s) => s.success);
    return cell("assessed", {
      value: { sessions: ev.sessions.length, succeeded: ok.length, median_seconds: median(ok.map((s) => s.seconds)) },
      evidence_ref: ev.evidence_ref,
    });
  },
};

/**
 * Two raters' rubric items (item -> label). Agreement rate plus the recorded
 * resolution rule: disagreements resolve to the more conservative label from
 * `order` (first = most conservative), and the cell is marked disputed until
 * a third review is recorded.
 */
export function raterAgreement(a, b, { order }) {
  const items = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const disagreements = [];
  const resolved = {};
  for (const k of items) {
    if (a[k] === b[k]) { resolved[k] = a[k]; continue; }
    const pick = [a[k], b[k]].filter((x) => x !== undefined).sort((x, y) => order.indexOf(x) - order.indexOf(y))[0] ?? null;
    resolved[k] = pick;
    disagreements.push({ item: k, a: a[k] ?? null, b: b[k] ?? null, resolved: pick, rule: "most_conservative_pending_third_review" });
  }
  return { items: items.length, agreed: items.length - disagreements.length, agreement_rate: items.length ? ratio(BigInt(items.length - disagreements.length), BigInt(items.length), 4) : null, disagreements, resolved };
}

/** Full comparison table over a frozen cohort, with a reproducible hash. */
export function comparisonTable(cohort, products, rules) {
  const table = {
    protocol: PROTOCOL_VERSION,
    cohort: { manifest_hash: cohort.manifest_hash, date: cohort.date, size: cohort.subjects.length },
    rules,
    products: products.map((p) => scoreProduct(cohort, p, rules)).sort((x, y) => (x.product < y.product ? -1 : 1)),
  };
  return { ...table, table_hash: contentHash(table) };
}

/**
 * Publication rule (#253): publishable only if every assessed figure traces
 * to retained evidence, cohort and date are shown, limitations and
 * not-assessed cells are included, unfavourable results are not dropped, a
 * terms review exists for every product and came before its collection, two
 * raters labelled the rubric cells, the text itself passes
 * publishedTextProblems, and the owner approved this exact table.
 * Otherwise the result stays internal, with the reasons.
 */
export function publicationCheck(table, { retained_evidence, published_cells, limitations, owner_approval, terms_reviews, published_text }) {
  const reasons = [];
  const have = new Set(retained_evidence);
  const { table_hash, ...body } = table;
  if (contentHash(body) !== table_hash) reasons.push("table_hash_mismatch");
  for (const p of table.products) {
    if (!terms_reviews.includes(p.product)) reasons.push(`no_terms_review:${p.product}`);
    if (Object.values(p.cells).some((v) => v.reason === "terms_review_not_before_collection")) reasons.push(`terms_review_not_before_collection:${p.product}`);
    for (const [c, v] of Object.entries(p.cells)) {
      if (v.state === "assessed" && !have.has(v.evidence_ref)) reasons.push(`untraced:${p.product}.${c}`);
      if (RUBRIC_CRITERIA.includes(c) && v.state === "assessed" && v.raters !== 2) reasons.push(`no_second_rater:${p.product}.${c}`);
      if (!published_cells.includes(`${p.product}.${c}`)) reasons.push(`omitted:${p.product}.${c}`);
    }
  }
  if (!table.cohort.manifest_hash || !table.cohort.date) reasons.push("cohort_not_shown");
  if (!limitations || !limitations.length) reasons.push("no_limitations");
  if (!owner_approval || !owner_approval.by || !owner_approval.at) reasons.push("no_owner_approval");
  else {
    if (owner_approval.table_hash !== table_hash) reasons.push("approval_for_another_table");
    const t = at(owner_approval.at);
    if (t === null || table.products.some((p) => !(t > at(p.collected_at)))) reasons.push("approval_not_after_collection");
  }
  if (typeof published_text !== "string" || !published_text.trim()) reasons.push("no_published_text");
  else reasons.push(...publishedTextProblems(published_text, { table, limitations }));
  return { publishable: reasons.length === 0, status: reasons.length ? "internal_only" : "publishable", reasons };
}

// ── comparative-claim lint ───────────────────────────────────────────────────
// A comparative claim about other products must carry a link to a comparison
// record, written as [comparison: cmp_<id>] or data-comparison-record="cmp_<id>".
const PEER = String.raw`(?:competitors?|other (?:[a-z-]+ )?(?:tools|products|platforms|providers|services|scor(?:es|ing)[a-z ]*)|peers?|alternatives|rivals?|anyone else|the rest of the market)`;
const COMPARATIVE = [
  new RegExp(String.raw`\b(?:better|faster|fresher|cheaper|more (?:accurate|complete|transparent|reliable|comprehensive|up[- ]to[- ]date)|outperform\w*|beats?|superior to|ahead of)\b[^.<\n]{0,60}\b(?:than|over|vs\.?|versus)?\s*[^.<\n]{0,40}\b${PEER}`, "i"),
  new RegExp(String.raw`\bunlike\s+${PEER}`, "i"),
  new RegExp(String.raw`\b(?:the only|first and only|#1|number one|industry[- ]leading|best[- ]in[- ]class|market[- ]leading)\b[^.<\n]{0,60}\b(?:risk|scor|rating|platform|tool|product)`, "i"),
];
const RECORD = /\[comparison:\s*(cmp_[a-z0-9_-]+)\]|data-comparison-record="(cmp_[a-z0-9_-]+)"/gi;

/** What a registry entry (docs/validation/comparison-records.json) lacks. Site copy may link only a complete one. */
export function comparisonRecordProblems(r) {
  const p = [];
  if (!/^cmp_[a-z0-9_-]+$/.test(r?.id ?? "")) p.push("id");
  if (!/^sha256:[0-9a-f]{64}$/.test(r?.table_hash ?? "")) p.push("table_hash");
  if (!/^sha256:[0-9a-f]{64}$/.test(r?.cohort?.manifest_hash ?? "")) p.push("cohort.manifest_hash");
  if (at(r?.cohort?.date) === null) p.push("cohort.date");
  if (!r?.owner_approval?.by || at(r?.owner_approval?.at) === null) p.push("owner_approval");
  if (at(r?.published_at) === null) p.push("published_at");
  else if (at(r?.owner_approval?.at) > at(r.published_at)) p.push("published_before_approval");
  if (r?.withdrawn_at != null) p.push("withdrawn");
  return p;
}


// Template and HTML comments never render, so they are blanked before linting.
// Newlines are kept, so reported line numbers still match the file.
const COMMENTS = /\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}|<!--[\s\S]*?-->/g;
const blankComments = (text) => text.replace(COMMENTS, (m) => m.replace(/[^\n]/g, " "));

/**
 * `records` is the registry of published comparisons. A link counts only when
 * its id is a complete entry there; with no registry, no link counts.
 */
export function lintComparativeClaims(text, { file = "<text>", records = [] } = {}) {
  const known = new Set(records.filter((r) => comparisonRecordProblems(r).length === 0).map((r) => r.id));
  const out = [];
  blankComments(text).split("\n").forEach((line, i) => {
    const links = [...line.matchAll(RECORD)].map((m) => (m[1] ?? m[2]).toLowerCase());
    if (links.length && links.every((id) => known.has(id))) return;
    for (const re of COMPARATIVE) {
      const m = line.match(re);
      if (m) { out.push({ file, line: i + 1, claim: m[0].slice(0, 120), ...(links.length ? { unknown_records: links.filter((id) => !known.has(id)) } : {}) }); break; }
    }
  });
  return out;
}

// Wording no published comparison may use, whatever the cells say (#253).
const ASSURANCE = /\b(?:guarantee[sd]?|risk[- ]free|always (?:right|correct|accurate)|never (?:wrong|fails?)|(?:will|cannot|can't) (?:default|fail))\b/i;

/**
 * Problems in the text of a comparison: it must name the cohort date and
 * manifest, repeat every limitation, and make no superiority claim and no
 * guarantee. A comparative claim is refused even with a record link, because
 * a superiority claim cannot be checked against the measured cells.
 */
export function publishedTextProblems(text, { table, limitations }) {
  const p = [], flat = blankComments(text).replace(/\s+/g, " ");
  if (!table.cohort.date || !flat.includes(table.cohort.date)) p.push("text_without_cohort_date");
  if (!table.cohort.manifest_hash || !flat.includes(table.cohort.manifest_hash)) p.push("text_without_cohort_hash");
  (limitations || []).forEach((l, i) => { if (!flat.includes(String(l).replace(/\s+/g, " ").trim())) p.push(`text_without_limitation:${i + 1}`); });
  if (COMPARATIVE.some((re) => re.test(flat))) p.push("text_with_superiority_claim");
  if (ASSURANCE.test(flat)) p.push("text_with_guarantee");
  return p;
}
