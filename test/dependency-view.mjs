// test/dependency-view.mjs — #518 dependency queries over the #517 as-of view.
// Fixture-only: the synthetic graph #518 lists (two assets sharing one feed, a
// bridged asset and its canonical form, a three-level chain, a two-node cycle,
// a subject with no edges, one disputed edge). Expected sets are listed by hand.
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import {
  DEPENDENCY_VIEW_CONTRACT_VERSION, MAX_DEPTH, MAX_STEPS, MAX_PATHS, FOLLOWED_KINDS, COPY,
  subjectDependencies, dependencyPaths, sharedDependencies, relianceEdges,
  parseDependencyQuery, parseSharedQuery, checkDependencyResponse, answerDependencies, answerShared,
} from "../worker/lib/dependency-view.js";
import { DEFAULT_MAX_DEPTH } from "../worker/lib/lookthrough.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortS = (xs) => [...xs].sort();

/* ---------- fixture graph (invented ids) ---------- */
const A1 = "ast_a1", A2 = "ast_a2", FEED = "dep_feed1";                         // two assets sharing one feed
const AB = "ast_brdgd1", AC = "ast_can0n1", BRIDGE = "ent_brdg1";               // bridged asset and its canonical form
const C1 = "ast_c1", C2 = "ast_c2", C3 = "ast_c3", ISS = "ent_ssr1";            // three-level chain
const Y1 = "prt_y1", Y2 = "prt_y2";                                             // two-node cycle
const NONE = "ast_n0n3";                                                        // no edges
const K = "ast_k1", KW = "ast_kw1";                                             // underlying_of, read in reverse
const OLD = "ast_0d1", NEW = "ast_nw1";                                         // lineage, not reliance
const T0 = Date.parse("2026-11-01T00:00:00Z"), T = Date.parse("2026-12-01T00:00:00Z"), NOW = Date.parse("2026-12-15T00:00:00Z");
const prov = (n) => ({ source_ref: `src:fixture-${n}`, observed_at: T0 + n * 1000, recorded_at: T0 + n * 1000 + 1, recorded_by: "steward:fixture", evidence_locator: `fixture://ev/${n}` });
let n = 0;
const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++n, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov(n), ...extra });
const rel = (kind, from_id, to_id, extra = {}) => ({ id: 500 + ++n, kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null, ...prov(n), ...extra });
const DEPS = [
  dep("priced_by", A1, FEED, { criticality: "required", criticality_reason: "only feed on the lending market" }),
  dep("priced_by", A2, FEED),
  dep("collateralised_by", A2, C3, { state: "disputed" }),
  dep("depends_on", AB, BRIDGE, { dependency_type: "bridge" }),
  dep("depends_on", Y1, Y2, { dependency_type: "upstream_protocol" }),
  dep("depends_on", Y2, Y1, { dependency_type: "upstream_protocol" }),
];
const RELS = [
  rel("bridged_from", AB, AC),
  rel("wraps", C1, C2), rel("receipt_of", C2, C3), rel("issued_by", C3, ISS),
  rel("underlying_of", K, KW),
  rel("migrated_to", OLD, NEW),
];
const view = graphAsOf({ relationships: RELS, dependencies: DEPS }, T).view;
const KNOWN = new Set([A1, A2, FEED, AB, AC, BRIDGE, C1, C2, C3, ISS, Y1, Y2, NONE, K, KW, OLD, NEW]);
const keys = (r, dir) => r.edges.filter((e) => !dir || e.direction === dir).map((e) => e.key);
const q = (id, o = {}) => subjectDependencies(view, id, { known: KNOWN, now: NOW, ...o });

check("contract 1.0.0; depth cap reuses lookthrough's DEFAULT_MAX_DEPTH", DEPENDENCY_VIEW_CONTRACT_VERSION === "1.0.0" && MAX_DEPTH === DEFAULT_MAX_DEPTH);
check("lineage kinds are not followed; underlying_of is read in reverse",
  !FOLLOWED_KINDS.includes("migrated_to") && relianceEdges(view).some((e) => e.kind === "underlying_of" && e.holder === KW && e.target === K && e.read_reversed));

