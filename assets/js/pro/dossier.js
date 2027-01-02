// assets/js/pro/dossier.js
// ----------------------------------------------------------------------------
// Protocol dossiers (#813): market, contract and governance evidence joined
// on effective deployment intervals. A changed implementation closes the old
// interval and withholds assurance made against it. A proposed parameter is
// never shown as effective. TVL, withdrawable liquidity, credit limits and
// debt are separate figures. An audit reference is a dated citation, not a
// safety claim. Book links are checked against the viewer's access.
//
//   buildDossier({ protocol, kind, deployments, parameters, liquidity, audits, incidents, assessments,
//                  oracles, measures, contracts, controls, applicability }, { at })
//     oracles    price source of a market from a date     measures  dated reading for one risk dimension
//     contracts  the protocol's contracts                 controls  observations in the #506 record shape
//   openBook(book_id, books, viewer, event) → one book for a member, null for anyone else
//   affectedPositions(event, books, viewer)  → only books the viewer may open; no account data otherwise
//   evidenceSection(dossier, { cutoff })      dated section for a report
// ----------------------------------------------------------------------------

export const DIMENSIONS = Object.freeze({
  lending: ["utilization", "liquidity_available", "credit_limits", "debt_outstanding", "oracle", "liquidation_params"],
  dex: ["pool_depth", "fee_tier", "price_impact", "oracle"],
  staking: ["withdrawal_queue", "slashing_conditions", "validator_concentration"],
  vault: ["curator_authority", "caps", "strategy_exposure", "pending_exits"],
});
export const AUDIT_NOTE = "An audit reference records that a review of the named code took place. It is not a general safety guarantee and does not cover later versions.";

// Instants, not text: "2026-12-10" and "2026-12-10T00:00:00Z" are one time, and an unreadable date is never "by then".
const ms = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const by = (v, at) => ms(v) <= ms(at);
const order = (f) => (a, b) => ms(f(a)) - ms(f(b));
const groups = (rows, key) => { const m = new Map(); for (const r of rows) m.set(key(r), [...(m.get(key(r)) || []), r]); return [...m.values()]; };
/** Dated rows of one thing, each in effect until the next one starts. Rows that differ and start together are in dispute: none of them is current. */
const intervals = (rows, at, what) => {
  const starts = groups([...rows].sort(order((d) => d.effective_from)), (d) => ms(d.effective_from));
  return starts.flatMap((same, i) => {
    const distinct = groups(same, (d) => d[what]).map((g) => g[0]), effective_to = starts[i + 1]?.[0].effective_from || null;
    return distinct.map((d) => {
      const state = !by(d.effective_from, at) ? "scheduled" : effective_to && by(effective_to, at) ? "superseded" : distinct.length > 1 ? "conflicting" : "current";
      return { ...d, effective_to, state, current: state === "current" };
    });
  });
};

const reading = (o) => (o.value_state === "value" ? `value:${JSON.stringify(o.value)}:${o.holder_type ?? ""}` : o.value_state);
/**
 * What is known of one control at `at`, by the rules of controlState in worker/lib/deployment-evidence.js (#506):
 * "none" is verified absent, "unknown" is not assessed, and sources that differ give no value.
 */
export function controlFact(observations, at) {
  let seen = observations.filter((o) => by(o.recorded_at, at) && by(o.observed_at, at));
  const closed = Math.max(-Infinity, ...seen.filter((o) => o.closes_prior === true).map((o) => ms(o.observed_at)));
  seen = seen.filter((o) => ms(o.observed_at) >= closed);
  const views = groups(seen, (o) => o.source_ref).flatMap((rows) => {
    const last = [...rows].sort((a, b) => ms(b.observed_at) - ms(a.observed_at) || ms(b.recorded_at) - ms(a.recorded_at))[0];
    return rows.filter((o) => ms(o.observed_at) === ms(last.observed_at) && ms(o.recorded_at) === ms(last.recorded_at));
  });
  const sources = [...new Set(views.map((o) => o.source_ref))].sort();
  // One source that says two things at one time contradicts itself, also when one of them is "unknown".
  const torn = groups(views, (o) => o.source_ref).some((rows) => new Set(rows.map(reading)).size > 1);
  const told = views.filter((o) => o.value_state !== "unknown");
  if (torn || new Set(told.map(reading)).size > 1) return { state: "conflicting", value: null, holder_type: null, observed_at: null, sources };
  if (!told.length) return { state: "unknown", value: null, holder_type: null, observed_at: null, sources };
  const newest = told.reduce((a, b) => (ms(b.observed_at) > ms(a.observed_at) ? b : a));
  return { state: newest.value_state, value: newest.value ?? null, holder_type: newest.holder_type ?? null, observed_at: newest.observed_at, sources };
}

