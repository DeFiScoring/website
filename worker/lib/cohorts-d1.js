// D1 storage for cohorts (#198): `cohorts` rows and one `current_cohort`
// pointer per dataset, plus the rebuildable KV copy of the promoted cohort.
//
// The rules are the pure module's (./cohorts.js). This file only persists
// them:
//   - a cohort row holds serializeCohort() bytes and their sha256; the same
//     bytes are the KV copy, so a copy rebuilt from D1 is byte-identical;
//   - promotion is one D1 batch (a transaction): the pointer moves only if
//     its version is still the one the caller read, and the cohort rows
//     change only if that pointer write won;
//   - promoted and superseded rows are never rewritten by saveCohort, so a
//     frozen historical cohort (#111) keeps its bytes.
//
// migrations/0061_cohorts.sql creates COHORTS_SCHEMA unchanged;
// test/cohorts-d1.mjs keeps the two in step. Nothing in the worker constructs
// this store yet: endpoint wiring is #110/#111.
//
// Contract: docs/data-contracts/cohorts.md.

import {
  COHORT_STATE, REASON, emptyPointer, promote, readCachedCohort, serializeCohort, deserializeCohort,
} from "./cohorts.js";

export const COHORTS_SCHEMA = `CREATE TABLE IF NOT EXISTS cohorts (
  dataset       TEXT NOT NULL,
  cohort_id     TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('staging','complete','promoted','superseded','abandoned')),
  as_of         TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  completed_at  TEXT,
  reason        TEXT,
  coverage      REAL,
  partial       INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  body          TEXT NOT NULL,
  body_sha256   TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (dataset, cohort_id)
);
CREATE INDEX IF NOT EXISTS cohorts_dataset_as_of ON cohorts (dataset, as_of);
CREATE TABLE IF NOT EXISTS current_cohort (
  dataset             TEXT PRIMARY KEY,
  cohort_id           TEXT NOT NULL,
  previous_cohort_id  TEXT,
  version             INTEGER NOT NULL CHECK (version >= 1),
  updated_at          TEXT NOT NULL
);`;

export const COHORT_TABLES = Object.freeze(["cohorts", "current_cohort"]);

// D1 refuses a string or row over 2,000,000 bytes. Refuse earlier, with a
// reason, rather than fail inside the batch.
export const MAX_BODY_BYTES = 1_900_000;

export const STORE_REASON = Object.freeze({
  IMMUTABLE: "immutable",            // the row is promoted or superseded
  PROMOTE_VIA_STORE: "promote_via_store", // saveCohort was given a promoted/superseded cohort
  TOO_LARGE: "too_large",
  NOT_FOUND: "not_found",
  CORRUPT_ROW: "corrupt_row",        // body bytes do not match body_sha256, or do not parse
});

/** The fixed KV key of a dataset's promoted cohort (cohorts.md, "Cached reads"). */
export const cohortKvKey = (dataset) => `cohort:${dataset}:current`;

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function rowParams(cohort, body, sha, at) {
  return [cohort.dataset, cohort.cohort_id, cohort.state, cohort.as_of, cohort.started_at,
    cohort.completed_at ?? null, cohort.reason ?? null, cohort.coverage ?? null, cohort.partial ? 1 : 0,
    body, sha, at];
}

/**
 * A cohort store over a D1 binding. `now` returns an ISO timestamp for
 * updated_at columns (injected so tests need no clock).
 */
