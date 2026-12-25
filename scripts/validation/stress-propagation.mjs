/* Rule-based stress propagation across typed dependency edges (#520).
 * Research prototype: offline, pure, deterministic. No route, no table, no
 * network. Spec: docs/models/research/stress-propagation.md.
 * Tests: test/stress-propagation.mjs.
 *
 * Input is the #517 as-of view (worker/lib/dependency-graph.js graphAsOf).
 * Stress travels from what is relied on to what relies on it: along an edge
 * `from → to`, stress at `to` reaches `from`. Only `current` edges are
 * followed (closed and disputed ones never are, as in the view).
 *
 * Per edge kind a rule states: transmission (attenuation, 0 < t ≤ 1), a
 * threshold (stress below it is absorbed: capacity not exceeded), a delay in
 * steps, whether feedback into a node already on the path is allowed, and
 * whether the edge needs a recorded exposure to transmit. The rules are
 * ASSUMPTIONS supplied by the caller; this module sets none.
 *
 * Termination (tested): a node is re-propagated only when its stress rises by
 * at least `min_increment`, and stress never exceeds 1, so each node is
 * passed on at most 1 + ⌈1 / min_increment⌉ times; hops are bounded by
 * `max_depth` and time by `max_steps`.
 *
 * Time: an arrival counts from the step it arrives, never earlier. A stronger
 * arrival that is still under way does not hide a weaker one that is already
 * there.
 *
 * Output is a vector, not one number, and carries no probability: stress_level
 * is the fraction of a subject's recorded exposure treated as impaired under
 * the stated rules.
 */
import * as D from '../../worker/lib/decimal.js';

export const PROPAGATION_VERSION = 'stress-propagation/0.2.0';
export const RESULT_NOTE = 'A rule-based what-if under the stated transmission rules; not a forecast and not a probability.';