// Dimensions whose evidence is a figure of the liquidity block.
const FIGURES = ["tvl", "available_withdrawals", "credit_limits", "debt_outstanding"];
const FIGURE_OF = { liquidity_available: "available_withdrawals", credit_limits: "credit_limits", debt_outstanding: "debt_outstanding" };

export function buildDossier(input, { at }) {
  if (!Number.isFinite(ms(at))) throw new TypeError("dossier: `at` must be a date");
  const deployments = intervals(input.deployments, at, "implementation");
  const current = deployments.filter((d) => d.current).pop() || null;
  const covers = (x) => !!current?.implementation && x.implementation === current.implementation;
  // Evidence dated after `at` was not known then.
  const assessments = (input.assessments || []).filter((a) => by(a.date, at)).map((a) =>
    ({ ...a, status: covers(a) ? "current" : "withheld", reason: covers(a) ? null : a.implementation && current?.implementation ? "implementation_changed_since_assessment" : "implementation_unknown" }));
  // One value of a parameter is in effect in one market: the latest that has started. The ones before it were replaced.
  const slot = (p) => JSON.stringify([p.name, p.market ?? null]);
  const listed = (input.parameters || []).filter((p) => p.proposed_at == null || by(p.proposed_at, at));
  const latest = new Map();
  for (const p of listed) if (by(p.effective_at, at) && !(ms(latest.get(slot(p))?.[0].effective_at) > ms(p.effective_at))) latest.set(slot(p), [...(ms(latest.get(slot(p))?.[0].effective_at) === ms(p.effective_at) ? latest.get(slot(p)) : []), p]);
  const disputed = (rows) => new Set(rows.map((p) => p.value)).size > 1;
  const parameters = listed.map((p) => ({
    ...p, state: !p.effective_at ? "proposed" : !by(p.effective_at, at) ? "scheduled" : !latest.get(slot(p)).includes(p) ? "replaced" : disputed(latest.get(slot(p))) ? "conflicting" : "effective",
  }));
  const incidents = (input.incidents || []).filter((x) => by(x.at, at)).sort(order((x) => x.at));
  // Figures without a date, or from after `at`, say nothing about this dossier. What does not apply needs no date.
  const given = input.liquidity || {}, liq = by(given.at, at) ? given : {};
  const conflicts = [];
  for (const k of FIGURES) {
    const vals = new Set((liq.sources || []).map((s) => s[k]).filter((v) => v != null));
    if (vals.size > 1) conflicts.push({ field: k, values: [...vals] });
  }
  // Where sources disagree no single value is chosen, so none is shown as the figure.
  const figure = (k) => (conflicts.some((c) => c.field === k) ? null : liq[k] ?? null);
  const oracles = groups(input.oracles || [], (o) => o.market).flatMap((rows) => intervals(rows, at, "source"));
  // The newest reading of each thing. Two sources that differ at the same time give no value.
  const measures = groups((input.measures || []).filter((m) => by(m.at, at)), (m) => JSON.stringify([m.dimension, m.market ?? null, m.detail ?? null])).map((rows) => {
    const last = Math.max(...rows.map((m) => ms(m.at))), now = rows.filter((m) => ms(m.at) === last), m = now[0];
    // 83 % and 83 bps are not one reading.
    const units = new Set(now.map((m) => m.unit ?? null)), values = [...new Set(now.map((m) => (units.size > 1 ? [m.value, m.unit ?? "no unit"].join(" ") : m.value)))];
    return { dimension: m.dimension, market: m.market ?? null, detail: m.detail ?? null, unit: units.size > 1 ? null : m.unit ?? null, at: m.at, sources: now.map((x) => x.source), value: values.length > 1 ? null : m.value, values,
      state: values.length > 1 ? "conflicting" : current && last < ms(current.effective_from) ? "before_current_version" : "measured" };
  });
  // A record from after `at` was not known then. One without a date names the contract and nothing about it.
  // A version that the deployments do not have in effect at `at` is not the one in use.
  const contracts = (input.contracts || []).filter((c) => c.observed_at == null || by(c.observed_at, at)).map((c) => {
    const dated = c.observed_at != null, other = deployments.some((d) => d.implementation === c.implementation && !d.current) && c.implementation !== current?.implementation;
    const proxy_pattern = (dated && c.proxy_pattern) || "unknown";
    return { ...c, observed_at: c.observed_at ?? null, proxy_pattern, implementation: proxy_pattern === "not_a_proxy" ? "not_applicable" : !dated || other ? "unknown" : c.implementation ?? "unknown" };
  });
  const roleOf = (id) => (input.contracts || []).find((c) => c.id === id)?.role ?? id;
  const observed = groups(input.controls || [], (o) => JSON.stringify([o.contract, o.facet]));
  const controls = observed.map((rows) => ({ contract: rows[0].contract, role: roleOf(rows[0].contract), facet: rows[0].facet, ...controlFact(rows, at) }));
  // A control is an event each time what is known of it changes. Sources that differ are one event, not two changes.
  const controlEvents = observed.flatMap((rows) => {
    const times = [...new Set(rows.filter((o) => by(o.recorded_at, at) && by(o.observed_at, at)).map((o) => o.recorded_at))].sort((a, b) => ms(a) - ms(b)), out = [];
    let before = null;
    for (const t of times) {
      const f = controlFact(rows, t), key = JSON.stringify([f.state, f.value, f.holder_type]);
      if (key !== before && !(before === null && f.state === "unknown")) out.push({ at: f.observed_at ?? t, kind: "control_observed", market: (input.contracts || []).find((c) => c.id === rows[0].contract)?.market ?? null, detail: `${roleOf(rows[0].contract)}, ${rows[0].facet.replace(/_/g, " ")}: ${controlText(rows[0].facet, f)}` });
      if (!(before === null && f.state === "unknown")) before = key;
    }
    return out;
  });
  const disputes = (rows, key, row) => groups(rows.filter((r) => r.state === "conflicting"), key).map((g) => ({ market: g[0].market ?? null, unit: null, value: null, state: "conflicting", ...row(g) }));
  const evidenceFor = (id) => [
    ...measures.filter((m) => m.dimension === id),
    ...(id === "oracle" ? oracles.filter((o) => o.current).map((o) => ({ market: o.market, detail: null, unit: null, at: o.effective_from, value: o.source, values: [o.source], state: "measured" })) : []),
    ...(id === "oracle" ? disputes(oracles, (o) => o.market, (g) => ({ detail: null, at: g[0].effective_from, values: g.map((o) => o.source) })) : []),
    ...parameters.filter((p) => p.dimension === id && p.state === "effective").map((p) => ({ market: p.market ?? null, detail: p.name, unit: null, at: p.effective_at, value: p.value, values: [p.value], state: "measured" })),
    ...disputes(parameters.filter((p) => p.dimension === id), slot, (g) => ({ detail: g[0].name, at: g[0].effective_at, values: [...new Set(g.map((p) => p.value))] })),
    ...(id === "curator_authority" ? controls.filter((c) => c.facet === "admin_role" && c.state !== "unknown").map((c) => ({ market: null, detail: c.role, unit: null, at: c.observed_at, value: c.state === "conflicting" ? null : controlText(c.facet, c), values: [], state: { value: "measured", none: "absent" }[c.state] ?? "conflicting" })) : []),
    ...(FIGURE_OF[id] && (figure(FIGURE_OF[id]) != null || conflicts.some((c) => c.field === FIGURE_OF[id])) ? [{ market: null, detail: null, unit: "USD", at: liq.at ?? null, value: figure(FIGURE_OF[id]), values: conflicts.find((c) => c.field === FIGURE_OF[id])?.values ?? [figure(FIGURE_OF[id])], state: figure(FIGURE_OF[id]) == null ? "conflicting" : "measured" }] : []),
  ];
  const dims = DIMENSIONS[input.kind] || [];
  return {
    protocol: input.protocol, kind: input.kind, at,
    deployments, current_implementation: current?.implementation || null,
    assessments, parameters,
    liquidity: {
      tvl: figure("tvl"),
      available_withdrawals: figure("available_withdrawals"),
      credit_limits: figure("credit_limits"),
      debt_outstanding: figure("debt_outstanding"),
      at: liq.at ?? null,
      note: "TVL is not withdrawable liquidity. Each figure is reported separately with its own source.",
    },
    figures_not_applicable: [...(given.not_applicable || [])],
    oracles, measures, contracts, controls,
    // A record that says "does not apply" beside evidence that it does is a conflict to look at, not a zero.
    dimensions: dims.map((d) => { const applicability = (input.applicability || {})[d] ?? "unknown", evidence = evidenceFor(d); return { id: d, applicability, evidence, contradicted: applicability === "not_applicable" && evidence.some((e) => e.state !== "absent") }; }),
    ownership_concentration: input.ownership_concentration ?? { state: "uncertain", reason: "holder_data_incomplete" },
    conflicts,
    audits: (input.audits || []).filter((a) => by(a.date, at)).map((a) => ({ ...a, covers_current: covers(a), note: AUDIT_NOTE })),
    incidents,
    // `market: null` concerns the whole protocol.
    control_timeline: [
      ...deployments.map((d) => ({ market: null, at: d.effective_from, kind: d.state === "scheduled" ? "implementation_scheduled" : d.state === "conflicting" ? "implementation_disputed" : "implementation", detail: d.implementation })),
      ...incidents.map((x) => ({ market: x.market ?? null, at: x.at, kind: "incident", detail: x.title })),
      ...parameters.map((p) => ({ market: p.market ?? null, at: p.effective_at || p.proposed_at, kind: `parameter_${p.state}`, detail: `${p.name}: ${p.value}` })),
      ...oracles.map((o) => ({ market: o.market, at: o.effective_from, kind: o.state === "scheduled" ? "price_source_scheduled" : o.state === "conflicting" ? "price_source_disputed" : "price_source", detail: o.source })),
      ...controlEvents,
    ].sort(order((e) => e.at)).map((e) => ({ ...e, protocol: input.protocol })),
  };
}