/* ---------- direct and indirect, both directions (hand-listed) ---------- */
{
  const r = q(C1, { depth: 3 });
  check("three-level chain down from C1 at depth 3: wraps, receipt_of, issued_by with hops 1, 2, 3",
    eq(r.edges.map((e) => [e.key, e.hop]), [[`wraps:${C1}>${C2}`, 1], [`receipt_of:${C2}>${C3}`, 2], [`issued_by:${C3}>${ISS}`, 3]]) &&
    r.state === "computed" && !r.guards.depth_limit_hit, r.edges.map((e) => [e.key, e.hop]));
  const r1 = q(C1);
  check("depth 1 (default): only the direct edge, depth_limit_hit set", eq(keys(r1), [`wraps:${C1}>${C2}`]) && r1.guards.depth_limit_hit === true, r1.guards);
  const up = q(ISS, { direction: "up", depth: 3 });
  check("dependents of the issuer, up to depth 3: issued_by, receipt_of, wraps, and the disputed collateral edge",
    eq(sortS(keys(up)), sortS([`issued_by:${C3}>${ISS}`, `receipt_of:${C2}>${C3}`, `collateralised_by:${A2}>${C3}`, `wraps:${C1}>${C2}`])), keys(up));
  check("dependents carry direction up and hop", up.edges.every((e) => e.direction === "up") &&
    up.edges.find((e) => e.key === `wraps:${C1}>${C2}`).hop === 3, up.edges.map((e) => [e.key, e.hop]));
  const feedUp = q(FEED, { direction: "up" });
  check("what depends on the feed: A1 and A2", eq(feedUp.nodes.map((x) => x.id), [A1, A2]) && feedUp.indicators.direct_dependents === 2, feedUp.nodes);
  const both = q(C2, { direction: "both", depth: 1 });
  check("both directions from C2: wraps up, receipt_of down",
    eq(keys(both, "down"), [`receipt_of:${C2}>${C3}`]) && eq(keys(both, "up"), [`wraps:${C1}>${C2}`]), keys(both));
  const ab = q(AB);
  check("bridged asset: relies on its canonical form and on the bridge",
    eq(sortS(ab.nodes.map((x) => x.id)), sortS([AC, BRIDGE])) && ab.edges.find((e) => e.target === BRIDGE).dependency_type === "bridge", ab.nodes);
  check("canonical form's dependents: the bridged asset", eq(q(AC, { direction: "up" }).nodes.map((x) => x.id), [AB]));
  check("underlying_of: the wrapper relies on the underlying",
    eq(q(KW).nodes.map((x) => x.id), [K]) && eq(q(K, { direction: "up" }).nodes.map((x) => x.id), [KW]));
  check("lineage edge gives no dependency", q(OLD).state === "none_recorded" && q(NEW, { direction: "up" }).state === "none_recorded");
  const kinds = q(A2, { kinds: ["priced_by"] });
  check("kind filter: A2 with priced_by only drops the disputed collateral edge", eq(keys(kinds), [`priced_by:${A2}>${FEED}`]) && kinds.state === "computed");
}

