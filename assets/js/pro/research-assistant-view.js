// assets/js/pro/research-assistant-view.js
// ----------------------------------------------------------------------------
// View model for /dashboard/research-assistant/ (#806). Pure functions: no DOM,
// no network, no storage, no AI. The server runs the scenario
// (docs/data-contracts/portfolio-risk-v1.md); this file turns the stored run
// into claims in fixed wording, each citing the figure it came from.
//
// explain() returns the packet and claim shapes of worker/lib/risk/explanation-eval.js,
// so test/research-assistant-page.mjs checks every answer with the real checkDraft().
// ----------------------------------------------------------------------------

import { esc } from "./export.js";
import { freeze, verifyClaims, verifyRun } from "./research-assistant-verify.js";
import { cmp, figure, missingText, POSITION } from "./stress-lab-view.js";

export const FALLS = Object.freeze(["0.15", "0.20", "0.25"]);
export const DEFAULTS = Object.freeze({ fall: "0.15", asset: "all", detail: "short" });
const TEMPLATE = { template_id: "price_shock", template_version: 1 };
const FACT_METRICS = ["total_exposure_before", "affected_exposure", "value_change", "total_exposure_after"];

const pct = (f) => figure(f, "fraction").replace(/\.00%$/, "%");
export const when = (iso) => String(iso).slice(0, 16).replace("T", " ") + " UTC";
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const nameOf = (labels, id) => labels?.[id] || id;

/* ---------- the question ---------- */

const known = (l) => /^ast_/.test(l.underlying_id || "");
// One position can look through to several assets: count positions, not rows.
const positions = (rows) => new Set(rows.map((r) => r.position_id)).size;

/** What the look-through holds: the assets a price fall can be applied to, and every gap in it. */
export function askable(lookthrough) {
  const labels = Object.fromEntries((lookthrough?.nodes || []).filter((n) => n.type === "asset").map((n) => [n.id, n.label || n.id]));
  // Two assets may share a label. A question has to say which one it is about.
  const shared = Object.values(labels).filter((l, i, all) => all.indexOf(l) !== i);
  for (const [id, l] of Object.entries(labels)) if (shared.includes(l)) labels[id] = `${l} (id ending ${id.slice(-6)})`;
  const legs = lookthrough?.legs || [];
  const ids = (rows) => [...new Set(rows.filter(known).map((l) => l.underlying_id))];
  const slim = (l) => ({ position_id: l.position_id, path: l.path, status: l.status });
  return {
    labels, all: ids(legs),
    assets: ids(legs.filter((l) => l.value != null)).map((id) => ({ id, label: nameOf(labels, id) })).sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)),
    // No request can name these, so the server neither moves nor lists them. Their value is in the totals.
    unidentified: positions(legs.filter((l) => !known(l) && l.value != null)),
    // Missing from every total, whichever holding is asked about.
    unvalued: legs.filter((l) => l.value == null).map(slim),
    // In the totals at a price that is out of date.
    stale: legs.filter((l) => l.value != null && l.status === "stale").map(slim),
    // Kept as one item, never split: what their collateral is made of is not known here.
    loans: legs.filter((l) => l.lending && l.value != null && known(l)).map((l) => ({ ...slim(l), underlying_id: l.underlying_id })),
    old_links: (lookthrough?.flags || []).includes("stale_relationships"),
    run_id: lookthrough?.run?.run_id ?? null,
    // What a stored run is checked against before any of it is shown.
    frozen: freeze(legs),
  };
}

export function questionText(q, labels) {
  const what = q.asset === "all" ? "every holding with a known asset" : nameOf(labels, q.asset);
  return `What changes if the price of ${what} falls ${pct(q.fall)}?`;
}

/** The body for POST /api/v1/scenarios/run. Unpriced assets are named too, so the server lists them as left out. */
export function requestFor(q, portfolio, held) {
  return { ...TEMPLATE, subject: { type: "portfolio", id: portfolio },
    parameters: { direction: "down", magnitude: q.fall, asset_ids: q.asset === "all" ? held.all : [q.asset] } };
}

