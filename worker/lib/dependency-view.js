/**
 * worker/lib/dependency-view.js — dependency queries for one subject or a set
 * (#518), over the as-of view from worker/lib/dependency-graph.js (#517).
 * Pure: no D1, fetch or clock. The handler (S03 wires the route) loads the
 * rows, builds the view with graphAsOf and calls answerDependencies /
 * answerShared.
 *
 * Contract: docs/data-contracts/dependencies.md, section "Queries (#518)".
 * Tests: test/dependency-view.mjs.
 *
 * Reliance direction. Every followed edge is read as "holder relies on
 * target":
 *   - all five dependency kinds (priced_by … depends_on): from relies on to;
 *   - representation kinds wraps, receipt_of, bridged_from, issued_by,
 *     custodied_by: from relies on to;
 *   - underlying_of is read in reverse (to relies on from), as lookthrough
 *     and capitalization double-counting already read it;
 *   - lineage kinds (migrated_to, redenominated_to, merged_into, split_into)
 *     are history, not reliance, and are not followed.
 * "down" walks from a holder to what it relies on; "up" walks to dependents.
 *
 * Every edge in the view was in force at the view's as_of (graphAsOf filters
 * on valid time), so closed edges are followed for a historical as_of.
 * Disputed edges are followed and returned with their state, and the answer
 * is "partial".
 *
 * Guards: depth is capped at lookthrough's DEFAULT_MAX_DEPTH; an edge back to
 * a node on the current path is returned once, marked closes_cycle, and not
 * followed; every edge examined counts as one step and a request stops at
 * MAX_STEPS with step_limit_hit set.
 *
 * Indicators are counts and sums, labelled as such. Nothing here is a score,
 * a probability or a loss.
 */

import { DEFAULT_MAX_DEPTH } from "./lookthrough.js";
import { envelope, errorBody, parseAsOf as parseV1AsOf } from "./read-envelope.js";
import * as D from "./decimal.js";

export const DEPENDENCY_VIEW_CONTRACT_VERSION = "1.0.0";
export const MAX_DEPTH = DEFAULT_MAX_DEPTH;
export const MAX_STEPS = 2000;
export const MAX_PATHS = 20;
export const MAX_SHARED_SUBJECTS = 20;
export const DIRECTIONS = Object.freeze(["down", "up", "both"]);
export const COPY = Object.freeze({
  recorded: "Dependencies recorded as of {date}. Absence of an edge means none is recorded, not that none exists.",
  indicators: "Counts and sums of recorded edges. They are not a rating, a probability or a loss.",
});

const FORWARD = new Set(["priced_by", "collateralised_by", "governed_by", "settles_on", "depends_on",
  "wraps", "receipt_of", "bridged_from", "issued_by", "custodied_by"]);
const REVERSED = new Set(["underlying_of"]);
export const FOLLOWED_KINDS = Object.freeze([...FORWARD, ...REVERSED].sort());

const ID_RE = /^(ast|col|dep|ent|prt)_[0-9a-hjkmnp-tv-z]{1,26}$/;
const TYPE = { ast: "asset", col: "collection", dep: "deployment", ent: "entity", prt: "protocol" };
const typeOf = (id) => TYPE[id.slice(0, 3)];
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const iso = (ms) => (Number.isSafeInteger(ms) ? new Date(ms).toISOString() : null);

/** The view's edges as reliance edges (holder relies on target), with stable keys. */
export function relianceEdges(view, kinds = null) {
  const out = [];
  for (const e of view.edges) {
    if (kinds && !kinds.includes(e.kind)) continue;
    const reversed = REVERSED.has(e.kind);
    if (!reversed && !FORWARD.has(e.kind)) continue;
    const holder = reversed ? e.to : e.from, target = reversed ? e.from : e.to;
    out.push({
      key: `${e.kind}:${holder}>${target}${e.dependency_type ? "#" + e.dependency_type : ""}`,
      kind: e.kind, family: e.family, holder, target, read_reversed: reversed,
      dependency_type: e.dependency_type ?? null, state: e.state,
      basis: e.basis ?? null, inferred: e.inferred === true,
      criticality: e.criticality ?? "unknown", criticality_reason: e.criticality_reason ?? null,
      confidence: e.confidence ?? "unknown", exposure: e.exposure ?? null, review: e.review ?? "none",
      source: e.source_ref ?? null, evidence_locator: e.evidence_locator ?? null, as_of: iso(e.observed_at),
      valid_from: iso(e.valid_from), valid_to: iso(e.valid_to),
    });
  }
  return out.sort((a, b) => cmpStr(a.key, b.key));
}