/** A control in words. The unit of each facet is that of #506. */
export function controlText(facet, c) {
  if (c.state !== "value") return { none: "None — checked and absent", unknown: "Unknown — not assessed", conflicting: "Withheld: sources disagree" }[c.state] ?? "Unknown — not assessed";
  if (facet === "timelock_delay") return `${c.value} seconds` + (c.value >= 3600 && c.value % 3600 === 0 ? ` (${c.value / 3600} hours)` : "");
  return c.holder_type ? `${c.value} (${c.holder_type === "eoa" ? "single key" : c.holder_type.replace(/_/g, " ")})` : String(c.value);
}

/** Does the event touch this market? One without a market concerns every market of its protocol. A market is "protocol:name", and a protocol may have a colon of its own. */
const touches = (event, market) => (event?.market ? market === event.market : !!event?.protocol && String(market).slice(0, Math.max(0, String(market).lastIndexOf(":"))) === event.protocol);

export function affectedPositions(event, books, viewer) {
  const allowed = books.filter((b) => b.members.includes(viewer));
  const hits = allowed.flatMap((b) => b.positions.filter((p) => touches(event, p.market)).map((p) => ({ book_id: b.id, position_id: p.id })));
  return { event: { market: event.market, at: event.at, kind: event.kind }, affected: hits, hidden_books: allowed.length < books.length ? "not_disclosed" : null };
}

