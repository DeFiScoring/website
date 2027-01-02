/**
 * worker/lib/alert-store.js — repository contract for persisted alert state
 * and delivery rows (#221, #228), plus an in-memory store that implements it.
 *
 * No D1 here. The contract is what a D1 adapter must do; the memory store is
 * the reference implementation the tests run against, and
 * checkRepositoryContract() is the conformance check that any adapter (the
 * memory store today, a D1 adapter once a migration slot is allocated on
 * #200) must pass unchanged.
 *
 * Contract: docs/data-contracts/alert-store.md.
 *
 * @typedef {object} RuleStateRow
 * @property {string} rule_id
 * @property {number} version   0 means "no row yet"; every commit adds 1
 * @property {object} memory    alert-state.js memory
 *
 * @typedef {object} CommitInput
 * @property {string} rule_id
 * @property {number} expected_version
 * @property {object} memory
 * @property {object[]} events        alert-state.js events (unique by `id`)
 * @property {object}  observation    { at, status, value, reason } as passed to step()
 *
 * @typedef {object} CommitResult
 * @property {boolean} ok
 * @property {number}  version
 * @property {boolean} [conflict]
 * @property {string[]} [inserted_event_ids]
 * @property {string[]} [duplicate_event_ids]
 *
 * @typedef {object} AlertRepository
 * @property {(ruleId: string) => Promise<RuleStateRow|null>} loadRule
 * @property {(c: CommitInput) => Promise<CommitResult>} commitTick
 *   Atomic: memory compare-and-set on `version`, events insert-or-ignore by id,
 *   observation appended to the rule's log (insert-or-ignore by rule_id+at).
 *   On a version mismatch nothing is written.
 * @property {(ruleId: string) => Promise<object[]>} observations  ordered by `at`
 * @property {(ids: string[]) => Promise<object[]>} getEvents
 * @property {(q: {event_ids?: string[], user_id?: string, statuses?: string[], since?: number}) => Promise<object[]>} listDeliveries
 * @property {(rows: object[]) => Promise<{inserted: string[], existing: string[]}>} insertDeliveries
 * @property {(id: string, expectedStatus: string, patch: object) => Promise<boolean>} updateDelivery
 *   Compare-and-set on status. false when the row is missing or its status moved.
 * @property {(changes: {id: string, expected: string, patch: object}[]) => Promise<string[]>} updateDeliveries
 *   updateDelivery for many rows in one call; the ids that changed.
 * @property {(ids: string[], now: number) => Promise<boolean>} claim
 *   All-or-nothing: every row is queued, or retry_scheduled with next_at <= now,
 *   and becomes sending with claimed_at = now.
 * @property {(ids: string[], patch: object) => Promise<void>} finish
 *   Only rows still `sending` change. Throws if none of them is sending.
 * @property {(id: string) => object|undefined} get  synchronous read used by dispatch()
 * @property {(ruleId: string) => Promise<{at: number, memory: object}|null>} getReplaySeed
 *   The memory as of the oldest retained observation, written by compaction.
 * @property {(ruleId: string, cutoffAt: number, seedMemory: object) => Promise<{ok: boolean, removed: number}>} compactObservations
 *   Atomic: delete observations with at < cutoffAt and set the replay seed to
 *   { at: cutoffAt, memory: seedMemory }. A cutoff not later than the current
 *   seed changes nothing ({ ok: false }). Events are never deleted here.
 */

export const STORE_CONTRACT_VERSION = "1.1.0";

const CLAIMABLE = new Set(["queued", "retry_scheduled"]);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

export class ConflictError extends Error {}

/**
 * In-memory AlertRepository. Every read returns a copy and every write stores
 * a copy, so a caller cannot change stored state by mutating an object.
 *
 * `hooks` lets a test interleave work at the exact point a race would happen:
 *   beforeCommit(input)  — awaited before the version check
 *   failFinish(ids)      — return true to make finish() throw (bookkeeping failure)
 */
