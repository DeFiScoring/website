// Database guards for derived cap and FDV rows (#588, #587), migration
// 0042_derived_row_guards.sql. Compares the real migrations without it and
// with it, and checks that raw SQL inserts the helpers would refuse
// are refused by the database too, while helper writes still succeed.
// Synthetic values only.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { appendPrice, appendSupply, appendFx, computeCap, computeFdv } from "../worker/lib/observations.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATION = "0042_derived_row_guards.sql";
// main's schema before the guards: every migration except 0042.
const before = mkdtempSync(path.join(os.tmpdir(), "derived-guards-"));
process.on("exit", () => rmSync(before, { recursive: true, force: true }));
cpSync(path.join(root, "migrations"), before, { recursive: true, filter: (src) => path.basename(src) !== MIGRATION });

const T = Date.UTC(2026, 11, 1, 12), H = 3600000;
const A = { subject_type: "asset", subject_id: "ast_" + "a".repeat(26) };
const B = { subject_type: "asset", subject_id: "ast_" + "b".repeat(26) };
const ev = { evidence_locator: "fixture:guards", evidence_hash: "c".repeat(64), source_id: "src:fixture", status: "observed" };

async function setup(withGuards) {
  const db = new D1(withGuards ? path.join(root, "migrations") : before);
  const at = { observed_at: T - H, ingested_at: T - H };
  const sup = (subject, definition, amount, o = {}) => appendSupply(db, { subject, definition, amount_base: amount, decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture", ...ev, ...at, ...o });
  return {
    db,
    pa: await appendPrice(db, { subject: A, price: "2", quote_currency: "USD", source_kind: "aggregator", ...ev, ...at }),
    pb: await appendPrice(db, { subject: B, price: "7", quote_currency: "USD", source_kind: "aggregator", ...ev, ...at }),
    pLate: await appendPrice(db, { subject: A, price: "9", quote_currency: "USD", source_kind: "aggregator", ...ev, observed_at: T - H, ingested_at: T + H }),
    sa: await sup(A, "circulating", "10"), sb: await sup(B, "circulating", "13"), ma: await sup(A, "max", "20"),
    fxLate: await appendFx(db, { base: "EUR", quote: "USD", rate: "1.1", fx_date: "2026-12-01", ...ev, observed_at: T - H, ingested_at: T + H }),
  };
}
// A raw computed row, as SQL outside the helpers would write it.
const rawCap = (db, table, o) => {
  const idCol = table === "cap_observations" ? "cap_id" : "fdv_id";
  const measure = table === "cap_observations" ? "circulating_market_cap" : "fully_diluted_valuation";
  try {
    db.db.prepare(`INSERT INTO ${table} (${idCol}, subject_type, subject_id, effective_at, measure, value, exact, sort_key, price_obs_id, supply_obs_id, fx_obs_id,
      price_staleness_ms, supply_staleness_ms, arithmetic_version, status, recorded_at) VALUES (?, 'asset', ?, ?, ?, '1', '1', 'k', ?, ?, ?, 0, 0, '1.0.0', 'computed', ?)`)
      .run(o.id, o.subject.subject_id, T, measure, o.price, o.supply, o.fx ?? null, o.recorded_at ?? T);
    return true;
  } catch { return false; }
};

for (const guarded of [false, true]) {
  const f = await setup(guarded);
  const tag = guarded ? `with ${MIGRATION}` : "on the schema before it";
  const foreignPrice = rawCap(f.db, "cap_observations", { id: "c1", subject: A, price: f.pb.obs_id, supply: f.sa.obs_id });
  const foreignSupply = rawCap(f.db, "cap_observations", { id: "c2", subject: A, price: f.pa.obs_id, supply: f.sb.obs_id });
  const foreignFdv = rawCap(f.db, "fdv_observations", { id: "f1", subject: B, price: f.pb.obs_id, supply: f.ma.obs_id });
  const latePrice = rawCap(f.db, "cap_observations", { id: "c3", subject: A, price: f.pLate.obs_id, supply: f.sa.obs_id, recorded_at: T });
  const lateFx = rawCap(f.db, "cap_observations", { id: "c4", subject: A, price: f.pa.obs_id, supply: f.sa.obs_id, fx: f.fxLate.obs_id, recorded_at: T });
  const lateFdv = rawCap(f.db, "fdv_observations", { id: "f2", subject: A, price: f.pLate.obs_id, supply: f.ma.obs_id, recorded_at: T });
  const okRaw = rawCap(f.db, "cap_observations", { id: "c5", subject: A, price: f.pa.obs_id, supply: f.sa.obs_id, recorded_at: T });
  const okLater = rawCap(f.db, "cap_observations", { id: "c6", subject: A, price: f.pLate.obs_id, supply: f.sa.obs_id, recorded_at: T + H });
  if (!guarded) {
    // Baseline: the schema before 0042 accepts these, which is why it exists.
    check(`${tag}: a raw row with another subject's price is accepted (gap)`, foreignPrice);
    check(`${tag}: a raw row using a price ingested after recorded_at is accepted (gap)`, latePrice);
  } else {
    check(`${tag}: raw cap row with another subject's price is refused`, !foreignPrice);
    check(`${tag}: raw cap row with another subject's supply is refused`, !foreignSupply);
    check(`${tag}: raw FDV row whose max supply belongs to another subject is refused`, !foreignFdv);
    check(`${tag}: raw cap row using a price ingested after recorded_at is refused`, !latePrice);
    check(`${tag}: raw cap row using an FX rate ingested after recorded_at is refused`, !lateFx);
    check(`${tag}: raw FDV row using a price ingested after recorded_at is refused`, !lateFdv);
    check(`${tag}: a raw row with its own subject's inputs, ingested in time, is accepted`, okRaw && okLater);
    const cap = await computeCap(f.db, { subject: A, effective_at: T, price_obs_id: f.pa.obs_id, supply_obs_id: f.sa.obs_id }, { now: T });
    const fdv = await computeFdv(f.db, { subject: A, effective_at: T, price_obs_id: f.pa.obs_id, supply_obs_id: f.ma.obs_id }, { now: T });
    check(`${tag}: helper writes still succeed (2 × 10 = 20, FDV 40)`, cap.value === "20.000000" && fdv.value === "40.000000", [cap, fdv]);
    const withheld = await computeCap(f.db, { subject: A, effective_at: T, price_obs_id: f.pa.obs_id }, { now: T });
    check(`${tag}: a withheld helper row (no supply) is still stored`, withheld.status === "withheld" && withheld.exclusion_reason === "no-supply", withheld);
  }
}
{
  const sql = readFileSync(path.join(root, "migrations", MIGRATION), "utf8");
  check("migration is additive: only CREATE TRIGGER statements, no table change", !/\b(ALTER|DROP|CREATE TABLE|DELETE|UPDATE\s+\w+\s+SET)\b/i.test(sql.replace(/--.*$/gm, "")) && (sql.match(/CREATE TRIGGER/g) || []).length === 4);
  check("migration states why no database-clock trigger is included", /database\s+clock/.test(sql) && /owner decision/.test(sql));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