/** One book, opened only for a member; the positions that `event` touches are marked. Null for anyone else, whether or not the book exists. */
export function openBook(book_id, books, viewer, event) {
  const b = books.find((x) => x.id === book_id && x.members.includes(viewer));
  return b ? { book_id: b.id, positions: b.positions.map((p) => ({ position_id: p.id, market: p.market, affected: touches(event, p.market) })) } : null;
}

const PARAMETER_LABEL = { proposed: "Proposed — not in effect", scheduled: "Scheduled — not in effect", replaced: "Replaced — no longer in effect", conflicting: "Withheld — records disagree", effective: "effective" };

/** The dossier's own date is the section's cutoff. For an earlier one, build the dossier at that date: this one may hold what came later. */
export function evidenceSection(d, { cutoff }) {
  if (ms(cutoff) !== ms(d.at)) throw new TypeError("dossier: build the dossier at the section's cutoff");
  return {
    section: "protocol_evidence", protocol: d.protocol, cutoff,
    implementation: d.current_implementation,
    deployments: d.deployments.map(({ implementation, effective_from, effective_to, state }) => ({ implementation, effective_from, effective_to, state })),
    incidents: d.incidents, assessments: d.assessments, parameters: d.parameters.map((p) => ({ ...p, label: PARAMETER_LABEL[p.state] })),
    liquidity: d.liquidity, audits: d.audits.map((a) => ({ ref: a.ref, date: a.date, covers_current: a.covers_current, note: AUDIT_NOTE })),
    conflicts: d.conflicts, figures_not_applicable: d.figures_not_applicable,
    oracles: d.oracles.map(({ market, source, effective_from, effective_to, state }) => ({ market, source, effective_from, effective_to, state })),
    measures: d.measures, contracts: d.contracts, controls: d.controls,
    dimensions: d.dimensions.map(({ id, applicability, evidence, contradicted }) => ({ id, applicability, has_evidence: evidence.length > 0, contradicted })),
    ownership_concentration: d.ownership_concentration,
  };
}
