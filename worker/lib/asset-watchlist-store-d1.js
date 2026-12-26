/**
 * worker/lib/asset-watchlist-store-d1.js — D1 persistence for asset
 * watchlists (#226), separate from watched wallets (#226 scope; 0012).
 *
 * Tables: migration 0060. Routes: worker/handlers/account-risk-v1.js (the
 * router line is a session 03 request on #200).
 * Contract: docs/data-contracts/asset-watchlist-store.md.
 *
 * Rules (each pinned by test/asset-watchlist-store-d1.mjs):
 *   - Owner-scoped. Every call takes the signed-in user id. Another user's
 *     list is `not_found`, the same as a missing one.
 *   - Items are stored by canonical asset id only. The caller injects a
 *     resolver; an id it does not know is `unknown_asset` (404). A retired
 *     (tombstoned) asset is not added again, but an item already on a list
 *     is kept and never dropped.
 *   - Quota key `asset_watchlist.size` counts asset_watchlist_items rows of
 *     the user, and nothing else: watched wallets (`watchlist.size`) never
 *     count against it, and it never counts against them. The limit is
 *     passed in by the caller; with no finite limit the write is refused
 *     (`quota_not_configured`), never allowed by default. The check and the
 *     insert are one statement, so two concurrent adds cannot both pass.
 *   - Import has two steps. `dry_run: true` writes nothing; only a confirmed
 *     import writes, all matched items or none.
 *   - No browser storage is involved: this is the only write path.
 *   - Every list is bound in one parameter per id list (json_each), so no
 *     statement binds more than a fixed number of parameters (D1 allows 100).
 */

export const ASSET_WATCHLIST_STORE_VERSION = "1.0.0";
export const QUOTA_KEY = "asset_watchlist.size";
export const MAX_NAME = 100;
export const MAX_NOTE = 500;
export const MAX_IMPORT_ITEMS = 500;
/** Provisional: a pause this long starts a new visit. */
export const VISIT_GAP_MS = 30 * 60_000;

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const ASSET_RE = /^ast_[0-9a-z]{26}$/;
const CONTRACT_RE = /^([a-z0-9-]+):(0x[0-9a-fA-F]{40})$/;

function defaultRandom() { const b = new Uint8Array(16); crypto.getRandomValues(b); return b; }
function newId(prefix, random) {
  const b = random();
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 0; i < 26; i++) { s = ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return `${prefix}_${s}`;
}
const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });
const NOT_FOUND = Object.freeze({ ok: false, error: "not_found", http: 404 });

function cleanName(name) {
  if (typeof name !== "string") return null;
  const n = name.trim();
  return n && n.length <= MAX_NAME ? n : null;
}

/**
 * Match one legacy or browser-local item to a canonical asset.
 * item: { item, kind: "protocol"|"token"|null, label? }
 * resolver: { byId(id), bySlug?(slug) → asset[], bySymbol?(sym) → asset[], byContract?(chain, address) → asset|null }
 * Returns { status: "matched", asset } | { status: "unmatched", reason, detail }.
 * reason ∈ ambiguous | unknown_asset | unsupported_kind.
 */
export function matchLegacyItem(it, resolver) {
  const raw = typeof it?.item === "string" ? it.item.trim() : "";
  if (!raw) return { status: "unmatched", reason: "unsupported_kind", detail: "Empty item." };
  const many = (list, what) => {
    const xs = (list || []).filter(Boolean);
    if (xs.length === 1) return { status: "matched", asset: xs[0] };
    if (xs.length > 1) return { status: "unmatched", reason: "ambiguous", detail: `Matches ${xs.length} assets by ${what}; pick it from the index instead.` };
    return { status: "unmatched", reason: "unknown_asset", detail: `No asset with this ${what} is in the dataset.` };
  };
  if (ASSET_RE.test(raw)) return many([resolver.byId(raw)], "id");
  const c = CONTRACT_RE.exec(raw);
  if (c) return many([resolver.byContract?.(c[1].toLowerCase(), c[2].toLowerCase()) ?? null], "contract");
  if (it.kind === "protocol") return many(resolver.bySlug?.(raw.toLowerCase()), "slug");
  if (it.kind === "token" || it.kind == null) return many(resolver.bySymbol?.(raw), "symbol");
  return { status: "unmatched", reason: "unsupported_kind", detail: "Not an asset." };
}

