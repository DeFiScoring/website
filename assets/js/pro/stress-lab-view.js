// assets/js/pro/stress-lab-view.js
// ----------------------------------------------------------------------------
// View model for /dashboard/stress-lab/ (#231). Pure functions: no DOM, no
// network, no storage. The server runs the scenario
// (docs/data-contracts/portfolio-risk-v1.md); this file builds the request and
// prints the answer. Amounts stay decimal strings: no float arithmetic.
//
// Rules it keeps:
//  - every figure has a low to high range with its basis, or says why it has none;
//  - a refused run prints no figure;
//  - the disclaimer and the horizon come before every result;
//  - a share is a percentage on the page and a fraction in the request.
// ----------------------------------------------------------------------------

import { esc } from "./export.js";
import { dateText } from "./readable.js";

const DEC = /^-?\d+(\.\d+)?$/;
const MINUS = "−";

/* ---------- decimal strings ---------- */

const parts = (s) => { const neg = s[0] === "-", [i, f = ""] = (neg ? s.slice(1) : s).split("."); return { neg, i, f }; };
/** -1, 0 or 1; exact. */
export function cmp(a, b) {
  const x = parts(String(a)), y = parts(String(b)), n = Math.max(x.f.length, y.f.length);
  const v = (p) => BigInt((p.neg ? "-" : "") + p.i + p.f.padEnd(n, "0"));
  return v(x) < v(y) ? -1 : v(x) > v(y) ? 1 : 0;
}
/** Rounded half away from zero to dp places, with thousands separators. */
export function round(value, dp) {
  const s = String(value);
  if (!DEC.test(s)) return null;
  const { neg, i, f } = parts(s), g = f.padEnd(dp + 1, "0");
  const n = BigInt(i + g.slice(0, dp)) + (g[dp] >= "5" ? 1n : 0n);
  const t = n.toString().padStart(dp + 1, "0");
  const whole = t.slice(0, t.length - dp).replace(/\B(?=(\d{3})+$)/g, ",");
  return (neg && n !== 0n ? MINUS : "") + whole + (dp ? "." + t.slice(t.length - dp) : "");
}
/** Moves the decimal point n places; exact, with no trailing zeros. What is not a number comes back as it was. */
function shift(value, n) {
  const s = String(value ?? "").trim();
  if (!DEC.test(s)) return s;
  const { neg, i, f } = parts(s), all = i.padStart(1 - n, "0") + f.padEnd(n, "0"), at = Math.max(i.length, 1 - n) + n;
  const whole = all.slice(0, at).replace(/^0+(?=\d)/, ""), rest = all.slice(at).replace(/0+$/, "");
  return (neg && /[1-9]/.test(whole + rest) ? "-" : "") + whole + (rest ? "." + rest : "");
}
/** "0.05" is entered and printed as "5". */
export const toPercent = (v) => shift(v, 2);
export const toShare = (v) => shift(String(v ?? "").replace(/\s*%\s*$/, ""), -2);
const isShare = (p) => /^fraction/.test(p?.unit || "");

/** A figure in its unit. A non-zero amount that rounds to zero is said to be small, not shown as 0. */
export function figure(value, unit) {
  if (value == null || !DEC.test(String(value))) return "no value";
  const s = String(value), zero = cmp(s, "0") === 0;
  if (unit === "count") return round(s, 0);
  if (/^fraction/.test(unit)) {
    const { neg, i, f } = parts(s), g = f.padEnd(2, "0");
    return round((neg ? "-" : "") + (i + g.slice(0, 2)).replace(/^0+(?=\d)/, "") + "." + (g.slice(2) || "0"), 2) + "%";
  }
  if (unit !== "USD") return round(s, 4);
  const r = round(s, 2);
  if (!zero && /^−?0\.00$/.test(r)) return s[0] === "-" ? "a loss under $0.01" : "under $0.01";
  return r[0] === MINUS ? MINUS + "$" + r.slice(1) : "$" + r;
}

/* ---------- words ---------- */