/* ---------- states ---------- */
{
  const none = q(NONE, { direction: "both", depth: 4 });
  check("no edges: none_recorded, empty sets, the fixed copy", none.state === "none_recorded" && none.edges.length === 0 &&
    none.copy.recorded === "Dependencies recorded as of 2026-12-01. Absence of an edge means none is recorded, not that none exists.", none);
  const unk = q("ast_zz9");
  check("unknown subject: subject_unknown", unk.state === "subject_unknown" && unk.edges.length === 0);
  check("malformed id: subject_unknown", q("not-an-id").state === "subject_unknown");
  const a2 = q(A2);
  check("disputed edge: returned with its state, answer partial (disputed_edges)",
    a2.state === "partial" && eq(a2.partial_reasons, ["disputed_edges"]) && a2.edges.some((e) => e.state === "disputed"), a2);
  const due = subjectDependencies(graphAsOf({ relationships: [], dependencies: [dep("priced_by", A1, FEED, { review_due_at: T - 1 })] }, T).view, A1, { now: NOW });
  check("edge past review: partial (edges_past_review)", due.state === "partial" && eq(due.partial_reasons, ["edges_past_review"]), due.partial_reasons);
  check("historical as-of flagged", q(A1).historical === true && subjectDependencies(view, A1, { now: T }).historical === false);
  check("stale: carried from the caller's freshness.js verdict, never judged here; null when not given",
    q(A1, { freshness: { recorded_at: NOW - 3 * 86400000, stale: true } }).freshness.stale === true &&
    q(A1, { freshness: { recorded_at: NOW - 1000, stale: false } }).freshness.stale === false && q(A1).freshness === null &&
    q(A1, { freshness: { recorded_at: NOW, stale_after_ms: 1 } }).freshness === null);
  check("view unavailable: unavailable with a reason", subjectDependencies(null, A1).state === "unavailable");
  const closed = graphAsOf({ relationships: [], dependencies: [dep("priced_by", A1, "dep_feed2", { state: "closed", valid_to: T + 5, closed_at: T + 5 })] }, T).view;
  check("an edge closed after as_of was in force then and is followed", eq(subjectDependencies(closed, A1).nodes.map((x) => x.id), ["dep_feed2"]));
}

/* ---------- guards ---------- */
{
  const cyc = q(Y1, { depth: 4 });
  check("two-node cycle terminates, cycle shown once, closing edge marked and not followed",
    eq(cyc.guards.cycles, [[Y1, Y2, Y1]]) && eq(cyc.edges.map((e) => [e.key, e.hop, e.closes_cycle]),
      [[`depends_on:${Y1}>${Y2}#upstream_protocol`, 1, false], [`depends_on:${Y2}>${Y1}#upstream_protocol`, 2, true]]), cyc);
  const cycUp = q(Y1, { direction: "up", depth: 4 });
  check("cycle also terminates walking up", cycUp.guards.cycles.length === 1 && cycUp.edges.length === 2);
  // Dense layered graph: 5 layers of 25 deployments, every node relying on every node of the next layer.
  // Even with each node expanded once, the walk examines 25 + 4 × 625 = 2525 edges, more than MAX_STEPS.
  const W = "0123456789abcdefghjkmnpqr";
  const layer = (i, j) => `dep_${"abcde"[i]}${W[j]}`;
  const dense = [];
  for (let j = 0; j < 25; j++) dense.push(dep("depends_on", "prt_r00t", layer(0, j), { dependency_type: "upstream_protocol" }));
  for (let i = 0; i < 4; i++) for (let j = 0; j < 25; j++) for (let k = 0; k < 25; k++)
    dense.push(dep("depends_on", layer(i, j), layer(i + 1, k), { dependency_type: "upstream_protocol" }));
  const dv = graphAsOf({ relationships: [], dependencies: dense }, T).view;
  const d = subjectDependencies(dv, "prt_r00t", { depth: 4 });
  check(`step bound: a dense graph stops at exactly MAX_STEPS (${MAX_STEPS}) with step_limit_hit and state partial`,
    d.guards.steps === MAX_STEPS && d.guards.step_limit_hit === true && d.state === "partial" && d.partial_reasons.includes("step_limit_hit"), d.guards);
  const small = subjectDependencies(dv, "prt_r00t", { depth: 1 });
  check("the same graph at depth 1 stays under the bound: 25 edges, then 625 stopped at the depth limit (650 steps)",
    small.guards.step_limit_hit === false && small.guards.steps === 650 && small.guards.depth_limit_hit === true && small.edges.length === 25, small.guards);
  const p = dependencyPaths(dv, "prt_r00t", layer(4, 0), { depth: 5 });
  check("paths on the dense graph: bounded by MAX_PATHS and MAX_STEPS",
    p.paths_down.length <= MAX_PATHS && p.guards.steps <= MAX_STEPS && (p.guards.paths_truncated || p.guards.step_limit_hit), p.guards);
  check("every walk respects the step bound", [q(C1, { depth: 4, direction: "both" }), d].every((r) => r.guards.steps <= MAX_STEPS));
}

