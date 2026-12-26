// Price, supply, FX and capitalization observations (#160). Synthetic values only.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  OBSERVATION_STATUSES, STATUS_EXTENSIONS, appendPrice, appendSupply, appendFx, appendTvl,
  computeCap as computeCapAt, computeFdv as computeFdvAt, latestPrice, latestSupply, capInputs, NAMED_QUERIES,
  RECORDED_AT_SKEW_MS,
} from "../worker/lib/observations.js";
import { circulatingCapUsd, CAP_MATH_VERSION } from "../worker/lib/cap-math.js";

// The fixtures simulate time: a derivation "recorded at T" runs with the
// writer's clock at T. The checks in section 8c call the helpers directly
// with a clock that differs from the claimed recorded_at (#587).
const clockOf = (o) => ({ now: o?.recorded_at ?? Date.now() });
const computeCap = (d, o, c) => computeCapAt(d, o, c ?? clockOf(o));
const computeFdv = (d, o, c) => computeFdvAt(d, o, c ?? clockOf(o));

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function typeErr(p) { try { await p; return false; } catch (e) { return e instanceof TypeError; } }
function sqlRejects(db, sql, ...args) { try { db.db.prepare(sql).run(...args); return false; } catch { return true; } }

const db = new D1(path.join(root, "migrations"));
const TABLES = ["price_observations", "supply_observations", "fx_observations", "tvl_observations", "cap_observations", "fdv_observations"];
const T = Date.UTC(2026, 11, 1, 12);
const H = 3600000;
const A = { subject_type: "asset", subject_id: "ast_" + "1".repeat(26) };
const B = { subject_type: "asset", subject_id: "ast_" + "2".repeat(26) };
const P = { subject_type: "protocol", subject_id: "prt_" + "3".repeat(26) };
const ev = { evidence_locator: "r2://fixtures/obs/1.json", evidence_hash: "a".repeat(64) };
const px = (o) => appendPrice(db, { subject: A, quote_currency: "USD", source_kind: "aggregator", source_id: "src:agg-a", observed_at: T - H, ingested_at: T - H + 5000, status: "observed", ...ev, ...o });
const sup = (o) => appendSupply(db, { subject: A, definition: "circulating", decimals: 18, units: "token", attribution: "issuer_reported", methodology_ref: "https://issuer.example/supply", source_id: "src:issuer", observed_at: T - H, ingested_at: T - H + 5000, status: "observed", ...ev, ...o });

// ---- 1. schema shape -------------------------------------------------------------------
{
  const cols = (t) => db.db.prepare(`PRAGMA table_info(${t})`).all();
  const real = TABLES.flatMap((t) => cols(t).filter((c) => /REAL|FLOAT|DOUBLE|NUMERIC/i.test(c.type)).map((c) => t + "." + c.name));
  check("no REAL/float column for money or quantities", real.length === 0, real);
  check("every table carries subject_type/subject_id (#156)", TABLES.every((t) => ["subject_type", "subject_id"].every((n) => cols(t).some((c) => c.name === n))));
  const named = { observed_at: "price_observations", ingested_at: "supply_observations", effective_at: "cap_observations", units: "supply_observations",
    fx_date: "fx_observations", definition: "supply_observations", price_staleness_ms: "cap_observations", supply_staleness_ms: "cap_observations",
    fx_staleness_ms: "cap_observations", exclusion_reason: "cap_observations" };
  const missing = Object.entries(named).filter(([c, t]) => !cols(t).some((x) => x.name === c));
  check("named columns: observation/ingestion time, effective date, units, FX date, definition, staleness, exclusion reason", missing.length === 0, missing);
  const capCols = cols("cap_observations").map((c) => c.name);
  check("cap_observations has no FDV or TVL column", !capCols.some((c) => /fdv|tvl|diluted/i.test(c)), capCols);
  check("FDV and TVL have their own tables", cols("fdv_observations").length > 0 && cols("tvl_observations").some((c) => c.name === "tvl_usd"));
}

