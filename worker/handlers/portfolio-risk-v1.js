/**
 * worker/handlers/portfolio-risk-v1.js — look-through, concentration and
 * scenario routes (#230, #231).
 *
 *   GET  /api/v1/portfolios/{id}/lookthrough?as_of=&depth=
 *   GET  /api/v1/portfolios/{id}/lookthrough/runs?limit=&after=
 *   GET  /api/v1/portfolios/{id}/concentration?by=&as_of=&depth=
 *   GET  /api/v1/portfolios/{id}/analysis?as_of=&depth=&scenario=&asset_id=&discount=
 *   GET  /api/v1/scenarios/templates          public: parameters, bounds, what is not modelled
 *   POST /api/v1/scenarios/run                paid plans; counts against simulator.runs.day
 *   GET  /api/v1/scenarios/runs/{run_id}
 *
 * Dispatched by handleV1 only when PORTFOLIO_RISK_API_ENABLED is "true".
 * Returns null for any other path. Contract: docs/data-contracts/portfolio-risk-v1.md.
 *
 * These routes read stored look-through runs (migration 0066). They never
 * price a holding or read the registry, and no request can supply either:
 * with no stored run the reads are `unavailable` and a scenario is
 * `422 insufficient_inputs`. The reads write nothing.
 */

import { requireSession } from "../lib/auth.js";
import { getSubscription, requireTier, consumeQuota } from "../lib/tiers.js";
import { D1PortfolioStore } from "../lib/portfolio-store-d1.js";
import { lookThrough } from "../lib/lookthrough.js";
import { parseLookthroughQuery, lookthroughEnvelope, lookthroughError } from "../lib/lookthrough-read.js";
import { listTemplates, runScenario, SCENARIO_DISCLAIMER, TEMPLATES } from "../lib/scenarios.js";
import { listShockTemplates, runComposite, runShockScenario, SHOCK_TEMPLATES } from "../lib/scenario-shocks.js";
import { REDEMPTION_RUN_TEMPLATE } from "../lib/reserve-ladder.js";
import { envelope, parseAsOf, respond } from "../lib/read-envelope.js";
import { analysisFromRun } from "../lib/portfolio-analysis.js";
import { runObservations } from "../lib/portfolio-view-run.js";

export const PORTFOLIO_RISK_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/portfolios/{id}/lookthrough", issue: 230 },
  { method: "GET", path: "/api/v1/portfolios/{id}/lookthrough/runs", issue: 233 },
  { method: "GET", path: "/api/v1/portfolios/{id}/concentration", issue: 230 },
  { method: "GET", path: "/api/v1/portfolios/{id}/analysis", issue: 230 },
  { method: "GET", path: "/api/v1/scenarios/templates", issue: 231 },
  { method: "POST", path: "/api/v1/scenarios/run", issue: 231 },
  { method: "GET", path: "/api/v1/scenarios/runs/{id}", issue: 231 },
]);

export const QUOTA_KEY = "simulator.runs.day";
const MAX_BODY = 16 * 1024;
const BODY_KEYS = new Set(["template_id", "template_version", "shocks", "subject", "horizon", "parameters", "thresholds", "as_of"]);

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}
const methodNotAllowed = (allow) => json({ error: "method_not_allowed" }, 405, { allow });
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const refuse = (error, http, extra = {}) => json({ ok: false, error, ...extra }, http);

/** What the page and an API client may choose from. No user data. */
export function templateCatalog() {
  return {
    ok: true,
    templates: [...listTemplates(), ...listShockTemplates()],
    // Listed so its assumptions can be read; it needs reserve evidence no route supplies yet (#515).
    not_runnable: [{
      id: REDEMPTION_RUN_TEMPLATE.id, version: REDEMPTION_RUN_TEMPLATE.version, name: REDEMPTION_RUN_TEMPLATE.name,
      status: REDEMPTION_RUN_TEMPLATE.status, parameters: REDEMPTION_RUN_TEMPLATE.parameters.map((p) => ({ ...p })),
      not_modelled: [...REDEMPTION_RUN_TEMPLATE.not_modelled], reason: "no reserve ladder evidence is stored",
    }],
    disclaimer: SCENARIO_DISCLAIMER,
  };
}