/* ---------- paths ---------- */
{
  const p = dependencyPaths(view, C1, ISS);
  check("paths C1 → issuer: one path down through C2 and C3, none up",
    eq(p.paths_down, [{ nodes: [C1, C2, C3, ISS], edges: [`wraps:${C1}>${C2}`, `receipt_of:${C2}>${C3}`, `issued_by:${C3}>${ISS}`] }]) && p.paths_up.length === 0, p);
  const r = dependencyPaths(view, ISS, C1);
  check("the same pair swapped: the path is reported up", r.paths_up.length === 1 && r.paths_down.length === 0);
  check("paths A2 → issuer go through the disputed edge and say so",
    dependencyPaths(view, A2, ISS).edges.some((e) => e.state === "disputed"));
  check("no path between unrelated subjects: none_recorded", dependencyPaths(view, A1, AB).state === "none_recorded");
  const yc = dependencyPaths(view, Y1, Y2);
  check("paths in a cycle: Y1→Y2 down, Y2→Y1 up, cycle broken", yc.paths_down.length === 1 && yc.paths_up.length === 1 && yc.guards.cycles_broken >= 1, yc);
  check("paths response validates", checkDependencyResponse(p).length === 0, checkDependencyResponse(p));
}

/* ---------- shared ---------- */
{
  const s = sharedDependencies(view, [A2, A1]);
  check("shared on the two-asset fixture: the feed once, with both members and their paths",
    s.shared.length === 1 && s.shared[0].id === FEED && s.shared[0].member_count === 2 &&
    eq(s.shared[0].members.map((m) => [m.subject, m.paths]), [
      [A1, [{ nodes: [A1, FEED], edges: [`priced_by:${A1}>${FEED}`] }]],
      [A2, [{ nodes: [A2, FEED], edges: [`priced_by:${A2}>${FEED}`] }]]]), s.shared);
  check("shared: order of the subjects does not change the answer", eq(sharedDependencies(view, [A1, A2]), s));
  const s2 = sharedDependencies(view, [C1, A2]);
  check("shared through indirect paths: C1 and A2 both reach C3 and the issuer",
    eq(s2.shared.map((x) => x.id), [C3, ISS].sort()), s2.shared.map((x) => x.id));
  check("shared with nothing in common: none_recorded", sharedDependencies(view, [AB, NONE]).state === "none_recorded");
  check("shared response validates", checkDependencyResponse(s).length === 0, checkDependencyResponse(s));
}