/* ---------- the answer ---------- */

/** A stored run this page can explain: one downward price shock on this portfolio, asked with these inputs. */
export function matches(run, q, portfolio, held) {
  const s = run?.shocks?.length === 1 ? run.shocks[0] : null, want = requestFor(q, portfolio, held).parameters;
  return !!s && s.template?.id === TEMPLATE.template_id && run.subject?.type === "portfolio" && run.subject.id === portfolio
    && s.parameters?.direction === "down" && cmp(s.parameters.magnitude?.value ?? "-1", want.magnitude) === 0
    && !s.parameters.recovery && [...(s.parameters.asset_ids || [])].sort().join() === [...want.asset_ids].sort().join()
    && FACT_METRICS.every((m) => run.results?.some((r) => r.metric === m && r.value != null));
}

/**
 * { evidence, claims } for one run, or null when a needed figure is missing.
 * No figure is computed here: every number is a string the server returned, or
 * a count of the rows it returned.
 */
export function explain(run, held) {
  const by = Object.fromEntries((run.results || []).map((r) => [r.metric, r]));
  if (FACT_METRICS.some((m) => by[m]?.value == null)) return null;
  const magnitude = run.shocks[0].parameters.magnitude.value, at = run.as_of;
  const row = (e) => `${e.position_id}|${(e.path || []).join(">")}`;
  // The fall could not be applied to these, but their value is in the totals.
  const unclear = (run.excluded || []).filter((e) => e.reason === "lending_fields_do_not_reconcile");
  const listed = (run.excluded || []).filter((e) => !unclear.includes(e)), seen = new Set(listed.map(row));
  const left = [...listed, ...held.unvalued.filter((e) => !seen.has(row(e)))];
  const moved = run.affected.filter((a) => cmp(a.shocked_value ?? a.value ?? "0", "0") !== 0);
  const debt = run.assumptions.some((a) => a.key === "debt_held_constant");
  // Loans on another token than the ones asked about. That token may itself be made from one of them.
  const asked = new Set(run.shocks[0].parameters.asset_ids), loans = (held.loans || []).filter((l) => !asked.has(l.underlying_id));
  const none = !moved.length, unknown = none && unclear.length + loans.length > 0;
  const partial = left.length + unclear.length + loans.length + held.unidentified > 0;
  const caveat = partial ? "partial_coverage" : undefined;
  const passages = {}, claims = [];
  const metric = (m, text) => {
    const quantity = { value: by[m].value, unit: by[m].unit, timestamp: at, method: `price_shock@1:${m}` };
    passages[m] = { label: m, quantity, ...(caveat ? { caveat } : {}) };
    claims.push({ id: "c_" + m, cites: [m], ...quantity, caveats: caveat ? [caveat] : [], kind_label: "Computed", text });
  };
  const note = (id, kind_label, assertion, text, detail) => {
    passages[id] = { label: id, supports: [assertion], detail };
    claims.push({ id: "c_" + id, cites: [id], kind: "qualitative", assertion, caveats: [], kind_label, text });
  };
  const usd = (m) => figure(by[m].value, "USD");
  const holding = (e) => { const id = (e.path || [])[0]; return !id || id === "unresolved" ? "a holding with an unknown asset" : nameOf(held.labels, id); };
  // The first three by name, then how many more.
  const names = (rows, why = () => "") => {
    const all = [...new Map(rows.map((e) => [e.position_id, holding(e) + why(e)])).values()];
    return all.slice(0, 3).join(", ") + (all.length > 3 ? ` and ${all.length - 3} more` : "");
  };
  const valued = left.length ? " among the holdings that could be valued" : "";
  const applied = unclear.length || loans.length || held.unidentified ? " where the fall could be applied" : valued;
  if (unknown) {
    // Nothing moved only because the effect is not known: no computed line may suggest it is zero.
  } else if (none) {
    metric("affected_exposure", `No holding is affected, so this fall changes nothing${applied}.`);
  } else {
    metric("value_change", `The change in value would be ${usd("value_change")}${applied}.`);
    metric("total_exposure_after", `The total would go to ${usd("total_exposure_after")}${valued}.`);
    metric("total_exposure_before", `The total before the fall is ${usd("total_exposure_before")}${valued}.`);
    const n = plural(positions(moved), "holding", "holdings");
    metric("affected_exposure", `${usd("affected_exposure")}${debt ? " after debt" : ""} is exposed to the fall, in ${n}.`);
  }
  note("assumption", "Assumption", "stated_fall", `Each named asset falls ${pct(magnitude)} at the same time, with no recovery within ${run.horizon.value} ${run.horizon.unit}. This is a stated figure, not a forecast.`,
    [["Fall", pct(magnitude)], ["Horizon", `${run.horizon.value} ${run.horizon.unit}`], ["Recovery", "None assumed"]]);
  if (debt) {
    note("debt", "Assumption", "debt_unchanged", "Where you have borrowed against a holding, the fall applies to all of the collateral and the debt stays the same."
      // With nothing left after debt there is no share to speak of.
      + (moved.every((a) => a.shocked_value == null || cmp(a.value, "0") > 0) ? " The loss is a larger share of what you own there." : ""),
      moved.filter((a) => a.shocked_value != null).map((a) => [`${holding(a)}, collateral`, figure(a.shocked_value, "USD")]));
  }
  if (unclear.length) {
    const n = positions(unclear);
    note("unclear", "Evidence gap", "effect_unknown", `The effect could not be worked out for ${plural(n, "holding", "holdings")}, because the collateral and debt on record do not add up: ${names(unclear)}. Any total here includes ${n === 1 ? "it" : "them"} unchanged.`,
      unclear.map((e) => [holding(e), `${figure(e.value, "USD")} after debt, on record`]));
  }
  if (loans.length) {
    const n = positions(loans);
    note("loans", "Evidence gap", "loan_not_split", `The fall was not applied to ${plural(n, "loan", "loans")} on other collateral: ${names(loans)}. If that collateral is made from the asset you asked about, the loss is larger. Asking about every holding covers ${n === 1 ? "it" : "them"}.`,
      [["Loans left as they are", String(n)]]);
  }
  if (left.length) {
    const n = positions(left);
    note("excluded", "Evidence gap", "left_out", `${plural(n, "holding is", "holdings are")} left out because no usable value was found: ${names(left, (e) => (POSITION[e.status] ? ` (${POSITION[e.status]})` : ""))}. Any total here does not include ${n === 1 ? "it" : "them"}.`,
      left.map((e, i) => [`Left out ${i + 1}`, missingText({ evidence: "value", path: e.path, status: e.status }, held.labels)]));
  }
  if (held.unidentified) {
    note("unidentified", "Evidence gap", "not_identified", `Part of ${plural(held.unidentified, "holding", "holdings")} could not be matched to a known asset, so the fall was not applied there. Any total here includes that part unchanged, and its price may be out of date.`,
      [["Not fully matched", String(held.unidentified)]]);
  }
  if (held.stale.length) {
    const n = positions(held.stale);
    note("stale", "Evidence gap", "stale_price", // An opaque part loses its price status in the look-through, so with one present the count is a minimum.
      `${held.unidentified ? "At least " : ""}${plural(n, "holding uses", "holdings use")} a price that is out of date: ${names(held.stale)}. Any total here includes ${n === 1 ? "it" : "them"}.`, [["Out-of-date prices", String(n)]]);
  }
  if (held.old_links) {
    note("old_links", "Evidence gap", "old_links", "Some records of what a token is made of are out of date, so the split between assets may have changed.", [["Token records", "Marked out of date by the look-through"]]);
  }
  return { evidence: { passages, restrictions: [] }, claims, none, partial, unknown, debt,
    required_facts: Object.keys(passages).map((p) => ({ id: p, passage: p, ...(passages[p].caveat ? { caveat: passages[p].caveat } : {}) })) };
}

