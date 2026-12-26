// worker/lib/report-ratings-source.js
// ----------------------------------------------------------------------------
// Published ratings as the source of asset and comparison reports (#234).
// Contract: docs/data-contracts/report-record.md ("Reports on published ratings").
//
// Every figure comes from the public reads (GET /api/v1/assets/{id}/evidence and
// GET /api/v1/compare), called in-process, so a report never says more, or
// anything else, than the asset's own page. To rebuild a report the same reads
// are asked again as of the moment it was made: a revision or a withdrawal that
// came later is a change of status, not a difference in the report.
// ----------------------------------------------------------------------------

import { handleV1Evidence, resolveRegister } from "../handlers/v1/evidence.js";
import { handleV1Compare, MAX_COMPARE } from "../handlers/v1/compare.js";
import { comparisonInputs } from "./report-regenerate.js";

const TYPES = Object.freeze(["asset", "comparison"]);
const ASSET = /^(ast|col)_[0-9a-hjkmnp-tv-z]{26}$/;
const uniq = (a) => [...new Set(a.filter((x) => x != null))].sort();

/** The assets a report is about, in the order asked for: one, or two to four joined by ":". Null when the subject is neither. */
export function reportAssets({ type, subject }) {
  if (!TYPES.includes(type) || subject?.type !== type || typeof subject.id !== "string") return null;
  const ids = subject.id.split(":");
  if (!ids.every((x) => ASSET.test(x)) || new Set(ids).size !== ids.length) return null;
  return (type === "asset" ? ids.length === 1 : ids.length >= 2 && ids.length <= MAX_COMPARE) ? ids : null;
}

/** The body of a public read at `at`, null for its not_found. Anything else throws: an outage is never "no rating". */
async function read(handler, path, query, env, opts, at) {
  const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null));
  const res = await handler(new Request(`https://defiscoring.com/api/v1${path}?${q}`), env, { ...opts, now: () => at });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`${path} answered ${res.status}`);
  return (await res.json()).data;
}

const SNAPSHOT_SQL = "SELECT value FROM json_each(?)";
/** Model versions withdrawn by `at`. */
async function withdrawnBy(db, at) {
  const { results } = await db.prepare("SELECT DISTINCT version_id FROM model_transitions WHERE to_state = 'rolled_back' AND julianday(at) <= julianday(?)").bind(at).all();
  return new Set(results.map((r) => r.version_id));
}

