/**
 * worker/handlers/report-records.js — stored reports (#234).
 *
 *   POST   /api/v1/reports                { request_key, type, subject {type, id}, as_of?, run_id?, accept_withheld? }
 *   GET    /api/v1/reports                the caller's reports (type, subject, incident, status, limit, cursor)
 *   GET    /api/v1/reports/{id}           metadata and status
 *   GET    /api/v1/reports/{id}/download?format=json|csv|html|pdf
 *   POST   /api/v1/reports/{id}/verify    { format?, artifact? } rebuild from the stored inputs and compare
 *   DELETE /api/v1/reports/{id}
 *   GET    /api/v1/reports/verify?id=&hash=   public: known or not, and when it was made
 *
 * Dispatched by handleV1 only when REPORT_RECORDS_ENABLED is "true". Returns
 * null for any other path. Contract: docs/data-contracts/report-record.md.
 *
 * The caller names what to report on, never a value in it. The figures come from
 * `opts.reportSources`, which the server passes:
 *   open({ type, subject, as_of, inputs, created_at, user_id })
 *     → null | { permitted: true, inputs, loadSnapshot, loadRegister, exportBuilder, portfolioBuilder }
 *       `inputs` and `created_at` are set when an existing report is rebuilt: the answer is
 *       then as it stood at that time, so a later supersession is not read as a difference.
 *       `permitted` says the
 *       source checked that this user may read this subject; without it the answer is 404.
 *   status(ids, records) → { retained: [ids], changes: [reportStatus() changes] }. A change with
 *       `subject_ids` concerns only reports about one of those assets.
 *   statusTypes → the report types status() can speak for; every type when absent.
 *   types → the report types this source can open; any other answers 503 source_unavailable.
 * Without `opts.reportSources`: the member's own stored look-through and scenario runs
 * (runSources below), and published ratings for asset and comparison reports
 * (lib/report-ratings-source.js).
 *
 * An incident report is made at POST /api/v1/review/incidents/{id}/reports and
 * read here, by its owner, while they are a reviewer for that subject. Anyone
 * else gets the 404 of a report that does not exist.
 */

import { requireSession } from "../lib/auth.js";
import { buildReportRecord, publicVerify, reportStatus, verifyStored, REPORT_TYPES } from "../lib/report-record.js";
import { listReports } from "../lib/report-history.js";
import { FORMATS, renderReport } from "../lib/report-render.js";
import { lookthroughInputs, regenerateAndVerify, regenerateSnapshot, scenarioInputs, SUPPORTED_TYPES } from "../lib/report-regenerate.js";
import { D1PortfolioStore } from "../lib/portfolio-store-d1.js";
import { computeScenario } from "./portfolio-risk-v1.js";
import { ratingSources, reportAssets } from "../lib/report-ratings-source.js";
import { D1ReportRecords, digest } from "../lib/report-records-d1.js";
import { retentionDays } from "../lib/report-retention.js";
import { incidentReportAccess } from "./review-incidents.js";

export const REPORT_RECORD_ROUTES = Object.freeze([
  { method: "POST", path: "/api/v1/reports", issue: 234 },
  { method: "GET", path: "/api/v1/reports", issue: 234 },
  { method: "GET", path: "/api/v1/reports/verify", issue: 234, public: true },
  { method: "GET", path: "/api/v1/reports/{id}", issue: 234 },
  { method: "DELETE", path: "/api/v1/reports/{id}", issue: 234 },
  { method: "GET", path: "/api/v1/reports/{id}/download", issue: 234 },
  { method: "POST", path: "/api/v1/reports/{id}/verify", issue: 234 },
]);

const MADE_HERE = SUPPORTED_TYPES.filter((t) => t !== "incident");
const MAX_BODY = 2 * 1024 * 1024; // a downloaded copy can be sent back for checking
const DAY = 864e5;
const HEADERS = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" };
const json = (data, status = 200, extra = {}) => new Response(data == null ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json", ...HEADERS, ...extra } });
const err = (status, error, extra = {}) => json({ error, ...extra }, status);
const methodNotAllowed = (allow) => json({ error: "method_not_allowed" }, 405, { allow });

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return { error: err(413, "payload_too_large") };
  try { const body = JSON.parse(text); return body && typeof body === "object" && !Array.isArray(body) ? { body } : { error: err(400, "invalid_json") }; }
  catch { return { error: err(400, "invalid_json") }; }
}