/** Escaped text with each amount kept on one line, so a minus sign is never left behind. */
const amounts = (s) => esc(s).replace(/−?\$\d[\d,]*(?:\.\d+)?/g, (m) => `<span class="ra-n">${m}</span>`);

// "#" is escaped: the colour check reads an issue number after it as a colour.
const LIMIT = {
  "co-movement between classes (each listed class moves by the same stated fraction)": "Assets that would move by different amounts",
  "second-order propagation to other subjects (\u0023520)": "Knock-on effects on other protocols or portfolios",
  "liquidations or forced sales triggered by the shock": "Liquidations or forced sales set off by the fall. If you have borrowed against these holdings, the loss could be larger",
};

export const UNVERIFIED = Object.freeze({ state: "unverified", title: "No answer could be made", detail: "The stored calculation did not pass the check against your portfolio data, so no figure is shown." });

/** What the page and the copy for a person both show, so they cannot differ. */
function parts(run, x, opts) {
  const source = [["Holdings as of", when(run.as_of)], ["Run", run.run_id], ["Price snapshot", run.inputs?.snapshot_ids?.join(", ") || "not stated"], ["Asset registry", run.inputs?.registry_version || "not stated"]];
  return {
    evidence: (c) => {
      const p = x.evidence.passages[c.cites[0]];
      return p.quantity ? [["Figure on record", `${p.quantity.value} ${p.quantity.unit}`], ["Method", p.quantity.method], ...source] : [...p.detail, ...source];
    },
    out: opts.input_run?.positions_changed_since === true,
    by: Object.fromEntries(run.results.map((r) => [r.metric, figure(r.value, r.unit)])),
    limits: [...run.not_modelled.filter((t) => LIMIT[t]).map((t) => LIMIT[t]), "Interest, fees and trading costs"],
  };
}

