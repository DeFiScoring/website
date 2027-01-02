/**
 * worker/lib/subject-alert-source.js — what a subject alert rule observes
 * (#227): the current published item of an asset, or of every asset on the
 * owner's watchlist, and the dated history a dry run replays.
 *
 * One reader serves one run: each current snapshot is read and verified once
 * however many rules use it. A snapshot that fails its integrity check, an
 * item published by a withdrawn model, and an asset no current snapshot holds
 * are all "no observation", never a value and never "no risk".
 */
import { getSnapshot } from "./snapshot.js";

export const HISTORY_LIMIT = 120;
const ASSET = "asset";
const ms = (t) => (typeof t === "number" ? t : Date.parse(t));

const missing = (reason) => ({ item: null, reason });

export class PublishedSubjects {
  /** opts.maxAgeSeconds: an older current snapshot is `stale`. No budget is set yet, so there is no default. */
  constructor(db, { now = Date.now(), maxAgeSeconds = Infinity } = {}) {
    this.db = db; this.now = now; this.maxAgeMs = maxAgeSeconds * 1000;
    this.snapshots = new Map();
    this.found = new Map();
    this.pointers = null;
  }

  async #current() {
    if (!this.pointers) {
      const { results } = await this.db.prepare(
        `SELECT s.snapshot_id, s.as_of, s.published_at FROM risk_snapshot_pointer_events p
           JOIN risk_snapshots s ON s.snapshot_id = p.snapshot_id AND s.state = 'published'
          WHERE p.event_id IN (SELECT MAX(event_id) FROM risk_snapshot_pointer_events GROUP BY cohort_id)`,
      ).all();
      this.pointers = (results || []).sort((a, b) => ms(b.as_of) - ms(a.as_of) || ms(b.published_at) - ms(a.published_at) || (a.snapshot_id < b.snapshot_id ? -1 : 1));
    }
    return this.pointers;
  }

  async #snapshot(id) {
    if (!this.snapshots.has(id)) {
      const got = await getSnapshot(this.db, id);
      this.snapshots.set(id, got.status === "ok"
        ? { ok: true, snapshot: got.snapshot, items: new Map(got.items.filter((i) => i.subject.type === ASSET).map((i) => [i.subject.id, i])) }
        : { ok: false, reason: got.status });
    }
    return this.snapshots.get(id);
  }

  /** Is the item's snapshot a revision of `snapshotId`, directly or through later revisions? */
  async revises(item, snapshotId) {
    if (!item?.revision_of || !snapshotId) return false;
    if (item.revision_of === snapshotId) return true;
    return !!(await this.db.prepare(
      `WITH RECURSIVE older(id, depth) AS (SELECT ?, 0 UNION ALL
         SELECT s.revision_of, depth + 1 FROM older JOIN risk_snapshots s ON s.snapshot_id = older.id WHERE s.revision_of IS NOT NULL AND depth < 50)
       SELECT 1 AS n FROM older WHERE id = ?`,
    ).bind(item.revision_of, snapshotId).first());
  }

  /**
   * How the item's figure came to be current, when not by a scheduled
   * publication: "rolled_back" (it was current before and was put back) or
   * "restated" (it replaces an earlier figure). Otherwise null.
   */
  async publishedAs(item) {
    if (!item?.snapshot_id) return null;
    const p = await this.db.prepare("SELECT COUNT(*) AS n FROM risk_snapshot_pointer_events WHERE snapshot_id = ?").bind(item.snapshot_id).first();
    if (p?.n > 1) return { published_as: "rolled_back" };
    return item.revision_of ? { published_as: "restated", revises: item.revision_of, revision_reason: item.revision_reason } : null;
  }

  /**
   * { item, reason? } per id: the newest current snapshot that holds the asset.
   * One lookup per snapshot however long the list is, and each asset once per run.
   */
  async assets(ids) {
    let open = [...new Set(ids)].filter((id) => !this.found.has(id));
    for (const p of open.length ? await this.#current() : []) {
      if (!open.length) break;
      const { results } = await this.db.prepare(
        "SELECT subject_id FROM risk_snapshot_items WHERE snapshot_id = ? AND subject_type = ? AND subject_id IN (SELECT value FROM json_each(?))",
      ).bind(p.snapshot_id, ASSET, JSON.stringify(open)).all();
      const held = new Set((results || []).map((r) => r.subject_id));
      if (!held.size) continue;
      const s = await this.#snapshot(p.snapshot_id);
      for (const id of held) this.found.set(id, this.#read(s, id));
      open = open.filter((id) => !held.has(id));
    }
    for (const id of open) this.found.set(id, missing("not_in_current_snapshot"));
    return ids.map((id) => this.found.get(id));
  }

  #read(s, assetId) {
    if (!s.ok) return missing(s.reason);
    const item = s.items.get(assetId);
    if (!item) return missing("item_missing");
    if (item.model_withdrawn) return missing("model_withdrawn");
    if (this.now - ms(item.as_of) > this.maxAgeMs) return { item: null, reason: "snapshot_too_old", stale: true };
    return { item: { ...item, revision_of: s.snapshot.revision_of ?? null, revision_reason: s.snapshot.revision_reason ?? null } };
  }

  /**
   * { state, items, ids?, reason? } for a rule. `state` is what observe() reads: the
   * item, or one entry per watchlist asset. The list is read through its
   * owner, so a rule that names someone else's list observes nothing.
   */
  async forRule(rule) {
    if (rule.subject_type === "asset") {
      const [a] = await this.assets([rule.subject_id]);
      return { state: a.item, items: a.item ? [a.item] : [], reason: a.reason, stale: a.stale };
    }
    if (rule.subject_type === "asset_watchlist") {
      const ids = await watchlistAssets(this.db, rule.user_id, rule.subject_id);
      if (!ids) return { state: [], items: [], reason: "watchlist_not_found" };
      const got = await this.assets(ids);
      const items = got.map((g) => g.item);
      return { state: items, ids, items: items.filter(Boolean), reason: got.find((g) => g.reason)?.reason };
    }
    return { state: null, items: [], reason: "portfolio_series_not_recorded" };
  }
}