/**
 * The member's own stored runs (#230, #231), read by owner. Off with the
 * portfolio risk API, whose tables they are. No `status`: nothing records yet
 * whether a run's prices were corrected later, so that reads as unchecked.
 */
export function runSources(env) {
  if (env?.PORTFOLIO_RISK_API_ENABLED !== "true" || !env.HEALTH_DB) return null;
  const store = new D1PortfolioStore(env.HEALTH_DB);
  return {
    types: ["lookthrough", "scenario_run"],
    async open({ type, subject, as_of, run_id, inputs, user_id }) {
      if (subject.type !== "portfolio") return null;
      const id = inputs?.run_id ?? run_id;
      if (type === "lookthrough") {
        const s = id ? await store.loadLookthroughRun(user_id, id) : await store.latestLookthroughRun(user_id, subject.id, { as_of });
        if (!s.ok || !s.run || s.run.portfolio_id !== subject.id) return null;
        return { permitted: true, inputs: inputs ?? lookthroughInputs(s), loadRun: (x) => (x === s.run.run_id ? s : null) };
      }
      const r = await store.loadScenarioRun(user_id, id);
      if (!r.ok || r.run.subject.id !== subject.id) return null;
      const s = await store.loadLookthroughRun(user_id, r.lookthrough_run_id);
      return { permitted: true, inputs: inputs ?? scenarioInputs(r.run), computeScenario,
        loadRun: (x) => (x === r.run.run_id && s.ok ? { scenario: r.run, lookthrough: s } : null) };
    },
  };
}
/** Every built-in source, each answering for its own report types. */
export function builtInSources(env, opts = {}) {
  const all = [runSources(env), ratingSources(env, opts)].filter(Boolean);
  const ratings = all.find((s) => s.status);
  return { types: all.flatMap((s) => s.types), open: (ask) => all.find((s) => s.types.includes(ask.type)).open(ask),
    ...(ratings && { status: ratings.status, statusTypes: ratings.types }) };
}
const canOpen = (sources, type) => typeof sources?.open === "function" && (!sources.types || sources.types.includes(type));

const idsOf = (r) => [...(r.inputs?.snapshot_ids ?? []), ...(r.inputs?.price_snapshot_id ? [r.inputs.price_snapshot_id] : [])];

/** Whether each input is still kept and what replaced it, or null when no source can say. */
async function inputState(sources, all) {
  if (typeof sources?.status !== "function") return null;
  const speaks = (r) => !sources.statusTypes || sources.statusTypes.includes(r.type);
  const records = all.filter(speaks);
  if (all.length && !records.length) return null;
  const s = await sources.status([...new Set(records.flatMap(idsOf))], records);
  if (!s || !Array.isArray(s.retained) || !Array.isArray(s.changes)) return null;
  const kept = new Set(s.retained);
  return { speaks, retained: (id) => kept.has(id), changes: s.changes };
}
/** Never "current" by default: a status nobody could check is "unavailable". */
const UNCHECKED = Object.freeze({ status: "unavailable", banner: null, can_regenerate: false, regenerate_disabled_reason: "the inputs could not be checked" });
function statusOf(record, state) {
  if (!state?.speaks(record)) return { ...UNCHECKED };
  const about = reportAssets(record);
  return reportStatus(record, { ...state, changes: state.changes.filter((c) => !c.subject_ids || about?.some((x) => c.subject_ids.includes(x))) });
}