// ---- 2. vocabulary (#119) ---------------------------------------------------------------
{
  const shared = path.join(root, "worker/lib/data-status.js");
  if (existsSync(shared)) {
    const { STATUSES } = await import(shared);
    const persisted = STATUSES.filter((s) => s !== "unpriced" && s !== "demo");
    check("statuses equal #119's shared vocabulary (minus unpriced/demo)", JSON.stringify([...persisted].sort()) === JSON.stringify([...OBSERVATION_STATUSES].sort()), { persisted, OBSERVATION_STATUSES });
  } else {
    // #265 not merged yet: pin the spellings it freezes (STATUS_VERSION "1").
    const pinned = ["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "conflicting"];
    check("statuses equal the spellings #265 freezes (pinned until it merges)", JSON.stringify(OBSERVATION_STATUSES) === JSON.stringify(pinned));
  }
  check("statuses are imported from worker/lib/data-status.js, not copied (#160)", /import \{ STATUSES \} from '\.\/data-status\.js'/.test(readFileSync(path.join(root, "worker/lib/observations.js"), "utf8")) &&
    JSON.stringify(OBSERVATION_STATUSES) === JSON.stringify(["observed", "observed_zero", "stale", "partial", "unavailable", "insufficient", "conflicting"]));
  check("documented extensions are exactly superseded/computed/withheld/restated", STATUS_EXTENSIONS.join() === "superseded,computed,withheld,restated");
  check("helper: a status outside the vocabulary is a TypeError", await typeErr(px({ price: "1", status: "ok" })));
  check("schema: a status outside the vocabulary is rejected",
    sqlRejects(db, "INSERT INTO price_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, quote_currency, price, source_kind) VALUES ('x', 'asset', 'a', 1, 2, 0, 's', 'e', 'fresh', 'USD', '1', 'venue')"));
}

// ---- 3. zero vs unavailable; absence ------------------------------------------------------
{
  const z = await px({ subject: B, price: "0", status: "observed_zero", observed_at: T - 2 * H, ingested_at: T - 2 * H });
  const u = await px({ subject: B, price: null, status: "unavailable", reason: "http_503", observed_at: T - H, ingested_at: T - H });
  const zr = await db.prepare("SELECT status, price FROM price_observations WHERE obs_id = ?").bind(z.obs_id).first();
  const ur = await db.prepare("SELECT status, price, reason FROM price_observations WHERE obs_id = ?").bind(u.obs_id).first();
  check("observed_zero stores price '0'; unavailable stores no price and a reason", zr.price === "0" && zr.status === "observed_zero" && ur.price === null && ur.reason === "http_503");
  const latest = await latestPrice(db, B, { asOf: T });
  check("reader: the latest row is unavailable, not a zero", latest.status === "unavailable" && latest.price === null);
  check("reader: no rows → status 'none', never zero", (await latestPrice(db, { subject_type: "asset", subject_id: "ast_" + "9".repeat(26) }, { asOf: T })).status === "none");
  check("helper: a zero price without observed_zero is refused", await typeErr(px({ price: "0.000" })));
  check("helper: unavailable with a value is refused", await typeErr(px({ price: "1", status: "unavailable", reason: "x" })));
  check("schema: observed_zero with a non-zero value is rejected",
    sqlRejects(db, "INSERT INTO price_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, quote_currency, price, source_kind) VALUES ('y', 'asset', 'a', 1, 2, 0, 's', 'e', 'observed_zero', 'USD', '1', 'venue')"));
}

// ---- 4. exactness ---------------------------------------------------------------------------
{
  const big = "123456789012345678901234567890"; // 30 integer digits
  const s = await sup({ amount_base: big });
  const back = await db.prepare("SELECT amount_base FROM supply_observations WHERE obs_id = ?").bind(s.obs_id).first();
  check("a 30-digit supply round-trips unchanged through D1", back.amount_base === big && typeof back.amount_base === "string");
  const read = await latestSupply(db, A, "circulating", { asOf: T });
  check("…and through the read helper", read.amount_base === big);
  check("helper: a JavaScript number supply is a TypeError", await typeErr(sup({ amount_base: 1e21 })));
  check("helper: a JavaScript number price is a TypeError", await typeErr(px({ price: 1.5 })));
  check("helper: a fractional base-unit amount is refused", await typeErr(sup({ amount_base: "1.5" })));
  check("helper: decimal strings are stored canonically", (await (async () => { const r = await px({ subject: { subject_type: "asset", subject_id: "ast_" + "4".repeat(26) }, price: "2.5000" }); return (await db.prepare("SELECT price FROM price_observations WHERE obs_id = ?").bind(r.obs_id).first()).price; })()) === "2.5");

  // Two caps that differ only beyond 15 significant digits.
  const s1 = await sup({ subject: B, amount_base: "1000000000000000000000000", decimals: 18 }); // 1e6 whole
  const p1 = await px({ subject: B, price: "1.000000000000000001", observed_at: T - H / 2, ingested_at: T - H / 2 });
  const c1 = await computeCap(db, { subject: B, effective_at: T, price_obs_id: p1.obs_id, supply_obs_id: s1.obs_id, recorded_at: T });
  const p2 = await px({ subject: B, price: "1.000000000000000002", observed_at: T - H / 2 + 1, ingested_at: T - H / 2 + 1 });
  const c2 = await computeCap(db, { subject: B, effective_at: T, price_obs_id: p2.obs_id, supply_obs_id: s1.obs_id, recorded_at: T });
  const rows = (await db.prepare("SELECT cap_id, exact FROM cap_observations WHERE cap_id IN (?, ?) ORDER BY sort_key DESC").bind(c1.cap_id, c2.cap_id).all()).results;
  check("caps equal to 15 significant digits sort correctly by sort_key in SQL", rows[0].cap_id === c2.cap_id && rows[1].cap_id === c1.cap_id, rows);
  check("…where JavaScript numbers would tie", Number(rows[0].exact) === Number(rows[1].exact));
}

// ---- 5. append-only ---------------------------------------------------------------------------
{
  const p = await px({ price: "3" });
  const s = await sup({ amount_base: "5000000000000000000" });
  const f = await appendFx(db, { base: "EUR", quote: "USD", rate: "1.08", fx_date: "2026-12-01", source_id: "src:ecb", observed_at: T - H, ingested_at: T - H, status: "observed", ...ev });
  const t = await appendTvl(db, { subject: P, tvl_usd: "1000000.5", source_id: "src:llama", observed_at: T - H, ingested_at: T - H, status: "observed", ...ev });
  const c = await computeCap(db, { subject: A, effective_at: T, price_obs_id: p.obs_id, supply_obs_id: s.obs_id, recorded_at: T });
  const ids = { price_observations: ["obs_id", p.obs_id], supply_observations: ["obs_id", s.obs_id], fx_observations: ["obs_id", f.obs_id], tvl_observations: ["obs_id", t.obs_id], cap_observations: ["cap_id", c.cap_id] };
  for (const [tbl, [col, id]] of Object.entries(ids)) {
    check(`trigger: UPDATE on ${tbl} is rejected`, sqlRejects(db, `UPDATE ${tbl} SET status = status WHERE ${col} = ?`, id));
    check(`trigger: DELETE on ${tbl} is rejected`, sqlRejects(db, `DELETE FROM ${tbl} WHERE ${col} = ?`, id));
  }
}

// ---- 6. FDV and TVL never enter the circulating-cap path ----------------------------------------
{
  const p = await px({ price: "2" });
  const total = await sup({ definition: "total", amount_base: "9000000000000000000" });
  const max = await sup({ definition: "max", amount_base: "10000000000000000000" });
  check("helper: a cap from a total-supply observation is a TypeError", await typeErr(computeCap(db, { subject: A, effective_at: T, price_obs_id: p.obs_id, supply_obs_id: total.obs_id })));
  check("helper: a TVL value cannot be passed to computeCap", await typeErr(computeCap(db, { subject: A, effective_at: T, tvl_usd: "5" })));
  check("helper: an FDV value cannot be passed to computeCap", await typeErr(computeCap(db, { subject: A, effective_at: T, value: "5", measure: "fully_diluted_valuation" })));
  check("schema: a cap row referencing a non-circulating supply is rejected by trigger",
    sqlRejects(db, "INSERT INTO cap_observations (cap_id, subject_type, subject_id, effective_at, measure, value, exact, sort_key, price_obs_id, supply_obs_id, price_staleness_ms, supply_staleness_ms, arithmetic_version, status, recorded_at) VALUES ('cx', 'asset', 'a', 1, 'circulating_market_cap', '1', '1', 'k', ?, ?, 0, 0, '1.0.0', 'computed', 1)", p.obs_id, total.obs_id));
  check("schema: the cap measure cannot be FDV", sqlRejects(db, "INSERT INTO cap_observations (cap_id, subject_type, subject_id, effective_at, measure, arithmetic_version, status, exclusion_reason, recorded_at) VALUES ('cy', 'asset', 'a', 1, 'fully_diluted_valuation', '1.0.0', 'withheld', 'no-price', 1)"));
  const fdv = await computeFdv(db, { subject: A, effective_at: T, price_obs_id: p.obs_id, supply_obs_id: max.obs_id, recorded_at: T });
  check("FDV is computed into its own table from a max supply", fdv.status === "computed" && fdv.value === "20.000000", fdv);
  const circ = await sup({ amount_base: "1" });
  check("helper: FDV from a circulating supply is a TypeError", await typeErr(computeFdv(db, { subject: A, effective_at: T, price_obs_id: p.obs_id, supply_obs_id: circ.obs_id })));
  check("helper: TVL must belong to a protocol subject", await typeErr(appendTvl(db, { subject: A, tvl_usd: "1", source_id: "s", observed_at: T, ingested_at: T, status: "observed", ...ev })));
}

// ---- 7. clock skew --------------------------------------------------------------------------------
{
  const r = await px({ price: "4", observed_at: T + 10000, ingested_at: T });
  const row = await db.prepare("SELECT observed_at, ingested_at, clock_skew FROM price_observations WHERE obs_id = ?").bind(r.obs_id).first();
  check("observation later than ingestion: stored as given and flagged, not swapped", r.clock_skew && row.observed_at === T + 10000 && row.ingested_at === T && row.clock_skew === 1, row);
  check("schema: the skew flag cannot disagree with the times",
    sqlRejects(db, "INSERT INTO price_observations (obs_id, subject_type, subject_id, observed_at, ingested_at, clock_skew, source_id, evidence_locator, status, quote_currency, price, source_kind) VALUES ('z', 'asset', 'a', 5, 2, 0, 's', 'e', 'observed', 'USD', '1', 'venue')"));
}

// ---- 8. cap computation outcomes ---------------------------------------------------------------------
{
  const C = { subject_type: "asset", subject_id: "ast_" + "5".repeat(26) };
  const s = await sup({ subject: C, amount_base: "100", decimals: 0, observed_at: T - H, ingested_at: T - H });
  const eur = await px({ subject: C, price: "2", quote_currency: "EUR", observed_at: T - H, ingested_at: T - H });
  const noFx = await computeCap(db, { subject: C, effective_at: T, price_obs_id: eur.obs_id, supply_obs_id: s.obs_id });
  check("EUR price without FX → withheld no-fx (no 1:1 fallback)", noFx.status === "withheld" && noFx.exclusion_reason === "no-fx");
  const f = await appendFx(db, { base: "EUR", quote: "USD", rate: "1.1", fx_date: "2026-12-01", source_id: "src:ecb", observed_at: T - H, ingested_at: T - H, status: "observed", ...ev });
  const ok = await computeCap(db, { subject: C, effective_at: T, price_obs_id: eur.obs_id, supply_obs_id: s.obs_id, fx_obs_id: f.obs_id, max_age_ms: 2 * H });
  check("EUR price with fiat FX → computed 220", ok.status === "computed" && ok.value === "220.000000", ok);
  const stamped = await computeCap(db, { subject: C, effective_at: T, price_obs_id: eur.obs_id, supply_obs_id: s.obs_id, fx_obs_id: f.obs_id, source_policy_version: "1.0.0-fixture" });
  check("the #161 source-policy version is stamped on the cap row", (await db.prepare("SELECT source_policy_version FROM cap_observations WHERE cap_id = ?").bind(stamped.cap_id).first()).source_policy_version === "1.0.0-fixture");
  const stale = await computeCap(db, { subject: C, effective_at: T + 5 * H, price_obs_id: eur.obs_id, supply_obs_id: s.obs_id, fx_obs_id: f.obs_id, max_age_ms: 2 * H });
  check("an input older than max age → withheld stale-input, staleness recorded", stale.status === "withheld" && stale.exclusion_reason === "stale-input");
  const row = await db.prepare("SELECT price_staleness_ms FROM cap_observations WHERE cap_id = ?").bind(stale.cap_id).first();
  check("…staleness of each input at effective time is stored", row.price_staleness_ms === 6 * H, row);
  const un = await px({ subject: C, price: null, status: "unavailable", reason: "timeout" });
  check("unavailable price → withheld price-unusable", (await computeCap(db, { subject: C, effective_at: T, price_obs_id: un.obs_id, supply_obs_id: s.obs_id })).exclusion_reason === "price-unusable");
  check("no supply → withheld no-supply", (await computeCap(db, { subject: C, effective_at: T, price_obs_id: eur.obs_id })).exclusion_reason === "no-supply");
  const ins = await capInputs(db, ok.cap_id);
  check("capInputs returns the price, supply and FX it was computed from", ins.price.obs_id === eur.obs_id && ins.supply.obs_id === s.obs_id && ins.fx.obs_id === f.obs_id && ins.state === "computed");

  // Restatement: corrected supply, new cap superseding the old.
  const s2 = await sup({ subject: C, amount_base: "110", decimals: 0, observed_at: T - H, ingested_at: T + H, supersedes: s.obs_id, status: "observed" });
  check("reader: before the restatement is ingested, the original supply is latest", (await latestSupply(db, C, "circulating", { asOf: T })).obs_id === s.obs_id);
  check("reader: after it, the restatement is latest", (await latestSupply(db, C, "circulating", { asOf: T + 2 * H })).obs_id === s2.obs_id);
  const ok2 = await computeCap(db, { subject: C, effective_at: T, price_obs_id: eur.obs_id, supply_obs_id: s2.obs_id, fx_obs_id: f.obs_id, supersedes: ok.cap_id, recorded_at: T + 2 * H });
  const after = await capInputs(db, ok.cap_id);
  check("restated cap: the original reads as restated, linked to its replacement", after.state === "restated" && after.restated_by === ok2.cap_id && after.cap.value === "220.000000");
}

// ---- 8b. a derived row uses its own subject's inputs, ingested by the time it is recorded (#588) ------
{
  const D = { subject_type: "asset", subject_id: "ast_" + "6".repeat(26) };
  const E = { subject_type: "asset", subject_id: "ast_" + "7".repeat(26) };
  const at = { observed_at: T - H, ingested_at: T - H };
  const whole = { decimals: 0, ...at };
  const derivedRows = () => db.db.prepare("SELECT (SELECT COUNT(*) FROM cap_observations) + (SELECT COUNT(*) FROM fdv_observations) AS n").get().n;
  // Refused: a TypeError with the expected message, and no row of any status stored.
  async function refused(fn, o, re) {
    const before = derivedRows();
    let err = null;
    try { await fn(db, o); } catch (e) { err = e; }
    return err instanceof TypeError && re.test(err.message) && derivedRows() === before;
  }
  const OTHER = /cannot use (price|supply) observation \S+ of /;
  const LATE = /cannot use (price|supply|fx) observation \S+ ingested at /;

  const pd = await px({ subject: D, price: "2", ...at });
  const pe = await px({ subject: E, price: "7", ...at });
  const sd = await sup({ subject: D, amount_base: "10", ...whole });
  const se = await sup({ subject: E, amount_base: "13", ...whole });
  const md = await sup({ subject: D, definition: "max", amount_base: "20", ...whole });
  const me = await sup({ subject: E, definition: "max", amount_base: "30", ...whole });
  const te = await sup({ subject: E, definition: "total", amount_base: "25", ...whole });
  const cap = (o) => ({ subject: D, effective_at: T, recorded_at: T, price_obs_id: pd.obs_id, supply_obs_id: sd.obs_id, ...o });

  const n0 = derivedRows();
  const own = await computeCap(db, cap());
  check("same subject: price 2 × circulating 10 → computed 20.000000, one row stored", own.status === "computed" && own.value === "20.000000" && derivedRows() === n0 + 1, own);
  const ownFdv = await computeFdv(db, cap({ supply_obs_id: md.obs_id }));
  check("same subject: FDV from its own max supply still computes", ownFdv.status === "computed" && ownFdv.value === "40.000000", ownFdv);

  check("cap for D from E's price is refused, nothing stored", await refused(computeCap, cap({ price_obs_id: pe.obs_id }), OTHER));
  check("cap for D from E's circulating supply is refused, nothing stored", await refused(computeCap, cap({ supply_obs_id: se.obs_id }), OTHER));
  check("cap for D from E's price and E's supply is refused, nothing stored", await refused(computeCap, cap({ price_obs_id: pe.obs_id, supply_obs_id: se.obs_id }), OTHER));
  check("FDV for D from E's max supply is refused, nothing stored", await refused(computeFdv, cap({ supply_obs_id: me.obs_id }), OTHER));
  check("FDV for D from E's total supply is refused, nothing stored", await refused(computeFdv, cap({ supply_obs_id: te.obs_id }), OTHER));
  check("FDV for D from E's price is refused, nothing stored", await refused(computeFdv, cap({ price_obs_id: pe.obs_id, supply_obs_id: md.obs_id }), OTHER));

  // The same id string under another subject type is another subject.
  const pOtherType = await px({ subject: { subject_type: "protocol", subject_id: D.subject_id }, price: "5", ...at });
  const sOtherType = await sup({ subject: { subject_type: "deployment", subject_id: D.subject_id }, amount_base: "10", ...whole });
  check("a price of another subject_type with the same id string is refused", await refused(computeCap, cap({ price_obs_id: pOtherType.obs_id }), OTHER));
  check("a supply of another subject_type with the same id string is refused", await refused(computeCap, cap({ supply_obs_id: sOtherType.obs_id }), OTHER));
  check("no computed row for D names an input of another subject",
    db.db.prepare(`SELECT COUNT(*) AS n FROM cap_observations c
        LEFT JOIN price_observations p ON p.obs_id = c.price_obs_id LEFT JOIN supply_observations s ON s.obs_id = c.supply_obs_id
       WHERE c.subject_id = ? AND (p.subject_id <> c.subject_id OR p.subject_type <> c.subject_type OR s.subject_id <> c.subject_id OR s.subject_type <> c.subject_type)`).get(D.subject_id).n === 0);

  // Availability: recorded_at, not effective_at, is what the ingestion time is compared with.
  const lateP = await px({ subject: D, price: "9", observed_at: T - H, ingested_at: T + H });
  check("reader: a price ingested an hour after T is not visible as of T", (await latestPrice(db, D, { asOf: T })).obs_id === pd.obs_id);
  check("a row recorded at T cannot use a price ingested at T + 1 h", await refused(computeCap, cap({ price_obs_id: lateP.obs_id }), LATE));
  check("…nor one ingested 1 ms after recorded_at", await refused(computeCap, cap({ price_obs_id: lateP.obs_id, recorded_at: T + H - 1 }), LATE));
  const onTime = await computeCap(db, cap({ price_obs_id: lateP.obs_id, recorded_at: T + H }));
  check("the same inputs recorded at the price's ingestion time compute (effective time still T)", onTime.status === "computed" && onTime.value === "90.000000", onTime);
  const lateS = await sup({ subject: D, amount_base: "400", decimals: 0, observed_at: T - H, ingested_at: T + 2 * H });
  check("a row recorded at T cannot use a supply ingested at T + 2 h", await refused(computeCap, cap({ supply_obs_id: lateS.obs_id }), LATE));
  const afterS = await computeCap(db, cap({ supply_obs_id: lateS.obs_id, recorded_at: T + 3 * H }));
  check("…and recorded after that ingestion it computes", afterS.status === "computed" && afterS.value === "800.000000", afterS);
  const lateM = await sup({ subject: D, definition: "max", amount_base: "50", decimals: 0, observed_at: T - H, ingested_at: T + H });
  check("FDV recorded at T cannot use a max supply ingested at T + 1 h", await refused(computeFdv, cap({ supply_obs_id: lateM.obs_id }), LATE));
  const eur = await px({ subject: D, price: "2", quote_currency: "EUR", ...at });
  const lateFx = await appendFx(db, { base: "EUR", quote: "USD", rate: "1.5", fx_date: "2026-12-01", source_id: "src:ecb", observed_at: T - H, ingested_at: T + H, status: "observed", ...ev });
  check("a row recorded at T cannot use an FX rate ingested at T + 1 h", await refused(computeCap, cap({ price_obs_id: eur.obs_id, fx_obs_id: lateFx.obs_id }), LATE));
  const fxOk = await computeCap(db, cap({ price_obs_id: eur.obs_id, fx_obs_id: lateFx.obs_id, recorded_at: T + H }));
  check("…and recorded at the FX ingestion time it computes", fxOk.status === "computed" && fxOk.value === "30.000000", fxOk);
  // FX has no subject: its identity is the currency pair, which the arithmetic
  // checks against the price currency. A wrong pair is stored as withheld
  // unit-mismatch, never computed.
  const gbp = await appendFx(db, { base: "GBP", quote: "USD", rate: "1.25", fx_date: "2026-12-01", source_id: "src:ecb", ...at, status: "observed", ...ev });
  const wrongPair = await computeCap(db, cap({ price_obs_id: eur.obs_id, fx_obs_id: gbp.obs_id }));
  check("an FX rate for another currency pair (GBP→USD for a EUR price) is withheld unit-mismatch, not computed", wrongPair.status === "withheld" && wrongPair.exclusion_reason === "unit-mismatch", wrongPair);
  const fxOnUsd = await computeCap(db, cap({ fx_obs_id: gbp.obs_id }));
  check("an FX rate passed with a USD price is withheld unit-mismatch", fxOnUsd.status === "withheld" && fxOnUsd.exclusion_reason === "unit-mismatch", fxOnUsd);
  const byDefault = await computeCap(db, { subject: D, effective_at: T, price_obs_id: lateP.obs_id, supply_obs_id: lateS.obs_id });
  check("recorded_at defaults to now: late-arriving inputs for a past effective time compute", byDefault.status === "computed" && byDefault.value === "3600.000000", byDefault);

  // Owner decision (#588): an explicitly cited superseded input remains allowed;
  // latest readers still return its restatement.
  const F = { subject_type: "asset", subject_id: "ast_" + "8".repeat(26) };
  const p0 = await px({ subject: F, price: "3", observed_at: T - H, ingested_at: T - H });
  const p1 = await px({ subject: F, price: "4", observed_at: T - H, ingested_at: T - H / 2, supersedes: p0.obs_id });
  const sf = await sup({ subject: F, amount_base: "100", ...whole });
  check("reader: the restatement, not the superseded price, is latest as of T", (await latestPrice(db, F, { asOf: T })).obs_id === p1.obs_id);
  const fromOld = await computeCap(db, { subject: F, effective_at: T, recorded_at: T, price_obs_id: p0.obs_id, supply_obs_id: sf.obs_id });
  check("owner policy (#588): a price superseded before recorded_at, passed by id, is still accepted", fromOld.status === "computed" && fromOld.value === "300.000000", fromOld);
  // The same policy for supply inputs: a circulating supply and a max supply
  // superseded before recorded_at, each cited by id, still compute.
  const s0 = await sup({ subject: F, amount_base: "50", decimals: 0, observed_at: T - H, ingested_at: T - H });
  await sup({ subject: F, amount_base: "60", decimals: 0, observed_at: T - H, ingested_at: T - H / 2, supersedes: s0.obs_id });
  const capOldSupply = await computeCap(db, { subject: F, effective_at: T, recorded_at: T, price_obs_id: p1.obs_id, supply_obs_id: s0.obs_id });
  check("owner policy (#588): a superseded circulating supply, passed by id, is still accepted", capOldSupply.status === "computed" && capOldSupply.value === "200.000000", capOldSupply);
  const m0 = await sup({ subject: F, definition: "max", amount_base: "500", decimals: 0, observed_at: T - H, ingested_at: T - H });
  await sup({ subject: F, definition: "max", amount_base: "800", decimals: 0, observed_at: T - H, ingested_at: T - H / 2, supersedes: m0.obs_id });
  const fdvOldMax = await computeFdv(db, { subject: F, effective_at: T, recorded_at: T, price_obs_id: p1.obs_id, supply_obs_id: m0.obs_id });
  check("owner policy (#588): a superseded max supply, passed by id, still computes FDV", fdvOldMax.status === "computed" && fdvOldMax.value === "2000.000000", fdvOldMax);
}

// ---- 8c. recorded_at is the writer's clock, not the caller's claim (#587) ------------------------
{
  const G = { subject_type: "asset", subject_id: "ast_" + "9".repeat(26) };
  const at = { observed_at: T - H, ingested_at: T - H };
  const pg = await px({ subject: G, price: "2", ...at });
  const sg = await sup({ subject: G, amount_base: "10", decimals: 0, ...at });
  const mg = await sup({ subject: G, definition: "max", amount_base: "20", decimals: 0, ...at });
  const base = { subject: G, effective_at: T, price_obs_id: pg.obs_id, supply_obs_id: sg.obs_id };
  const NOW = T + 5 * H;
  const rows = () => db.db.prepare("SELECT (SELECT COUNT(*) FROM cap_observations) + (SELECT COUNT(*) FROM fdv_observations) AS n").get().n;
  async function refusedAt(fn, o, clock) {
    const before = rows();
    try { await fn(db, o, clock); return false; } catch (e) { return e instanceof TypeError && /cannot be back-dated or forward-dated/.test(e.message) && rows() === before; }
  }
  const stored = async (tbl, col, idv) => (await db.prepare(`SELECT recorded_at FROM ${tbl} WHERE ${col} = ?`).bind(idv).first()).recorded_at;

  const plain = await computeCapAt(db, base, { now: NOW });
  check("no recorded_at given: the stored recorded_at is the writer's clock", plain.status === "computed" && (await stored("cap_observations", "cap_id", plain.cap_id)) === NOW);
  const near = await computeCapAt(db, { ...base, recorded_at: NOW - RECORDED_AT_SKEW_MS }, { now: NOW });
  check("a recorded_at within the skew allowance is accepted, and the clock is what is stored", near.status === "computed" && (await stored("cap_observations", "cap_id", near.cap_id)) === NOW);
  check("a cap back-dated beyond the allowance is refused, nothing stored", await refusedAt(computeCapAt, { ...base, recorded_at: NOW - RECORDED_AT_SKEW_MS - 1 }, { now: NOW }));
  check("a cap back-dated by five hours is refused, nothing stored", await refusedAt(computeCapAt, { ...base, recorded_at: T }, { now: NOW }));
  check("an FDV back-dated by five hours is refused, nothing stored", await refusedAt(computeFdvAt, { ...base, supply_obs_id: mg.obs_id, recorded_at: T }, { now: NOW }));
  check("a forward-dated row is refused too, nothing stored", await refusedAt(computeCapAt, { ...base, recorded_at: NOW + RECORDED_AT_SKEW_MS + 1 }, { now: NOW }));
  const fdvNow = await computeFdvAt(db, { ...base, supply_obs_id: mg.obs_id }, { now: NOW });
  check("an FDV for a past effective time records at the clock (a backfill is new knowledge)", fdvNow.value === "40.000000" && (await stored("fdv_observations", "fdv_id", fdvNow.fdv_id)) === NOW);
  const real = await computeCapAt(db, base);
  const realAt = await stored("cap_observations", "cap_id", real.cap_id);
  check("with no clock injected the writer's clock is Date.now()", Math.abs(realAt - Date.now()) < 60000, realAt);
}

// ---- 8d. replay: every stored computed cap is reproduced from its cited rows (#163) ------------------
{
  const caps = db.db.prepare("SELECT cap_id FROM cap_observations WHERE status = 'computed'").all();
  const bad = [];
  for (const { cap_id } of caps) {
    const i = await capInputs(db, cap_id);
    const r = circulatingCapUsd(
      { base: i.supply.amount_base, decimals: i.supply.decimals },
      { amount: i.price.price, currency: i.price.quote_currency },
      i.fx ? { base: i.fx.base, quote: i.fx.quote, rate: i.fx.rate, date: i.fx.fx_date, kind: "fiat" } : undefined,
    );
    if (r.value !== i.cap.value || r.exact !== i.cap.exact || r.sortKey !== i.cap.sort_key || i.cap.arithmetic_version !== CAP_MATH_VERSION) bad.push({ cap_id, stored: i.cap.value, replayed: r.value });
  }
  check(`replay: all ${caps.length} stored computed caps recompute to the same value, exact product and sort key under arithmetic ${CAP_MATH_VERSION}`, caps.length >= 10 && bad.length === 0, bad);
}

// ---- 9. indexed access -------------------------------------------------------------------------------
{
  const plan = (sql, n) => db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(n).fill("x")).map((r) => r.detail);
  const pp = plan(NAMED_QUERIES.latestPriceBySource, 6);
  check("EXPLAIN: latest price per subject/source as of T uses idx_price_obs_latest, no table scan",
    pp.some((d) => d.includes("idx_price_obs_latest")) && !pp.some((d) => /^SCAN (o|price_observations)\b/.test(d)), pp);
  const sp = plan(NAMED_QUERIES.latestSupplyBySource, 7);
  check("EXPLAIN: latest supply per subject/definition/source uses idx_supply_obs_latest",
    sp.some((d) => d.includes("idx_supply_obs_latest")) && !sp.some((d) => /^SCAN (o|supply_observations)\b/.test(d)), sp);
  const cp = plan(NAMED_QUERIES.capInputs, 1);
  check("EXPLAIN: all inputs of cap X are primary-key lookups", cp.length === 4 && cp.every((d) => d.startsWith("SEARCH")), cp);
}

