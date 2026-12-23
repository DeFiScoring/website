// worker/lib/recovery-fence.js — write authority that survives a D1 restore (#755).
// ----------------------------------------------------------------------------
// A D1 restore rewinds every table, including any "who may write" row kept in
// D1 itself. So write authority lives in a separate control record: in
// production a Durable Object (strongly consistent, compare-and-set); in tests
// the in-memory `createControlRecord` below, with the same semantics. Nothing
// here is bound or activated; no production binding exists for it.
//
// The record holds a recovery generation and a state:
//
//   open        writers holding a lease for this generation may commit
//   quiesced    no new leases; existing leases may still finish (drain)
//   reconciling generation rotated; every old lease is fenced; the restored
//               timeline is being checked against the evidence bucket
//   closed      publication closed (lost authority, partial inventory,
//               contradictory manifest); only a new generation can reopen
//
// Sequence: quiesce → drain → rotate → reconcile → reopen. Reopening needs the
// new generation, a passing reconciliation record and approval evidence that
// names that record's digest.
//
// The mutation boundary. A guard that checks authority and then commits has a
// window between the two. Two things close it:
//   1. commit-time check: `fencedCommit` re-reads the record immediately before
//      the commit and compares its version with the lease's;
//   2. journalling: `fencedManifest` records each change and its generation in
//      the control record, in the same step as the lease check, before D1 is
//      touched. A stale writer that slipped through the window leaves rows with
//      an old generation, which reconciliation finds and quarantines, and the
//      publication gate never serves.
// Queued work, delayed callbacks and cache (KV) entries carry the generation
// too; consumers drop anything older than the current generation.
// ----------------------------------------------------------------------------

export const FENCE_VERSION = "1";
export const FENCE_STATE = Object.freeze({ OPEN: "open", QUIESCED: "quiesced", RECONCILING: "reconciling", CLOSED: "closed" });

const enc = new TextEncoder();
async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));

/**
 * The control record's operations over a small synchronous store, written once
 * so the in-memory record used by tests and the Durable Object
 * (worker/do/recovery-control-do.js) cannot drift apart.
 *
 *   store.record()           the record, or null when none was ever created
 *   store.saveRecord(r)
 *   store.effects(ref)       [{ ref, kind, key, generation, writer, state, created }]
 *   store.allEffects()
 *   store.saveEffect(e)      upsert on (ref, kind, generation)
 *
 * The effects are the write journal. D1 cannot hold it: a restore would
 * rewind it, and evidence_objects has no generation column. Each caller must
 * run one operation without interleaving another (a Durable Object does).
 */
export function controlOperations(store) {
  const known = () => {
    const r = store.record();
    // No record is lost authority, never "generation 1, open".
    if (!r) throw new Error("control record not initialised");
    return r;
  };
  return {
    initialise({ by, at }) {
      if (store.record()) return { ok: false, error: "already_initialised" };
      store.saveRecord({ generation: 1, state: FENCE_STATE.OPEN, version: 1, leases: {}, history: [{ step: "initialise", by, at, generation: 1 }] });
      return { ok: true };
    },
    get: () => known(),
    cas(expectedVersion, next) {
      const r = known();
      if (r.version !== expectedVersion) return false;
      store.saveRecord({ ...next, version: r.version + 1 });
      return true;
    },
    /** Check the lease and note the effect in one step, before D1 is touched. */
    begin({ lease, ref, kind, key = null }) {
      const r = known();
      const refused = leaseProblem(r, lease);
      if (refused) return { ok: false, error: refused };
      const prior = store.effects(ref).find((e) => e.kind === kind && e.generation === r.generation);
      if (prior?.state !== "done") store.saveEffect({ ref, kind, key, generation: r.generation, writer: lease.writer, state: "started", created: null });
      return { ok: true, generation: r.generation };
    },
    /** The effect reached D1. `created` false: another writer's row was already there. */
    finish({ ref, kind, generation, created }) {
      known();
      const prior = store.effects(ref).find((e) => e.kind === kind && e.generation === generation);
      if (!prior) return { ok: false, error: "effect_not_started" };
      if (prior.state !== "done") store.saveEffect({ ...prior, state: "done", created: created !== false });
      return { ok: true };
    },
    effects(ref) { known(); return ref == null ? store.allEffects() : store.effects(ref); },
  };
}