async function create(request, store, { user, env, sources, now }) {
  const b = await readBody(request);
  if (b.error) return b.error;
  const { request_key, type, subject, as_of = null, run_id, accept_withheld = false, ...rest } = b.body;
  const extra = Object.keys(rest)[0];
  if (extra) return err(400, "unknown_field", { field: extra }); // a figure sent by the page is refused, not ignored
  if (typeof request_key !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(request_key)) return err(400, "invalid_request", { field: "request_key" });
  if (!Object.hasOwn(REPORT_TYPES, type ?? "")) return err(400, "unknown_report_type");
  if (!MADE_HERE.includes(type)) return err(422, "unsupported_type", { supported: MADE_HERE });
  const idOk = (v) => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,130}$/.test(v); // four asset ids and their separators are 123
  if (!subject || !idOk(subject.type) || !idOk(subject.id)) return err(400, "invalid_request", { field: "subject" });
  if (as_of !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(as_of))) return err(400, "invalid_request", { field: "as_of" });
  if (type === "scenario_run" ? !idOk(run_id) || as_of !== null : run_id !== undefined) return err(400, "invalid_request", { field: type === "scenario_run" && idOk(run_id) ? "as_of" : "run_id" });
  const days = retentionDays(env);
  if (!days) return err(503, "retention_not_set");
  if (!canOpen(sources, type)) return err(503, "source_unavailable");

  const ask = { type, subject: { type: subject.type, id: subject.id }, as_of, ...(run_id && { run_id }) };
  const src = await sources.open({ ...ask, user_id: user, now });
  if (!src || src.permitted !== true) return err(404, "not_found");
  if (src.refused) return err(409, src.refused);
  const created_at = new Date(now).toISOString();
  const made = regenerateSnapshot({ type, inputs: src.inputs, created_at }, src);
  if (!made.ok) return err(made.error === "demo_not_recorded" ? 422 : 409, made.error, { input: made.input ?? null });
  // One withheld rating among those compared needs the same consent as an asset's own.
  const held = type === "comparison" ? made.snapshot.subjects.filter((x) => x.rating?.status === "withheld")
    : made.snapshot.rating?.lifecycle === "withheld" ? [made.snapshot] : [];
  if (held.length && accept_withheld !== true) {
    return err(422, "subject_withheld", { reason_codes: [...new Set(held.flatMap((x) => x.rating.reason_codes ?? (x.rating.withheld_reason ? [x.rating.withheld_reason] : [])))] });
  }
  const built = buildReportRecord({ type, subject: ask.subject, inputs: src.inputs, requested_by: user, created_at, snapshot: made.snapshot });
  if (!built.ok) return err(built.http ?? 422, built.error);
  const out = await store.create(built.record, { request_key, request_digest: digest(ask), expires_at: new Date(now + days * DAY).toISOString() });
  if (!out.ok) return err(out.error === "report_too_large" ? 413 : 409, out.error);
  const r = out.record;
  if (r.deleted_at) return err(410, "deleted", { report_id: r.id, deleted_at: r.deleted_at });
  return json({ id: r.id, content_hash: r.content_hash, inputs: r.inputs, created_at: r.created_at, expires_at: r.expires_at }, out.existing ? 200 : 201);
}