const METRIC = {
  affected_exposure: "Affected exposure", value_change: "Change in value", total_exposure_before: "Total exposure before",
  total_exposure_after: "Total exposure after", unaffected_exposure: "Unaffected exposure",
  affected_without_value_change: "Affected, with no change in value stated",
  concentration_share_before: "Share of the portfolio before", concentration_share_after: "Share of the portfolio after",
  exit_capacity_before: "Can be sold within the horizon, before", exit_capacity_change: "Change in what can be sold",
  illiquid_exposure_after: "Cannot be sold within the horizon, after", positions_breaching: "Positions past the threshold",
  lending_positions_on_feed: "Lending positions using this feed", health_factor: "Health factor after", health_factor_before: "Health factor before",
};
const human = (k) => { const s = String(k).replace(/[._]/g, " "); return s.charAt(0).toUpperCase() + s.slice(1); };
export const metricLabel = (m) => { const [k, of] = String(m).split(":"); return (METRIC[k] || human(k)) + (of ? ` (position ${of})` : ""); };

const PARAM = {
  asset_id: "Asset", discount: "Discount", withdrawal_fraction: "Fall in market depth", feed_id: "Price feed id", mode: "What happens",
  deviation: "How far the feed reads below the market", bridge_id: "Bridge id", entity_id: "Issuer or custodian id", role: "Role",
  network_id: "Network id", halt_hours: "Length of the halt", markdown: "Markdown", direction: "Direction", magnitude: "Size of the move",
  classes: "Asset classes", asset_ids: "Assets", recovery: "Recovery",
};
export const paramLabel = (k) => PARAM[k] || human(k);

export const POSITION = { unpriced: "no price", unknown_asset: "asset not recognised", unavailable: "could not be read", stale: "price is stale", opaque: "contents not known" };
const REASON = { no_value: "no value", class_unknown: "asset class not known" };
const nameOf = (labels, id) => labels?.[id] || id;
const route = (path, labels) => path.map((id) => nameOf(labels, id)).join(" → ");

/* ---------- form ---------- */

/** Assets in the look-through a scenario can name, by label; those with no price come last and say so. */
export function holdingsOf(lookthrough) {
  const labels = Object.fromEntries((lookthrough?.nodes || []).filter((n) => n.type === "asset").map((n) => [n.id, n.label || n.id]));
  const legs = (lookthrough?.legs || []).filter((l) => l.underlying_id);
  const priced = new Set(legs.filter((l) => l.value != null).map((l) => l.underlying_id));
  const key = (a) => (priced.has(a.id) ? "0" : "1") + a.label;
  const assets = [...new Set(legs.map((l) => l.underlying_id))]
    .map((id) => ({ id, priced: priced.has(id), label: nameOf(labels, id) + (priced.has(id) ? "" : " (no price)") }))
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { labels, assets };
}

const ranged = (p) => p.kind === "decimal";
const asEntered = (p, v) => (v != null && isShare(p) ? toPercent(v) : v);
const bounds = (p) => [p.min != null ? `from ${asEntered(p, p.min)}` : "", p.max != null ? `to ${asEntered(p, p.max)}` : ""].filter(Boolean).join(" ") + (isShare(p) ? "%" : "");
const unitHint = (p) => (isShare(p) ? `In percent${p.unit.replace(/^fraction/, "")}: enter 5 for 5%.` : `In ${p.unit}.`);