// Every edge kind the spec gives a rule shape for, with its mechanism and inputs (availability-tagged).
export const EDGE_RULE_SPEC = Object.freeze({
  'depends_on:bridge': { mechanism: 'a bridge failure impairs the representations minted against it', inputs: { exposure: 'observed (capitalization of the representation, #111)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  'depends_on:custodian': { mechanism: 'a custodian outage stops redemption of what it holds', inputs: { exposure: 'observed where reserves are disclosed by custodian; else unavailable', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  'depends_on:issuer': { mechanism: 'an issuer default impairs its liabilities', inputs: { exposure: 'observed (supply × price)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  'depends_on:sequencer': { mechanism: 'a sequencer halt stops movement on the network', inputs: { exposure: 'observed (value settled on the network)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  'depends_on:upstream_protocol': { mechanism: 'a loss in a protocol a vault deposits into reaches the vault', inputs: { exposure: 'observed (vault allocation), where the vault discloses it; else unavailable', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  'depends_on:oracle': { mechanism: 'a wrong price reaches positions valued by it', inputs: { exposure: 'unavailable (value priced by the feed is not collected)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  priced_by: { mechanism: 'a stale or diverging feed misprices the subject', inputs: { exposure: 'unavailable', transmission: 'assumed', threshold: 'assumed (#521 feed-age rule)', delay: 'assumed' } },
  collateralised_by: { mechanism: 'a discount on collateral impairs what it backs; in lending, forced sales', inputs: { exposure: 'observed per scanned position only; market-wide unavailable (#509)', transmission: 'assumed', threshold: 'assumed (liquidation threshold where recorded)', delay: 'assumed' } },
  governed_by: { mechanism: 'a governance capture changes the subject\'s rules', inputs: { exposure: 'unavailable', transmission: 'assumed', threshold: 'assumed', delay: 'assumed (timelock delay where recorded, #506)' } },
  settles_on: { mechanism: 'a network halt freezes what settles on it', inputs: { exposure: 'observed (value settled on the network)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  wraps: { mechanism: 'a wrapper inherits the impairment of what it wraps', inputs: { exposure: 'observed (wrapper supply × ratio)', transmission: 'assumed (1 for a full-reserve wrapper)', threshold: 'assumed', delay: 'assumed' } },
  receipt_of: { mechanism: 'a receipt inherits the impairment of the deposit', inputs: { exposure: 'observed', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  bridged_from: { mechanism: 'a bridged form inherits the impairment of its canonical asset', inputs: { exposure: 'observed (#111)', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  issued_by: { mechanism: 'see depends_on:issuer (representation form of the same fact)', inputs: { exposure: 'observed', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
  custodied_by: { mechanism: 'see depends_on:custodian (representation form of the same fact)', inputs: { exposure: 'observed where disclosed', transmission: 'assumed', threshold: 'assumed', delay: 'assumed' } },
});

export const kindKey = (e) => (e.kind === 'depends_on' ? `depends_on:${e.dependency_type}` : e.kind);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isFrac = (x, { zeroOk }) => D.isDecimal(x) && D.cmp(x, '1') <= 0 && (zeroOk ? D.cmp(x, '0') >= 0 : D.cmp(x, '0') > 0);

/** Problems with a rule table (empty = valid). */
export function validateRules(rules) {
  const p = [];
  for (const [k, r] of Object.entries(rules || {})) {
    if (!EDGE_RULE_SPEC[k]) p.push(`${k}: not an edge kind in the spec`);
    if (!isFrac(r.transmission, { zeroOk: false })) p.push(`${k}: transmission must be a decimal in (0, 1]`);
    if (!isFrac(r.threshold, { zeroOk: true })) p.push(`${k}: threshold must be a decimal in [0, 1]`);
    if (!Number.isInteger(r.delay) || r.delay < 0) p.push(`${k}: delay must be a whole number of steps ≥ 0`);
    if (typeof r.feedback !== 'boolean') p.push(`${k}: feedback must be stated`);
    if (typeof r.requires_exposure !== 'boolean') p.push(`${k}: requires_exposure must be stated`);
    if (typeof r.source !== 'string' || !r.source) p.push(`${k}: every rule names its source`);
  }
  return p;
}

/**
 * propagate(view, shock, rules, opts)
 *   shock: { node, stress }   stress a decimal in (0, 1]
 *   opts:  { max_steps = 20, max_depth = 6, min_increment = '0.01', depth_evidence = { [node]: { value, as_of, source } } }
 * Returns { ok, result } or { ok: false, error, problems }.
 */
export function propagate(view, shock, rules, opts = {}) {
  const problems = validateRules(rules);
  if (!view || !Array.isArray(view.edges)) problems.push('view: a graphAsOf view is required');
  if (!shock || typeof shock.node !== 'string' || !isFrac(shock.stress, { zeroOk: false })) problems.push('shock: { node, stress in (0, 1] }');
  const maxSteps = opts.max_steps ?? 20, maxDepth = opts.max_depth ?? 6, minInc = opts.min_increment ?? '0.01';
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || !Number.isInteger(maxDepth) || maxDepth < 1) problems.push('bounds: max_steps and max_depth are whole numbers ≥ 1');
  if (!isFrac(minInc, { zeroOk: false })) problems.push('min_increment must be a decimal in (0, 1]');
  if (problems.length) return { ok: false, error: 'invalid_request', problems };

  const incoming = new Map();
  for (const e of view.edges.filter((x) => x.state === 'current')) {
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e);
  }
  for (const list of incoming.values()) list.sort((a, b) => cmpStr(kindKey(a), kindKey(b)) || cmpStr(a.from, b.from));

  // 1 + ⌈1 / min_increment⌉ processings per node at most.
  let q = D.div('1', minInc, 0);
  if (D.cmp(D.mul(q, minInc), '1') < 0) q = D.add(q, '1');
  const eventBound = Number(q) + 1;
  // node -> { stress: highest received, passed: highest passed on, step: earliest, depth: fewest hops, arrivals[] }
  const reached = new Map();
  const stopped = [];
  const cycles = [];
  const processed = new Map();
  let events = 0;
  const queue = [{ time: 0, depth: 0, node: shock.node, stress: D.normalize(shock.stress), path: [shock.node], arrival: null }];
  const ord = (a, b) => a.time - b.time || a.depth - b.depth || cmpStr(a.node, b.node) || cmpStr(a.path.join('>'), b.path.join('>'))
    || D.cmp(b.stress, a.stress) || cmpStr(kindKey(a.arrival.edge), kindKey(b.arrival.edge));

  while (queue.length) {
    queue.sort(ord);
    const ev = queue.shift();
    const cur = reached.get(ev.node);
    if (!cur) {
      reached.set(ev.node, { stress: ev.stress, passed: ev.stress, step: ev.time, depth: ev.depth, origin: !ev.arrival, arrivals: ev.arrival ? [ev.arrival] : [] });
    } else {
      if (!cur.origin) { cur.arrivals.push(ev.arrival); cur.depth = Math.min(cur.depth, ev.depth); }
      if (D.cmp(ev.stress, cur.stress) > 0) cur.stress = ev.stress;
      if (D.cmp(ev.stress, D.add(cur.passed, minInc)) < 0) { stopped.push({ edge: ev.sent.edge, at_step: ev.sent.at_step, stress: ev.sent.stress, reason: ev.sent.feedback ? 'feedback_below_min_increment' : 'no_material_increase' }); continue; }
      cur.passed = ev.stress;
    }
    events++;
    processed.set(ev.node, (processed.get(ev.node) || 0) + 1);
    for (const e of incoming.get(ev.node) || []) {
      const k = kindKey(e);
      const edge = { kind: e.kind, dependency_type: e.dependency_type ?? null, from: e.from, to: e.to, source_ref: e.source_ref ?? null };
      const stop = (reason) => stopped.push({ edge, reason, at_step: ev.time, stress: ev.stress });
      const r = rules[k];
      if (!r) { stop('no_rule'); continue; }
      if (D.cmp(ev.stress, r.threshold) < 0) { stop('below_threshold'); continue; }
      if (r.requires_exposure && !e.exposure) { stop('no_exposure'); continue; }
      const v = e.from;
      const onPath = ev.path.includes(v);
      if (onPath) {
        cycles.push([...ev.path, v]);
        if (!r.feedback) { stop('cycle_no_feedback'); continue; }
      }
      if (ev.depth + 1 > maxDepth) { stop('depth_bound'); continue; }
      const t = ev.time + 1 + r.delay;
      if (t > maxSteps) { stop('step_bound'); continue; }
      const cand = D.mul(ev.stress, r.transmission);
      const arrival = { path: [...ev.path, v], step: t, depth: ev.depth + 1, stress: cand, edge, exposure: e.exposure ? e.exposure.amount : null };
      queue.push({ time: t, depth: ev.depth + 1, node: v, stress: cand, path: arrival.path, arrival, sent: { edge, at_step: ev.time, stress: ev.stress, feedback: onPath } });
    }
  }

  const nodes = [...reached.entries()].filter(([, x]) => !x.origin).sort((a, b) => cmpStr(a[0], b[0]));
  const valueOf = (x) => {
    const amts = x.arrivals.map((a) => a.exposure).filter((a) => a != null);
    return amts.length ? amts.reduce((m, a) => D.max(m, a)) : null;
  };
  const rows = nodes.map(([id, x]) => ({ node: id, stress_level: x.stress, step: x.step, depth: x.depth, value: valueOf(x),
    path: x.arrivals[0].path, paths: x.arrivals.map((a) => a.path.join('>')).filter((p, i, all) => all.indexOf(p) === i).sort() }));
  const direct = rows.filter((r) => r.depth === 1);
  const indirect = rows.filter((r) => r.depth > 1);
  const dev = opts.depth_evidence || {};
  // Each link's amount is stressed by what arrived over that link. The largest amount
  // and the highest stress can come over different links, so they are not multiplied.
  const forcedOf = (id) => reached.get(id).arrivals.filter((a) => a.exposure != null).reduce((m, a) => D.max(m, D.mul(a.exposure, a.stress)), '0');
  const shortfalls = rows.filter((r) => r.value != null && dev[r.node] && D.isDecimal(dev[r.node].value)).map((r) => {
    const forced = forcedOf(r.node);
    return { node: r.node, forced_exit: forced, depth: D.normalize(dev[r.node].value), shortfall: D.max('0', D.sub(forced, dev[r.node].value)),
      depth_as_of: dev[r.node].as_of ?? null, depth_source: dev[r.node].source ?? null };
  });
  const sum = (list) => D.sum(list.filter((r) => r.value != null).map((r) => r.value));
  const result = {
    version: PROPAGATION_VERSION,
    view_version: view.version ?? null,
    shock: { node: shock.node, stress: D.normalize(shock.stress) },
    vector: {
      directly_affected_value: sum(direct),
      indirectly_affected_value: sum(indirect),
      subjects_reached: rows.length,
      unvalued_subjects: rows.filter((r) => r.value == null).map((r) => r.node),
      steps_to_reach: Object.fromEntries(rows.map((r) => [r.node, r.step])),
      liquidity_shortfall: shortfalls.length
        ? { total: D.sum(shortfalls.map((s) => s.shortfall)), by_node: shortfalls, not_available_for: rows.filter((r) => !shortfalls.some((s) => s.node === r.node)).map((r) => r.node) }
        : { total: null, reason: 'no depth evidence for any reached subject', by_node: [] },
    },
    subjects: rows,
    stopped: stopped.sort((a, b) => a.at_step - b.at_step || cmpStr(`${a.edge.from}>${a.edge.to}`, `${b.edge.from}>${b.edge.to}`) || cmpStr(a.reason, b.reason)),
    cycles: [...new Set(cycles.map((c) => c.join('>')))].sort(),
    termination: { events, max_steps: maxSteps, max_depth: maxDepth, min_increment: D.normalize(minInc),
      per_node_bound: eventBound, max_processed_per_node: Math.max(0, ...processed.values()) },
    rules: Object.fromEntries(Object.keys(rules).sort().map((k) => [k, { ...rules[k] }])),
    note: RESULT_NOTE,
  };
  return { ok: true, result };
}

/** Baseline 1: the single-step templates' view — only what rests directly on the shocked node, no attenuation or threshold. */
export function singleStep(view, shock) {
  const hits = view.edges.filter((e) => e.state === 'current' && e.to === shock.node);
  const byNode = new Map();
  for (const e of hits) byNode.set(e.from, e.exposure ? D.max(byNode.get(e.from) ?? '0', e.exposure.amount) : byNode.get(e.from) ?? null);
  return { method: 'single_step', subjects_reached: byNode.size, affected_value: D.sum([...byNode.values()].filter((x) => x != null)) };
}

/** Baseline 2: plain look-through exposure — everything reachable through current edges, each subject once, no rules. */
export function lookThroughExposure(view, shock, { max_depth = 6 } = {}) {
  const cur = view.edges.filter((e) => e.state === 'current');
  const seen = new Map([[shock.node, null]]);
  let frontier = [shock.node];
  for (let d = 1; d <= max_depth && frontier.length; d++) {
    const next = [];
    for (const n of frontier) for (const e of cur.filter((x) => x.to === n).sort((a, b) => cmpStr(a.from, b.from))) {
      if (seen.has(e.from)) continue;
      seen.set(e.from, e.exposure ? e.exposure.amount : null);
      next.push(e.from);
    }
    frontier = next;
  }
  seen.delete(shock.node);
  return { method: 'lookthrough_exposure', subjects_reached: seen.size, affected_value: D.sum([...seen.values()].filter((x) => x != null)) };
}

/** The three methods side by side on one case. The difference is reported whatever its sign, including none. */
export function compareMethods(view, shock, rules, opts) {
  const p = propagate(view, shock, rules, opts);
  if (!p.ok) return p;
  const prop = { method: 'propagation', subjects_reached: p.result.vector.subjects_reached,
    affected_value: D.add(p.result.vector.directly_affected_value, p.result.vector.indirectly_affected_value) };
  const rows = [singleStep(view, shock), lookThroughExposure(view, shock, { max_depth: opts?.max_depth ?? 6 }), prop];
  return { ok: true, rows, same_subjects_as_lookthrough: rows[1].subjects_reached === prop.subjects_reached,
    adds_over_single_step: prop.subjects_reached > rows[0].subjects_reached };
}

/**
 * Entry conditions for a build, evaluable from repository artefacts. Unset
 * levels (to be set after baseline measurement) are `not_measurable_yet`.
 * artefacts: { view, cohort_ids[], edge_quality_min_share (decimal|null), replay_episodes[]|null,
 *              replay_min (int|null), protocol_gate_passed (bool|null), calibration_met (bool|null) }
 */
export function entryConditions(a = {}) {
  const deps = (a.view?.edges || []).filter((e) => e.family === 'dependency' && e.state === 'current');
  const cohort = a.cohort_ids || [];
  const withExp = cohort.filter((id) => deps.some((e) => e.from === id && e.exposure));
  const share = deps.length ? D.div(String(deps.filter((e) => e.exposure).length), String(deps.length), 6) : null;
  const tri = (b) => (b === true ? 'met' : 'not_met');
  return [
    { id: 'edges_with_exposure_for_published_cohort', owner_issue: '#517', state: !cohort.length ? 'not_measurable_yet' : withExp.length === cohort.length ? 'met' : 'not_met',
      evidence: { cohort_size: cohort.length, members_with_exposure: withExp.length } },
    { id: 'edge_quality_level', owner_issue: '#517', state: a.edge_quality_min_share == null || share == null ? 'not_measurable_yet' : D.cmp(share, a.edge_quality_min_share) >= 0 ? 'met' : 'not_met',
      evidence: { share_with_exposure: share, level: a.edge_quality_min_share ?? 'to be set after baseline measurement' } },
    { id: 'replay_episodes_minimum', owner_issue: '#507/#245', state: a.replay_min == null || !Array.isArray(a.replay_episodes) ? 'not_measurable_yet' : a.replay_episodes.length >= a.replay_min ? 'met' : 'not_met',
      evidence: { episodes: Array.isArray(a.replay_episodes) ? a.replay_episodes.length : null, minimum: a.replay_min ?? 'to be set after the record exists' } },
    { id: 'protocol_track_gate', owner_issue: '#505', state: tri(a.protocol_gate_passed), evidence: { passed: a.protocol_gate_passed ?? null } },
    { id: 'calibration_rule_before_any_likelihood', owner_issue: '#249', state: tri(a.calibration_met), evidence: { met: a.calibration_met ?? null } },
  ];
}