export function d1CohortStore(db, { now = () => new Date().toISOString() } = {}) {
  const getRow = (dataset, cohort_id) =>
    db.prepare("SELECT body, body_sha256 FROM cohorts WHERE dataset = ? AND cohort_id = ?").bind(dataset, cohort_id).first();

  async function decode(row) {
    if (!row) return null;
    if ((await sha256Hex(row.body)) !== row.body_sha256) {
      const e = new Error(STORE_REASON.CORRUPT_ROW); e.reason = STORE_REASON.CORRUPT_ROW; throw e;
    }
    try { return deserializeCohort(row.body); } catch {
      const e = new Error(STORE_REASON.CORRUPT_ROW); e.reason = STORE_REASON.CORRUPT_ROW; throw e;
    }
  }

  async function encode(cohort) {
    const body = serializeCohort(cohort);
    if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) return { tooLarge: true };
    return { body, sha: await sha256Hex(body) };
  }

  /** The dataset's pointer, or emptyPointer(dataset) if nothing was ever promoted. */
  async function readPointer(dataset) {
    const r = await db.prepare("SELECT cohort_id, previous_cohort_id, version FROM current_cohort WHERE dataset = ?").bind(dataset).first();
    if (!r) return emptyPointer(dataset);
    return Object.freeze({ dataset, current: r.cohort_id, previous: r.previous_cohort_id ?? null, version: Number(r.version) });
  }

  /** A stored cohort, or null. Throws (reason corrupt_row) if its bytes were altered. */
  async function getCohort(dataset, cohort_id) {
    return decode(await getRow(dataset, cohort_id));
  }

  /**
   * Write a staging, complete or abandoned cohort (a crawl in progress, or
   * its end). Promotion goes through promoteCohort only, and a promoted or
   * superseded row is never rewritten.
   */
  async function saveCohort(cohort) {
    if (cohort.state === COHORT_STATE.PROMOTED || cohort.state === COHORT_STATE.SUPERSEDED) {
      return { ok: false, reason: STORE_REASON.PROMOTE_VIA_STORE };
    }
    const enc = await encode(cohort);
    if (enc.tooLarge) return { ok: false, reason: STORE_REASON.TOO_LARGE };
    const r = await db.prepare(
      `INSERT INTO cohorts (dataset, cohort_id, state, as_of, started_at, completed_at, reason, coverage, partial, body, body_sha256, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (dataset, cohort_id) DO UPDATE SET
         state = excluded.state, as_of = excluded.as_of, started_at = excluded.started_at,
         completed_at = excluded.completed_at, reason = excluded.reason, coverage = excluded.coverage,
         partial = excluded.partial, body = excluded.body, body_sha256 = excluded.body_sha256,
         updated_at = excluded.updated_at
       WHERE cohorts.state NOT IN ('promoted', 'superseded')`,
    ).bind(...rowParams(cohort, enc.body, enc.sha, now())).run();
    if (!r.meta || r.meta.changes === 0) return { ok: false, reason: STORE_REASON.IMMUTABLE };
    return { ok: true, body_sha256: enc.sha };
  }

  /**
   * Promote a stored complete cohort by compare-and-swap. `expectedVersion`
   * is the pointer version the caller read. Returns the pure promote()
   * result shape: { ok, pointer, promoted, superseded } or
   * { ok:false, reason, cohort? }. A cohort that loses (pointer_moved,
   * older_than_current) is stored as superseded, as the contract says.
   */
  async function promoteCohort(dataset, cohort_id, { expectedVersion }) {
    const cohort = await getCohort(dataset, cohort_id);
    if (!cohort) return { ok: false, reason: STORE_REASON.NOT_FOUND };
    const pointer = await readPointer(dataset);
    const current = pointer.current ? await getCohort(dataset, pointer.current) : null;
    const res = promote(pointer, cohort, { expectedVersion, current });
    const at = now();
    if (!res.ok) {
      if (res.cohort && res.cohort.state === COHORT_STATE.SUPERSEDED) await markLoser(res.cohort, at);
      return res;
    }
    const p = res.pointer;
    const promoted = await encode(res.promoted);
    const superseded = res.superseded ? await encode(res.superseded) : null;
    if (promoted.tooLarge || superseded?.tooLarge) return { ok: false, reason: STORE_REASON.TOO_LARGE };
    // One transaction, three conditional statements:
    //   1. the cohort row becomes promoted only while the pointer is still
    //      at the version the caller read and the row is still complete;
    //   2. the pointer moves only if step 1 left this row promoted (so the
    //      pointer can never name a row that is not promoted);
    //   3. the previous cohort becomes superseded only if step 2 won.
    // If the pointer moved, no statement changes anything.
    const atExpected = pointer.version === 0
      ? "NOT EXISTS (SELECT 1 FROM current_cohort WHERE dataset = ?)"
      : "EXISTS (SELECT 1 FROM current_cohort WHERE dataset = ? AND version = ?)";
    const atExpectedArgs = pointer.version === 0 ? [dataset] : [dataset, pointer.version];
    const rowPromoted = "EXISTS (SELECT 1 FROM cohorts WHERE dataset = ? AND cohort_id = ? AND state = 'promoted' AND body_sha256 = ?)";
    const stmts = [
      db.prepare(`UPDATE cohorts SET state = 'promoted', body = ?, body_sha256 = ?, updated_at = ?
                  WHERE dataset = ? AND cohort_id = ? AND state = 'complete' AND ${atExpected}`)
        .bind(promoted.body, promoted.sha, at, dataset, cohort_id, ...atExpectedArgs),
      pointer.version === 0
        ? db.prepare(`INSERT INTO current_cohort (dataset, cohort_id, previous_cohort_id, version, updated_at)
                      SELECT ?, ?, ?, ?, ? WHERE ${rowPromoted}
                      ON CONFLICT (dataset) DO NOTHING`)
          .bind(dataset, p.current, p.previous, p.version, at, dataset, cohort_id, promoted.sha)
        : db.prepare(`UPDATE current_cohort SET cohort_id = ?, previous_cohort_id = ?, version = ?, updated_at = ?
                      WHERE dataset = ? AND version = ? AND ${rowPromoted}`)
          .bind(p.current, p.previous, p.version, at, dataset, pointer.version, dataset, cohort_id, promoted.sha),
    ];
    if (res.superseded) {
      stmts.push(db.prepare(`UPDATE cohorts SET state = 'superseded', reason = NULL, body = ?, body_sha256 = ?, updated_at = ?
                  WHERE dataset = ? AND cohort_id = ? AND state = 'promoted'
                  AND EXISTS (SELECT 1 FROM current_cohort WHERE dataset = ? AND cohort_id = ? AND version = ?)`)
        .bind(superseded.body, superseded.sha, at, dataset, res.superseded.cohort_id, dataset, p.current, p.version));
    }
    const out = await db.batch(stmts);
    if (out[1].meta.changes === 0) {
      const now2 = await readPointer(dataset);
      if (now2.version !== pointer.version) {
        const lost = Object.freeze({ ...cohort, state: COHORT_STATE.SUPERSEDED, reason: REASON.POINTER_MOVED });
        await markLoser(lost, at);
        return { ok: false, reason: REASON.POINTER_MOVED, cohort: lost };
      }
      // The pointer did not move, so the row itself changed under us (it is
      // no longer complete). Nothing was written.
      return { ok: false, reason: REASON.NOT_COMPLETE };
    }
    return res;
  }

  async function markLoser(lost, at) {
    const enc = await encode(lost);
    if (enc.tooLarge) return;
    await db.prepare(`UPDATE cohorts SET state = 'superseded', reason = ?, body = ?, body_sha256 = ?, updated_at = ?
                      WHERE dataset = ? AND cohort_id = ? AND state = 'complete'`)
      .bind(lost.reason, enc.body, enc.sha, at, lost.dataset, lost.cohort_id).run();
  }

  /**
   * Rewrite the KV copy of the dataset's promoted cohort from D1, with the
   * row's bytes unchanged. A dataset with nothing promoted, or whose current
   * cohort is withdrawn, gets its key deleted. Returns { ok, action, cohort_id, body_sha256 }.
   * A KV error is reported, never thrown.
   */
  async function rebuildCache(kv, dataset, { withdrawn = () => false } = {}) {
    const key = cohortKvKey(dataset);
    const pointer = await readPointer(dataset);
    try {
      if (!pointer.current || withdrawn(pointer.current) === true) {
        await kv.delete(key);
        return { ok: true, action: "deleted", cohort_id: pointer.current, body_sha256: null };
      }
      const row = await getRow(dataset, pointer.current);
      const cohort = await decode(row);
      if (!cohort) return { ok: false, action: null, reason: REASON.PROMOTED_COHORT_MISSING, cohort_id: pointer.current };
      await kv.put(key, row.body);
      return { ok: true, action: "written", cohort_id: pointer.current, body_sha256: row.body_sha256 };
    } catch (e) {
      return { ok: false, action: null, reason: e?.reason || "kv_error", cohort_id: pointer.current };
    }
  }

  /**
   * Read the dataset's current cohort through KV without trusting it: the
   * D1 pointer decides (readCachedCohort). D1 is read for the cohort only
   * when the copy is missing or refused. Returns { cohort, source, refused, pointer }.
   */
  async function readCurrent(kv, dataset, { withdrawn = () => false } = {}) {
    const pointer = await readPointer(dataset);
    let cachedText = null;
    try { cachedText = kv ? await kv.get(cohortKvKey(dataset)) : null; } catch { cachedText = null; }
    const first = readCachedCohort({ pointer, cachedText, getCohort: () => null, withdrawn });
    if (first.source === "cache" || !pointer.current || first.refused === REASON.WITHDRAWN) return { ...first, pointer };
    const fromStore = await getCohort(dataset, pointer.current);
    return { cohort: fromStore, source: fromStore ? "store" : null, refused: first.refused, pointer };
  }

  return { readPointer, getCohort, saveCohort, promoteCohort, rebuildCache, readCurrent };
}