/** The fields of one template. Ids are sl-p-<key>, with -low and -high for a range. */
export function formHtml(template, assets = []) {
  const field = (p) => {
    const id = `sl-p-${p.key}`, label = esc(paramLabel(p.key)) + (p.optional ? " (optional)" : "");
    if (p.kind === "enum") {
      return `<label class="pr-label" for="${id}">${label}</label><select class="pr-input" id="${id}">${p.values.map((v) => `<option value="${esc(v)}"${v === p.default ? " selected" : ""}>${esc(human(v))}</option>`).join("")}</select>`;
    }
    if (ranged(p)) {
      const input = (suffix, text, value) => `<div><label class="pr-label" for="${id}${suffix}">${text}</label><input class="pr-input" id="${id}${suffix}" inputmode="decimal" autocomplete="off" value="${esc(value ?? "")}" aria-describedby="${id}-hint sl-err"></div>`;
      return `<fieldset class="sl-set"><legend class="pr-label">${label}</legend><div class="sl-three">${input("", isShare(p) ? "Value, %" : "Value", asEntered(p, p.default))}${input("-low", isShare(p) ? "Low, %" : "Low", asEntered(p, p.range?.[0]))}${input("-high", isShare(p) ? "High, %" : "High", asEntered(p, p.range?.[1]))}</div>
        <p class="pr-muted" id="${id}-hint">${esc(unitHint(p))} Allowed ${esc(bounds(p))}. Leave low and high empty to use one value.</p></fieldset>`;
    }
    if (p.kind === "id" && p.prefix === "ast_" && assets.length) {
      return `<label class="pr-label" for="${id}">${label}</label><select class="pr-input" id="${id}" aria-describedby="sl-err">${assets.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join("")}</select>`;
    }
    const hint = p.kind === "list" ? "Separate entries with commas." : p.prefix ? `Starts with ${p.prefix}` : human(p.unit) + ".";
    return `<label class="pr-label" for="${id}">${label}</label><input class="pr-input" id="${id}" autocomplete="off" spellcheck="false" aria-describedby="${id}-hint sl-err"><p class="pr-muted" id="${id}-hint">${esc(hint)}</p>`;
  };
  const h = template.horizon;
  return `<p class="pr-muted">${esc(template.description)}</p>
    <label class="pr-label" for="sl-horizon">Horizon, in ${esc(h.unit)}</label>
    <input class="pr-input" id="sl-horizon" inputmode="decimal" autocomplete="off" value="${esc(h.default)}" aria-describedby="sl-horizon-hint sl-err">
    <p class="pr-muted" id="sl-horizon-hint">Allowed from ${esc(h.min)} to ${esc(h.max)}.</p>
    ${template.parameters.map(field).join("")}`;
}

/**
 * The request body for POST /api/v1/scenarios/run, or the field to correct.
 * read(id) returns the text of a field. Untouched template defaults are left
 * out, so the run records them as the template's and not as the user's.
 */
export function buildRequest(template, portfolio, read) {
  const bad = (field, message) => ({ ok: false, field, message });
  const get = (id) => String(read(id) ?? "").trim();
  const horizon = get("sl-horizon"), h = template.horizon;
  if (!DEC.test(horizon) || cmp(horizon, h.min) < 0 || cmp(horizon, h.max) > 0) return bad("sl-horizon", `Enter a horizon from ${h.min} to ${h.max} ${h.unit}.`);
  const mode = template.parameters.some((p) => p.key === "mode") ? get("sl-p-mode") : null;
  const parameters = {};
  for (const p of template.parameters) {
    const id = `sl-p-${p.key}`, name = paramLabel(p.key), v = get(id);
    if (p.forbidden_when?.mode && p.forbidden_when.mode === mode) continue;
    if (!v) {
      if (p.optional && !(ranged(p) && (get(id + "-low") || get(id + "-high")))) continue;
      return bad(id, `Enter a value for “${name}”.`);
    }
    if (p.kind === "list") { parameters[p.key] = v.split(",").map((x) => x.trim()).filter(Boolean); continue; }
    if (!ranged(p)) {
      if (p.prefix && !v.startsWith(p.prefix)) return bad(id, `“${name}” must start with ${p.prefix}`);
      parameters[p.key] = v;
      continue;
    }
    const asSent = isShare(p) ? toShare : String;
    const low = asSent(get(id + "-low")), high = asSent(get(id + "-high")), value = asSent(v);
    if (!DEC.test(value)) return bad(id, `Enter “${name}” as a number, such as ${asEntered(p, p.default ?? "0.1")}.`);
    if (!low !== !high) return bad(id + (low ? "-high" : "-low"), `Enter both low and high for “${name}”, or neither.`);
    for (const [s, x] of [["-low", low], ["-high", high]]) if (x && !DEC.test(x)) return bad(id + s, `Enter “${name}” as a number.`);
    for (const [s, x] of [["", value], ["-low", low], ["-high", high]]) {
      if (x && ((p.min != null && cmp(x, p.min) < 0) || (p.max != null && cmp(x, p.max) > 0))) return bad(id + s, `“${name}” must be ${bounds(p)}.`);
    }
    if (low && (cmp(low, value) > 0 || cmp(value, high) > 0)) return bad(id, `“${name}” must lie between its low and high.`);
    const untouched = p.default != null && p.range && low && cmp(value, p.default) === 0 && cmp(low, p.range[0]) === 0 && cmp(high, p.range[1]) === 0;
    if (!untouched) parameters[p.key] = low ? { value, low, high } : value;
  }
  return { ok: true, body: { template_id: template.id, template_version: template.version, subject: { type: "portfolio", id: portfolio }, horizon, parameters } };
}

