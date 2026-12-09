// In-memory observation store implementing the #197 store interface.
// batch() is all-or-nothing: a throw inside restores the state from before
// the batch (D1's documented batch behaviour, and what #280 makes the D1
// shim do). Every append is counted per key so tests can assert that a
// replacement was applied exactly once.
import { canonical } from "../../worker/lib/ingest-contract.js";

export function createFakeObservationStore() {
  let state = { rows: [], dead: [], attempts: {} };
  const applyCount = new Map();
  let failNextAppendAfter = null; // test hook: throw after N appends in the next batch

  const tx = {
    async getAttempt(id) { return state.attempts[id] ? structuredClone(state.attempts[id]) : null; },
    async putAttempt(id, result) { state.attempts[id] = structuredClone(result); },
    async revisions(key) { return state.rows.filter((r) => r.key === key).sort((a, b) => a.revision - b.revision).map((r) => structuredClone(r)); },
    async append(row) {
      if (failNextAppendAfter !== null) {
        if (failNextAppendAfter === 0) { failNextAppendAfter = null; throw new Error("injected interruption"); }
        failNextAppendAfter--;
      }
      if (state.rows.some((r) => r.key === row.key && r.revision === row.revision)) throw new Error(`unique violation ${row.key}#${row.revision}`);
      state.rows.push(structuredClone(row));
      applyCount.set(row.key, (applyCount.get(row.key) || 0) + 1);
    },
    async setState(key, revision, s, reason = null) {
      const r = state.rows.find((x) => x.key === key && x.revision === revision);
      if (!r) throw new Error(`no row ${key}#${revision}`);
      r.state = s;
      if (reason) r.state_reason = reason;
    },
    async setProvenance(key, revision, prov) {
      const r = state.rows.find((x) => x.key === key && x.revision === revision);
      if (!r) throw new Error(`no row ${key}#${revision}`);
      r.envelope.locator = structuredClone(prov.locator);
      r.envelope.raw_ref = prov.raw_ref;
    },
    async deadLetter(rec) { state.dead.push(structuredClone(rec)); },
    async scan(pred) { return state.rows.filter(pred).map((r) => structuredClone(r)); },
  };

  return {
    async batch(fn) {
      const snapshot = structuredClone(state);
      const counts = new Map(applyCount);
      try {
        return await fn(tx);
      } catch (e) {
        state = snapshot;
        applyCount.clear();
        for (const [k, v] of counts) applyCount.set(k, v);
        throw e;
      }
    },
    async scanAll(pred) { return state.rows.filter(pred).map((r) => structuredClone(r)); },
    /** Canonical export of observations and dead letters (attempt ledger excluded). */
    export() {
      const rows = [...state.rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.revision - b.revision));
      const dead = [...state.dead].sort((a, b) => canonical(a) < canonical(b) ? -1 : 1);
      return rows.map((r) => canonical(r)).join("\n") + "\n--dead--\n" + dead.map((d) => canonical(d)).join("\n") + "\n";
    },
    applyCount,
    get rows() { return state.rows; },
    get dead() { return state.dead; },
    interruptAfter(n) { failNextAppendAfter = n; },
  };
}