/* ---------- indicators: counts, never ratings ---------- */
{
  const f = q(FEED, { direction: "up", caps: { [A1]: { value: "1000.5", unit: "USD", as_of: "2026-12-01T00:00:00Z", source: "cap:fixture" } } });
  check("dependent value: sum of published capitalization, missing members named",
    eq(f.indicators.dependent_value.value, "1000.5") && eq(f.indicators.dependent_value.missing, [A2]) && f.indicators.dependent_value.counted === 1,
    f.indicators.dependent_value);
  check("dependent value: mixed units give no sum", q(FEED, { direction: "up", caps: { [A1]: { value: "1", unit: "USD" }, [A2]: { value: "1", unit: "EUR" } } })
    .indicators.dependent_value.reason === "mixed_units");
  check("dependent value without published capitalization is null, not zero", q(FEED, { direction: "up", caps: {} }).indicators.dependent_value.value === null);
  const a1 = q(A1);
  check("sole of kind: A1's feed is the only priced_by recorded", eq(a1.indicators.sole_of_kind, [{ kind: "priced_by", dependency_type: null, target: FEED, sole: true }]));
  const two = subjectDependencies(graphAsOf({ relationships: [], dependencies: [dep("priced_by", A1, FEED), dep("priced_by", A1, "dep_feed2")] }, T).view, A1);
  check("sole of kind: two feeds → neither is sole", two.indicators.sole_of_kind.every((x) => x.sole === false));
  check("indicators are labelled as counts and sums", a1.indicators.basis === "counts_and_sums_of_recorded_edges" && /not a rating, a probability or a loss/.test(COPY.indicators));
}

/* ---------- schema: source and as_of on every edge ---------- */
{
  const all = [q(C1, { depth: 4, direction: "both" }), q(A2), q(Y1, { depth: 4 }), q(FEED, { direction: "up" }), q(NONE)];
  check("every edge in every response has source and as_of; responses validate",
    all.every((r) => checkDependencyResponse(r).length === 0 && r.edges.every((e) => e.source && e.as_of)), all.map(checkDependencyResponse));
  const broken = JSON.parse(JSON.stringify(q(C1)));
  delete broken.edges[0].source;
  check("an edge without source fails schema validation", checkDependencyResponse(broken).some((x) => /no source/.test(x)));
  const noAsOf = JSON.parse(JSON.stringify(q(C1)));
  noAsOf.edges[0].as_of = null;
  check("an edge without as_of fails schema validation", checkDependencyResponse(noAsOf).some((x) => /no as_of/.test(x)));
  check("a ranking or score key fails schema validation",
    checkDependencyResponse({ ...q(C1), indicators: { ...q(C1).indicators, centrality: 0.4 } }).some((x) => /score, rating/.test(x)));
  check("a dangling path edge fails schema validation",
    checkDependencyResponse({ edges: [], paths_down: [{ nodes: [C1, C2], edges: ["wraps:x>y"] }] }).some((x) => /not returned/.test(x)));
  check("no response text uses rating, probability or loss language",
    !/\b(safe|risky|rating|probability|likelihood|expected loss)\b/i.test(JSON.stringify(all.map((r) => [r.edges, r.indicators, r.guards]))));
}