function adjacency(edges) {
  const down = new Map(), up = new Map();
  for (const e of edges) {
    down.set(e.holder, [...(down.get(e.holder) || []), e]);
    up.set(e.target, [...(up.get(e.target) || []), e]);
  }
  return { down, up };
}
const far = (e, dir) => (dir === "down" ? e.target : e.holder);

function cycleKey(c) {
  const ring = c.slice(0, -1);
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const rot = [...ring.slice(i), ...ring.slice(0, i)].join(">");
    if (best === null || rot < best) best = rot;
  }
  return best;
}

/* Bounded walk from `start` in one direction. Shares `budget` across calls. */
function walk(adj, start, dir, depth, budget, found) {
  const best = new Map([[start, 0]]);
  const visit = (node, d, stack) => {
    for (const e of adj[dir].get(node) || []) {
      if (budget.steps >= MAX_STEPS) { budget.hit = true; return; }
      budget.steps++;
      const next = far(e, dir);
      const hop = d + 1;
      if (stack.includes(next)) {
        const c = [...stack.slice(stack.indexOf(next)), next];
        found.cycles.set(cycleKey(c), c);
        if (hop <= depth) record(found, e, dir, hop, true);
        continue;
      }
      if (hop > depth) { found.depth_limit_hit = true; continue; }
      record(found, e, dir, hop, false);
      if ((best.get(next) ?? Infinity) <= hop) continue;
      best.set(next, hop);
      visit(next, hop, [...stack, next]);
      if (budget.hit) return;
    }
  };
  visit(start, 0, [start]);
}
function record(found, e, dir, hop, closesCycle) {
  const k = `${dir}|${e.key}`;
  const prev = found.edges.get(k);
  if (!prev) found.edges.set(k, { ...e, direction: dir, hop, closes_cycle: closesCycle });
  else {
    if (hop < prev.hop) prev.hop = hop;
    if (!closesCycle) prev.closes_cycle = false;
  }
}

/**
 * Direct and indirect dependencies (down), dependents (up) or both, for one subject.
 * opts: { direction = "down", depth = 1, kinds?, known?: Set<id>, caps?: { [id]: { value, unit, as_of, source } },
 *         now?: unix ms, freshness?: { recorded_at, stale } }
 */
