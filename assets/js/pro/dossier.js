// assets/js/pro/dossier.js
// ----------------------------------------------------------------------------
// Protocol dossiers (#813): market, contract and governance evidence joined
// on effective deployment intervals. A changed implementation closes the old
// interval and withholds assurance made against it. A proposed parameter is
// never shown as effective. TVL, withdrawable liquidity, credit limits and
// debt are separate figures. An audit reference is a dated citation, not a
// safety claim. Book links are checked against the viewer's access.
//
//   buildDossier({ protocol, kind, deployments, parameters, liquidity, audits, incidents, assessments }, { at })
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

export function buildDossier(input, { at }) {
  if (!Number.isFinite(ms(at))) throw new TypeError("dossier: `at` must be a date");
  const deployments = [...input.deployments].sort(order((d) => d.effective_from)).map((d, i, arr) => {
    const effective_to = arr[i + 1]?.effective_from || null;
    const state = !by(d.effective_from, at) ? "scheduled" : effective_to && by(effective_to, at) ? "superseded" : "current";
    return { ...d, effective_to, state, current: state === "current" };
  });
  const current = deployments.filter((d) => d.current).pop() || null;
  const covers = (x) => !!current?.implementation && x.implementation === current.implementation;
  // Evidence dated after `at` was not known then.
  const assessments = (input.assessments || []).filter((a) => by(a.date, at)).map((a) =>
    ({ ...a, status: covers(a) ? "current" : "withheld", reason: covers(a) ? null : a.implementation && current?.implementation ? "implementation_changed_since_assessment" : "implementation_unknown" }));
  // One value of a parameter is in effect: the latest that has started. The ones before it were replaced.
  const listed = (input.parameters || []).filter((p) => p.proposed_at == null || by(p.proposed_at, at));
  const latest = new Map();
  for (const p of listed) if (by(p.effective_at, at) && !(ms(latest.get(p.name)) > ms(p.effective_at))) latest.set(p.name, p.effective_at);
  const parameters = listed.map((p) => ({
    ...p, state: !p.effective_at ? "proposed" : !by(p.effective_at, at) ? "scheduled" : ms(p.effective_at) === ms(latest.get(p.name)) ? "effective" : "replaced",
  }));
  const incidents = (input.incidents || []).filter((x) => by(x.at, at)).sort(order((x) => x.at));
  const liq = input.liquidity || {};
  const conflicts = [];
  for (const k of ["tvl", "debt_outstanding"]) {
    const vals = new Set((liq.sources || []).map((s) => s[k]).filter((v) => v != null));
    if (vals.size > 1) conflicts.push({ field: k, values: [...vals] });
  }
  // Where sources disagree no single value is chosen, so none is shown as the figure.
  const figure = (k) => (conflicts.some((c) => c.field === k) ? null : liq[k] ?? null);
  const dims = DIMENSIONS[input.kind] || [];
  return {
    protocol: input.protocol, kind: input.kind, at,
    deployments, current_implementation: current?.implementation || null,
    assessments, parameters,
    liquidity: {
      tvl: figure("tvl"),
      available_withdrawals: liq.available_withdrawals ?? null,
      credit_limits: liq.credit_limits ?? null,
      debt_outstanding: figure("debt_outstanding"),
      note: "TVL is not withdrawable liquidity. Each figure is reported separately with its own source.",
    },
    dimensions: dims.map((d) => ({ id: d, applicability: (input.applicability || {})[d] ?? "unknown" })),
    ownership_concentration: input.ownership_concentration ?? { state: "uncertain", reason: "holder_data_incomplete" },
    conflicts,
    audits: (input.audits || []).filter((a) => by(a.date, at)).map((a) => ({ ...a, covers_current: covers(a), note: AUDIT_NOTE })),
    incidents,
    control_timeline: [
      ...deployments.map((d) => ({ at: d.effective_from, kind: d.state === "scheduled" ? "implementation_scheduled" : "implementation", detail: d.implementation })),
      ...incidents.map((x) => ({ at: x.at, kind: "incident", detail: x.title })),
      ...parameters.map((p) => ({ at: p.effective_at || p.proposed_at, kind: `parameter_${p.state}`, detail: `${p.name}: ${p.value}` })),
    ].sort(order((e) => e.at)),
  };
}

export function affectedPositions(event, books, viewer) {
  const allowed = books.filter((b) => b.members.includes(viewer));
  const hits = allowed.flatMap((b) => b.positions.filter((p) => p.market === event.market).map((p) => ({ book_id: b.id, position_id: p.id })));
  return { event: { market: event.market, at: event.at, kind: event.kind }, affected: hits, hidden_books: allowed.length < books.length ? "not_disclosed" : null };
}

/** One book, opened only for a member; the positions that `event` touches are marked. Null for anyone else, whether or not the book exists. */
export function openBook(book_id, books, viewer, event) {
  const b = books.find((x) => x.id === book_id && x.members.includes(viewer));
  return b ? { book_id: b.id, positions: b.positions.map((p) => ({ position_id: p.id, market: p.market, affected: p.market === event?.market })) } : null;
}

const PARAMETER_LABEL = { proposed: "Proposed — not in effect", scheduled: "Scheduled — not in effect", replaced: "Replaced — no longer in effect", effective: "effective" };

/** The dossier's own date is the section's cutoff. For an earlier one, build the dossier at that date: this one may hold what came later. */
export function evidenceSection(d, { cutoff }) {
  if (ms(cutoff) !== ms(d.at)) throw new TypeError("dossier: build the dossier at the section's cutoff");
  return {
    section: "protocol_evidence", protocol: d.protocol, cutoff,
    implementation: d.current_implementation,
    deployments: d.deployments.map(({ implementation, effective_from, effective_to, state }) => ({ implementation, effective_from, effective_to, state })),
    incidents: d.incidents, assessments: d.assessments, parameters: d.parameters.map((p) => ({ ...p, label: PARAMETER_LABEL[p.state] })),
    liquidity: d.liquidity, audits: d.audits.map((a) => ({ ref: a.ref, date: a.date, covers_current: a.covers_current, note: AUDIT_NOTE })),
    conflicts: d.conflicts,
  };
}
