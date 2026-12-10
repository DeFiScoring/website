// Binding meters for the local load-test target (#203).
//
// The local runtime cannot report CPU time or D1 rows read, so those cells
// stay null ("not measurable locally"). What it can count honestly is the
// number of operations the Worker asked each binding to perform: KV gets,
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

function meterStmt(stmt, counts) {
  return new Proxy(stmt, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      if (prop === "bind") return (...a) => meterStmt(v.apply(target, a), counts);
      if (prop === "run" || prop === "all" || prop === "first" || prop === "raw") {
        return (...a) => { counts.d1_statements++; return v.apply(target, a); };
      }
      return v.bind(target);
    },
  });
}

export function meterD1(db, counts) {
  return new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      if (prop === "prepare") return (...a) => meterStmt(v.apply(target, a), counts);
      // batch() executes its statements itself (D1 sends them as one
      // request; the local shim runs them inside one transaction) without
      // calling each statement's run(), so count every statement here.
      if (prop === "batch") return (stmts, ...a) => { counts.d1_statements += stmts.length; return v.call(target, stmts, ...a); };
      if (prop === "exec") return (...a) => { counts.d1_statements++; return v.apply(target, a); };
      return v.bind(target);
    },
  });
}

export function zeroCounts() {
  return { kv_reads: 0, kv_writes: 0, kv_lists: 0, d1_statements: 0 };
}