/** The version of the fixed wording. Raise it when explain() says something differently. */
export const WORDING_VERSION = "research-assistant-wording/2";

/** The question a stored run answers, or null when this page could not have asked it. */
export function questionOf(run, portfolio, held) {
  const p = run?.shocks?.[0]?.parameters, ids = p?.asset_ids || [];
  return [{ fall: p?.magnitude?.value, asset: "all" }, { fall: p?.magnitude?.value, asset: ids[0] }].find((q) => q.fall && q.asset && matches(run, q, portfolio, held)) ?? null;
}

/**
 * One answer as data: what the page shows, for the server to keep when a member
 * asks for a review. Null when the answer may not be shown.
 */
export function answerRecord(run, held, q, opts = {}) {
  const x = explain(run, held);
  if (!x || [...verifyRun(run, held.frozen), ...verifyClaims(x, run, held.labels)].length) return null;
  const { evidence, out, limits } = parts(run, x, opts);
  return { question: questionText(q, held.labels), as_of: run.as_of, partial: x.partial, changed_since: out, limits, disclaimer: run.disclaimer,
    statements: x.claims.map((c) => ({ id: c.id, kind: c.kind_label, text: c.text, evidence: evidence(c) })) };
}

const CHANGED = "Your holdings changed after this calculation’s inputs were made. Read the figures as past values.";
const FIXED = "Fixed wording from a stored calculation. No AI wrote this.";

/* ---------- what a reviewer decided (#806) ---------- */

/** reviews: the member's challenges of this run, newest first; null when reviews are not offered. */
const decided = (reviews, outcome) => (reviews || []).filter((r) => r.decision?.outcome === outcome);
const withheldBy = (reviews) => decided(reviews, "not_supported")[0] ?? null;
/** The statement as it is to be read now: a reviewer's wording replaces the first one. */
const rewordedBy = (reviews, id) => decided(reviews, "reworded").find((r) => r.decision.statement_id === id)?.decision ?? null;