// ---- 10. contract document ------------------------------------------------------------------------------
{
  const doc = readFileSync(path.join(root, "docs/data-contracts/capitalization.md"), "utf8");
  const missing = [];
  for (const t of TABLES) {
    if (!doc.includes("`" + t + "`")) missing.push(t);
    for (const c of db.db.prepare(`PRAGMA table_info(${t})`).all()) if (!doc.includes("`" + c.name + "`")) missing.push(t + "." + c.name);
  }
  // Only the tables of this contract: other contracts have tables with `observations` in the name.
  const idx = db.db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%obs%'").all().filter((r) => TABLES.includes(r.tbl_name)).map((r) => r.name);
  for (const i of idx) if (!doc.includes("`" + i + "`")) missing.push(i);
  check("contract names every table, column and index", missing.length === 0, missing);
  check("contract: 'what exists today' lists KV spot prices, provider TVL and the mcap pass-through", /What exists today/.test(doc) && doc.includes("llama.mcap") && doc.includes("prices.js") && doc.includes("protocols.js"));
  check("contract: retention class per table", TABLES.every((t) => new RegExp("\\| `" + t + "` \\| (hot|archive)", "i").test(doc)));
  const rule = (title) => (doc.match(new RegExp("^- \\*\\*" + title + "\\*\\* (.*)$", "m")) || [])[1] || "";
  check("contract: same-subject rule names both subject columns (#588)", ["`subject_type`", "`subject_id`", "`computeCap`", "`computeFdv`"].every((w) => rule("Same subject\\.").includes(w)));
  check("contract: availability rule compares ingested_at with recorded_at, not effective_at (#588)", /`ingested_at` no later than the derived row's `recorded_at`/.test(rule("Inputs known when recorded\\.")) && /not `effective_at`/.test(rule("Inputs known when recorded\\.")));
  check("contract: refusal form is a TypeError with nothing stored (#588)", /`TypeError` and stores nothing/.test(rule("Refusal form\\.")) && /No `withheld` row/.test(rule("Refusal form\\.")));
  check("contract: owner allows explicit superseded inputs with identity and availability guards (#588)", /Owner decision[^\n]*explicitly cite[^\n]*Subject identity and availability checks/.test(rule("Superseded inputs: allowed by ID\\.")));
}

// Conditional append (#144): the row is written only while the newest matching
// row is the one the caller read.
{
  const row = { subject: { subject_type: "asset", subject_id: "ast_conditional" }, quote_currency: "USD", source_kind: "aggregator", source_id: "src:cond", observed_at: T - H, status: "observed", evidence_locator: "evidence://cond", evidence_hash: "11".repeat(32) };
  const match = { source_id: "src:cond", subject_type: "asset", subject_id: "ast_conditional", observed_at: T - H };
  const put = (price, id, extra = {}) => appendPrice(db, { ...row, price, ingested_at: T, ...extra }, { ifLatest: { match, id } });
  const count = async () => (await db.prepare("SELECT COUNT(*) n FROM price_observations WHERE source_id = 'src:cond'").bind().first()).n;
  const first = await put("1.5", null), again = await put("1.5", null);
  check("conditional append: the first row is written, a second that also read \"none\" is not", !!first?.obs_id && again === null && await count() === 1, { first, again });
  const next = await put("1.6", first.obs_id, { supersedes: first.obs_id }), late = await put("1.7", first.obs_id, { supersedes: first.obs_id });
  check("conditional append: with equal times the newest insert counts as latest, so a stale restatement is refused", !!next?.obs_id && late === null && await count() === 2, { next, late });
  let threw = null; try { await appendPrice(db, { ...row, price: "2", ingested_at: T }, { ifLatest: { match: { nope: 1 }, id: null } }); } catch (e) { threw = e.message; }
  check("conditional append: a column the row does not have is refused, not ignored", /names no column/.test(threw ?? ""), threw);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