/** opts: { now, reportSources }. */
export async function handleReportRecords(request, env, opts = {}) {
  const url = new URL(request.url);
  const m = /^\/api\/v1\/reports(?:\/([^/]+)(?:\/(download|verify))?)?\/?$/.exec(url.pathname);
  if (!m) return null;
  const [, id, action] = m, method = request.method, now = (opts.now || Date.now)();
  if (!env?.HEALTH_DB) return err(503, "store_unavailable");
  const store = new D1ReportRecords(env.HEALTH_DB);
  const at = new Date(now).toISOString();
  const sources = opts.reportSources ?? builtInSources(env, opts);
  try {
    if (id === "verify" && !action) {
      if (method !== "GET") return methodNotAllowed("GET");
      const rid = url.searchParams.get("id"), hash = url.searchParams.get("hash");
      const shape = publicVerify(() => null, rid, hash); // refuses a malformed pair before any read
      if (!shape.ok) return err(shape.http, shape.error);
      const row = await store.hashOf(rid, at);
      const { known, created_at } = publicVerify(() => row, rid, hash);
      return json({ known, created_at });
    }
    const auth = await requireSession(request, env);
    if (auth instanceof Response) return auth;
    const user = auth.user.id;

    if (!id) {
      if (method === "POST") return await create(request, store, { user, env, sources, now });
      if (method !== "GET") return methodNotAllowed("GET, POST");
      let records = await store.listFor(user, at);
      if (records.some((r) => r.type === "incident")) {
        const access = await incidentReportAccess(request, env, opts);
        records = records.filter((r) => r.type !== "incident" || access?.may(r.subject));
      }
      const state = await inputState(sources, records);
      if (!state && url.searchParams.has("status")) return err(503, "status_unavailable");
      const r = await listReports({ scanReports: async () => records }, { params: url.searchParams, session: { user_id: user, expires_at: Infinity }, now, statusOf: (x) => statusOf(x, state) });
      return json(r.body, r.status);
    }

    const allow = action === "download" ? "GET" : action === "verify" ? "POST" : "GET, DELETE";
    if (!allow.split(", ").includes(method)) return methodNotAllowed(allow);
    const record = /^rpt_[0-9a-hjkmnp-tv-z]{26}$/.test(id) ? await store.get(id) : null;
    if (!record || record.requested_by !== user) return err(404, "not_found");
    if (record.deleted_at) return err(410, "deleted", { report_id: id, deleted_at: record.deleted_at });
    if (record.expires_at <= at) return err(410, "expired", { report_id: id, expired_at: record.expires_at });
    const access = record.type === "incident" && method !== "DELETE" ? await incidentReportAccess(request, env, opts) : null;
    if (record.type === "incident" && method !== "DELETE" && !access?.may(record.subject)) return err(404, "not_found");
    if (method === "DELETE") return await store.remove(record, at) ? json({ report_id: id, deleted: true, deleted_at: at }) : err(410, "deleted", { report_id: id });

    if (action === "verify") {
      const b = await readBody(request);
      if (b.error) return b.error;
      const { format, artifact } = b.body;
      if ((format !== undefined && !FORMATS.includes(format)) || (artifact !== undefined && (typeof artifact !== "string" || format === undefined))) return err(400, "invalid_request", { field: format !== undefined && FORMATS.includes(format) ? "artifact" : "format" });
      if (!access && !canOpen(sources, record.type)) return err(503, "source_unavailable");
      const src = access ? { ...await access.open(record), permitted: true } : await sources.open({ type: record.type, subject: record.subject, as_of: null, inputs: record.inputs, created_at: record.created_at, user_id: user });
      if (!src || src.permitted !== true) return err(409, "inputs_not_retained");
      const status = statusOf(record, await inputState(sources, [record]));
      const v = regenerateAndVerify(record, src, { status, ...(format && { formats: [format], artifacts: artifact === undefined ? {} : { [format]: artifact } }) });
      if (!v.ok) return err(409, v.error === "input_missing" ? "inputs_not_retained" : v.error, { input: v.input ?? null });
      await store.log(record, "verified", { matches: v.matches, regenerated_hash: v.content_hash.regenerated }, at);
      return json({ matches: v.matches, stored_hash: record.content_hash, regenerated_hash: v.content_hash.regenerated, stored_intact: v.content_hash.stored_intact,
        differences: v.snapshot.differences, formats: Object.fromEntries(Object.entries(v.formats).map(([f, x]) => [f, { matches: x.matches, differences: x.differences }])) });
    }

    // From here the stored content is shown, so it must still match its own hash.
    const stored = verifyStored(record);
    if (!stored.matches) {
      await store.log(record, "integrity_failure", { computed_hash: stored.computed_hash }, at);
      return err(500, "integrity_check_failed", { report_id: id });
    }
    const status = statusOf(record, await inputState(sources, [record]));
    if (action === "download") {
      const r = renderReport(record, url.searchParams.get("format") ?? "", { status });
      if (!r.ok) return err(r.http, r.error, r.formats ? { formats: r.formats } : {});
      return new Response(r.body, { headers: { ...HEADERS, "content-type": r.media_type, "content-disposition": `attachment; filename="${r.filename}"`, "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" } });
    }
    const { snapshot, requested_by, ...meta } = record;
    return json({ ...meta, ...status });
  } catch {
    return err(503, "reports_unavailable");
  }
}

/** Daily clean-up of reports past their date. Off, and without a query, until the switch is on. */
export async function purgeReportRecords(env, now = Date.now()) {
  if (env?.REPORT_RECORDS_ENABLED !== "true" || !env.HEALTH_DB) return { skipped: true };
  return new D1ReportRecords(env.HEALTH_DB).purgeExpired(new Date(now).toISOString());
}
