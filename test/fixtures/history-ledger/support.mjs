// Shared by test/history-ledger.mjs and test/history-ledger-do.mjs. Synthetic: no amount here is a price.
import { DatabaseSync } from "node:sqlite";
import { CreditLedger } from "../../../worker/lib/history/credit-ledger.js";

export const tariff = (over = {}) => ({ schema: "chain-history-tariff/1", version: 1, state: "test", approval: null, cache_hits: "same_price", repeats: { free: 3, within_s: 3600 },
  methods: { eth_getLogs: { units: 1, credits_per_unit: 1 }, eth_getBalance: { units: 2, credits_per_unit: 5 } }, ...over });
export const sha = (n) => "sha256:" + n.toString(16).padStart(64, "0");
export const ask = (key, over = {}) => ({ key, environment: "sandbox", fingerprint: sha(1), project: "p1", method: "eth_getLogs", tariff_version: 1, ...over });
export const buy = (n, credits, over = {}) => ({ event_id: `evt_${n}`, payment_ref: `pay_${n}`, credits, minor: credits * 2, currency: "USD", livemode: false, ...over });

/** ctx.storage.sql on node:sqlite. */
export function sqlite(db = new DatabaseSync(":memory:")) {
  return { db, sql: { exec: (q, ...v) => { const s = db.prepare(q); const rows = s.columns().length ? s.all(...v) : (s.run(...v), []); return { toArray: () => rows }; } },
    transaction(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}
export function newLedger({ credits = 1000, caps = { org: 100000, p1: 100000 }, doc = tariff(), at = Date.parse("2027-03-10T12:00:00Z") } = {}) {
  const store = sqlite(), clock = { at }, L = new CreditLedger({ ...store, now: () => clock.at });
  L.open({ payer: "org_1", mode: "test" });
  if (doc) L.setTariff(doc);
  for (const [k, v] of Object.entries(caps)) L.setCap({ project: k === "org" ? null : k, credits: v });
  if (credits) L.fund(buy(0, credits));
  return { L, clock, ...store };
}