export class MemoryAlertStore {
  constructor({ hooks = {} } = {}) {
    this.hooks = hooks;
    this.rules = new Map();        // rule_id → { version, memory }
    this.events = new Map();       // event id → event
    this.obs = new Map();          // rule_id → Map(at → observation)
    this.seeds = new Map();        // rule_id → { at, memory }
    this.deliveries = new Map();   // delivery id → row
    this.writes = 0;
  }

  async loadRule(ruleId) {
    const r = this.rules.get(ruleId);
    return r ? { rule_id: ruleId, version: r.version, memory: clone(r.memory) } : null;
  }

  async commitTick({ rule_id, expected_version, memory, events = [], observation }) {
    if (typeof rule_id !== "string" || !rule_id) throw new TypeError("rule_id required");
    if (!Number.isInteger(expected_version) || expected_version < 0) throw new TypeError("expected_version must be an integer >= 0");
    if (this.hooks.beforeCommit) await this.hooks.beforeCommit({ rule_id, expected_version });
    const current = this.rules.get(rule_id)?.version ?? 0;
    if (current !== expected_version) return { ok: false, conflict: true, version: current };
    const inserted = [], duplicate = [];
    for (const e of events) {
      if (this.events.has(e.id)) { duplicate.push(e.id); continue; }
      this.events.set(e.id, clone(e));
      inserted.push(e.id);
    }
    if (observation) {
      let log = this.obs.get(rule_id);
      if (!log) this.obs.set(rule_id, (log = new Map()));
      if (!log.has(observation.at)) log.set(observation.at, clone(observation));
    }
    this.rules.set(rule_id, { version: current + 1, memory: clone(memory) });
    this.writes++;
    return { ok: true, version: current + 1, inserted_event_ids: inserted, duplicate_event_ids: duplicate };
  }

  async observations(ruleId) {
    return [...(this.obs.get(ruleId)?.values() ?? [])].sort((a, b) => a.at - b.at).map(clone);
  }

  async getReplaySeed(ruleId) { return clone(this.seeds.get(ruleId) ?? null); }

  async compactObservations(ruleId, cutoffAt, seedMemory) {
    if (!Number.isFinite(cutoffAt)) throw new TypeError("cutoffAt must be epoch ms");
    const cur = this.seeds.get(ruleId);
    if (cur && cutoffAt <= cur.at) return { ok: false, removed: 0 };
    const log = this.obs.get(ruleId) ?? new Map();
    let removed = 0;
    for (const at of [...log.keys()]) if (at < cutoffAt) { log.delete(at); removed++; }
    this.seeds.set(ruleId, { at: cutoffAt, memory: clone(seedMemory) });
    return { ok: true, removed };
  }

  async getEvents(ids) {
    return ids.filter((id) => this.events.has(id)).map((id) => clone(this.events.get(id)));
  }

