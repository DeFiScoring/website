// Binding meters for the local load-test target (#203).
//
// The local runtime cannot report CPU time, so that cell stays null ("not
// measurable locally"). D1 rows are counted only when the binding reports
// them per statement (workerd does; the node shim does not). What a local
// run can always count honestly is the number of operations the Worker asked each binding to perform: KV gets,
// puts, deletes and lists, and D1 statements executed (including those in a
// batch). Remote runs read the same quantities from Cloudflare analytics.

export function meterKV(kv, counts) {
  return new Proxy(kv, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      if (prop === "get" || prop === "getWithMetadata") return (...a) => { counts.kv_reads++; return v.apply(target, a); };
      if (prop === "put" || prop === "delete") return (...a) => { counts.kv_writes++; return v.apply(target, a); };
      if (prop === "list") return (...a) => { counts.kv_lists++; return v.apply(target, a); };
      return v.bind(target);
    },
  });
}

// Metered statement proxy -> the statement it wraps. batch() counts its
// statements itself and hands the binding the unwrapped ones, so a binding
// whose batch() calls each statement's run() (the pre-#357 shim did) cannot
// count them a second time. workerd's D1 accepts either form.
const RAW = new WeakMap();
const unwrap = (s) => RAW.get(s) ?? s;

// Rows read and written (#577). D1 reports them per statement in
// result.meta.rows_read / rows_written. A statement whose result lacks either
// number (the node shim returns { changes, last_row_id } only; first(), raw()
// and exec() return no metadata; a statement that throws returns none) adds
// one to d1_rows_unreported, and the driver then reports the run's row totals
// as null: never a partial sum, never zero.
function addRows(meta, counts) {
  if (meta && Number.isFinite(meta.rows_read) && Number.isFinite(meta.rows_written)) {
    counts.d1_rows_read += meta.rows_read; counts.d1_rows_written += meta.rows_written;
  } else counts.d1_rows_unreported++;
}
function rowsOf(p, counts, n = 1) {
  return Promise.resolve(p).then(
    (r) => {
      if (n === 1) addRows(r && r.meta, counts);
      else for (let i = 0; i < n; i++) addRows(Array.isArray(r) && r[i] ? r[i].meta : null, counts);
      return r;
    },
    (e) => { counts.d1_rows_unreported += n; throw e; },
  );
}

function meterStmt(stmt, counts) {
  const p = new Proxy(stmt, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      if (prop === "bind") return (...a) => meterStmt(v.apply(target, a), counts);
      if (prop === "run" || prop === "all") {
        return (...a) => { counts.d1_statements++; return rowsOf(v.apply(target, a), counts); };
      }
      // first() and raw() return no result metadata: their rows are unreported.
      if (prop === "first" || prop === "raw") {
        return (...a) => { counts.d1_statements++; counts.d1_rows_unreported++; return v.apply(target, a); };
      }
      return v.bind(target);
    },
  });
  RAW.set(p, stmt);
  return p;
}

// What d1_statements counts (the definition #203/#371 use): statements the
// Worker asked D1 to execute, counted once each when execution is requested.
// - prepare() and bind() count nothing; a bound statement counts when it is
//   run / all / first / raw, and again each time it is executed again.
// - batch([...]) counts each statement in it, once, at the batch call.
// - A batch that fails still counts every statement it asked for: D1 rolls
//   the batch back, but the request was made (attempt-based, like requests).
// - An empty batch counts 0. workerd's D1 rejects it; the error, like any
//   batch error, reaches the caller unchanged (the meter never rewrites it).
// - exec(sql) counts one, whatever the number of statements in sql.
// Checked against the node shim and workerd by scripts/loadtest/metering-contract.mjs.
export function meterD1(db, counts) {
  return new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      if (prop === "prepare") return (...a) => meterStmt(v.apply(target, a), counts);
      // D1 executes a batch on the binding. The prepared statements' run()
      // is not called, so each statement in the batch is counted here.
      if (prop === "batch") return (stmts, ...a) => {
        const n = Array.isArray(stmts) ? stmts.length : 0;
        counts.d1_statements += n;
        let out;
        try { out = v.apply(target, [Array.isArray(stmts) ? stmts.map(unwrap) : stmts, ...a]); }
        catch (e) { counts.d1_rows_unreported += n; throw e; }
        return n ? rowsOf(out, counts, n) : out;
      };
      if (prop === "exec") return (...a) => { counts.d1_statements++; counts.d1_rows_unreported++; return v.apply(target, a); };
      return v.bind(target);
    },
  });
}

export function zeroCounts() {
  return { kv_reads: 0, kv_writes: 0, kv_lists: 0, d1_statements: 0, d1_rows_read: 0, d1_rows_written: 0, d1_rows_unreported: 0 };
}