export function subjectDependencies(view, subjectId, opts = {}) {
  const direction = opts.direction ?? "down";
  const depth = opts.depth ?? 1;
  const base = {
    contract_version: DEPENDENCY_VIEW_CONTRACT_VERSION, view_version: view?.version ?? null, as_of: iso(view?.as_of),
    subject: { id: subjectId, type: ID_RE.test(String(subjectId)) ? typeOf(subjectId) : null }, direction,
    depth: { requested: depth, max: MAX_DEPTH },
    copy: { recorded: COPY.recorded.replace("{date}", iso(view?.as_of)?.slice(0, 10) ?? "unknown"), indicators: COPY.indicators },
  };
  if (!view || !Array.isArray(view.edges)) return { ...base, state: "unavailable", reason: "the dependency view could not be built", edges: [], nodes: [] };
  if (!ID_RE.test(String(subjectId)) || (opts.known && !opts.known.has(subjectId))) {
    return { ...base, state: "subject_unknown", edges: [], nodes: [] };
  }
  const all = relianceEdges(view, opts.kinds ?? null);
  const adj = adjacency(all);
  const budget = { steps: 0, hit: false };
  const found = { edges: new Map(), cycles: new Map(), depth_limit_hit: false };
  for (const dir of direction === "both" ? ["down", "up"] : [direction]) walk(adj, subjectId, dir, depth, budget, found);

  const edges = [...found.edges.values()].sort((a, b) => cmpStr(a.direction, b.direction) || a.hop - b.hop || cmpStr(a.key, b.key));
  const nodeHop = new Map();
  for (const e of edges) {
    const id = far(e, e.direction);
    if (id === subjectId) continue;
    const k = `${e.direction}|${id}`;
    if (!nodeHop.has(k) || nodeHop.get(k) > e.hop) nodeHop.set(k, e.hop);
  }
  const nodes = [...nodeHop.entries()].map(([k, hop]) => { const [dir, id] = k.split("|"); return { id, type: typeOf(id), direction: dir, hop }; })
    .sort((a, b) => cmpStr(a.direction, b.direction) || a.hop - b.hop || cmpStr(a.id, b.id));
  const flagged = edges.filter((e) => e.state === "disputed" || e.review === "due");
  const partialReasons = [
    ...(flagged.some((e) => e.state === "disputed") ? ["disputed_edges"] : []),
    ...(flagged.some((e) => e.review === "due") ? ["edges_past_review"] : []),
    ...(view.state === "partial" ? ["rows_refused_by_the_view"] : []),
    ...(budget.hit ? ["step_limit_hit"] : []),
  ];
  const state = edges.length === 0 && !budget.hit ? "none_recorded" : partialReasons.length ? "partial" : "computed";
  return {
    ...base, state, ...(partialReasons.length ? { partial_reasons: partialReasons } : {}),
    historical: Number.isSafeInteger(opts.now) ? view.as_of < opts.now : null,
    freshness: carryFreshness(opts),
    guards: {
      depth_limit_hit: found.depth_limit_hit, cycles: [...found.cycles.values()].sort((a, b) => cmpStr(a.join(">"), b.join(">"))),
      steps: budget.steps, max_steps: MAX_STEPS, step_limit_hit: budget.hit,
    },
    edges, nodes,
    indicators: indicators(subjectId, all, opts.caps ?? null),
  };
}

/* opts.freshness { recorded_at: unix ms of the newest registry write, stale: boolean } — the caller judges
   staleness with worker/lib/freshness.js (thresholds live only there); this only carries it. */
function carryFreshness(opts) {
  const f = opts.freshness;
  if (!f || !Number.isSafeInteger(f.recorded_at) || typeof f.stale !== "boolean") return null;
  return { recorded_at: iso(f.recorded_at), stale: f.stale };
}

/* Counts and sums only, each labelled. */
function indicators(subjectId, all, caps) {
  const down1 = all.filter((e) => e.holder === subjectId);
  const up1 = all.filter((e) => e.target === subjectId);
  const dependents = [...new Set(up1.map((e) => e.holder))].sort();
  const kindKey = (e) => e.kind + (e.dependency_type ? "#" + e.dependency_type : "");
  const perKind = new Map();
  for (const e of down1) perKind.set(kindKey(e), (perKind.get(kindKey(e)) || 0) + 1);
  let dependentValue = null;
  if (caps) {
    const counted = dependents.filter((id) => caps[id] && D.isDecimal(caps[id].value));
    const units = [...new Set(counted.map((id) => caps[id].unit))];
    const missing = dependents.filter((id) => !counted.includes(id));
    dependentValue = units.length > 1
      ? { value: null, unit: null, reason: "mixed_units", counted: counted.length, missing }
      : { value: counted.length ? D.sum(counted.map((id) => caps[id].value)) : null, unit: units[0] ?? null,
          counted: counted.length, missing, ...(counted.length ? {} : { reason: "no_published_capitalization" }),
          basis: "sum of the published capitalization of direct dependents (#165); a sum, not a loss" };
  }
  return {
    basis: "counts_and_sums_of_recorded_edges",
    direct_dependencies: down1.length,
    direct_dependents: dependents.length,
    dependent_value: dependentValue,
    sole_of_kind: down1.map((e) => ({ kind: e.kind, dependency_type: e.dependency_type, target: e.target, sole: perKind.get(kindKey(e)) === 1 }))
      .sort((a, b) => cmpStr(a.kind, b.kind) || cmpStr(a.target, b.target)),
  };
}