  async listDeliveries({ event_ids, user_id, statuses, since } = {}) {
    const ev = event_ids ? new Set(event_ids) : null;
    const st = statuses ? new Set(statuses) : null;
    return [...this.deliveries.values()].filter((r) =>
      (!ev || ev.has(r.event_id)) &&
      (!user_id || r.user_id === user_id) &&
      (!st || st.has(r.status)) &&
      (since == null || (r.fired_at ?? 0) >= since || (r.delivered_at ?? 0) >= since)
    ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(clone);
  }

  async insertDeliveries(rows) {
    const inserted = [], existing = [];
    for (const r of rows) {
      if (this.deliveries.has(r.id)) { existing.push(r.id); continue; }
      this.deliveries.set(r.id, clone(r));
      inserted.push(r.id);
    }
    return { inserted, existing };
  }

  async updateDelivery(id, expectedStatus, patch) {
    const r = this.deliveries.get(id);
    if (!r || r.status !== expectedStatus) return false;
    this.deliveries.set(id, { ...r, ...clone(patch), id });
    return true;
  }

  async updateDeliveries(changes) {
    const changed = [];
    for (const c of changes) if (await this.updateDelivery(c.id, c.expected, c.patch)) changed.push(c.id);
    return changed;
  }

  async claim(ids, now) {
    const rows = ids.map((id) => this.deliveries.get(id));
    const ok = rows.every((r) => r && CLAIMABLE.has(r.status) &&
      (r.status !== "retry_scheduled" || (r.next_at ?? 0) <= now));
    if (!ok) return false;
    for (const r of rows) this.deliveries.set(r.id, { ...r, status: "sending", claimed_at: now });
    return true;
  }

  async finish(ids, patch) {
    if (this.hooks.failFinish && this.hooks.failFinish(ids)) throw new Error("finish failed (injected)");
    let changed = 0;
    for (const id of ids) {
      const r = this.deliveries.get(id);
      if (r && r.status === "sending") { this.deliveries.set(id, { ...r, ...clone(patch), id }); changed++; }
    }
    if (!changed) throw new ConflictError("no row was sending");
  }

  get(id) { return clone(this.deliveries.get(id)); }
}

/**
 * Conformance check for any AlertRepository. `makeRepo` returns a fresh, empty
 * repository (it may be async). Returns [{ name, ok, detail }]; it never throws
 * for a failing check, so a caller can print every result.
 */
export async function checkRepositoryContract(makeRepo) {
  const results = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn(await makeRepo());
      results.push({ name, ok: detail === true, detail: detail === true ? null : detail });
    } catch (e) {
      results.push({ name, ok: false, detail: String(e?.message || e) });
    }
  };
  const ev = (id) => ({ id, rule_id: "r1", type: "breached", at: 1 });
  const dl = (id, extra = {}) => ({ id, event_id: "e1", rule_id: "r1", user_id: "u1", status: "queued", attempt: 0, fired_at: 1, ...extra });

  await check("missing rule loads as null", async (repo) => (await repo.loadRule("nope")) === null || "expected null");

  await check("first commit needs expected_version 0 and returns 1", async (repo) => {
    const bad = await repo.commitTick({ rule_id: "r1", expected_version: 1, memory: { a: 1 }, events: [] });
    if (bad.ok) return "commit at version 1 on an empty rule succeeded";
    const ok = await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: { a: 1 }, events: [] });
    return (ok.ok && ok.version === 1) || `got ${JSON.stringify(ok)}`;
  });

  await check("stale version writes nothing", async (repo) => {
    await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: { a: 1 }, events: [] });
    const c = await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: { a: 2 }, events: [ev("x")], observation: { at: 5 } });
    if (c.ok || !c.conflict) return "stale commit accepted";
    const row = await repo.loadRule("r1");
    const evs = await repo.getEvents(["x"]);
    const obs = await repo.observations("r1");
    return (row.memory.a === 1 && row.version === 1 && evs.length === 0 && obs.length === 0) || "a conflicting commit left a write behind";
  });

  await check("events are unique by id across commits", async (repo) => {
    await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: {}, events: [ev("e1")] });
    const c = await repo.commitTick({ rule_id: "r1", expected_version: 1, memory: {}, events: [ev("e1"), ev("e2")] });
    return (c.inserted_event_ids.join() === "e2" && c.duplicate_event_ids.join() === "e1") || JSON.stringify(c);
  });

  await check("observation log is ordered and unique by at", async (repo) => {
    await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: {}, observation: { at: 20, status: "observed", value: 1 } });
    await repo.commitTick({ rule_id: "r1", expected_version: 1, memory: {}, observation: { at: 10, status: "observed", value: 2 } });
    await repo.commitTick({ rule_id: "r1", expected_version: 2, memory: {}, observation: { at: 20, status: "observed", value: 9 } });
    const o = await repo.observations("r1");
    return (o.map((x) => x.at).join() === "10,20" && o[1].value === 1) || JSON.stringify(o);
  });

  await check("stored memory is a copy", async (repo) => {
    const m = { nested: { v: 1 } };
    await repo.commitTick({ rule_id: "r1", expected_version: 0, memory: m, events: [] });
    m.nested.v = 2;
    const a = await repo.loadRule("r1");
    a.memory.nested.v = 3;
    const b = await repo.loadRule("r1");
    return b.memory.nested.v === 1 || "stored memory changed through a caller's object";
  });

  await check("delivery insert is insert-or-ignore", async (repo) => {
    const a = await repo.insertDeliveries([dl("d1")]);
    const b = await repo.insertDeliveries([dl("d1", { status: "sent" }), dl("d2")]);
    const rows = await repo.listDeliveries({ event_ids: ["e1"] });
    return (a.inserted.join() === "d1" && b.existing.join() === "d1" && b.inserted.join() === "d2" &&
      rows.find((r) => r.id === "d1").status === "queued") || JSON.stringify({ a, b, rows });
  });

  await check("updateDelivery is compare-and-set on status", async (repo) => {
    await repo.insertDeliveries([dl("d1", { status: "deferred" })]);
    const ok = await repo.updateDelivery("d1", "deferred", { status: "queued" });
    const again = await repo.updateDelivery("d1", "deferred", { status: "queued" });
    const missing = await repo.updateDelivery("nope", "queued", { status: "sent" });
    return (ok && !again && !missing) || JSON.stringify({ ok, again, missing });
  });

  await check("updateDeliveries compares and sets each row on its own", async (repo) => {
    await repo.insertDeliveries([dl("d1", { status: "deferred" }), dl("d2", { status: "sent" })]);
    const to = (id) => ({ id, expected: "deferred", patch: { status: "queued" } });
    const first = await repo.updateDeliveries([to("d1"), to("d2"), to("nope")]);
    const again = await repo.updateDeliveries([to("d1")]);
    const none = await repo.updateDeliveries([]);
    return (first.join() === "d1" && !again.length && !none.length && repo.get("d1").status === "queued") || JSON.stringify({ first, again, none });
  });

  await check("claim is all-or-nothing and at most once", async (repo) => {
    await repo.insertDeliveries([dl("d1"), dl("d2", { status: "sent" })]);
    if (await repo.claim(["d1", "d2"], 5)) return "claimed a sent row";
    if (repo.get("d1").status !== "queued") return "partial claim left d1 sending";
    const first = await repo.claim(["d1"], 5);
    const second = await repo.claim(["d1"], 6);
    return (first && !second && repo.get("d1").status === "sending") || "second claim succeeded";
  });

  await check("retry rows are claimable only when due", async (repo) => {
    await repo.insertDeliveries([dl("d1", { status: "retry_scheduled", next_at: 100 })]);
    const early = await repo.claim(["d1"], 99);
    const due = await repo.claim(["d1"], 100);
    return (!early && due) || JSON.stringify({ early, due });
  });

  await check("finish only moves sending rows", async (repo) => {
    await repo.insertDeliveries([dl("d1")]);
    let threw = false;
    try { await repo.finish(["d1"], { status: "sent" }); } catch { threw = true; }
    if (!threw || repo.get("d1").status !== "queued") return "finish changed a row that was not sending";
    await repo.claim(["d1"], 5);
    await repo.finish(["d1"], { status: "sent", delivered_at: 5 });
    return repo.get("d1").status === "sent" || "finish did not record sent";
  });

  await check("compaction removes only older observations and sets the seed", async (repo) => {
    for (const [v, at] of [[0, 10], [1, 20], [2, 30]]) {
      await repo.commitTick({ rule_id: "r1", expected_version: v, memory: {}, events: [ev("e" + at)], observation: { at, status: "observed", value: at } });
    }
    const c = await repo.compactObservations("r1", 25, { seeded: 20 });
    const o = await repo.observations("r1");
    const seed = await repo.getReplaySeed("r1");
    const evs = await repo.getEvents(["e10", "e20", "e30"]);
    const back = await repo.compactObservations("r1", 25, { other: true });
    return (c.ok && c.removed === 2 && o.map((x) => x.at).join() === "30" && seed.at === 25 &&
      seed.memory.seeded === 20 && evs.length === 3 && !back.ok && (await repo.getReplaySeed("r1")).memory.seeded === 20) ||
      JSON.stringify({ c, o, seed, evs: evs.length, back });
  });

  return results;
}
