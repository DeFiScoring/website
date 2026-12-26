// A real local D1 (workerd, through the lockfile's Miniflare) with every
// migration applied the way wrangler applies them. In memory, offline: no
// account, no persistence, outbound requests answered 503.
import path from "node:path";
import * as H from "../../scripts/workerd-harness.mjs";

export async function localD1(name) {
  const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, name, modules: true, script: "export default { fetch() { return new Response('ok'); } };",
    compatibilityDate: H.readProdConfig().compatibility_date, d1Databases: { HEALTH_DB: name },
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  const db = await mf.getD1Database("HEALTH_DB");
  await H.applyMigrations(db, H.migrationFiles());
  return { db, close: () => mf.dispose() };
}

/** Numbers from a seed, so a failing round can be repeated. */
export const seeded = (seed) => (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };

/**
 * A local database answers every call equally fast, so requests never overtake
 * each other. This one waits a varying time before each call while `on` is
 * set, as calls over a network do.
 */
export function uneven(raw, rnd) {
  const db = { on: false };
  const wait = () => (db.on ? new Promise((r) => setTimeout(r, rnd(4) ? rnd(4) : 10 + rnd(30))) : null);
  const slow = (st) => ({ st, bind: (...v) => slow(st.bind(...v)), first: async (c) => { await wait(); return st.first(c); }, all: async () => { await wait(); return st.all(); }, run: async () => { await wait(); return st.run(); } });
  return Object.assign(db, { prepare: (sql) => slow(raw.prepare(sql)), batch: async (list) => { await wait(); return raw.batch(list.map((x) => x.st)); } });
}

export function checker() {
  let pass = 0, fail = 0;
  const check = (name, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)}`); };
  return { check, done: () => { console.log(`\n${pass}/${pass + fail} passed`); return fail || !pass ? 1 : 0; } };
}
