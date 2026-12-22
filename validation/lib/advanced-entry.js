// Entry gates for advanced model families (#516). Pure checks over the table in
// docs/models/advanced-model-entry.json, plus a scan of model cards, class
// parameter documents, registry entries and site copy. No I/O here: callers
// pass the texts in, so the test can feed fixtures.

export const FAMILY_STATES = ['not_started', 'gate_unmet', 'gate_met', 'declined'];
export const GATE_STATES = ['not_measurable_yet', 'measured_below_minimum', 'met'];
const PENDING = 'pending_baseline_measurement';

/** Problems in the table itself. Stable codes `<family|gate>:<code>`. */
export function checkTable(t) {
  const p = [];
  const kinds = t.gate_kinds || {};
  for (const [k, g] of Object.entries(kinds)) {
    if (!g.artifact) p.push(`kind:${k}:no_artifact`);
    if (!Number.isInteger(g.issue)) p.push(`kind:${k}:no_issue`);
  }
  const fams = new Map();
  for (const f of t.families || []) {
    if (fams.has(f.id)) p.push(`${f.id}:duplicate_family`);
    fams.set(f.id, f);
    for (const k of ['name', 'question', 'target', 'execution_venue']) if (!f[k]) p.push(`${f.id}:missing_${k}`);
    if (!('extends_issue' in f)) p.push(`${f.id}:missing_extends_issue`);
    if (!FAMILY_STATES.includes(f.state)) p.push(`${f.id}:unknown_state`);
    if (!Array.isArray(f.method_terms) || !f.method_terms.length) p.push(`${f.id}:no_method_terms`);
    if (f.state === 'declined' && !f.decline_reason) p.push(`${f.id}:declined_without_reason`);
    if (f.state !== 'declined' && f.extends_issue == null) p.push(`${f.id}:no_extended_issue`);
    if (f.proposed_register_row && !(t.proposed_register_rows || []).some((r) => r.id === f.proposed_register_row)) {
      p.push(`${f.id}:unknown_register_row`);
    }
  }
  const byFam = new Map();
  for (const g of t.gates || []) {
    const id = `${g.family}/${g.kind}`;
    if (!fams.has(g.family)) p.push(`${id}:unknown_family`);
    if (!kinds[g.kind]) p.push(`${id}:unknown_kind`);
    if (!GATE_STATES.includes(g.state)) p.push(`${id}:unknown_state`);
    if (g.state === 'met') {
      if (!g.evidence) p.push(`${id}:met_without_evidence`);
      if (g.minimum === PENDING || g.minimum == null) p.push(`${id}:met_while_minimum_pending`);
      if (g.value == null || !g.measured_at) p.push(`${id}:met_without_measurement`);
    }
    if (g.state === 'measured_below_minimum' && (g.value == null || !g.measured_at)) p.push(`${id}:measured_without_value`);
    if (g.state === 'not_measurable_yet' && !Number.isInteger(g.blocking_issue)) p.push(`${id}:no_blocking_issue`);
    if (!byFam.has(g.family)) byFam.set(g.family, []);
    byFam.get(g.family).push(g);
  }
  for (const f of fams.values()) {
    if (f.state === 'declined') continue;
    const gs = byFam.get(f.id) || [];
    for (const k of Object.keys(kinds)) if (!gs.some((g) => g.kind === k)) p.push(`${f.id}:missing_gate_${k}`);
    const additional = f.additional_entry_conditions ?? [];
    let additionalMet = true;
    if (!Array.isArray(additional)) {
      p.push(`${f.id}:invalid_additional_conditions`);
      additionalMet = false;
    } else {
      const ids = new Set();
      for (const c of additional) {
        if (!c || typeof c !== 'object') {
          p.push(`${f.id}:invalid_additional_condition`);
          additionalMet = false;
          continue;
        }
        const id = `${f.id}/${c.id}`;
        if (!c.id || !c.check || !Number.isInteger(c.owner_issue)) {
          p.push(`${id}:invalid_condition`);
          additionalMet = false;
        }
        if (ids.has(c.id)) {
          p.push(`${id}:duplicate_condition`);
          additionalMet = false;
        }
        ids.add(c.id);
        if (!['met', 'not_met'].includes(c.state)) p.push(`${id}:unknown_condition_state`);
        if (c.state === 'met' && !(typeof c.evidence === 'string' && c.evidence.trim())) p.push(`${id}:met_without_evidence`);
        if (c.state !== 'met' || !(typeof c.evidence === 'string' && c.evidence.trim())) additionalMet = false;
      }
    }
    const allMet = gs.length > 0 && gs.every((g) => g.state === 'met') && additionalMet;
    if (f.state === 'gate_met' && !allMet) p.push(`${f.id}:gate_met_with_unmet_gate`);
    if (f.state === 'gate_unmet' && allMet) p.push(`${f.id}:all_gates_met_but_state_unmet`);
  }
  for (const r of t.proposed_register_rows || []) {
    if (r.submitted_to !== '#202') p.push(`row:${r.id}:not_for_202`);
    for (const c of r.consumers || []) {
      if (c.relation === 'blocked_by' && ['M0', 'M1', 'M2'].includes(c.milestone)) p.push(`row:${r.id}:blocks_${c.milestone}:${c.issue}`);
    }
  }
  return p;
}

/** Families whose method terms match `text` (case-insensitive). */
export function familiesNamed(t, text) {
  const hit = [];
  for (const f of t.families || []) {
    if (f.method_terms.some((term) => new RegExp(term, 'i').test(text))) hit.push(f.id);
  }
  return hit;
}

/**
 * Cards, parameter documents and registry entries may name a family's method
 * only when that family's row is gate_met. A method named with no row at all
 * cannot be detected by terms, so `unlisted` lets callers declare a method the
 * text uses (fixture: a card that names a family this table lacks).
 * docs: [{ path, text, methods?: [familyId] }]
 */
export function checkReferences(t, docs) {
  const p = [];
  const fams = new Map((t.families || []).map((f) => [f.id, f]));
  for (const d of docs) {
    const named = new Set([...familiesNamed(t, d.text), ...(d.methods || [])]);
    for (const id of named) {
      const f = fams.get(id);
      if (!f) p.push(`${d.path}:names_family_without_row:${id}`);
      else if (f.state !== 'gate_met') p.push(`${d.path}:names_${id}_while_${f.state}`);
    }
  }
  return p;
}

// Site copy must not claim machine-learning or predictive capability (#516).
const SITE_CLAIM = /machine[- ]learning|deep learning|neural network|predictive (model|analytics|scor|capabilit|power)|predicts? (the )?(future|default|loss|price|risk)/i;

export function checkSiteCopy(files) {
  const p = [];
  for (const f of files) {
    const m = f.text.match(SITE_CLAIM);
    if (m) p.push(`${f.path}:site_claims:${m[0].toLowerCase()}`);
  }
  return p;
}