/* All simple paths holder→…→target from `from`, up to depth, bounded by budget and MAX_PATHS per end node. */
function simplePaths(adj, from, depth, budget, onPath) {
  const go = (node, nodes, keys) => {
    for (const e of adj.down.get(node) || []) {
      if (budget.steps >= MAX_STEPS) { budget.hit = true; return; }
      budget.steps++;
      if (nodes.includes(e.target)) { budget.cycles.add(cycleKey([...nodes.slice(nodes.indexOf(e.target)), e.target])); continue; }
      if (keys.length + 1 > depth) { budget.depth_limit_hit = true; continue; }
      const n2 = [...nodes, e.target], k2 = [...keys, e.key];
      onPath(e.target, { nodes: n2, edges: k2 });
      go(e.target, n2, k2);
      if (budget.hit) return;
    }
  };
  go(from, [from], []);
}
const pathOrder = (a, b) => a.edges.length - b.edges.length || cmpStr(a.nodes.join(">"), b.nodes.join(">")) || cmpStr(a.edges.join(","), b.edges.join(","));

/**
 * Paths between two subjects: paths_down (from relies, through the path, on to)
 * and paths_up (to relies on from). Bounded by depth, MAX_PATHS and MAX_STEPS.
 */
export function dependencyPaths(view, from, to, { depth = MAX_DEPTH, kinds = null } = {}) {
  const all = relianceEdges(view, kinds);
  const adj = adjacency(all);
  const budget = { steps: 0, hit: false, cycles: new Set(), depth_limit_hit: false };
  const collect = (a, b) => {
    const out = [];
    simplePaths(adj, a, depth, budget, (end, p) => { if (end === b) out.push(p); });
    out.sort(pathOrder);
    return { paths: out.slice(0, MAX_PATHS), truncated: out.length > MAX_PATHS };
  };
  const down = collect(from, to), up = collect(to, from);
  const used = new Set([...down.paths, ...up.paths].flatMap((p) => p.edges));
  return {
    contract_version: DEPENDENCY_VIEW_CONTRACT_VERSION, view_version: view.version, as_of: iso(view.as_of),
    from, to, paths_down: down.paths, paths_up: up.paths,
    state: down.paths.length || up.paths.length ? "computed" : "none_recorded",
    guards: { depth_limit_hit: budget.depth_limit_hit, cycles_broken: budget.cycles.size, steps: budget.steps, max_steps: MAX_STEPS,
      step_limit_hit: budget.hit, paths_truncated: down.truncated || up.truncated, max_paths: MAX_PATHS },
    edges: all.filter((e) => used.has(e.key)),
  };
}

/**
 * Dependencies common to two or more members of a set (comparison, watchlist,
 * portfolio), each with the members that reach it and their paths.
 */
export function sharedDependencies(view, subjects, { depth = MAX_DEPTH, kinds = null } = {}) {
  const members = [...new Set(subjects)].sort();
  const all = relianceEdges(view, kinds);
  const adj = adjacency(all);
  const budget = { steps: 0, hit: false, cycles: new Set(), depth_limit_hit: false };
  const reach = new Map();       // dependency id → Map(member → paths[])
  for (const m of members) {
    simplePaths(adj, m, depth, budget, (end, p) => {
      if (end === m) return;
      const byMember = reach.get(end) || new Map();
      byMember.set(m, [...(byMember.get(m) || []), p]);
      reach.set(end, byMember);
    });
  }
  const shared = [...reach.entries()].filter(([, byM]) => byM.size >= 2).map(([id, byM]) => ({
    id, type: typeOf(id), member_count: byM.size,
    members: [...byM.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([subject, paths]) => {
      const sorted = [...paths].sort(pathOrder);
      return { subject, paths: sorted.slice(0, MAX_PATHS), paths_truncated: sorted.length > MAX_PATHS };
    }),
  })).sort((a, b) => b.member_count - a.member_count || cmpStr(a.id, b.id));
  const used = new Set(shared.flatMap((s) => s.members.flatMap((m) => m.paths.flatMap((p) => p.edges))));
  return {
    contract_version: DEPENDENCY_VIEW_CONTRACT_VERSION, view_version: view.version, as_of: iso(view.as_of),
    copy: { recorded: COPY.recorded.replace("{date}", iso(view.as_of).slice(0, 10)) },
    subjects: members, state: shared.length ? "computed" : "none_recorded", shared,
    guards: { depth_limit_hit: budget.depth_limit_hit, cycles_broken: budget.cycles.size, steps: budget.steps, max_steps: MAX_STEPS, step_limit_hit: budget.hit },
    edges: all.filter((e) => used.has(e.key)),
  };
}