/* ---------- choosing a portfolio ---------- */

/**
 * The card above the settings, from the answer to GET /api/v1/portfolios.
 * opts: { chosen, page, signIn }: the open portfolio, the address of the
 * portfolios page (only where it is built) and the sign-in address.
 */
export function chooserHtml({ status, body = {} }, { chosen = null, page = "", signIn = "/account/" } = {}) {
  if (status === 401) return `<div data-choose="signed-out"><p>Sign in to run a scenario on your own portfolio.</p><p><a class="pr-btn pr-btn--primary" href="${esc(signIn)}">Sign in</a></p></div>`;
  if (status === 404) return chosen ? "" : `<div data-choose="unavailable"><p>Choosing one of your portfolios is not available yet.</p></div>`;
  if (status !== 200 || !Array.isArray(body.portfolios)) return `<div data-choose="error"><p class="pr-warn">Your portfolios could not be read. Nothing was changed. Check your connection, then try again.</p><button type="button" class="pr-btn" data-act="reread">Try again</button></div>`;
  const list = body.portfolios;
  if (!list.length) return `<div data-choose="none"><p>You have no portfolio yet. A scenario needs one.</p>${page ? `<p><a class="pr-btn pr-btn--primary" href="${esc(page)}">Create a portfolio</a></p>` : `<p class="pr-muted">Creating a portfolio is not available yet.</p>`}</div>`;
  const known = list.some((p) => p.portfolio_id === chosen), names = list.map((p) => p.name);
  // Two portfolios may carry one name: the date tells them apart.
  const label = (p) => p.name + (names.filter((n) => n === p.name).length > 1 && p.created_at ? `, created ${dateText(p.created_at)}` : "");
  return `<form data-choose="list" method="get" class="sl-choose"><label class="pr-label" for="sl-portfolio">${known ? "Portfolio" : "Choose a portfolio"}</label>
    <select class="pr-input" id="sl-portfolio" name="portfolio" required>${known || list.length === 1 ? "" : `<option value="">Choose a portfolio</option>`}${list.map((p) => `<option value="${esc(p.portfolio_id)}"${p.portfolio_id === chosen ? " selected" : ""}>${esc(label(p))}</option>`).join("")}</select>
    <button type="submit" class="pr-btn${known ? "" : " pr-btn--primary"}">${known ? "Change portfolio" : "Use this portfolio"}</button></form>`;
}

/* ---------- result ---------- */

/** Every figure states a range with its basis, or that it has none and why. shares: the parameters the basis may name as fractions. */
export function rangeText(r, shares = new Set()) {
  if (r.value == null) return `${r.status === "not_defined" ? "Not defined" : "Range not available"}: ${r.reason || "no reason was given"}`;
  if (r.low == null || r.high == null) return `Range not available: ${r.reason || "one end has no value"}`;
  if (/^exact: does not depend/.test(r.range_basis || "")) return "Exact: the shock does not change it";
  if (cmp(r.low, r.high) === 0) return "Range not available: the scenario was given one value, not a range";
  return `${figure(r.low, r.unit)} to ${figure(r.high, r.unit)}. Basis: ${String(r.range_basis).replace(/(\w+) ([\d.]+)–([\d.]+)/g, (all, key, low, high) => (shares.has(key) ? `${paramLabel(key).toLowerCase()} ${toPercent(low)}% to ${toPercent(high)}%` : all))}`;
}

const sourceText = (s) => (s === "request" ? "you" : /^template:provisional/.test(s || "") ? "template default, provisional" : s || "not stated");
const assumptionText = (a, labels) => {
  const share = isShare(a), one = (v) => (share && DEC.test(String(v)) ? toPercent(v) + "%" : v);
  const show = (v) => (Array.isArray(v) ? v.map((x) => nameOf(labels, x)).join(", ") : v !== null && typeof v === "object" ? JSON.stringify(v) : nameOf(labels, String(v)));
  const range = a.low != null && a.high != null && a.low !== a.high ? ` (${one(a.low)} to ${one(a.high)})` : "";
  const unit = share ? a.unit.replace(/^fraction ?/, "") : a.unit;
  return `<li><strong>${esc(paramLabel(a.key))}:</strong> ${esc(show(one(a.value)))}${esc(range)}${unit && !/^(enum|assumption|canonical asset ids?)$/.test(unit) ? ` <span class="pr-muted">${esc(unit)}</span>` : ""}<br><span class="pr-muted">Source: ${esc(sourceText(a.source))}</span></li>`;
};
const STATUS = {
  computed: ["good", "Complete: every affected holding has a value"],
  partial: ["warn", "Partial: some holdings are left out"],
  partially_applicable: ["warn", "Partial: not every shock or holding could be used"],
  not_applicable: ["unknown", "Nothing in this portfolio is affected"],
};