export async function handlePortfolioRiskV1(request, env, opts = {}) {
  const url = new URL(request.url), method = request.method;
  const read = /^\/api\/v1\/portfolios\/([^/]+)\/(lookthrough\/runs|lookthrough|concentration|analysis)\/?$/.exec(url.pathname);
  const scenario = /^\/api\/v1\/scenarios\/(?:(templates)|(run)|runs\/([^/]+))\/?$/.exec(url.pathname);
  if (!read && !scenario) return null;

  if (scenario?.[1]) {
    if (method !== "GET") return methodNotAllowed("GET");
    return json(templateCatalog(), 200, { "cache-control": "public, max-age=300" });
  }
  if (scenario?.[2] ? method !== "POST" : method !== "GET") return methodNotAllowed(scenario?.[2] ? "POST" : "GET");
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const user = auth.user.id;
  const now = (opts.now || Date.now)();
  const store = new D1PortfolioStore(env.HEALTH_DB, { clock: () => now });

  if (read?.[2] === "lookthrough/runs") return listRuns(url, store, user, read[1], now);
  if (read?.[2] === "analysis") return readAnalysis(url, store, user, read[1], now);
  if (read) return readRun(request, url, store, user, read[1], read[2], now);
  if (scenario[2]) return postScenario(request, env, store, user, now);
  if (!/^scn_[0-9a-f]{32}$/.test(scenario[3])) return refuse("not_found", 404);
  const r = await store.loadScenarioRun(user, scenario[3]);
  return r.ok ? json({ ok: true, run: r.run, lookthrough_run_id: r.lookthrough_run_id }) : refuse("not_found", 404);
}

/* ---------- look-through and concentration ---------- */

async function readRun(request, url, store, user, portfolio_id, kind, now) {
  const self = url.pathname + url.search;
  const send = (body, httpStatus = 200) => respond(body, { httpStatus, noStore: true });
  const query = parseLookthroughQuery(url.searchParams, { now, kind });
  if (!query.ok) return send(lookthroughError(query.code, { now, self, field: query.field }), 400);
  const historical = query.run !== null || (query.as_of.explicit && !query.as_of.clamped);
  const found = query.run !== null ? await store.pinnedLookthroughRun(user, portfolio_id, query.run)
    : await store.latestLookthroughRun(user, portfolio_id, { as_of: new Date(query.as_of.ms).toISOString() });
  if (!found.ok) return send(lookthroughError("not_found", { now, self }), 404);
  // A named run that is not stored is a refusal. Another run never stands in for it.
  if (query.run !== null) {
    if (!found.run) return send(lookthroughError("not_found", { now, self, field: "run" }), 404);
    query.as_of = { ms: Date.parse(found.run.as_of), explicit: true, clamped: false };
  }

  if (!found.run) {
    // Nothing held is a known, empty answer. Holdings without a run are not,
    // and neither is a wallet nobody has read yet.
    const empty = !historical && await holdsNothing(store, user, portfolio_id);
    return send(lookthroughEnvelope({ kind, result: empty ? lookThrough([], {}) : null, portfolio_id, query, now, self }));
  }
  const { run, graph, input_positions } = found;
  let result = found.result;
  if (!url.searchParams.get("depth")) query.depth = run.max_depth;
  else if (query.depth !== run.max_depth) result = lookThrough(input_positions, graph, { maxDepth: query.depth, inputs: result.inputs });
  const body = lookthroughEnvelope({ kind, result, portfolio_id, graph, query, now, known_at: run.created_at, self });
  const { snapshot, changed } = await basisOf(store, user, portfolio_id, found, historical);
  body.data.run = { run_id: run.run_id, as_of: run.as_of, currency: run.currency, positions_changed_since: changed, snapshot };
  if (changed && body.status === "populated") body.status = "stale";
  return send(body);
}

const holdsNothing = async (store, user, portfolio_id) => !(await store.listPositions(user, portfolio_id))?.length
  && !(await store.db.prepare("SELECT 1 AS x FROM portfolio_membership_events WHERE portfolio_id = ? LIMIT 1").bind(portfolio_id).first());

/**
 * Everything /research/portfolio/ shows, in one answer: totals, positions, concentration and, when it was run before,
 * the scenario. This read runs no scenario: that is the POST, which has its own plan check and quota.
 */