/**
 * A plain-text copy of one answer for a person to check, or null when the answer may not be shown.
 * The page saves it on the device; nothing is sent. dispute: { claim, note } names what looks wrong.
 */
export function reviewCopy(run, held, q, opts = {}, dispute = {}) {
  const x = explain(run, held);
  if (withheldBy(opts.reviews) || !x || [...verifyRun(run, held.frozen), ...verifyClaims(x, run, held.labels)].length) return null;
  const { evidence, out, limits } = parts(run, x, opts), done = (opts.reviews || []).filter((r) => r.decision);
  // A token name or a note is one line of text: it cannot add a line that looks like part of the answer.
  const line = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  const picked = x.claims.findIndex((c) => c.id === dispute.claim);
  return [
    "DeFi Scoring research assistant: copy of an answer, for a person to check",
    `${done.length ? "A DeFi Scoring reviewer has checked this answer. The result is below." : "Nobody has reviewed this answer."} This file was saved on the asker's device and was not sent to anyone.`,
    "It can be edited after saving. To confirm a figure, look up the run in the account it came from.",
    "",
    `Question: ${line(questionText(q, held.labels))}`,
    `Holdings as of: ${when(run.as_of)}`,
    FIXED,
    ...(out ? [CHANGED] : []),
    ...(x.partial ? ["Partial: some of the portfolio could not be worked out."] : []),
    "",
    `Looks wrong to the asker: ${picked < 0 ? "not stated which statement" : `statement ${picked + 1}`}`,
    `Asker's note: ${line(dispute.note || "").slice(0, NOTE_MAX) || "none"}`,
    "",
    ...x.claims.flatMap((c, i) => [`${i + 1}. [${c.kind_label}] ${line(c.text)}`, ...(rewordedBy(opts.reviews, c.id) ? [`   Corrected by a reviewer: ${line(rewordedBy(opts.reviews, c.id).corrected_text)}`] : []), ...evidence(c).map(([k, val]) => `   ${line(k)}: ${line(val)}`), ""]),
    ...done.flatMap((r) => [`Review on ${when(new Date(r.decision.decided_at).toISOString())}: ${line(OUTCOME_TEXT[r.decision.outcome])} ${line(r.decision.explanation)}`, ""]),
    "What could make this wrong:",
    ...limits.map((t) => `- ${t}`),
    "",
    line(run.disclaimer),
    "",
  ].join("\n");
}
export const NOTE_MAX = 500;

export const OUTCOME_TEXT = Object.freeze({
  stands: "Checked by a person: the answer stands.",
  reworded: "Corrected by a person: one statement was reworded.",
  not_supported: "Withdrawn by a person: the evidence does not support this answer.",
  insufficient_evidence: "Checked by a person: the evidence is not enough to decide.",
});
const STATE_TEXT = { received: "Waiting for a reviewer.", in_review: "A reviewer is checking it.", withdrawn: "You took this back. The copy sent for review was erased.", expired: "Nobody checked this in time. The copy sent for review was erased." };
const day = (ms) => when(new Date(ms).toISOString());

/** The member's own requests for this answer, with each decision. */
export function reviewsHtml(reviews, claims = []) {
  if (!reviews?.length) return "";
  const about = (id) => { const n = claims.findIndex((c) => c.id === id); return n < 0 ? "The whole answer" : `Statement ${n + 1}`; };
  return `<h3 class="pr-h3">Your requests for a check</h3><ul class="pr-list" data-reviews>${reviews.map((r) => `<li data-review="${esc(r.decision?.outcome ?? r.state)}">
      <p><strong>${esc(about(r.decision?.statement_id ?? r.statement_id))}</strong>, sent ${esc(day(r.sent_at))}</p>
      <p class="pr-state">${esc(r.decision ? OUTCOME_TEXT[r.decision.outcome] : STATE_TEXT[r.state])}</p>
      ${r.decision ? `<p>${esc(r.decision.explanation)}</p><p class="pr-muted">Decided ${esc(day(r.decision.decided_at))} on run ${esc(r.evidence.run_id)}. ${r.model_revision ? `Model: ${esc(r.model_revision)}.` : `Fixed wording ${esc(r.wording_version)}, no AI model.`}</p>` : ""}
      ${["received", "in_review"].includes(r.state) ? `<button type="button" class="pr-btn" data-act="take-back" data-id="${esc(r.id)}">Take back this request</button>` : ""}</li>`).join("")}</ul>`;
}

