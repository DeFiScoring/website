// #252 history records from the model registry (#176/#185) and risk
// snapshots (#179). Read-only: it selects from model_versions,
// model_transitions, model_promotions, risk_snapshots and risk_snapshot_items
// and writes nothing.
//
// The record shapes and their rules belong to session 10:
// validation/lib/history.js and docs/validation/history-records.md. This
// module only produces records in those shapes from stored rows. It never
// invents a value the store does not hold. The validators there decide whether
// the records pass.
//
// Three gaps are left visible on purpose:
//   - Two registry transitions on one calendar day give an empty period. The
//     record keeps it, and checkTiling reports it.
//   - Time with no active version gives a gap. checkTiling reports it.
//   - Snapshot revisions store free text only. `reason` is null with
//     reason_status "not_recorded", and checkRevisions reports bad_reason.
//     The code is never guessed from the prose (S05-098, #252).

const day = (iso) => (iso == null ? null : String(iso).slice(0, 10));

// ── model history ─────────────────────────────────────────────────────────────

/**
 * Public periods of one family and class: one period each time a version
 * became active. A period runs from that transition to the version's next
 * transition out of active.
 *   - A closed period's status is the state it left to (retired or rolled_back).
 *   - The open period is active.
 *   - A version restored by rollback opens a new period.
 * Shadow and canary are not periods: a canary serves a subset next to the
 * active version, so it does not take its place.
 * The summary is recorded text only: the promotion changelog's `what`, or
 * else the transition reason.
 */
export async function modelPeriods(db, { family_id, class_label }) {
  const { results } = await db.prepare(
    `SELECT t.transition_id, t.version_id, t.from_state, t.to_state, t.reason, t.at, v.version, v.subject_types
       FROM model_transitions t JOIN model_versions v ON v.version_id = t.version_id
      WHERE v.family_id = ? AND v.class_label = ?
      ORDER BY t.at, t.transition_id`,
  ).bind(family_id, class_label).all();
  const promos = new Map();
  const { results: pr } = await db.prepare(
    `SELECT p.version_id, p.changelog_json, p.at FROM model_promotions p JOIN model_versions v ON v.version_id = p.version_id
      WHERE v.family_id = ? AND v.class_label = ?`,
  ).bind(family_id, class_label).all();
  for (const p of pr) promos.set(`${p.version_id}|${p.at}`, JSON.parse(p.changelog_json));

  const periods = [];
  const open = new Map(); // version_id → period
  for (const t of results) {
    if (t.to_state === 'active') {
      const what = promos.get(`${t.version_id}|${t.at}`)?.what;
      const p = {
        version_id: t.version_id, version: t.version, subject_types: JSON.parse(t.subject_types),
        status: 'active', effective_from: day(t.at), effective_to: null, effective_date_status: 'recorded',
        from_at: t.at, to_at: null, summary: what || t.reason, validation_report: null,
      };
      open.set(t.version_id, p);
      periods.push(p);
    } else if (t.from_state === 'active' && open.has(t.version_id)) {
      const p = open.get(t.version_id);
      p.status = t.to_state;
      p.effective_to = day(t.at);
      p.to_at = t.at;
      open.delete(t.version_id);
    }
  }
  // One record per subject type the version declares, in S10's shape.
  return periods.flatMap((p) => p.subject_types.map((subject_type) => ({
    subject_type, class: class_label, version: p.version, status: p.status,
    effective_from: p.effective_from, effective_to: p.effective_to, effective_date_status: p.effective_date_status,
    summary: p.summary, validation_report: p.validation_report,
    version_id: p.version_id, from_at: p.from_at, to_at: p.to_at,
  })));
}

// ── coverage history ──────────────────────────────────────────────────────────

const WITHHELD_STATES = new Set(['partially_assessed', 'withheld', 'pending_review']);

/** Counts for one published snapshot, from its items. */
function countItems(items) {
  const c = { eligible: items.length, rated: 0, withheld: {}, excluded: 0, unranked: 0 };
  for (const r of items) {
    const reason = JSON.parse(r.item_json).reasons?.[0] || null;
    if (r.state === 'rated') c.rated++;
    // Excluded by the class card, or outside the model's subject scope.
    else if (r.state === 'not_applicable' || reason === 'subject_excluded') c.excluded++;
    else if (WITHHELD_STATES.has(r.state)) {
      const k = reason || r.state;
      c.withheld[k] = (c.withheld[k] || 0) + 1;
    } else throw new Error(`model-history: unknown item state ${r.state}`);
  }
  return c;
}