async function readAnalysis(url, store, user, portfolio_id, now) {
  const p = url.searchParams, unknown = [...p.keys()].find((k) => !["as_of", "depth", "scenario", "asset_id", "discount"].includes(k));
  if (unknown) return refuse("invalid_request", 400, { field: unknown });
  const query = parseLookthroughQuery(new URLSearchParams(["as_of", "depth"].filter((k) => p.has(k)).map((k) => [k, p.get(k)])), { now, kind: "lookthrough" });
  if (!query.ok) return refuse("invalid_request", 400, { field: query.field });
  const historical = query.as_of.explicit && !query.as_of.clamped, as_of = new Date(query.as_of.ms).toISOString();
  const found = await store.latestLookthroughRun(user, portfolio_id, { as_of });
  if (!found.ok) return refuse("not_found", 404);
  const { base_currency } = await store.getPortfolio(user, portfolio_id);
  const base = { portfolio_id, requested_currency: base_currency, found, as_of };
  if (!found.run) {
    if (!historical && await holdsNothing(store, user, portfolio_id)) return json(analysisFromRun(base));
    return refuse("insufficient_inputs", 422, { missing: [{ input: "lookthrough_run", evidence: "a stored portfolio run", id: portfolio_id }] });
  }
  let scenario = null;
  if (p.has("scenario")) {
    const template = TEMPLATES.find((t) => t.id === p.get("scenario"));
    if (!template) return refuse("invalid_request", 400, { field: "scenario" });
    const parameters = Object.fromEntries(["asset_id", "discount"].filter((k) => p.has(k)).map((k) => [k, p.get(k)]));
    const out = found.run.currency === "USD" ? computeScenario({ template_id: template.id, template_version: template.version, subject: { id: portfolio_id }, parameters }, found) : { ok: false };
    const stored = out.ok ? await store.loadScenarioRun(user, out.run.run_id) : { ok: false };
    if (stored.ok) scenario = stored.run;
  }
  const { snapshot, changed } = await basisOf(store, user, portfolio_id, found, historical);
  const analysis = analysisFromRun({ ...base, depth: p.get("depth") ? query.depth : null, scenario, changed });
  return json({ ...analysis, run: { run_id: found.run.run_id, as_of: found.run.as_of, positions_changed_since: changed, snapshot } });
}

/** The stored runs, newest date first, so a caller can name one with ?run=. No figure is listed. */
async function listRuns(url, store, user, portfolio_id, now) {
  const self = url.pathname + url.search;
  const send = (body, httpStatus = 200) => respond(body, { httpStatus, noStore: true });
  const bad = (field) => send(lookthroughError("invalid_parameter", { now, self, field }), 400);
  const limit = url.searchParams.get("limit") ?? "50", after = url.searchParams.get("after");
  if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100) return bad("limit");
  const found = await store.listLookthroughRuns(user, portfolio_id, { limit: Number(limit), after });
  if (!found.ok) return found.error === "not_found" ? send(lookthroughError("not_found", { now, self }), 404) : bad("after");
  const { runs, more } = found;
  const next = more ? `${url.pathname}?limit=${limit}&after=${runs.at(-1).run_id}` : null;
  return send(envelope({ data: { portfolio_id, runs }, status: runs.length || after !== null ? "populated" : "empty", asOf: now, knownAt: now, now, self, next }));
}

/** The sealed snapshot a run came from (null for a run made another way), and whether the portfolio has changed since. */
async function basisOf(store, user, portfolio_id, { run, result, input_positions }, historical) {
  const o = await runObservations(store.db, portfolio_id, { run, input_positions, price_snapshot_id: result.inputs.price_snapshot_id });
  const changed = historical ? null : o ? o.changed : await store.positionsChangedSince(user, portfolio_id, input_positions);
  return { snapshot: o?.snapshot ?? null, changed };
}

/* ---------- scenarios ---------- */