/** opts: { register, licenceRegister } as the evidence read takes them. */
export function ratingSources(env, opts = {}) {
  if (!env?.HEALTH_DB) return null;
  const db = env.HEALTH_DB;
  const reads = { register: opts.register, licenceRegister: opts.licenceRegister };
  return {
    types: TYPES,
    async open({ type, subject, as_of, inputs, created_at, now }) {
      const ids = reportAssets({ type, subject });
      if (!ids) return null;
      const at = inputs ? Date.parse(created_at) : now, atIso = new Date(at).toISOString();
      const register = resolveRegister(reads, at);
      const loadRegister = (v) => (register && register.register_version === v ? register : null);
      const withdrawn = await withdrawnBy(db, atIso);
      if (type === "asset") {
        const a = await read(handleV1Evidence, `/assets/${ids[0]}/evidence`, inputs ? { snapshot: inputs.snapshot_ids?.[0] } : { as_of }, env, reads, at);
        if (!a) return null;
        const s = a.snapshot;
        const rev = await db.prepare("SELECT snapshot_id, as_of FROM risk_snapshots WHERE revision_of = ? AND state = 'published' AND julianday(published_at) <= julianday(?) ORDER BY published_at, snapshot_id LIMIT 1").bind(s.snapshot_id, atIso).first();
        const { model_withdrawn, ...rest } = s;
        const answer = { asset: a.asset, demo: false, superseded_by: rev ? { snapshot_id: rev.snapshot_id, as_of: rev.as_of } : null, snapshot: withdrawn.has(s.model_version) ? { ...rest, model_withdrawn: true } : rest };
        return { permitted: true, loadRegister, exportBuilder: globalThis.DefiResearchExport, loadSnapshot: (id) => (id === s.snapshot_id ? answer : null),
          inputs: inputs ?? { snapshot_ids: [s.snapshot_id], model_versions: [s.model_version], registry_version: register?.register_version ?? null } };
      }
      const asked = inputs ? inputs.as_of : as_of ? new Date(as_of).toISOString() : atIso;
      const c = await read(handleV1Compare, "/compare", { ids: ids.join(","), as_of: asked }, env, reads, at);
      if (!c || c.subjects.some((x) => x.status === "not_found")) return null;
      if (!inputs && !as_of) {
        // A date finds the newest snapshot by then; "now" finds the one in force. They differ after a rollback or a
        // withdrawal, and then no report presents the rating that was taken back.
        const live = await read(handleV1Compare, "/compare", { ids: ids.join(",") }, env, reads, at);
        if (live?.subjects.some((x, i) => (x.rating?.snapshot_id ?? null) !== (c.subjects[i].rating?.snapshot_id ?? null))) return { permitted: true, refused: "rating_not_in_force" };
      }
      // The mark beside a rating says what is so today; a report keeps what was so when it was made.
      const unmarked = (rating) => { if (!rating) return rating; const { model_withdrawn, ...rest } = rating; return rest; };
      const comparison = { as_of: asked, comparability: c.comparability, subjects: c.subjects.map((x) => ({ ...x, rating: unmarked(x.rating), model_withdrawn: withdrawn.has(x.model_version) })) };
      return { permitted: true, loadRegister, loadComparison: () => comparison,
        inputs: inputs ?? { ...comparisonInputs(comparison), registry_version: register?.register_version ?? null } };
    },
    /**
     * Whether each snapshot is still stored, and what happened to its ratings since.
     * A revision is a correction (#179) and so is the withdrawal of the model behind a
     * rating (#185): the figure was taken back. A later snapshot that rates the same
     * asset again supersedes it. `subject_ids` names the assets a change is about.
     */
    async status(ids, records = []) {
      const list = JSON.stringify(ids), assets = JSON.stringify(uniq(records.flatMap((r) => reportAssets(r) ?? [])));
      const [kept, revised, newer, taken] = (await Promise.all([
        db.prepare(`SELECT snapshot_id FROM risk_snapshots WHERE state = 'published' AND snapshot_id IN (${SNAPSHOT_SQL})`).bind(list).all(),
        db.prepare(`SELECT revision_of AS snapshot_id, snapshot_id AS replacement, published_at AS at FROM risk_snapshots WHERE state = 'published' AND revision_of IN (${SNAPSHOT_SQL})`).bind(list).all(),
        db.prepare(`SELECT o.snapshot_id, i.subject_id, n.snapshot_id AS replacement, n.published_at AS at, MIN(julianday(n.published_at)) AS first
            FROM risk_snapshots o JOIN risk_snapshots n ON n.cohort_id = o.cohort_id AND n.state = 'published' AND n.revision_of IS NULL AND julianday(n.as_of) > julianday(o.as_of)
            JOIN risk_snapshot_items i ON i.snapshot_id = n.snapshot_id AND i.subject_type = 'asset'
           WHERE o.snapshot_id IN (${SNAPSHOT_SQL}) AND i.subject_id IN (${SNAPSHOT_SQL}) GROUP BY o.snapshot_id, i.subject_id`).bind(list, assets).all(),
        db.prepare(`SELECT i.snapshot_id, i.subject_id, t.at FROM risk_snapshot_items i JOIN model_transitions t ON t.version_id = i.version_id AND t.to_state = 'rolled_back'
           WHERE i.subject_type = 'asset' AND i.snapshot_id IN (${SNAPSHOT_SQL}) AND i.subject_id IN (${SNAPSHOT_SQL})`).bind(list, assets).all(),
      ])).map((r) => r.results);
      return { retained: kept.map((r) => r.snapshot_id), changes: [
        ...revised.map((r) => ({ snapshot_id: r.snapshot_id, kind: "corrected", at: r.at, replacement_snapshot_id: r.replacement })),
        ...taken.map((r) => ({ snapshot_id: r.snapshot_id, kind: "corrected", at: r.at, subject_ids: [r.subject_id] })),
        ...newer.map((r) => ({ snapshot_id: r.snapshot_id, kind: "superseded", at: r.at, replacement_snapshot_id: r.replacement, subject_ids: [r.subject_id] })),
      ] };
    },
  };
}