/** The list's asset ids, or null when this user has no such list. */
export async function watchlistAssets(db, userId, listId) {
  const own = await db.prepare("SELECT id FROM asset_watchlists WHERE id = ? AND user_id = ?").bind(listId, userId).first();
  if (!own) return null;
  const { results } = await db.prepare("SELECT asset_id FROM asset_watchlist_items WHERE list_id = ? ORDER BY asset_id").bind(listId).all();
  return (results || []).map((r) => r.asset_id);
}

/**
 * Published states of a subject, oldest first, for a dry run: at most
 * HISTORY_LIMIT snapshots, each verified. A snapshot replaced by a revision is
 * left out, because the replay is of the corrected record. A watchlist is
 * replayed with the assets on it now.
 */
export async function publishedHistory(db, subjectType, subjectId, user, { limit = HISTORY_LIMIT } = {}) {
  const ids = subjectType === "asset" ? [subjectId]
    : subjectType === "asset_watchlist" ? await watchlistAssets(db, user.id, subjectId) : null;
  if (!ids || !ids.length) return [];
  const { results } = await db.prepare(
    `SELECT s.snapshot_id, s.as_of FROM risk_snapshots s
      WHERE s.state = 'published'
        AND EXISTS (SELECT 1 FROM risk_snapshot_items i WHERE i.snapshot_id = s.snapshot_id AND i.subject_type = ? AND i.subject_id IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (SELECT 1 FROM risk_snapshots r WHERE r.revision_of = s.snapshot_id AND r.state = 'published')
      ORDER BY s.as_of DESC, s.published_at DESC LIMIT ?`,
  ).bind(ASSET, JSON.stringify(ids), limit).all();
  const byTime = new Map();
  for (const r of (results || []).reverse()) {
    const got = await getSnapshot(db, r.snapshot_id);
    const items = got.status === "ok" ? new Map(got.items.map((i) => [i.subject.id, i])) : new Map();
    // Two cohorts can publish at one as-of; the evaluator takes one tick per time.
    const at = byTime.get(r.as_of) || { at: r.as_of, snapshot_id: r.snapshot_id, found: new Map() };
    for (const id of ids) if (items.has(id)) at.found.set(id, items.get(id));
    byTime.set(r.as_of, at);
  }
  return [...byTime.values()].map(({ found, ...h }) => ({
    ...h, ...(subjectType === "asset" ? {} : { ids }), state: subjectType === "asset" ? found.get(subjectId) ?? null : ids.map((id) => found.get(id) ?? null),
  }));
}
