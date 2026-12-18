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

export function buildDossier(input, { at }) {
  const deployments = [...input.deployments].sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1)).map((d, i, arr) => ({
    ...d, effective_to: arr[i + 1]?.effective_from || null, current: !arr[i + 1] || arr[i + 1].effective_from > at,
  }));
  const current = deployments.filter((d) => d.effective_from <= at).pop() || null;
  const assessments = (input.assessments || []).map((a) => {
    const stale = !current || a.implementation !== current.implementation;
    return { ...a, status: stale ? "withheld" : "current", reason: stale ? "implementation_changed_since_assessment" : null };
  });
  const parameters = (input.parameters || []).map((p) => ({
    ...p, state: p.effective_at && p.effective_at <= at ? "effective" : p.effective_at ? "scheduled" : "proposed",
  }));
  const liq = input.liquidity || {};
  const conflicts = [];
  for (const k of ["tvl", "debt_outstanding"]) {
    const vals = new Set((liq.sources || []).map((s) => s[k]).filter((v) => v != null));
    if (vals.size > 1) conflicts.push({ field: k, values: [...vals] });
  }
  const dims = DIMENSIONS[input.kind] || [];
  return {
    protocol: input.protocol, kind: input.kind, at,
    deployments, current_implementation: current?.implementation || null,
    assessments, parameters,
    liquidity: {
      tvl: liq.tvl ?? null,
      available_withdrawals: liq.available_withdrawals ?? null,
      credit_limits: liq.credit_limits ?? null,
      debt_outstanding: liq.debt_outstanding ?? null,
      note: "TVL is not withdrawable liquidity. Each figure is reported separately with its own source.",
    },
    dimensions: dims.map((d) => ({ id: d, applicability: (input.applicability || {})[d] ?? "unknown" })),
    ownership_concentration: input.ownership_concentration ?? { state: "uncertain", reason: "holder_data_incomplete" },
    conflicts,
    audits: (input.audits || []).map((a) => ({ ...a, covers_current: !!current && a.implementation === current.implementation, note: AUDIT_NOTE })),
    incidents: input.incidents || [],
    control_timeline: [
      ...deployments.map((d) => ({ at: d.effective_from, kind: "implementation", detail: d.implementation })),
      ...parameters.map((p) => ({ at: p.effective_at || p.proposed_at, kind: `parameter_${p.state}`, detail: `${p.name}: ${p.value}` })),
    ].sort((a, b) => (a.at < b.at ? -1 : 1)),
  };
}

export function affectedPositions(event, books, viewer) {
  const allowed = books.filter((b) => b.members.includes(viewer));
  const hits = allowed.flatMap((b) => b.positions.filter((p) => p.market === event.market).map((p) => ({ book_id: b.id, position_id: p.id })));
  return { event: { market: event.market, at: event.at, kind: event.kind }, affected: hits, hidden_books: allowed.length < books.length ? "not_disclosed" : null };
}

export function evidenceSection(d, { cutoff }) {
  return {
    section: "protocol_evidence", protocol: d.protocol, cutoff,
    implementation: d.current_implementation, assessments: d.assessments, parameters: d.parameters.map((p) => ({ ...p, label: p.state === "proposed" ? "Proposed — not in effect" : p.state })),
    liquidity: d.liquidity, audits: d.audits.map((a) => ({ ref: a.ref, date: a.date, covers_current: a.covers_current, note: AUDIT_NOTE })),
    conflicts: d.conflicts,
  };
}
