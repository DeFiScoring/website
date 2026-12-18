// Minimal D1 shim over node:sqlite so we can exercise the real worker
// handlers against the real migrations.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

// Limits D1 enforces that node:sqlite does not (test/workerd-runtime.mjs
// group M compares both against workerd).
export const D1_MAX_BOUND_PARAMS = 100;

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.binds = []; }
  bind(...args) {
    // D1 refuses more than 100 bound parameters per statement (workerd:
    // "too many SQL variables"); node:sqlite allows ~32k. Refuse here too, so
    // an unbounded IN (?, ?, …) list fails in tests, not first in production.
    if (args.length > D1_MAX_BOUND_PARAMS) throw new Error(`D1_ERROR: too many SQL variables (${args.length} bound, D1 allows ${D1_MAX_BOUND_PARAMS})`);
    const s = new Stmt(this.db, this.sql); s.binds = args.map(norm); return s;
  }
  async first(col) {
    const st = this.db.prepare(this.sql);
    const row = st.get(...this.binds);
    if (row === undefined) return null;
    return col ? row[col] : row;
  }
  async all() {
    const st = this.db.prepare(this.sql);
    return { results: st.all(...this.binds), success: true };
  }
  async run() {
    const st = this.db.prepare(this.sql);
    const r = st.run(...this.binds);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}
function norm(v) {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

export class D1 {
  constructor(migrationsDir) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON;");
    for (const f of readdirSync(migrationsDir).sort()) {
      if (!f.endsWith(".sql")) continue;
      this.db.exec(readFileSync(path.join(migrationsDir, f), "utf8"));
    }
  }
  prepare(sql) { return new Stmt(this.db, sql); }
  // D1 runs a batch as one SQL transaction: a failing statement rolls back
  // the whole sequence. Mirror that, so tests of atomic writes mean something.
  // Runs synchronously between BEGIN and COMMIT so concurrent batches cannot
  // interleave inside one transaction.
  async batch(stmts) {
    // workerd rejects an empty batch; so does the shim.
    if (!stmts.length) throw new Error("D1_ERROR: No SQL statements detected.");
    this.db.exec("BEGIN");
    try {
      const out = [];
      for (const s of stmts) {
        const r = this.db.prepare(s.sql).run(...s.binds);
        out.push({ success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } });
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  async exec(sql) { this.db.exec(sql); return { count: 1, duration: 0 }; }
}

// KV shim. Honours expiry as Workers KV does: `expirationTtl` (seconds from
// now) or `expiration` (absolute unix seconds) on put; an expired key reads
// as missing and is left out of list(). The clock is injectable,
// `new KV({ now: () => ms })`, and defaults to Date.now() read at each call,
// so a suite that replaces Date.now moves the KV with it. Values stay in
// `this.m` as plain strings (suites read and seed that map directly); expiry
// times live beside them in `this.exp` (unix ms). A put without a TTL clears
// any earlier expiry, as on KV. test/shim-semantics.mjs pins this.
export class KV {
  constructor({ now } = {}) { this.m = new Map(); this.exp = new Map(); this.now = now || (() => Date.now()); }
  #live(k) {
    const at = this.exp.get(k);
    if (at != null && this.now() >= at) { this.m.delete(k); this.exp.delete(k); }
    return this.m.get(k);
  }
  async get(k, type) {
    const v = this.#live(k);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(k, v, opts = {}) {
    const o = opts || {};
    const at = o.expiration != null ? Number(o.expiration) * 1000
      : o.expirationTtl != null ? this.now() + Number(o.expirationTtl) * 1000 : null;
    this.m.set(k, String(v));
    if (at != null) this.exp.set(k, at); else this.exp.delete(k);
  }
  async delete(k) { this.m.delete(k); this.exp.delete(k); }
  async list() {
    const keys = [];
    for (const name of [...this.m.keys()]) {
      if (this.#live(name) === undefined) continue;
      const at = this.exp.get(name);
      keys.push(at != null ? { name, expiration: Math.floor(at / 1000) } : { name });
    }
    return { keys };
  }
}