/* ---------- request parsing and schema ---------- */

/**
 * Query string → options, or { error, field } for a 400. Takes URLSearchParams or a plain object.
 * as_of follows the read API (read-envelope.js parseAsOf): ISO-8601 or unix ms; a time after
 * `now` is read as now and reported as clamped. Without `now`, as_of is only checked.
 */
export function parseDependencyQuery(q, now = null) {
  const get = (k) => (typeof q.get === "function" ? q.get(k) : q[k]) ?? null;
  const direction = get("direction") ?? "down";
  if (!DIRECTIONS.includes(direction)) return { error: "invalid_request", field: "direction" };
  const depthRaw = get("depth") ?? "1";
  if (!/^[1-9][0-9]?$/.test(depthRaw) || Number(depthRaw) > MAX_DEPTH) return { error: "invalid_request", field: "depth", max: MAX_DEPTH };
  const asOf = parseAsOf(get("as_of"), now);
  if (asOf === undefined) return { error: "invalid_request", field: "as_of" };
  const kindsRaw = get("kinds");
  const kinds = kindsRaw ? [...new Set(kindsRaw.split(","))].sort() : null;
  if (kinds && kinds.some((k) => !FOLLOWED_KINDS.includes(k))) return { error: "invalid_request", field: "kinds" };
  return { direction, depth: Number(depthRaw), as_of: asOf?.ms ?? null, as_of_clamped: asOf?.clamped ?? false, kinds };
}
/** ?subjects=a,b,… for the shared query: 2..MAX_SHARED_SUBJECTS canonical ids. */
export function parseSharedQuery(q, now = null) {
  const get = (k) => (typeof q.get === "function" ? q.get(k) : q[k]) ?? null;
  const list = [...new Set(String(get("subjects") ?? "").split(",").filter(Boolean))];
  if (list.length < 2 || list.length > MAX_SHARED_SUBJECTS || list.some((s) => !ID_RE.test(s))) {
    return { error: "invalid_request", field: "subjects", min: 2, max: MAX_SHARED_SUBJECTS };
  }
  const asOf = parseAsOf(get("as_of"), now);
  if (asOf === undefined) return { error: "invalid_request", field: "as_of" };
  return { subjects: list.sort(), as_of: asOf?.ms ?? null, as_of_clamped: asOf?.clamped ?? false };
}
// null → not given; undefined → invalid; else { ms, clamped }.
function parseAsOf(v, now) {
  if (v == null || v === "") return null;
  if (!/^(\d+|\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?)$/.test(v)) return undefined;
  const r = parseV1AsOf(v, Number.isSafeInteger(now) ? now : Number.MAX_SAFE_INTEGER);
  return r.ok ? { ms: r.ms, clamped: r.clamped } : undefined;
}

const FORBIDDEN_KEYS = /"(score|rating|probability|severity|loss|expected_loss|pagerank|betweenness|centrality)"\s*:/i;

