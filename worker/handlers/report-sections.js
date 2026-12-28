/**
 * worker/handlers/report-sections.js — treasury and performance report sections (#783, #784).
 *
 *   POST /api/v1/report-sections?format=json|csv
 *     { kind: "treasury_schedule", as_of, evidence, policy_version, settlement_tz, currency,
 *       sources, bills, resources?, priority?, scenarios?, corrects? }
 *     { kind: "performance_attribution", as_of, evidence, window, reporting_ccy, benchmark_version,
 *       fx_version, opening, periods, lp?, exclusions?, rankings_suspended?, corrects? }
 *
 * Dispatched by handleV1 only when REPORT_SECTIONS_ENABLED is "true". Returns
 * null for any other path. The plan right itself needs `pro_reports` (#1019). Contract: docs/data-contracts/risk-pro-report-sections.md.
 *
 * The caller states their own bills, balances and flows; the server decides
 * access, calculates and freezes. Nothing is stored. The same request gives
 * the same section and hash, so a retried export cannot differ. A calculated
 * figure sent by the caller is refused, and no route here moves money.
 */

import { requireSession } from "../lib/auth.js";
import { getSubscription } from "../lib/tiers.js";
import { flagsOf } from "../lib/pro/flags.js";
import { DENIAL_REASONS } from "../../assets/js/pro/capabilities.js";
import { personalReportsReleased } from "../../assets/js/pro/personal-report-rights.js";
import { allocate } from "../lib/risk/cash-allocator.js";
import { returns } from "../lib/risk/performance-ledger.js";
import { Q } from "../lib/risk/liquidation-journal.js";
import { sectionAccess, freePreview, treasurySection, performanceSection, rowsCsv } from "../lib/risk/pro-report-sections.js";

export const REPORT_SECTION_ROUTES = Object.freeze([
  { method: "POST", path: "/api/v1/report-sections", issue: 783 },
]);
// Engineering limits that keep one request small. Not plan allowances.
export const SECTION_LIMITS = Object.freeze({ body: 128 * 1024, sources: 60, bills: 60, periods: 60, evidence: 100, other: 60 });

const HEADERS = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...HEADERS, ...extra } });
const err = (status, error, extra = {}) => json({ error, ...extra }, status);

/* ---------- input checks: each returns or throws the field that is wrong ---------- */

class Bad extends Error { constructor(field) { super(field); this.field = field; } }
const need = (ok, field) => { if (!ok) throw new Bad(field); };
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const shape = (v, field, required, optional = []) => {
  need(plain(v), field);
  const at = (k) => (field ? `${field}.${k}` : k);
  for (const k of Object.keys(v)) need(required.includes(k) || optional.includes(k), at(k)); // unknown fields are named, not ignored
  for (const k of required) need(v[k] !== undefined, at(k));
};
const list = (v, field, max, min = 0) => { need(Array.isArray(v) && v.length >= min && v.length <= max, field); return v; };
const id = (v, field) => need(typeof v === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(v), field);
const ids = (v, field) => list(v, field, SECTION_LIMITS.other).forEach((x, i) => id(x, `${field}[${i}]`));
const ccy = (v, field) => need(typeof v === "string" && /^[A-Z][A-Z0-9]{2,9}$/.test(v), field);
/** A decimal string. Numbers are refused: binary fractions would change the amount. */
const money = (v, field, { signed = false } = {}) => need(typeof v === "string" && (signed ? /^-?\d{1,20}(\.\d{1,18})?$/ : /^\d{1,20}(\.\d{1,18})?$/).test(v), field);
/** An instant with its offset. A time without one has no single meaning. */
const DAYS = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const day = (v, field) => { const m = typeof v === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); need(m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= DAYS(+m[1], +m[2]), field); return v; };
const instant = (v, field) => {
  need(typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)), field);
  day(v.slice(0, 10), field); // Date.parse reads 30 February as 2 March
  return Date.parse(v);
};
/** null is an amount nobody knows; { low, high } is a range. */
const amount = (v, field) => {
  if (v === null) return;
  if (!plain(v)) return money(v, field);
  shape(v, field, ["low", "high"]); money(v.low, `${field}.low`); money(v.high, `${field}.high`);
  need(Q.of(v.low).cmp(v.high) <= 0, field);
};
const flag = (v, field) => need(v === undefined || typeof v === "boolean", field);
const unique = (rows, field) => { const seen = new Set(); rows.forEach((r, i) => { need(!seen.has(r.id), `${field}[${i}].id`); seen.add(r.id); }); };

const COMMON = ["kind", "as_of", "evidence"];
function checkCommon(b, now) {
  const at = instant(b.as_of, "as_of");
  need(at <= now, "as_of");
  list(b.evidence, "evidence", SECTION_LIMITS.evidence, 1).forEach((e, i) => {
    const f = `evidence[${i}]`;
    shape(e, f, ["id", "as_of"]); id(e.id, `${f}.id`);
    need(instant(e.as_of, `${f}.as_of`) <= at, `${f}.as_of`); // nothing learned after the cutoff
  });
  unique(b.evidence, "evidence");
  need(b.corrects === undefined || /^sha256:[0-9a-f]{64}$/.test(b.corrects), "corrects");
}