/** opts: { labels, sample, input_run, already_stored, portfolio } */
export function resultHtml(run, opts = {}) {
  const shares = new Set(run.assumptions.filter(isShare).map((a) => a.key));
  const L = opts.labels || {}, [tone, words] = STATUS[run.status] || ["bad", `Unrecognised status “${run.status}”`];
  const stale = opts.input_run?.positions_changed_since === true || run.affected.some((a) => a.status === "stale");
  const table = (caption, heads, rows) => `<div class="pr-table-wrap"><table class="pr-table pr-stack"><caption class="sr-only">${caption}</caption><thead><tr>${heads.map((x) => `<th scope="col">${x}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  const cell = (label, v) => `<td data-label="${label}">${v}</td>`;
  return `<div data-run-status="${esc(run.status)}">
    <p><span class="pr-sample">${opts.sample ? "Sample scenario" : "Scenario"}</span> <strong>${esc(run.template?.name || "Combined scenario")}</strong></p>
    <p class="pr-warn" data-disclaimer>${esc(run.disclaimer)}</p>
    <p><strong>Horizon:</strong> ${esc(run.horizon.value)} ${esc(run.horizon.unit)}. <strong>Holdings as of:</strong> ${esc(dateText(run.as_of))}.</p>
    <p class="pr-state pr-state--${tone}">${esc(words)}</p>
    ${stale ? `<p class="pr-warn" data-stale>These inputs are out of date: holdings or prices changed after this look-through was made.</p>` : ""}
    <h3 class="pr-h3">Assumptions</h3><ul class="pr-list" data-assumptions>${run.assumptions.map((a) => assumptionText(a, L)).join("")}</ul>
    <h3 class="pr-h3">Results</h3>
    ${table("Scenario results", ["Measure", "Value", "Range"], run.results.map((r) => `<tr data-metric="${esc(r.metric)}"><th scope="row">${esc(metricLabel(r.metric))}</th>${cell("Value", r.value == null ? "No value" : esc(figure(r.value, r.unit)))}${cell("Range", esc(rangeText(r, shares)))}</tr>`))}
    ${run.breaches?.length ? `<h3 class="pr-h3">Past your threshold</h3><ul class="pr-list" data-breaches>${run.breaches.map((b) => `<li>${esc(metricLabel(b.metric))}, threshold ${esc(b.threshold)}</li>`).join("")}</ul>` : ""}
    <h3 class="pr-h3">Affected holdings</h3>
    ${run.affected.length ? table("Affected holdings", ["Holding", "How", "Value before"], run.affected.map((a) => `<tr><th scope="row">${esc(route(a.path, L))}</th>${cell("How", a.direct ? "Held directly" : "Through another asset")}${cell("Value before", esc(a.value == null ? "No value" : figure(a.value, "USD")))}</tr>`))
    : `<p data-none-affected>No holding is affected. This is an answer, not an error.</p>`}
    ${run.excluded?.length ? `<h3 class="pr-h3">Left out: ${run.excluded.length}</h3><ul class="pr-list" data-excluded>${run.excluded.map((e) => `<li>${esc(route(e.path || [e.position_id], L))}: ${esc(POSITION[e.status] || REASON[e.reason] || human(e.reason || e.status))}</li>`).join("")}</ul>` : ""}
    <h3 class="pr-h3">Not modelled</h3><ul class="pr-list" data-not-modelled>${run.not_modelled.map((x) => `<li>${esc(human(x))}</li>`).join("")}</ul>
    <details><summary class="sl-summary">Inputs and run id</summary><dl class="pr-kv"><dt>Run id</dt><dd>${esc(run.run_id)}</dd><dt>Template</dt><dd>${esc(run.template ? `${run.template.id}, version ${run.template.version}` : "combined")}</dd><dt>Price snapshot</dt><dd>${esc(run.inputs.snapshot_ids?.join(", ") || "not recorded")}</dd><dt>Registry version</dt><dd>${esc(run.inputs.registry_version || "not recorded")}</dd></dl></details>
    ${opts.already_stored ? `<p class="pr-muted" data-stored>This run was already stored, so it did not use your daily limit.</p>` : ""}
    ${opts.portfolio ? `<p><a class="sl-link" href="/research/alerts/rule/?subject_type=portfolio&amp;subject_id=${encodeURIComponent(opts.portfolio)}">Create an alert for this portfolio</a></p>` : ""}
  </div>`;
}

