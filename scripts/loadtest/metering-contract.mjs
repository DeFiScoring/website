// The d1_statements metering contract, as cases any D1 binding can run.
//
// test/loadtest.mjs runs it against the node shim (test/d1.mjs) and a shim
// whose batch() calls each statement's run(), the pre-#357 behaviour that the
// wrapper must not count twice. test/workerd-runtime.mjs (group M) runs the
// same cases against D1 inside workerd. The definition is in metering.mjs.

import { meterD1, zeroCounts } from "./metering.mjs";

const T = "metering_probe";

export const METERING_CASES = [
  { id: "direct_execution_without_batch_counts_each_call", expect: 3,
    run: async (db) => { await db.prepare("SELECT 1").run(); await db.prepare("SELECT 1").all(); await db.prepare("SELECT 1").first(); } },
  { id: "two_statement_batch", expect: 2,
    run: (db) => db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2")]) },
  { id: "prepare_and_bind_alone_count_nothing", expect: 0,
    run: (db) => { db.prepare("SELECT ?").bind(1); } },
  { id: "bound_statement_counts_at_execution", expect: 1,
    run: (db) => db.prepare("SELECT ?").bind(1).first() },
  { id: "bound_statement_executed_twice_counts_twice", expect: 2,
    run: async (db) => { const s = db.prepare("SELECT ?").bind(1); await s.all(); await s.first(); } },
  { id: "bound_batch_counts_one_per_statement", expect: 3,
    run: (db) => db.batch([1, 2, 3].map((n) => db.prepare("SELECT ?").bind(n))) },
  { id: "mixed_bind_and_batch_not_double_counted", expect: 3,
    run: async (db) => {
      const a = db.prepare("SELECT ?").bind(1), b = db.prepare("SELECT ?").bind(2);
      await db.batch([a, b]);
      await a.first();
    } },
  { id: "failed_batch_counts_every_requested_statement", expect: 2, mayThrow: true,
    setup: async (raw) => {
      await raw.prepare(`CREATE TABLE IF NOT EXISTS ${T} (x INTEGER UNIQUE)`).run();
      await raw.prepare(`DELETE FROM ${T}`).run();
    },
    run: (db) => db.batch([db.prepare(`INSERT INTO ${T} VALUES (?)`).bind(1), db.prepare(`INSERT INTO ${T} VALUES (?)`).bind(1)]),
    // The batch must really have failed and rolled back, and the error that
    // reaches the caller must be the binding's own (the constraint), not one
    // raised or rewritten by the meter.
    verify: async (raw, threw, { atomic, error }) => threw && /UNIQUE constraint failed/.test(error || "") &&
      (!atomic || (await raw.prepare(`SELECT COUNT(*) AS n FROM ${T}`).first()).n === 0) },
  // An empty batch asks for no statement and counts 0. workerd's D1 rejects
  // it ("No SQL statements detected"), and so does test/d1.mjs. mayThrow stays:
  // hosted D1 is strongly indicated, not confirmed, to answer the same. Either
  // way the meter adds nothing and passes the binding's answer through.
  { id: "empty_batch_counts_zero", expect: 0, mayThrow: true,
    run: (db) => db.batch([]),
    verify: async (_raw, threw, { error }) => !threw || /No SQL statements detected/.test(error || "") },
  { id: "exec_counts_one", expect: 1,
    run: (db) => db.exec("SELECT 1") },
];

// Runs every case on a fresh counter. Returns one row per case. atomic:false
// for a binding whose batch() does not roll back (the pre-#357 shim).
export async function runMeteringContract(raw, { atomic = true } = {}) {
  const out = [];
  for (const c of METERING_CASES) {
    if (c.setup) await c.setup(raw);
    const counts = zeroCounts();
    let threw = false, error = null;
    try { await c.run(meterD1(raw, counts)); } catch (e) { threw = true; error = String(e?.message || e); }
    const verified = c.verify ? await c.verify(raw, threw, { atomic, error }) : !threw;
    out.push({ id: c.id, expect: c.expect, got: counts.d1_statements, threw, error,
      ok: counts.d1_statements === c.expect && verified });
  }
  return out;
}