/** Problems with a response body (empty = valid). Every edge needs source and as_of; paths name returned edges. */
export function checkDependencyResponse(body) {
  const p = [];
  if (!body || typeof body !== "object") return ["not an object"];
  const edges = Array.isArray(body.edges) ? body.edges : [];
  const keys = new Set(edges.map((e) => e.key));
  edges.forEach((e, i) => {
    if (typeof e.source !== "string" || !e.source.trim()) p.push(`edges[${i}] has no source`);
    if (typeof e.as_of !== "string" || Number.isNaN(Date.parse(e.as_of))) p.push(`edges[${i}] has no as_of`);
    if (typeof e.kind !== "string" || !FOLLOWED_KINDS.includes(e.kind)) p.push(`edges[${i}] kind is not followed`);
  });
  const paths = [...(body.paths_down || []), ...(body.paths_up || []), ...(body.shared || []).flatMap((s) => s.members.flatMap((m) => m.paths))];
  paths.forEach((path, i) => path.edges.forEach((k) => { if (!keys.has(k)) p.push(`path ${i} names edge ${k} that is not returned`); }));
  if (FORBIDDEN_KEYS.test(JSON.stringify(body))) p.push("a structural indicator is presented as a score, rating, probability or loss");
  return p;
}

const V1_STATUS = { computed: "populated", partial: "partial", none_recorded: "empty" };
const qs = (query) => {
  const u = typeof query?.get === "function" ? new URLSearchParams(query) : new URLSearchParams(Object.entries(query || {}).filter(([, v]) => v != null));
  const t = u.toString();
  return t ? "?" + t : "";
};
function badRequest(q, now, self) {
  const code = q.field === "as_of" ? "invalid_as_of" : q.field === "subjects" || q.field === "subject" ? "invalid_id" : "invalid_parameter";
  const msg = `${q.field} is not valid` + (q.max ? ` (maximum ${q.max}${q.min ? `, minimum ${q.min}` : ""})` : "");
  return { http: 400, body: errorBody(code, msg, { now, self }) };
}

/**
 * Request → { http, body } for GET /api/v1/subjects/{type}/{id}/dependencies.
 * body is the v1 read envelope (worker/lib/read-envelope.js); data is the subject answer.
 * ctx: { buildView(as_of ms) → view | null, known: Set<id>, caps?, now, freshness? }.
 */
export function answerDependencies(subjectId, query, ctx) {
  const now = ctx.now;
  const self = `/api/v1/subjects/${ID_RE.test(String(subjectId)) ? typeOf(subjectId) : "unknown"}/${encodeURIComponent(subjectId)}/dependencies${qs(query)}`;
  const q = parseDependencyQuery(query, now);
  if (q.error) return badRequest(q, now, self);
  const t = q.as_of ?? now;
  const view = ctx.buildView(t);
  const data = subjectDependencies(view, subjectId, { ...q, known: ctx.known, caps: ctx.caps, now, freshness: ctx.freshness });
  if (data.state === "subject_unknown") return { http: 404, body: errorBody("not_found", "subject_unknown: no published subject with this id", { now, self }) };
  if (data.state === "unavailable") return { http: 503, body: errorBody("registry_unavailable", data.reason, { now, self }) };
  if (q.as_of_clamped) data.as_of_clamped = true;
  const status = data.freshness?.stale && data.state !== "none_recorded" ? "stale" : V1_STATUS[data.state];
  return { http: 200, body: envelope({ data, status, asOf: view.as_of, knownAt: now, now, self }) };
}
/** Request → { http, body } for GET /api/v1/dependencies/shared?subjects=…, as a v1 envelope. */
export function answerShared(query, ctx) {
  const now = ctx.now;
  const self = `/api/v1/dependencies/shared${qs(query)}`;
  const q = parseSharedQuery(query, now);
  if (q.error) return badRequest(q, now, self);
  const unknown = q.subjects.filter((s) => ctx.known && !ctx.known.has(s));
  if (unknown.length) return { http: 404, body: errorBody("not_found", `subject_unknown: ${unknown.join(",")}`, { now, self }) };
  const view = ctx.buildView(q.as_of ?? now);
  if (!view) return { http: 503, body: errorBody("registry_unavailable", "the dependency view could not be built", { now, self }) };
  const data = sharedDependencies(view, q.subjects);
  return { http: 200, body: envelope({ data, status: V1_STATUS[data.state], asOf: view.as_of, knownAt: now, now, self }) };
}