function leaseProblem(r, lease) {
  if (!lease || lease.generation !== r.generation) return "stale_generation";
  if (r.state !== FENCE_STATE.OPEN && r.state !== FENCE_STATE.QUIESCED) return `fenced:${r.state}`;
  return r.leases[lease.writer] ? null : "lease_revoked";
}

/**
 * In-memory stand-in for the control record (a Durable Object in
 * production). get() returns a copy; cas(expectedVersion, next) succeeds only
 * when nobody wrote in between. `available` simulates losing the record.
 */
export function createControlRecord(initial = {}) {
  let rec = { generation: 1, state: FENCE_STATE.OPEN, version: 1, leases: {}, history: [], ...initial };
  const journal = new Map();
  let available = true;
  const ops = controlOperations({
    record: () => structuredClone(rec),
    saveRecord: (r) => { rec = structuredClone(r); },
    effects: (ref) => [...journal.values()].filter((e) => e.ref === ref).map((e) => ({ ...e })),
    allEffects: () => [...journal.values()].map((e) => ({ ...e })),
    saveEffect: (e) => { journal.set(`${e.ref}|${e.kind}|${e.generation}`, { ...e }); },
  });
  const call = (name) => async (...args) => {
    if (!available) throw new Error("control record unavailable");
    return ops[name](...args);
  };
  return {
    get: call("get"), cas: call("cas"), begin: call("begin"), finish: call("finish"), effects: call("effects"),
    setAvailable(v) { available = !!v; },
  };
}

const EFFECT = Object.freeze({ WRITE: "write", EXPIRE: "expire" });
const expiryOf = (effects) => effects.findLast((e) => e.kind === EFFECT.EXPIRE && e.state === "done");

/**
 * An evidence manifest (worker/lib/evidence-store.js) whose changes pass the
 * fence. This is the mutation boundary: the effect is journalled, with its
 * generation, in the same step that checks the lease, and only then written to
 * D1. A writer that pauses in between leaves a row whose old generation is on
 * record, so reconciliation quarantines it.
 *
 * get() also reads the journal. A restore can lose a tombstone, or the whole
 * row of an object that was stored and expired after the restore point. Either
 * way the ref still reads as expired, so the store never recreates it.
 */
export function fencedManifest(manifest, control, lease) {
  const change = async (ref, kind, apply, key) => {
    const b = await control.begin({ lease, ref, kind, key });
    if (!b.ok) throw new Error(b.error);
    // If this throws, the outcome is unknown and the effect stays "started".
    const out = await apply();
    await control.finish({ ref, kind, generation: b.generation, created: out });
    return out;
  };
  return {
    async get(ref) {
      const [row, effects] = [await manifest.get(ref), await control.effects(ref)];
      if (row?.state === "expired") {
        // The tombstone landed but its acknowledgement was lost.
        for (const e of effects) if (e.kind === EFFECT.EXPIRE && e.state === "started") await control.finish({ ref, kind: e.kind, generation: e.generation });
        return row;
      }
      return expiryOf(effects) ? { key: effects.find((e) => e.key)?.key ?? null, ...row, ref, state: "expired", tombstone_lost: true } : row;
    },
    insertIfAbsent: (row) => change(row.ref, EFFECT.WRITE, () => manifest.insertIfAbsent(row), row.key),
    tombstone: (ref, t) => change(ref, EFFECT.EXPIRE, () => manifest.tombstone(ref, t)),
  };
}

/** Rows as D1 returns them, each with the generation the journal recorded (null: never journalled). */
export async function withGenerations(control, rows) {
  const byRef = Map.groupBy((await control.effects()).filter((e) => e.kind === EFFECT.WRITE && e.created !== false), (e) => e.ref);
  return rows.map((row) => {
    const mine = byRef.get(row.ref) || [];
    const done = mine.filter((e) => e.state === "done");
    const generations = (done.length ? done : mine).map((e) => e.generation);
    return { ...row, generation: generations.length ? Math.max(...generations) : null };
  });
}