/**
 * One coverage row per as-of date of a cohort. Every snapshot item is a cohort
 * member, so `unranked` is 0.
 *   - Revised date: the row is the newest published snapshot for that date,
 *     so a revision replaces the snapshot it corrects.
 *   - Only failed runs on a date: the row is "unknown", with null counts, and
 *     names the last complete date still published before it.
 * `cap_weighted_coverage` is null: snapshots hold no capitalisation, and that
 * measure belongs to #111.
 */
export async function coverageRows(db, { cohort_id, chain }) {
  const { results: snaps } = await db.prepare(
    'SELECT snapshot_id, as_of, published_at, state, failure_json FROM risk_snapshots WHERE cohort_id = ? ORDER BY as_of, published_at, rowid',
  ).bind(cohort_id).all();
  const byDate = new Map();
  for (const s of snaps) {
    const d = day(s.as_of);
    if (!byDate.has(d)) byDate.set(d, { published: null, failed: [] });
    const e = byDate.get(d);
    if (s.state === 'published') e.published = s; else e.failed.push(s);
  }
  const rows = [];
  let lastComplete = null;
  for (const d of [...byDate.keys()].sort()) {
    const e = byDate.get(d);
    if (e.published) {
      const { results: items } = await db.prepare('SELECT state, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(e.published.snapshot_id).all();
      const c = countItems(items);
      rows.push({
        snapshot_date: d, cohort: cohort_id, chain, status: 'complete', ...c,
        entity_coverage: c.eligible ? (c.rated / c.eligible).toFixed(6) : null, cap_weighted_coverage: null,
        snapshot_id: e.published.snapshot_id,
      });
      lastComplete = d;
    } else {
      rows.push({
        snapshot_date: d, cohort: cohort_id, chain, status: 'unknown', reason: 'publication_failed', served_cohort_date: lastComplete,
        eligible: null, rated: null, withheld: null, excluded: null, unranked: null, entity_coverage: null, cap_weighted_coverage: null,
      });
    }
  }
  return rows;
}

// ── revision log ──────────────────────────────────────────────────────────────

const shown = (v) => (v == null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** The public fields of one item that a revision can change. */
function fieldsOf(r) {
  const it = JSON.parse(r.item_json);
  const f = { state: r.state, overall: shown(it.overall), label: shown(it.label), model_version: r.version_id };
  for (const d of it.dimensions || []) f[`dimension.${d.key}`] = shown(d.state === 'assessed' ? d.severity : d.state);
  return f;
}

/**
 * One record per changed field per subject between a revision and the snapshot
 * it corrects.
 *   - A field absent on either side is skipped. `state` carries that change,
 *     and S10's record requires the superseded value.
 *   - explanation is the stored revision_reason.
 *   - reason is null until a reason code is stored.
 */
export async function revisionRecords(db, { cohort_id }) {
  const { results: revs } = await db.prepare(
    `SELECT r.snapshot_id, r.revision_of, r.revision_reason, r.published_at, o.as_of AS original_as_of
       FROM risk_snapshots r JOIN risk_snapshots o ON o.snapshot_id = r.revision_of
      WHERE r.cohort_id = ? AND r.state = 'published' AND r.revision_of IS NOT NULL ORDER BY r.published_at, r.rowid`,
  ).bind(cohort_id).all();
  const itemsOf = async (id) => {
    const { results } = await db.prepare('SELECT subject_type, subject_id, state, version_id, item_json FROM risk_snapshot_items WHERE snapshot_id = ?').bind(id).all();
    return new Map(results.map((r) => [`${r.subject_type}:${r.subject_id}`, fieldsOf(r)]));
  };
  const out = [];
  for (const rv of revs) {
    const before = await itemsOf(rv.revision_of), after = await itemsOf(rv.snapshot_id);
    for (const subject of [...after.keys()].sort()) {
      const a = after.get(subject), b = before.get(subject);
      if (!b) continue;
      for (const field of Object.keys({ ...b, ...a }).sort()) {
        if (b[field] == null || a[field] == null || b[field] === a[field]) continue;
        out.push({
          revision_id: `${rv.snapshot_id.slice(0, 12)}:${subject}:${field}`, revised_at: day(rv.published_at), snapshot_date: day(rv.original_as_of),
          subject, field, superseded_value: b[field], new_value: a[field],
          reason: null, reason_status: 'not_recorded', explanation: rv.revision_reason,
          snapshot_id: rv.snapshot_id, revision_of: rv.revision_of,
        });
      }
    }
  }
  return out;
}