async function postScenario(request, env, store, user, now) {
  const text = await request.text();
  if (text.length > MAX_BODY) return refuse("payload_too_large", 413);
  let b;
  try { b = JSON.parse(text); } catch { return refuse("invalid_json", 400); }
  if (!plain(b)) return refuse("invalid_request", 400, { field: "body" });
  const unknown = Object.keys(b).filter((k) => !BODY_KEYS.has(k)).sort();
  if (unknown.length) return refuse("invalid_request", 400, { field: unknown[0] });
  for (const k of ["parameters", "thresholds"]) if (b[k] !== undefined && !plain(b[k])) return refuse("invalid_request", 400, { field: k });
  if (b.subject?.type !== "portfolio" || typeof b.subject.id !== "string" || !b.subject.id) {
    return refuse("invalid_request", 400, { field: "subject", reason: "only a portfolio can be the subject" });
  }
  if (b.as_of !== undefined && typeof b.as_of !== "string") return refuse("invalid_as_of", 400, { field: "as_of" });
  const asOf = parseAsOf(b.as_of ?? null, now);
  if (!asOf.ok) return refuse("invalid_as_of", 400, { field: "as_of" });

  const sub = await requireTier(user, "pro", env);
  if (sub instanceof Response) return sub;
  const found = await store.latestLookthroughRun(user, b.subject.id, { as_of: new Date(asOf.ms).toISOString() });
  if (!found.ok) return refuse("not_found", 404);
  if (!found.run) return refuse("insufficient_inputs", 422, { missing: [{ input: "lookthrough_run", id: b.subject.id }] });
  // The engines label every amount USD.
  if (found.run.currency !== "USD") return refuse("insufficient_inputs", 422, { missing: [{ input: "usd_values", currency: found.run.currency }] });

  const out = computeScenario(b, found);
  if (!out.ok) { const { ok, http, error, ...detail } = out; return refuse(error, http, detail); }
  const run = out.run;
  const basis = await basisOf(store, user, b.subject.id, found, asOf.explicit && !asOf.clamped);
  const input_run = { run_id: found.run.run_id, as_of: found.run.as_of, positions_changed_since: basis.changed, snapshot: basis.snapshot };

  // The same inputs give the same stored run; reading it again is not a new run.
  const stored = await store.loadScenarioRun(user, run.run_id);
  if (stored.ok) return json({ ok: true, run: stored.run, input_run, already_stored: true });
  const quota = await consumeQuota(env, user, sub.tier, QUOTA_KEY);
  if (!quota.ok) return refuse("quota_exceeded", 429, { quota_key: QUOTA_KEY, used: quota.used, limit: quota.limit, retry_at: quota.retry_at });
  await store.saveScenarioRun(user, b.subject.id, found.run.run_id, run);
  return json({ ok: true, run, input_run, already_stored: false }, 201);
}

/** Run the request over one stored look-through. Pure; a stored report is rebuilt with it (#234). */
export function computeScenario(b, { run, result, graph }) {
  // The run is dated by its look-through, so a repeat gives the same run id.
  const request = { subject: { type: "portfolio", id: b.subject.id }, as_of: run.as_of, ...(b.horizon !== undefined ? { horizon: b.horizon } : {}) };
  // A class shock needs both the class and whether the asset is pegged; with either unknown the engine excludes and lists the holding.
  const asset_meta = Object.fromEntries(Object.entries(graph)
    .filter(([, n]) => typeof n.class === "string" && typeof n.pegged === "boolean").map(([id, n]) => [id, { class: n.class, pegged: n.pegged }]));
  const inputs = { legs: result.legs, snapshot_ids: result.inputs.price_snapshot_id ? [result.inputs.price_snapshot_id] : [],
    registry_version: result.inputs.registry_version, asset_meta };
  if (b.shocks !== undefined) {
    const extra = ["template_id", "template_version", "parameters", "thresholds"].find((k) => b[k] !== undefined);
    if (extra) return { ok: false, error: "invalid_request", http: 400, field: extra, reason: "not used with shocks" };
    return runComposite({ ...request, shocks: b.shocks }, inputs);
  }
  const pick = { ...request, template_id: b.template_id, template_version: b.template_version, parameters: b.parameters ?? {} };
  if (b.template_id === REDEMPTION_RUN_TEMPLATE.id) {
    return { ok: false, error: "insufficient_inputs", http: 422, missing: [{ input: "reserve_ladder" }] };
  }
  if (SHOCK_TEMPLATES.some((t) => t.id === b.template_id)) {
    if (b.thresholds !== undefined) return { ok: false, error: "invalid_request", http: 400, field: "thresholds" };
    return runShockScenario(pick, inputs);
  }
  return runScenario({ ...pick, ...(b.thresholds ? { thresholds: b.thresholds } : {}) }, inputs, { templates: TEMPLATES });
}