const sendHtml = () => `<div data-send><p>DeFi Scoring can have a person check it. They see the question, every statement with its evidence, the names and values of your holdings shown there, and your note. They do not see your name, email or wallet address. You can take the request back until it is decided.</p>
      <label class="ra-opt"><input type="checkbox" id="ra-share"> <span>I agree to show this answer to a reviewer</span></label>
      <button type="button" class="pr-btn" data-act="send">Send for a check</button>
      <p class="pr-muted" id="ra-send-status" role="status"></p></div>`;

/** The form under an answer. Without a review service nothing receives a challenge, and it says so. */
const challengeHtml = (claims, sent, reviews) => `<div id="ra-reviews">${reviewsHtml(sent, claims)}</div><details data-challenge><summary class="ra-summary">Something looks wrong?</summary>
      ${reviews ? "" : `<p>Save a copy of this answer and give it to someone qualified whom you trust. It holds the question, each statement and its evidence.</p>
      <p class="pr-muted">Nothing is sent, and DeFi Scoring does not review it. The file shows figures from your portfolio.</p>`}
      <label class="pr-label" for="ra-dispute">Which statement?</label>
      <select class="pr-input" id="ra-dispute"><option value="">I am not sure</option>${claims.map((c, i) => `<option value="${esc(c.id)}">${i + 1}. ${esc(c.text)}</option>`).join("")}</select>
      <label class="pr-label" for="ra-note">What looks wrong? (optional${reviews ? "" : ", saved only in the file"})</label>
      <textarea class="pr-input" id="ra-note" rows="3" maxlength="${NOTE_MAX}"></textarea>
      ${reviews ? `${sendHtml()}<p>Or save a copy on this device for someone you trust. It shows figures from your portfolio, and nothing is sent.</p>` : ""}
      <button type="button" class="pr-btn" data-act="copy">Save a copy to check</button>
      <p class="pr-muted" id="ra-copy-status" role="status"></p></details>`;