/** What the journal knows and the restored rows do not: writes lost, tombstones lost, outcomes unknown. */
export async function restoreGaps(control, rows) {
  const state = new Map(rows.map((r) => [r.ref, r.state]));
  const effects = await control.effects();
  const refs = (f) => [...new Set(effects.filter(f).map((e) => e.ref))].sort();
  const expired = new Set(refs((e) => e.kind === EFFECT.EXPIRE && e.state === "done"));
  return {
    lost_writes: refs((e) => e.kind === EFFECT.WRITE && e.state === "done" && e.created && !state.has(e.ref) && !expired.has(e.ref)),
    lost_tombstones: [...expired].filter((ref) => state.get(ref) !== "expired"),
    unknown_outcomes: effects.filter((e) => e.state === "started").map(({ ref, kind, generation, writer }) => ({ ref, kind, generation, writer, row_present: state.has(ref) })),
  };
}

async function update(control, fn) {
  for (let i = 0; i < 8; i++) {
    const cur = await control.get();
    const next = await fn(cur);
    if (next.error) return { ok: false, error: next.error };
    if (await control.cas(cur.version, next)) return { ok: true, record: await control.get() };
  }
  return { ok: false, error: "contended" };
}

/** Take a write lease for the current generation. Refused unless open. */
export async function acquireLease(control, writer, { now }) {
  try {
    return await update(control, (r) => {
      if (r.state !== FENCE_STATE.OPEN) return { error: `not_open:${r.state}` };
      return { ...r, leases: { ...r.leases, [writer]: { generation: r.generation, at: now } } };
    }).then((u) => (u.ok ? { ok: true, lease: { writer, generation: u.record.generation } } : u));
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/** Release a lease (a writer that finished or was cancelled). */
export async function releaseLease(control, writer) {
  try {
    return await update(control, (r) => {
      const leases = { ...r.leases };
      delete leases[writer];
      return { ...r, leases };
    });
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/**
 * Commit under the fence: re-read the record right before `commit`; the
 * lease's generation must be current and the state must allow commits
 * (open, or quiesced while draining). The committed row is stamped with the
 * generation. Returns { ok, error? }. A lost record refuses (fail closed).
 */
export async function fencedCommit(control, lease, commit) {
  let r;
  try { r = await control.get(); } catch { return { ok: false, error: "authority_unavailable" }; }
  const refused = leaseProblem(r, lease);
  if (refused) return { ok: false, error: refused };
  await commit({ generation: r.generation });
  return { ok: true, generation: r.generation };
}

/** Stop new leases. Existing leases may finish. */
export async function quiesce(control, { by, at }) {
  try {
    return await update(control, (r) => {
      if (r.state !== FENCE_STATE.OPEN) return { error: `cannot_quiesce:${r.state}` };
      return { ...r, state: FENCE_STATE.QUIESCED, history: [...r.history, { step: "quiesce", by, at, generation: r.generation }] };
    });
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/**
 * Drain: wait for outstanding leases. `pending` lists writers still holding
 * one; `decide(writer)` returns "finished" (it released) or "cancel". After
 * the drain no lease remains; cancelled writers are recorded as unresolved
 * effects (their work never committed under the new generation).
 */
export async function drain(control, { decide, at }) {
  const r0 = await control.get();
  const unresolved = [];
  for (const writer of Object.keys(r0.leases)) {
    const d = await decide(writer);
    if (d !== "finished") unresolved.push({ writer, generation: r0.leases[writer].generation, outcome: "cancelled" });
    await releaseLease(control, writer);
  }
  const u = await update(control, (r) => ({ ...r, history: [...r.history, { step: "drain", at, unresolved: unresolved.length }] }));
  return { ...u, unresolved };
}

/**
 * Rotate to a new generation for the restored timeline. Every lease of the
 * old generation is fenced from here on (generation mismatch).
 */
export async function rotate(control, { restoreId, at }) {
  try {
    return await update(control, (r) => {
      if (r.state !== FENCE_STATE.QUIESCED) return { error: `cannot_rotate:${r.state}` };
      if (Object.keys(r.leases).length) return { error: "leases_outstanding" };
      return {
        ...r, generation: r.generation + 1, state: FENCE_STATE.RECONCILING, leases: {},
        history: [...r.history, { step: "rotate", at, restore_id: restoreId, from: r.generation, to: r.generation + 1 }],
      };
    });
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/**
 * Reconcile the restored timeline against the bucket.
 *   rows             manifest rows now in D1 ({ ref, generation? })
 *   restoredRefs     refs the restore point held (taken when restoring)
 *   currentGeneration the generation rotate() moved to
 *   inventory        bucket listing ({ complete: bool })
 *   verify(ref)      the evidence store's read state: ok | missing | tampered | expired
 *   release          release manifest ({ generation, refs: [] })
 *
 * A row that is not in the restore point and was stamped with an older
 * generation is a stale writer that slipped past the fence: quarantined,
 * listed, never served. The record passes only if the inventory is complete,
 * the release manifest agrees with the restore point, and every restored row
 * verifies (expired is allowed: it is a lifecycle state, not damage).
 * Returns the record with a digest that approval evidence must name.
 */
export async function reconcile({ rows, restoredRefs, currentGeneration, inventory, verify, release, at }) {
  const restored = new Set(restoredRefs || []);
  const problems = [];
  if (!inventory || inventory.complete !== true) problems.push({ kind: "partial_inventory" });
  if (!release) problems.push({ kind: "release_manifest_missing" });
  else {
    for (const ref of release.refs || []) if (!restored.has(ref)) problems.push({ kind: "release_ref_not_in_restore_point", ref });
    if (release.generation != null && release.generation >= currentGeneration) {
      problems.push({ kind: "release_from_a_later_generation", release_generation: release.generation });
    }
  }
  const quarantined = [];
  const outcomes = {};
  for (const r of rows) {
    if (!restored.has(r.ref)) {
      if (r.generation != null && r.generation < currentGeneration) {
        quarantined.push({ ref: r.ref, generation: r.generation, reason: "stale_writer_after_restore_point" });
      } else problems.push({ kind: "unexpected_row_before_reopen", ref: r.ref });
      continue;
    }
    const v = await verify(r.ref);
    outcomes[v] = (outcomes[v] || 0) + 1;
    if (v === "missing" || v === "tampered") problems.push({ kind: `evidence_${v}`, ref: r.ref });
  }
  for (const ref of restored) if (!rows.some((r) => r.ref === ref)) problems.push({ kind: "restored_row_absent", ref });
  const body = { version: FENCE_VERSION, at, generation: currentGeneration, rows: rows.length, outcomes, quarantined, problems };
  const digest = "sha256:" + (await sha256Hex(canon(body)));
  return { ok: problems.length === 0, ...body, digest };
}

/** Close publication (lost authority, partial inventory, contradictions). */
export async function close(control, { reason, at }) {
  try {
    return await update(control, (r) => ({ ...r, state: FENCE_STATE.CLOSED, history: [...r.history, { step: "close", at, reason }] }));
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/**
 * Reopen for the new generation. Requires: state reconciling (or closed after
 * a later passing reconciliation), the generation the caller rotated to, a
 * passing reconciliation record, and approval evidence naming that record's
 * digest.
 */
export async function reopen(control, { generation, reconciliation, approval, at }) {
  if (!reconciliation || reconciliation.ok !== true) return { ok: false, error: "reconciliation_not_passing" };
  if (!approval || !approval.approver || approval.digest !== reconciliation.digest) return { ok: false, error: "approval_missing_or_mismatched" };
  try {
    return await update(control, (r) => {
      if (r.generation !== generation) return { error: "generation_mismatch" };
      if (r.state !== FENCE_STATE.RECONCILING && r.state !== FENCE_STATE.CLOSED) return { error: `cannot_reopen:${r.state}` };
      return {
        ...r, state: FENCE_STATE.OPEN,
        history: [...r.history, { step: "reopen", at, generation, reconciliation: reconciliation.digest, approver: approval.approver }],
      };
    });
  } catch { return { ok: false, error: "authority_unavailable" }; }
}

/**
 * Is a generation-carrying item (queued message, delayed callback, cache
 * entry) still allowed to act? Only items of the current generation, while
 * the record is open. Unknown authority → no.
 */
export async function admits(control, item) {
  let r;
  try { r = await control.get(); } catch { return false; }
  return r.state === FENCE_STATE.OPEN && item && item.generation === r.generation;
}

/** May the current timeline publish? Open state and a known record only. */
export async function publicationOpen(control) {
  try { return (await control.get()).state === FENCE_STATE.OPEN; } catch { return false; }
}

/**
 * May a manifest row be served on the reopened timeline? Only rows of the
 * restore point and rows written under the current generation; never a
 * quarantined stale-writer row.
 */
export function servable(row, { restoredRefs, currentGeneration }) {
  if (!row) return false;
  if (new Set(restoredRefs || []).has(row.ref)) return true;
  return row.generation === currentGeneration;
}