const localTime = (iso, tz) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${tz}`;
};

function treasury(b) {
  shape(b, "", [...COMMON, "policy_version", "settlement_tz", "currency", "sources", "bills"], ["resources", "priority", "scenarios", "corrects"]);
  id(b.policy_version, "policy_version"); ccy(b.currency, "currency");
  need(typeof b.settlement_tz === "string" && b.settlement_tz.length <= 64, "settlement_tz");
  try { new Intl.DateTimeFormat("en-GB", { timeZone: b.settlement_tz }); } catch { throw new Bad("settlement_tz"); }
  const named = new Set();
  list(b.sources, "sources", SECTION_LIMITS.sources).forEach((s, i) => {
    const f = `sources[${i}]`, optional = ["uses", "available_at", "scenario", "currency", "resource_id"];
    need(plain(s) && ["cash", "receipt", "claim", "facility"].includes(s.kind), `${f}.kind`);
    if (s.kind === "facility") shape(s, f, ["id", "kind", "limit", "secured_by"], optional);
    else shape(s, f, ["id", "kind", "amount"], [...optional, "fee", ...(s.kind === "receipt" ? ["bank_credit_at"] : []), ...(s.kind === "claim" ? ["reviewed"] : [])]);
    id(s.id, `${f}.id`);
    if (s.kind === "facility") { amount(s.limit, `${f}.limit`); ids(s.secured_by, `${f}.secured_by`); } else amount(s.amount, `${f}.amount`);
    if (s.fee !== undefined) money(s.fee, `${f}.fee`);
    if (s.uses !== undefined) ids(s.uses, `${f}.uses`);
    for (const k of ["available_at", "bank_credit_at"]) if (s[k] !== undefined) instant(s[k], `${f}.${k}`);
    for (const k of ["scenario", "resource_id"]) if (s[k] !== undefined) id(s[k], `${f}.${k}`);
    if (s.currency !== undefined) ccy(s.currency, `${f}.currency`);
    flag(s.reviewed, `${f}.reviewed`);
    if (s.scenario !== undefined) named.add(s.scenario);
  });
  unique(b.sources, "sources");
  list(b.bills, "bills", SECTION_LIMITS.bills, 1).forEach((x, i) => {
    const f = `bills[${i}]`;
    shape(x, f, ["id", "category", "amount", "due_at"], ["cutoff_at", "beneficiary_eligible"]);
    id(x.id, `${f}.id`); id(x.category, `${f}.category`); money(x.amount, `${f}.amount`);
    instant(x.due_at, `${f}.due_at`); if (x.cutoff_at !== undefined) instant(x.cutoff_at, `${f}.cutoff_at`);
    flag(x.beneficiary_eligible, `${f}.beneficiary_eligible`);
  });
  unique(b.bills, "bills");
  if (b.resources !== undefined) {
    need(plain(b.resources) && Object.keys(b.resources).length <= SECTION_LIMITS.other, "resources");
    for (const [k, r] of Object.entries(b.resources)) { id(k, "resources"); shape(r, `resources.${k}`, ["cap"]); money(r.cap, `resources.${k}.cap`); }
  }
  if (b.priority !== undefined) { shape(b.priority, "priority", ["version", "order"]); id(b.priority.version, "priority.version"); ids(b.priority.order, "priority.order"); }
  const scenarios = b.scenarios ?? [];
  ids(scenarios, "scenarios");
  scenarios.forEach((x, i) => need(named.has(x), `scenarios[${i}]`)); // a misspelt scenario would read as "no change"
  return (revises) => {
    const alloc = allocate({ currency: b.currency, settlement_tz: b.settlement_tz, sources: b.sources, bills: b.bills, ...(b.resources && { resources: b.resources }) },
      { scenarios, ...(b.priority && { priority: b.priority }) });
    return treasurySection(alloc, {
      as_of: b.as_of, policy_version: b.policy_version, settlement_tz: b.settlement_tz, evidence_ids: b.evidence.map((e) => e.id),
      scenario_label: scenarios.length ? [...new Set(scenarios)].sort().join("+") : "baseline",
      cutoffs: Object.fromEntries(b.bills.map((x) => { const utc = x.cutoff_at ?? x.due_at; return [x.id, { utc, local: localTime(utc, b.settlement_tz) }]; })),
    }, { revises });
  };
}

function performance(b) {
  shape(b, "", [...COMMON, "window", "reporting_ccy", "benchmark_version", "fx_version", "opening", "periods"], ["lp", "exclusions", "rankings_suspended", "corrects"]);
  shape(b.window, "window", ["from", "to"]);
  need(day(b.window.from, "window.from") <= day(b.window.to, "window.to"), "window");
  need(b.window.to <= new Date(Date.parse(b.as_of)).toISOString().slice(0, 10), "window.to"); // a window that has not ended by the cutoff has no result
  ccy(b.reporting_ccy, "reporting_ccy");
  // Both may be null: the report then says that none was used.
  for (const k of ["benchmark_version", "fx_version"]) if (b[k] !== null) id(b[k], k);
  money(b.opening, "opening");
  list(b.periods, "periods", SECTION_LIMITS.periods, 1).forEach((p, i) => {
    const f = `periods[${i}]`;
    shape(p, f, ["end_value", "flow_after"]); // end_value null: no mark
    if (p.end_value !== null) money(p.end_value, `${f}.end_value`);
    money(p.flow_after, `${f}.flow_after`, { signed: true });
  });
  if (b.lp !== undefined) {
    shape(b.lp, "lp", ["owed", "collected"]); money(b.lp.owed, "lp.owed"); money(b.lp.collected, "lp.collected");
    need(Q.of(b.lp.collected).cmp(b.lp.owed) <= 0, "lp.collected");
  }
  if (b.rankings_suspended !== undefined) ids(b.rankings_suspended, "rankings_suspended");
  if (b.exclusions !== undefined) list(b.exclusions, "exclusions", SECTION_LIMITS.other).forEach((x, i) => { shape(x, `exclusions[${i}]`, ["id", "reason"]); id(x.id, `exclusions[${i}].id`); id(x.reason, `exclusions[${i}].reason`); });
  return (revises) => {
    const result = returns({ opening: b.opening, periods: b.periods });
    const flows = [];
    let start = Q.of(b.opening);
    for (const p of b.periods) {
      if (p.end_value === null) start = null; // after a missing mark no gain is stated
      if (start) {
        const gain = Q.of(p.end_value).sub(start);
        if (!result.withheld && !gain.isZero()) flows.push({ kind: gain.cmp(0) > 0 ? "investment_gain" : "investment_loss", amount: gain.toString() });
        start = Q.of(p.end_value).add(p.flow_after);
      }
      const flow = Q.of(p.flow_after);
      if (!flow.isZero()) flows.push({ kind: flow.cmp(0) > 0 ? "deposit" : "withdrawal", amount: flow.toString() });
    }
    return performanceSection({ as_of: b.as_of, evidence_ids: b.evidence.map((e) => e.id), window: b.window, reporting_ccy: b.reporting_ccy, benchmark_version: b.benchmark_version, fx_version: b.fx_version,
      opening: b.opening, flows, returns: result, lp: b.lp, exclusions: b.exclusions, rankings_suspended: b.rankings_suspended }, { revises });
  };
}
const KINDS = Object.freeze({ treasury_schedule: treasury, performance_attribution: performance });

/** opts: { now }. */
export async function handleReportSections(request, env, opts = {}) {
  const url = new URL(request.url);
  if (!/^\/api\/v1\/report-sections\/?$/.test(url.pathname)) return null;
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  if (!env?.HEALTH_DB) return err(503, "store_unavailable"); // without it a paying user would read as a free one
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const now = (opts.now || Date.now)();
  const format = url.searchParams.get("format") ?? "json";
  if (!["json", "csv"].includes(format)) return err(400, "unknown_format", { formats: ["json", "csv"] });

  let sub;
  try { sub = await getSubscription(env, auth.user.id); } catch { return err(503, "entitlement_unavailable"); }
  const session = { user_id: auth.user.id, tenant_id: auth.user.id, tier: sub.tier };
  const ask = { session, report: null, now: new Date(now).toISOString() };
  const access = sectionAccess(ask);

  const text = await request.text();
  if (text.length > SECTION_LIMITS.body) return err(413, "payload_too_large");
  let b;
  try { b = JSON.parse(text); } catch { return err(400, "invalid_json"); }
  if (!plain(b)) return err(400, "invalid_json");
  if (!Object.hasOwn(KINDS, b.kind ?? "")) return err(400, "unknown_section_kind", { kinds: Object.keys(KINDS) });
  // Refused before the figures are read: a preview says what the section holds, never an amount.
  // `lapsed_tier`, not the status: a plan cancelled at its period end keeps the status "active".
  const ended = access.reason === "upgrade_required" && !!sub.lapsed_tier;
  // While `pro_reports` is off no plan includes this export, so nobody is told to upgrade for it (#1019).
  if (!ended && !personalReportsReleased(flagsOf(env))) return err(403, "feature_disabled", { message: DENIAL_REASONS.feature_disabled });
  if (!access.allowed) {
    return err(access.status, ended ? "entitlement_expired" : access.reason, access.preview ? { preview: freePreview(b.kind) } : {});
  }
  let build;
  try { build = KINDS[b.kind](b); checkCommon(b, now); }
  catch (e) { if (e instanceof Bad) return err(400, "invalid_request", { field: e.field }); throw e; }
  const fresh = sectionAccess({ ...ask, evidence: b.evidence });
  if (!fresh.allowed) return err(fresh.status, fresh.reason, { stale: fresh.stale });

  const section = build(b.corrects ? { section_hash: b.corrects } : null);
  if (format === "csv") {
    return new Response(rowsCsv(section), { headers: { ...HEADERS, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${b.kind}-${section.section_hash.slice(7, 19)}.csv"`, "x-section-hash": section.section_hash } });
  }
  // The figures are the caller's own. Nothing here checked them against an account or a chain.
  return json({ basis: "stated_by_caller", section });
}