export class D1AssetWatchlistStore {
  /**
   * db: D1 binding. resolver: { byId(asset_id) → { asset_id, name?, symbol?, lifecycle? } | null, … }.
   */
  constructor(db, { resolver, clock = Date.now, random = defaultRandom } = {}) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new TypeError("D1 binding required");
    if (!resolver || typeof resolver.byId !== "function") throw new TypeError("resolver.byId required");
    this.db = db; this.resolver = resolver; this.clock = clock; this.random = random;
  }

  /* ---------- lists ---------- */

  async createList(userId, { name } = {}) {
    const n = cleanName(name);
    if (!n) return fail("invalid_request", 400, { field: "name" });
    const id = newId("awl", this.random), now = this.clock();
    const r = await this.db.prepare(`INSERT INTO asset_watchlists (id, user_id, name, created_at, updated_at)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM asset_watchlists WHERE user_id = ? AND name = ?)`)
      .bind(id, userId, n, now, now, userId, n).run();
    if (!r.meta.changes) return fail("duplicate", 409, { field: "name" });
    return { ok: true, list: { list_id: id, name: n, created_at: now, updated_at: now, items: [] } };
  }

  async #ownedList(userId, listId) {
    if (typeof listId !== "string") return null;
    return this.db.prepare(`SELECT id AS list_id, name, created_at, updated_at FROM asset_watchlists WHERE id = ? AND user_id = ?`)
      .bind(listId, userId).first();
  }

  async renameList(userId, listId, { name } = {}) {
    if (!(await this.#ownedList(userId, listId))) return NOT_FOUND;
    const n = cleanName(name);
    if (!n) return fail("invalid_request", 400, { field: "name" });
    const r = await this.db.prepare(`UPDATE asset_watchlists SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?
      AND NOT EXISTS (SELECT 1 FROM asset_watchlists WHERE user_id = ? AND name = ? AND id <> ?)`)
      .bind(n, this.clock(), listId, userId, userId, n, listId).run();
    if (!r.meta.changes) return fail("duplicate", 409, { field: "name" });
    return { ok: true, list: await this.#ownedList(userId, listId) };
  }

  /** Deletes the list and its items (cascade). */
  async deleteList(userId, listId) {
    const r = await this.db.prepare(`DELETE FROM asset_watchlists WHERE id = ? AND user_id = ?`).bind(listId, userId).run();
    return r.meta.changes ? { ok: true } : NOT_FOUND;
  }

  /**
   * Every list of the user with its stored items, oldest list first, items in
   * the order they were added. The read model (rating, rank, cap, coverage,
   * lifecycle) is joined by the handler from the same snapshot as the index
   * row; the store returns what it stores plus the resolver's lifecycle, so a
   * tombstoned item is listed with its successor.
   */
  async listLists(userId) {
    const { results: lists } = await this.db.prepare(`SELECT id AS list_id, name, created_at, updated_at FROM asset_watchlists
      WHERE user_id = ? ORDER BY created_at, id`).bind(userId).all();
    const { results: items } = await this.db.prepare(`SELECT i.list_id, i.asset_id, i.note, i.added_at, i.added_snapshot_id
      FROM asset_watchlist_items i JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ?
      ORDER BY i.added_at, i.asset_id`).bind(userId).all();
    const by = new Map(lists.map((l) => [l.list_id, { ...l, items: [] }]));
    for (const it of items) {
      const a = this.resolver.byId(it.asset_id);
      by.get(it.list_id)?.items.push({ ...it, name: a?.name ?? null, symbol: a?.symbol ?? null, lifecycle: a?.lifecycle ?? (a ? { status: "active" } : { status: "unknown" }) });
    }
    return [...by.values()];
  }

  /* ---------- quota ---------- */

  async used(userId) {
    return (await this.db.prepare(`SELECT COUNT(*) AS n FROM asset_watchlist_items i JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ?`)
      .bind(userId).first()).n;
  }

  /** { key, used, limit, remaining, status } in the GET /api/quota shape (#463). */
  async quota(userId, limit) {
    const used = await this.used(userId);
    if (!Number.isInteger(limit) || limit < 0) return { key: QUOTA_KEY, used, limit: null, remaining: null, status: "unknown", reason: "quota_not_configured" };
    return { key: QUOTA_KEY, used, limit, remaining: Math.max(0, limit - used), status: "known" };
  }

  /* ---------- items ---------- */

  /**
   * PUT /…/{list_id}/items/{asset_id}: add, or update the note of an item
   * already on the list (idempotent). opts: { note, snapshot_id, limit }.
   */
  async putItem(userId, listId, assetId, { note = null, snapshot_id = null, limit } = {}) {
    if (!(await this.#ownedList(userId, listId))) return NOT_FOUND;
    if (note != null && (typeof note !== "string" || note.length > MAX_NOTE)) return fail("invalid_request", 400, { field: "note" });
    const a = typeof assetId === "string" && ASSET_RE.test(assetId) ? this.resolver.byId(assetId) : null;
    if (!a) return fail("unknown_asset", 404, { asset_id: assetId ?? null });
    const existing = await this.db.prepare(`SELECT note FROM asset_watchlist_items WHERE list_id = ? AND asset_id = ?`).bind(listId, assetId).first();
    if (existing) {
      if (note !== existing.note) await this.db.prepare(`UPDATE asset_watchlist_items SET note = ? WHERE list_id = ? AND asset_id = ?`).bind(note, listId, assetId).run();
      return { ok: true, created: false, item: await this.#item(listId, assetId) };
    }
    if (a.lifecycle?.status === "tombstoned") return fail("asset_retired", 409, { asset_id: assetId, successor_id: a.lifecycle.successor_id ?? null });
    const r = await this.#insertMany(userId, listId, [assetId], { note, snapshot_id, limit });
    if (!r.ok) return r;
    return { ok: true, created: true, item: await this.#item(listId, assetId) };
  }

  async #item(listId, assetId) {
    return this.db.prepare(`SELECT list_id, asset_id, note, added_at, added_snapshot_id FROM asset_watchlist_items WHERE list_id = ? AND asset_id = ?`)
      .bind(listId, assetId).first();
  }

  async removeItem(userId, listId, assetId) {
    const r = await this.db.prepare(`DELETE FROM asset_watchlist_items WHERE list_id = ? AND asset_id = ?
      AND list_id IN (SELECT id FROM asset_watchlists WHERE user_id = ?)`).bind(listId, assetId, userId).run();
    return r.meta.changes ? { ok: true } : NOT_FOUND;
  }

  // One statement: ownership, the quota and the insert are checked together,
  // so concurrent writes cannot pass the limit. All ids or none.
  async #insertMany(userId, listId, assetIds, { note = null, snapshot_id = null, limit } = {}) {
    if (!Number.isInteger(limit) || limit < 0) return fail("quota_not_configured", 503, { quota_key: QUOTA_KEY });
    const ids = [...new Set(assetIds)];
    const r = await this.db.prepare(`INSERT INTO asset_watchlist_items (list_id, asset_id, note, added_at, added_snapshot_id)
      SELECT ?, j.value, ?, ?, ? FROM json_each(?) j
      WHERE EXISTS (SELECT 1 FROM asset_watchlists WHERE id = ? AND user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM asset_watchlist_items x WHERE x.list_id = ? AND x.asset_id = j.value)
        AND (SELECT COUNT(*) FROM asset_watchlist_items i JOIN asset_watchlists l ON l.id = i.list_id WHERE l.user_id = ?)
            + (SELECT COUNT(*) FROM json_each(?) k WHERE NOT EXISTS (SELECT 1 FROM asset_watchlist_items y WHERE y.list_id = ? AND y.asset_id = k.value)) <= ?`)
      .bind(listId, note, this.clock(), snapshot_id, JSON.stringify(ids), listId, userId, listId, userId, JSON.stringify(ids), listId, limit).run();
    if (r.meta.changes) return { ok: true, inserted: r.meta.changes };
    const used = await this.used(userId);
    // Nothing inserted: either every id was already there, or the quota.
    const present = (await this.db.prepare(`SELECT COUNT(*) AS n FROM asset_watchlist_items WHERE list_id = ? AND asset_id IN (SELECT value FROM json_each(?))`)
      .bind(listId, JSON.stringify(ids)).first()).n;
    if (present === ids.length) return { ok: true, inserted: 0 };
    return fail("limit_reached", 402, { quota_key: QUOTA_KEY, current: used, used, limit });
  }

  /* ---------- import (legacy widget rows or a browser-local list) ---------- */

  /**
   * payload: { source: "legacy"|"local", items: [{ item, kind, label }], dry_run, list_id }
   * Returns { ok, dry_run, imported[], unmatched[], already_present[] }.
   * imported[]: { source_item, asset_id, name, symbol }; unmatched[]: { source_item, reason, detail }.
   * Legacy server rows are keyed by wallet; the handler must check the caller
   * proves control of that wallet before passing them here (#226).
   */
  async importItems(userId, { source, items, dry_run = true, list_id = null, limit, snapshot_id = null } = {}) {
    if (!["legacy", "local"].includes(source)) return fail("invalid_request", 400, { field: "source" });
    if (!Array.isArray(items) || items.length > MAX_IMPORT_ITEMS) return fail("invalid_request", 400, { field: "items" });
    const imported = [], unmatched = [], seen = new Set();
    for (const it of items) {
      const m = matchLegacyItem(it, this.resolver);
      const source_item = typeof it?.item === "string" ? it.item : null;
      if (m.status !== "matched") { unmatched.push({ source_item, reason: m.reason, detail: m.detail }); continue; }
      if (m.asset.lifecycle?.status === "tombstoned") {
        unmatched.push({ source_item, reason: "unknown_asset", detail: "This asset's identifier is retired" + (m.asset.lifecycle.successor_id ? `; its successor is ${m.asset.lifecycle.successor_id}.` : ".") });
        continue;
      }
      if (seen.has(m.asset.asset_id)) continue;
      seen.add(m.asset.asset_id);
      imported.push({ source_item, asset_id: m.asset.asset_id, name: m.asset.name ?? null, symbol: m.asset.symbol ?? null });
    }
    if (dry_run !== false) return { ok: true, dry_run: true, imported, unmatched, already_present: [] };
    if (!(await this.#ownedList(userId, list_id))) return NOT_FOUND;
    const ids = imported.map((x) => x.asset_id);
    const { results: present } = await this.db.prepare(`SELECT asset_id FROM asset_watchlist_items WHERE list_id = ? AND asset_id IN (SELECT value FROM json_each(?))`)
      .bind(list_id, JSON.stringify(ids)).all();
    const have = new Set(present.map((p) => p.asset_id));
    if (ids.some((id) => !have.has(id))) {
      const r = await this.#insertMany(userId, list_id, ids, { limit, snapshot_id });
      if (!r.ok) return r;
    }
    return { ok: true, dry_run: false, list_id, imported: imported.filter((x) => !have.has(x.asset_id)),
      unmatched, already_present: imported.filter((x) => have.has(x.asset_id)) };
  }

  /* ---------- visits ---------- */

  /**
   * Records a visit; returns when the previous one ended (null on the first).
   * Requests less than VISIT_GAP_MS apart are one visit, so that a reload or a
   * saved change does not erase what changed since the user last looked.
   */
  async recordVisit(userId) {
    const now = this.clock();
    await this.db.prepare(`INSERT INTO asset_watchlist_visits (user_id, last_visit_at, previous_visit_at) VALUES (?, ?, NULL)
      ON CONFLICT (user_id) DO UPDATE SET
        previous_visit_at = CASE WHEN excluded.last_visit_at - last_visit_at >= ? THEN last_visit_at ELSE previous_visit_at END,
        last_visit_at = excluded.last_visit_at`).bind(userId, now, VISIT_GAP_MS).run();
    return this.lastVisit(userId);
  }

  /** When the previous visit ended, without recording one. */
  async lastVisit(userId) {
    const r = await this.db.prepare(`SELECT previous_visit_at FROM asset_watchlist_visits WHERE user_id = ?`).bind(userId).first();
    return { last_visit_at: r?.previous_visit_at ?? null };
  }

  /* ---------- data-subject paths (#255) ---------- */

  /** The account-export section: names columns, no internals. */
  async exportForUser(userId) {
    const lists = await this.listLists(userId);
    return lists.map((l) => ({ name: l.name, created_at: l.created_at,
      items: l.items.map((i) => ({ asset_id: i.asset_id, note: i.note, added_at: i.added_at })) }));
  }

  /** Removes every list, item and visit row of the user; returns counts. */
  async deleteForUser(userId) {
    const n = await this.used(userId);
    // Items first and explicitly: the outcome does not depend on foreign-key
    // enforcement (the same rule as the account delete handler, #255).
    const [, lists] = await this.db.batch([
      this.db.prepare(`DELETE FROM asset_watchlist_items WHERE list_id IN (SELECT id FROM asset_watchlists WHERE user_id = ?)`).bind(userId),
      this.db.prepare(`DELETE FROM asset_watchlists WHERE user_id = ?`).bind(userId),
      this.db.prepare(`DELETE FROM asset_watchlist_visits WHERE user_id = ?`).bind(userId),
    ]);
    return { ok: true, lists: lists.meta.changes, items: n };
  }
}