/* ---------- refusals ---------- */

const INPUT = { lookthrough_run: "a stored look-through of this portfolio", usd_values: "values in USD", reserve_ladder: "evidence of the issuer’s reserves" };
export function missingText(m, labels) {
  if (m.input) return INPUT[m.input] || human(m.input).toLowerCase();
  const who = m.asset_id ? nameOf(labels, m.asset_id) : m.path?.length ? route(m.path, labels) : m.position_id ? `position ${m.position_id}` : "";
  const what = m.evidence === "depth" ? "market depth" : m.evidence === "value" ? "a value" : human(m.evidence || m.missing_edge_kind || "evidence").toLowerCase();
  return what + (who ? ` for ${who}` : "") + (POSITION[m.status] ? ` (${POSITION[m.status]})` : "");
}

/** { state, title, detail, missing?, field?, link? } for an answer that is not a run. Never carries a figure of the scenario. */
export function refusal({ status, body = {} }, labels, template) {
  const e = body.error?.code || body.error;
  if (status === 401) return { state: "signed-out", title: "Sign in to use your own portfolio", detail: "The sample does not need an account.", link: { href: "/account/", label: "Sign in" } };
  if (status === 402) return { state: "upgrade", title: "Your plan does not include scenario runs", detail: "Running a scenario on your own portfolio needs Pro or higher.", link: { href: "/pricing/", label: "Compare plans" } };
  if (status === 404) return { state: "not-found", title: "Portfolio or run not found", detail: "Check the link, or choose another portfolio." };
  if (status === 409) return { state: "retired", title: "This scenario version was retired", detail: "Reload the page to use the current version. Runs you already have stay readable." };
  if (status === 422) {
    const missing = (body.missing || []).map((m) => missingText(m, labels));
    return { state: "insufficient", title: "Not enough evidence to run this", detail: "No figure is shown, because these inputs are missing:", missing: missing.length ? missing : ["an input the server did not name"] };
  }
  if (status === 429 && e === "quota_exceeded") {
    const at = Number.isFinite(body.retry_at) ? ` Runs are available again after ${new Date(body.retry_at).toISOString().slice(0, 16).replace("T", " ")} UTC.` : "";
    return { state: "quota", title: "Daily limit reached", detail: `You have used ${body.used} of ${body.limit} scenario runs.${at}` };
  }
  if (status === 429) return { state: "busy", title: "Too many requests", detail: "Wait a minute, then try again." };
  if (status === 400) {
    const key = body.parameter || String(body.field || "").replace(/^parameters\./, "").split(".")[0];
    const p = template?.parameters.find((x) => x.key === key);
    const range = body.min != null && body.max != null ? ` Allowed ${bounds({ ...p, min: body.min, max: body.max })}.` : "";
    return { state: "invalid", title: "Check the scenario settings", detail: key ? `“${paramLabel(key)}” was not accepted.${range}` : "The request was not accepted.", field: key === "horizon" ? "sl-horizon" : key ? `sl-p-${key}` : null };
  }
  return { state: "error", title: "The scenario could not be run", detail: status === 0 ? "Check your connection, then try again." : "This is a problem on our side. Try again later." };
}
export function refusalHtml(r) {
  return `<div data-state="${esc(r.state)}"><p class="pr-state">${esc(r.title)}</p><p>${esc(r.detail)}</p>${r.missing ? `<ul class="pr-list" data-missing>${r.missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}${r.link ? `<p><a class="sl-link" href="${esc(r.link.href)}">${esc(r.link.label)}</a></p>` : ""}</div>`;
}