/** opts: { detail, sample, input_run, already_stored, reviews, accepting }. accepting false: earlier reviews count, a new one cannot be sent. */
export function answerHtml(run, held, q, opts = {}) {
  const x = explain(run, held);
  if (!x) return stateHtml({ state: "error", title: "No answer could be made", detail: "The stored run is missing a figure, so none is shown." });
  if ([...verifyRun(run, held.frozen), ...verifyClaims(x, run, held.labels)].length) return stateHtml(UNVERIFIED);
  const no = withheldBy(opts.reviews);
  if (no) return stateHtml({ state: "withheld", title: "Withheld after a check by a person", detail: `The evidence does not support this answer, so its figures are not shown. ${no.decision.explanation}` });
  const { evidence, by, out, limits } = parts(run, x, opts);
  const kv = (rows) => `<dl class="pr-kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
  return `<div data-answer="${x.unknown ? "unknown" : x.none ? "none" : x.partial ? "partial" : "complete"}">
    ${opts.sample ? `<p><span class="pr-sample">Sample answer</span> Invented holdings.</p>` : ""}
    <p class="ra-q">${esc(questionText(q, held.labels))}</p>
    <p class="pr-muted" data-label>${FIXED}</p>
    <p><strong>Holdings as of:</strong> ${esc(when(run.as_of))}</p>
    ${out ? `<p class="pr-warn" data-stale>${CHANGED}</p>` : ""}
    ${x.partial ? `<p class="pr-state pr-state--warn">Partial: some of the portfolio could not be worked out</p>` : ""}
    <ul class="pr-list" data-claims>${x.claims.map((c) => `<li data-claim="${esc(c.cites[0])}"><p class="ra-kind">${esc(c.kind_label)}</p>${rewordedBy(opts.reviews, c.id) ? `<p class="ra-claim">${amounts(rewordedBy(opts.reviews, c.id).corrected_text)}</p><p class="pr-muted" data-corrected>Corrected by a reviewer on ${esc(day(rewordedBy(opts.reviews, c.id).decided_at))}. It said: ${amounts(c.text)}</p>` : `<p class="ra-claim">${amounts(c.text)}</p>`}
      <details><summary class="ra-summary">Evidence<span class="sr-only"> for: ${esc(c.text)}</span></summary>${kv(evidence(c))}</details></li>`).join("")}</ul>
    ${opts.detail === "steps" && !x.none ? `<h3 class="pr-h3">Every step</h3><ol data-steps>
      <li>Add up the holdings with a value: ${amounts(by.total_exposure_before)}.</li>
      <li>Find the part exposed to the named assets, directly or through another token${x.debt ? ", after debt" : ""}: ${amounts(by.affected_exposure)}.</li>
      <li>Apply the ${esc(pct(run.shocks[0].parameters.magnitude.value))} fall ${x.debt ? "to that part. Where there is debt, apply it to all of the collateral and leave the debt as it is" : "to that part"}: ${amounts(by.value_change)}.</li>
      <li>Add the change to the total: ${amounts(by.total_exposure_after)}.</li></ol><p class="pr-muted" data-rounding>Figures are rounded to the cent, so they can differ by a cent. The exact values are under Evidence.</p>` : ""}
    <h3 class="pr-h3">What could make this wrong</h3>
    <ul class="ra-limits" data-limits>${limits.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>
    <p class="pr-warn" data-disclaimer>${esc(run.disclaimer)}</p>
    ${opts.already_stored ? `<p class="pr-muted" data-stored>This was already stored, so it did not use your daily limit.</p>` : ""}
    ${opts.sample ? "" : challengeHtml(x.claims, opts.reviews ?? null, opts.accepting !== false && !!opts.reviews)}
  </div>`;
}

export function stateHtml(s) {
  return `<div data-state="${esc(s.state)}"><p class="pr-state">${esc(s.title)}</p><p>${esc(s.detail)}</p>${s.missing ? `<ul class="pr-list">${s.missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}${s.link ? `<p><a class="ra-link" href="${esc(s.link.href)}">${esc(s.link.label)}</a></p>` : ""}${s.retry ? `<button type="button" class="pr-btn" data-act="ask">${esc(s.retry)}</button>` : ""}</div>`;
}

/* ---------- the questionnaire ---------- */

export function questionsHtml(q, held) {
  const radios = (name, legend, options) => `<fieldset class="ra-set"><legend class="pr-label">${esc(legend)}</legend>${options.map(([v, t]) => `<label class="ra-opt"><input type="radio" name="${name}" value="${esc(v)}"${q[name] === v ? " checked" : ""}> <span>${esc(t)}</span></label>`).join("")}</fieldset>`;
  return radios("fall", "How far should prices fall?", FALLS.map((f) => [f, pct(f)]))
    + `<label class="pr-label" for="ra-asset">Which holdings?</label><select class="pr-input" id="ra-asset"><option value="all">Every holding with a known asset</option>${held.assets.map((a) => `<option value="${esc(a.id)}"${q.asset === a.id ? " selected" : ""}>${esc(a.label)}</option>`).join("")}</select>`
    + radios("detail", "How much detail?", [["short", "Short answer"], ["steps", "Every step"]]);
}