/* ---------- request parsing and answers ---------- */
{
  check("defaults: down, depth 1, as_of now", eq(parseDependencyQuery({}), { direction: "down", depth: 1, as_of: null, as_of_clamped: false, kinds: null }));
  check("depth above the cap is a 400 naming the max", eq(parseDependencyQuery({ depth: "5" }), { error: "invalid_request", field: "depth", max: MAX_DEPTH }));
  check("bad direction, depth, as_of and kinds are 400s",
    ["direction", "depth", "as_of", "kinds"].every((f) => parseDependencyQuery({ direction: "sideways", depth: "0", as_of: "yesterday", kinds: "priced_by,score" }[f] !== undefined
      ? { [f]: { direction: "sideways", depth: "0", as_of: "yesterday", kinds: "priced_by,score" }[f] } : {}).field === f));
  check("as_of accepts a date, a UTC instant and unix ms (the read API's parseAsOf)",
    parseDependencyQuery({ as_of: "2026-12-01" }).as_of === T && parseDependencyQuery({ as_of: "2026-12-01T00:00:00Z" }).as_of === T && parseDependencyQuery({ as_of: String(T) }).as_of === T);
  check("as_of after now is read as now and reported clamped", eq([parseDependencyQuery({ as_of: "2027-01-01" }, NOW).as_of, parseDependencyQuery({ as_of: "2027-01-01" }, NOW).as_of_clamped], [NOW, true]));
  check("URLSearchParams works", parseDependencyQuery(new URLSearchParams("direction=up&depth=2&kinds=wraps,priced_by")).kinds.join() === "priced_by,wraps");
  check("shared needs 2 to 20 canonical ids", parseSharedQuery({ subjects: A1 }).error && parseSharedQuery({ subjects: `${A1},bad` }).error &&
    eq(parseSharedQuery({ subjects: `${A2},${A1},${A1}` }).subjects, [A1, A2]));
  const ctx = { buildView: (t) => graphAsOf({ relationships: RELS, dependencies: DEPS }, t).view, known: KNOWN, now: NOW };
  const ok = answerDependencies(C1, { depth: "3", as_of: "2026-12-01" }, ctx);
  check("answer: 200 in the v1 envelope (data, meta, status, links), data the library's answer",
    ok.http === 200 && ok.body.data.edges.length === 3 && ok.body.status === "populated" && ok.body.meta.as_of === "2026-12-01T00:00:00.000Z" &&
    ok.body.meta.schema_version.startsWith("1.") && ok.body.links.self === "/api/v1/subjects/asset/ast_c1/dependencies?depth=3&as_of=2026-12-01", ok.body);
  check("answer: envelope status follows the state (partial, empty)",
    answerDependencies(A2, {}, ctx).body.status === "partial" && answerDependencies(NONE, {}, ctx).body.status === "empty");
  check("answer: stale verdict gives status stale",
    answerDependencies(C1, {}, { ...ctx, freshness: { recorded_at: NOW - 1, stale: true } }).body.status === "stale");
  const nf = answerDependencies("ast_zz9", {}, ctx);
  check("answer: unknown subject is 404 not_found in the error envelope", nf.http === 404 && nf.body.data.error.code === "not_found" && nf.body.status === "error", nf.body);
  const bad = answerDependencies(C1, { depth: "9" }, ctx);
  check("answer: bad depth is 400 invalid_parameter naming the field and the maximum",
    bad.http === 400 && bad.body.data.error.code === "invalid_parameter" && /depth .*maximum 4/.test(bad.body.data.error.message), bad.body);
  check("answer: bad as_of is 400 invalid_as_of", answerDependencies(C1, { as_of: "yesterday" }, ctx).body.data.error.code === "invalid_as_of");
  const fut = answerDependencies(C1, { as_of: "2027-01-01" }, ctx);
  check("answer: future as_of is clamped to now, as the read API does", fut.http === 200 && fut.body.data.as_of_clamped === true && fut.body.meta.as_of === new Date(NOW).toISOString());
  check("answer: as_of before any edge gives none_recorded",
    answerDependencies(C1, { as_of: "2026-10-01" }, ctx).body.data.state === "none_recorded");
  const un = answerDependencies(C1, {}, { ...ctx, buildView: () => null });
  check("answer: view unavailable is 503 registry_unavailable", un.http === 503 && un.body.data.error.code === "registry_unavailable" && un.body.status === "unavailable");
  const sh = answerShared({ subjects: `${A1},${A2}` }, ctx);
  check("answer shared: 200 envelope with the feed", sh.http === 200 && sh.body.data.shared[0].id === FEED && sh.body.status === "populated");
  check("answer shared: an unknown member is 404 naming it", /ast_zz9/.test(answerShared({ subjects: `${A1},ast_zz9` }, ctx).body.data.error.message));
  check("answer shared: one member is 400 invalid_id", answerShared({ subjects: A1 }, ctx).body.data.error.code === "invalid_id");
  const strip = (b) => ({ ...b, meta: { ...b.meta, generated_at: null } });
  check("answers are deterministic (apart from generated_at)", eq(strip(answerDependencies(C1, { depth: "3" }, ctx).body), strip(answerDependencies(C1, { depth: "3" }, ctx).body)));
  check("answer bodies' data pass the response schema", [ok, sh, fut].every((a) => checkDependencyResponse(a.body.data).length === 0));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
