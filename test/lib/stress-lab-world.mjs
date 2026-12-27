// The stress-lab page's world (#231): one invented portfolio with a stored
// look-through on migration 0066, answered by the real handleV1.
//   STB 1000 held directly, 510 through a wrapper, GOV 30, one unpriced asset.
import { fileURLToPath } from "node:url";
import { D1 } from "../d1.mjs";
import { handleV1 } from "../../worker/handlers/v1/index.js";
import { signSessionToken } from "../../worker/lib/auth.js";
import { D1PortfolioStore } from "../../worker/lib/portfolio-store-d1.js";

const KEY = "test-session-key", DAY = 86_400_000, T = "2026-06-01T00:00:00Z";
const id = (p, c) => `${p}_${c.repeat(26)}`;
export const A = { STB: id("ast", "1"), WSTB: id("ast", "2"), GOV: id("ast", "4"), DARK: id("ast", "5") };
export const PF = id("prt", "a"), BARE = id("prt", "c"), THEIRS = id("prt", "b");
const GRAPH = {
  [A.STB]: { class: "stablecoin", pegged: true, label: "Stable One" },
  [A.WSTB]: { relation: "wraps", to: [{ asset_id: A.STB, share: "1", as_of: T, source: "registry", status: "observed" }], label: "Wrapped One" },
  [A.GOV]: { class: "governance", pegged: false, label: "Gov <b>Token</b>" }, [A.DARK]: { label: "Dark" },
};
const VALUE = { p1: "1000", p2: "510", p4: "30", p5: null };

export const RISK_ONLY = { PORTFOLIO_RISK_API_ENABLED: "true" };

export async function world({ saved = true } = {}) {
  const db = new D1(fileURLToPath(new URL("../../migrations", import.meta.url)));
  const sql = (q, ...v) => db.db.prepare(q).run(...v);
  const now = Date.now(), wallet = (n) => "0x" + String(n).repeat(40);
  for (const [n, u, tier] of [[1, "usr_a", "pro"], [2, "usr_b", "pro"], [3, "usr_f", null]]) {
    sql("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, 1, 1)", u, wallet(n));
    sql("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", "ses_" + u.slice(-1), u, wallet(n), now, now + DAY, now);
    if (tier) sql("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)", u, tier);
  }
  const FREE = id("prt", "f");
  for (const [p, u, name] of [[PF, "usr_a", "Main <b>book</b>"], [BARE, "usr_a", "No look-through"], [THEIRS, "usr_b", "Fixture"], [FREE, "usr_f", "Fixture"]]) {
    sql("INSERT INTO portfolios (id, user_id, name, base_currency, created_at, updated_at) VALUES (?, ?, ?, 'USD', 1, 1)", p, u, name);
    sql("INSERT INTO portfolio_sources (id, portfolio_id, type, ref, label, created_at) VALUES (?, ?, 'file', 'test-file', 'x', 1)", "src_" + p, p);
    sql("INSERT INTO portfolio_import_runs (id, portfolio_id, source_id, status, preview_json, created_at) VALUES (?, ?, ?, 'confirmed', '{}', 1)", "run_" + p, p, "src_" + p);
  }
  const hold = (pf, pid, asset, q) => sql(`INSERT INTO portfolio_positions (position_id, portfolio_id, source_id, run_id, holder_ref, chain, asset_id, raw_ref, quantity, read, label, as_of, provenance_json, created_at)
    VALUES (?, ?, ?, ?, 'x', 'ethereum', ?, 'x', ?, 'ok', 'x', NULL, '{}', 1)`, pid, pf, "src_" + pf, "run_" + pf, asset, q);
  hold(PF, "p1", A.STB, "1000"); hold(PF, "p2", A.WSTB, "500"); hold(PF, "p4", A.GOV, "10"); hold(PF, "p5", A.DARK, "7");
  hold(BARE, "b1", A.STB, "5"); hold(FREE, "f1", A.STB, "5");
  const store = new D1PortfolioStore(db, { clock: () => now });
  const save = async (user, pf, value) => store.saveLookthroughRun(user, pf, { rows: (await store.listPositions(user, pf)).map((p) => ({ ...p, value: value(p) })),
    graph: { registry_version: "reg_1", graph: GRAPH }, price_snapshot_id: "snap_1", as_of: "2026-06-01T23:00:00.000Z" });
  if (saved) for (const r of [await save("usr_a", PF, (p) => VALUE[p.position_id]), await save("usr_f", FREE, () => "5")]) if (!r.ok) throw new Error(JSON.stringify(r));

  /** The API as the page sees it. sid null is signed out; env {} is both flags off, RISK_ONLY the portfolio list off. */
  async function api(method, path, body, { sid = "ses_a", env = { ...RISK_ONLY, PORTFOLIO_API_ENABLED: "true" }, now } = {}) {
    const res = await handleV1(new Request("https://defiscoring.test" + path, { method, body: body ?? undefined, headers: sid ? { cookie: "ds_session=" + signSessionToken(sid, KEY) } : {} }),
      { HEALTH_DB: db, SESSION_HMAC_KEY: KEY, ...env }, now ? { now } : {});
    return { status: res.status, body: JSON.parse(await res.text()) };
  }
  return { api, db, FREE, runs: () => db.db.prepare("SELECT COUNT(*) AS n FROM scenario_runs").get().n,
    addHolding: () => hold(PF, "p9", A.GOV, "1"),
    useQuota: (n) => sql("INSERT OR REPLACE INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES ('usr_a', 'simulator.runs.day', ?, ?, ?)", n, now, now + DAY) };
}
