// Rank snapshots (#165): builder, frozen storage, restatement and replay;
// undated inputs and the hash check before a write or a replay match (#589).
// Synthetic universe only.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  TIE_POLICY, WITHHELD_REASONS, buildSnapshot, persistSnapshot as persistChecked, restateSnapshot as restateChecked, loadSnapshot,
  currentSnapshot, replaySnapshot, diffSnapshots, assertInvariants, canonicalJson, loadCitedObservations, hashedContent, explainRankChanges,
} from "../worker/lib/rank-snapshot.js";
import { appendPrice, appendSupply } from "../worker/lib/observations.js";
import { buildWorksheet, SELECTION_VERSION } from "../worker/lib/cohort-selection.js";
import { readUniverse, assembleCohort } from "../worker/lib/cohort-assembly.js";
import { handleV1Rankings } from "../worker/handlers/v1/rankings.js";
import { cohortWorld, T as T_COHORT, PUB } from "./lib/cohort-world.mjs";
// These fixtures publish snapshots built from declared inputs that are not
// stored as observations, so the publication precondition (#589: ranked rows
// reconcile with the stored observations they cite) is switched off here,
// explicitly. test/rank-snapshot.mjs section "publication reconciles" covers it.
const persistSnapshot = (db, b, o = {}) => persistChecked(db, b, { reconcile: false, ...o });
const restateSnapshot = (db, id, b, o = {}) => restateChecked(db, id, b, { reconcile: false, ...o });

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function rejects(p) { try { await p; return false; } catch { return true; } }
function sqlRejects(db, sql, ...args) { try { db.db.prepare(sql).run(...args); return false; } catch { return true; } }

const archivePath = path.join(here, "fixtures/rank-snapshot/archive-01.json");
const archive = JSON.parse(readFileSync(archivePath, "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const T0 = archive.input.snapshot_at;
const T1 = "2026-12-01T00:00:00.000Z";
const O1 = "2026-11-30T23:00:00.000Z";
const a = (n) => "ast_" + String(n).padStart(26, "0");

// ---- 1. replay -------------------------------------------------------------
{
  const r = await replaySnapshot(archive);
  check("replay: archived snapshot reproduces its content hash", r.match, r);
  const shuffled = clone(archive); shuffled.input.members.reverse();
  check("replay: member order does not change the hash", (await replaySnapshot(shuffled)).match);
  const tampered = clone(archive);
  tampered.input.members.find((m) => m.subject_id === a(2)).price.amount = "1.01";
  const t = await replaySnapshot(tampered);
  check("replay: one changed archived price → different hash", !t.match && t.actual !== t.expected);
  const named = t.diff.rows.map((d) => d.subject);
  check("replay: the differing row is named", named.includes("asset:" + a(2)) && named.length === 1 && t.diff.rows[0].fields.includes("cap_value"), t.diff);

  const out = execFileSync(process.execPath, [path.join(root, "scripts/replay-rank-snapshot.mjs"), archivePath], { encoding: "utf8" });
  check("replay script: MATCH on the archive (exit 0)", /^MATCH/.test(out), out);
  const dir = mkdtempSync(path.join(tmpdir(), "snap-"));
  const bad = path.join(dir, "bad.json"); writeFileSync(bad, JSON.stringify(tampered));
  let code = 0, text = "";
  try { execFileSync(process.execPath, [path.join(root, "scripts/replay-rank-snapshot.mjs"), bad], { encoding: "utf8" }); }
  catch (e) { code = e.status; text = e.stdout; }
  check("replay script: MISMATCH names the row and exits 1", code === 1 && text.includes(a(2)), { code, text });

  // A changed stored row with unchanged inputs (#589): the inputs still
  // rebuild to the archived hash, so only the rows themselves can show it.
  check("replay: untouched archive → rebuild matches and stored rows hash to the archived hash",
    r.rebuild_match === true && r.rows_consistent === true && r.stored_hash === archive.header.content_hash, r);
  const rowChanged = clone(archive);
  rowChanged.rows.find((x) => x.subject_id === a(2)).cap_value = "999.000000";
  const rc = await replaySnapshot(rowChanged);
  check("replay: changed stored row, unchanged inputs → no match although the rebuild matches",
    rc.match === false && rc.rebuild_match === true && rc.rows_consistent === false && rc.stored_hash !== rc.expected,
    { match: rc.match, rebuild_match: rc.rebuild_match, rows_consistent: rc.rows_consistent });
  check("replay: the changed stored row is named, and only it",
    rc.diff?.rows.length === 1 && rc.diff.rows[0].subject === "asset:" + a(2) && canonicalJson(rc.diff.rows[0].fields) === '["cap_value"]', rc.diff);
  const rankChanged = clone(archive);
  rankChanged.rows.find((x) => x.rank === 1).rank = 7;
  const rk = await replaySnapshot(rankChanged);
  check("replay: changed stored rank → no match, row named", rk.match === false && rk.diff?.rows.length === 1 && rk.diff.rows[0].fields.includes("rank"), rk.diff);
  const headerChanged = clone(archive);
  headerChanged.header.n_ranked += 1; headerChanged.header.n_withheld -= 1;
  const hc = await replaySnapshot(headerChanged);
  check("replay: changed archived header count → no match, field named",
    hc.match === false && hc.rows_consistent === false && hc.diff?.header.includes("n_ranked") && hc.diff.header.includes("n_withheld") && hc.diff.rows.length === 0, hc.diff);
  const headerOnly = await replaySnapshot({ input: archive.input, header: { content_hash: archive.header.content_hash } });
  check("replay: header-only archive (no rows) replays as before", headerOnly.match === true && headerOnly.rows_consistent === null && headerOnly.stored_hash === null && headerOnly.diff === null, headerOnly);
  const hashAndRows = await replaySnapshot({ input: archive.input, header: { content_hash: archive.header.content_hash }, rows: clone(archive.rows) });
  check("replay: header holding only the hash, untouched rows → match", hashAndRows.match === true && hashAndRows.rows_consistent === true, hashAndRows);
  const hashAndBadRows = await replaySnapshot({ input: archive.input, header: { content_hash: archive.header.content_hash }, rows: rowChanged.rows });
  check("replay: header holding only the hash, changed row → no match, row named, no header noise",
    hashAndBadRows.match === false && hashAndBadRows.diff?.rows.length === 1 && hashAndBadRows.diff.rows[0].subject === "asset:" + a(2) && hashAndBadRows.diff.header.length === 0, hashAndBadRows.diff);

  const badRow = path.join(dir, "bad-row.json"); writeFileSync(badRow, JSON.stringify(rowChanged));
  let rowCode = 0, rowText = "";
  try { execFileSync(process.execPath, [path.join(root, "scripts/replay-rank-snapshot.mjs"), badRow], { encoding: "utf8" }); }
  catch (e) { rowCode = e.status; rowText = e.stdout; }
  check("replay script: changed stored row → MISMATCH, exit 1, row named",
    rowCode === 1 && /^MISMATCH/.test(rowText) && rowText.includes("row asset:" + a(2)) && rowText.includes("not the archived content_hash"), { rowCode, rowText });
  let bothCode = 0, bothText = "";
  try { execFileSync(process.execPath, [path.join(root, "scripts/replay-rank-snapshot.mjs"), archivePath, badRow], { encoding: "utf8" }); }
  catch (e) { bothCode = e.status; bothText = e.stdout; }
  check("replay script: one good and one changed archive → exit 1, the good one still MATCH",
    bothCode === 1 && /^MATCH/.test(bothText) && /^MISMATCH/m.test(bothText), { bothCode, bothText });

  // A changed input beside untouched stored rows: the stored rows are not the
  // fault. With a full archived header they are checked and found intact. With
  // a header holding only the hash the missing fields would come from a
  // rebuild that did not match, so the rows are not judged at all.
  const inputChanged = clone(archive);
  inputChanged.input.policies.source = "9.9.9";
  const ic = await replaySnapshot(inputChanged);
  check("replay: changed input policy, full header → rebuild fails, stored rows intact, header field named",
    ic.match === false && ic.rebuild_match === false && ic.rows_consistent === true && ic.stored_hash === ic.expected && ic.header_missing.length === 0 &&
    canonicalJson(ic.diff.header) === '["source_policy_version"]' && ic.diff.rows.length === 0, { ...ic, rebuilt: undefined });
  const partialChanged = { input: inputChanged.input, header: { content_hash: archive.header.content_hash }, rows: clone(archive.rows) };
  const pc = await replaySnapshot(partialChanged);
  check("replay: changed input policy, header holding only the hash → rebuild fails, stored rows not judged",
    pc.match === false && pc.rebuild_match === false && pc.rows_consistent === null && pc.stored_hash === null &&
    pc.header_missing.includes("source_policy_version") && pc.diff.rows.length === 0 && pc.diff.header.length === 0, { ...pc, rebuilt: undefined });
  const partialPath = path.join(dir, "partial-header.json"); writeFileSync(partialPath, JSON.stringify(partialChanged));
  let pCode = 0, pText = "";
  try { execFileSync(process.execPath, [path.join(root, "scripts/replay-rank-snapshot.mjs"), partialPath], { encoding: "utf8" }); }
  catch (e) { pCode = e.status; pText = e.stdout; }
  check("replay script: that archive → MISMATCH, exit 1, says the stored rows were not checked and blames no row",
    pCode === 1 && /^MISMATCH/.test(pText) && pText.includes("stored rows not checked") && !pText.includes("archived header and rows hash to") && !/^  row /m.test(pText), { pCode, pText });

  // Rows as rank_snapshot_rows holds them (`inputs` as JSON text) are the
  // same rows: parsed before hashing, as loadSnapshot does.
  const asStored = (rows) => rows.map((x) => ({ ...x, inputs: JSON.stringify(x.inputs) }));
  const st = await replaySnapshot({ ...clone(archive), rows: asStored(archive.rows) });
  check("replay: rows in stored form (inputs as JSON text) match like builder-shaped rows",
    st.match === true && st.rows_consistent === true && st.stored_hash === archive.header.content_hash && st.diff === null, { ...st, rebuilt: undefined });
  const sc = await replaySnapshot({ ...clone(archive), rows: asStored(rowChanged.rows) });
  check("replay: a changed row in stored form is still caught, and only it is named",
    sc.match === false && sc.rows_consistent === false && sc.diff.rows.length === 1 && sc.diff.rows[0].subject === "asset:" + a(2), sc.diff);
  const citedChanged = asStored(archive.rows);
  const cited = citedChanged.find((x) => x.subject_id === a(2));
  cited.inputs = JSON.stringify({ ...JSON.parse(cited.inputs), price_obs_id: "obs_other" });
  const si = await replaySnapshot({ ...clone(archive), rows: citedChanged });
  check("replay: a changed cited input inside the stored JSON text is caught",
    si.match === false && si.rows_consistent === false && si.diff.rows.length === 1 && canonicalJson(si.diff.rows[0].fields) === '["inputs"]', si.diff);
  const broken = asStored(archive.rows);
  broken.find((x) => x.subject_id === a(2)).inputs = "{not json";
  const sb = await replaySnapshot({ ...clone(archive), rows: broken });
  check("replay: stored inputs text that does not parse → no match, row named, no throw",
    sb.match === false && sb.rows_consistent === false && sb.diff.rows.length === 1 && sb.diff.rows[0].subject === "asset:" + a(2), sb.diff);
}

// ---- 2. header contents, tie policy ------------------------------------------
{
  const h = archive.header;
  const required = ["snapshot_at", "tie_policy", "n_catalogued", "n_eligible", "n_ranked", "n_withheld", "n_excluded", "n_pending",
    "inclusion_policy_version", "source_policy_version", "netting_policy_version", "arithmetic_version", "builder_version", "max_observation_age_s"];
  check("header: carries time, tie policy, denominator and every policy version", required.every((k) => h[k] !== undefined && h[k] !== null), h);
  check("header: tie policy is the published one", canonicalJson(h.tie_policy) === canonicalJson(TIE_POLICY));
  check("denominator: catalogued = ranked + withheld + excluded + pending",
    h.n_catalogued === h.n_ranked + h.n_withheld + h.n_excluded + h.n_pending && h.n_catalogued === archive.rows.length);

  // Equal at the published precision, different exactly: order by subject_id.
  const base = clone(archive.input);
  base.members = [
    { subject_type: "asset", subject_id: a(22), decision: "eligible", supply: { base: "1000000", decimals: 0, observed_at: "2026-11-29T23:00:00.000Z" }, price: { amount: "1.0000000000004", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
    { subject_type: "asset", subject_id: a(21), decision: "eligible", supply: { base: "1000000", decimals: 0, observed_at: "2026-11-29T23:00:00.000Z" }, price: { amount: "1.0000000000001", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
  ];
  const orders = new Set();
  for (let i = 0; i < 5; i++) {
    const inp = clone(base); if (i % 2) inp.members.reverse();
    const s = await buildSnapshot(inp);
    orders.add(s.rows.filter((r) => r.rank).map((r) => r.subject_id.slice(-2) + "@" + r.rank).join(","));
  }
  check("tie: equal at 6 dp → subject_id ascending on every rebuild, even though exact values differ", orders.size === 1 && [...orders][0] === "21@1,22@2", [...orders]);
  const archivedTie = archive.rows.filter((r) => r.cap_value === "3500000.700000").map((r) => [r.subject_id.slice(-2), r.rank]);
  check("tie: archive's equal pair ranked 3 and 4 by subject_id", canonicalJson(archivedTie) === canonicalJson([["08", 3], ["09", 4]]), archivedTie);
}

// ---- 3. withheld rows ----------------------------------------------------------
{
  const rows = archive.rows;
  const missing = rows.find((r) => r.subject_id === a(4));
  check("missing supply → withheld, rank null, reason named", missing.row_status === "withheld" && missing.rank === null && missing.reason === WITHHELD_REASONS.noAttributableSupply);
  check("missing supply: counted eligible-not-ranked", archive.header.n_eligible === archive.header.n_ranked + archive.header.n_withheld && archive.header.n_withheld === 2);
  const ranks = rows.filter((r) => r.rank !== null).map((r) => r.rank);
  check("missing supply: neighbours' ranks are consecutive", canonicalJson(ranks) === canonicalJson([1, 2, 3, 4, 5, 6]), ranks);
  check("missing FX → withheld cap-not-computed, no 1:1 fallback", rows.find((r) => r.subject_id === a(10)).cap_status === "missing-fx");

  const inp = clone(archive.input);
  inp.members = [
    { subject_type: "asset", subject_id: a(31), decision: "eligible", supply: { base: "5", decimals: 0, observed_at: "2026-11-20T00:00:00.000Z" }, price: { amount: "1", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
    { subject_type: "asset", subject_id: a(32), decision: "eligible", supply: { base: "5", decimals: 0, observed_at: "2026-11-30T00:00:01.000Z" }, price: { amount: "1", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
    { subject_type: "asset", subject_id: a(33), decision: "eligible", supply: { base: "0", decimals: 0, observed_at: "2026-11-29T23:00:00.000Z" }, price: { amount: "1", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
    { subject_type: "asset", subject_id: a(34), decision: "eligible", flags: { conflictingSources: true }, supply: { base: "5", decimals: 0, observed_at: "2026-11-29T23:00:00.000Z" }, price: { amount: "1", currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" } },
    { subject_type: "asset", subject_id: a(35), decision: "eligible", flags: { licenceRestricted: true } },
  ];
  const s = await buildSnapshot(inp);
  const reason = (n) => s.rows.find((r) => r.subject_id === a(n)).reason;
  check("stale observation → withheld stale-input", reason(31) === WITHHELD_REASONS.staleInput);
  check("observation after snapshot time → withheld stale-input", reason(32) === WITHHELD_REASONS.staleInput);
  check("observed zero supply → withheld observed-zero, never ranked", reason(33) === WITHHELD_REASONS.observedZero);
  check("conflicting sources → withheld", reason(34) === WITHHELD_REASONS.conflictingSources);
  check("licence-restricted → withheld", reason(35) === WITHHELD_REASONS.licenceRestricted);
  check("nothing ranked on weak evidence", s.header.n_ranked === 0 && s.rows.every((r) => r.rank === null));
}

// ---- 3b. undated inputs (#589) --------------------------------------------------
{
  // Budget 86400 s before T0. One member per case; 41, 46, 50 and 51 are the
  // dated controls and must be the only ranked rows.
  const FRESH = "2026-11-29T23:00:00.000Z";
  const usd = (o = {}) => ({ amount: "1", currency: "USD", observed_at: FRESH, ...o });
  const eur = { amount: "1", currency: "EUR", observed_at: FRESH };
  const sup = (base, o = {}) => ({ base, decimals: 0, observed_at: FRESH, ...o });
  const fx = (o = {}) => ({ base: "EUR", quote: "USD", rate: "1.10", date: "2026-11-29", kind: "fiat", observed_at: FRESH, ...o });
  const undated = (x) => { const { observed_at, ...rest } = x; return rest; };
  const el = (n, o) => ({ subject_type: "asset", subject_id: a(n), decision: "eligible", ...o });
  const members = [
    el(41, { supply: sup("500"), price: usd() }),
    el(42, { supply: sup("400"), price: undated(usd()) }),
    el(43, { supply: undated(sup("400")), price: usd() }),
    el(44, { supply: sup("400"), price: usd({ observed_at: null }) }),
    el(45, { supply: sup("400", { observed_at: null }), price: usd() }),
    el(46, { supply: sup("300"), price: eur, fx: fx() }),
    el(47, { supply: sup("400"), price: eur, fx: undated(fx({ date: "2020-01-01" })) }),
    el(48, { supply: sup("400"), price: eur, fx: fx({ observed_at: null }) }),
    el(49, { supply: undated(sup("400")), price: undated(usd()) }),
    el(50, { supply: sup("200"), price: usd({ observed_at: "2026-11-29T00:00:00.000Z" }) }),
    el(51, { supply: sup("100", { observed_at: T0 }), price: usd() }),
    el(52, { supply: sup("400"), price: usd({ observed_at: "2026-11-28T23:59:59.999Z" }) }),
    el(53, { supply: sup("400", { observed_at: "2026-11-30T00:00:00.001Z" }), price: usd() }),
  ];
  const inp = { ...clone(archive.input), members };
  let s = null, threw = null;
  try { s = await buildSnapshot(inp); } catch (e) { threw = e.message; }
  check("undated: a null observation time does not fail the whole build", s !== null, threw);
  const row = (n) => s?.rows.find((r) => r.subject_id === a(n)) ?? {};
  const isStale = (n) => row(n).row_status === "withheld" && row(n).reason === WITHHELD_REASONS.staleInput && row(n).rank === null && row(n).cap_value === null;
  check("undated: price without observed_at → withheld stale-input", isStale(42), row(42));
  check("undated: supply without observed_at → withheld stale-input", isStale(43), row(43));
  check("undated: price observed_at null → withheld stale-input", isStale(44), row(44));
  check("undated: supply observed_at null → withheld stale-input", isStale(45), row(45));
  check("undated: FX without observed_at (day-level date only) → withheld stale-input", isStale(47), row(47));
  check("undated: FX observed_at null → withheld stale-input", isStale(48), row(48));
  check("undated: neither price nor supply dated → withheld stale-input", isStale(49), row(49));
  check("dated control: fresh USD inputs rank", row(41).rank === 1 && row(41).cap_value === "500.000000", row(41));
  check("dated control: fresh EUR price with a dated FX ranks", row(46).rank === 2 && row(46).cap_value === "330.000000", row(46));
  check("dated control: an input exactly at the age budget ranks", row(50).rank === 3 && row(50).cap_value === "200.000000", row(50));
  check("dated control: an input observed exactly at snapshot_at ranks", row(51).rank === 4 && row(51).cap_value === "100.000000", row(51));
  check("dated control: one millisecond past the budget → withheld stale-input", isStale(52), row(52));
  check("dated control: one millisecond after snapshot_at → withheld stale-input", isStale(53), row(53));
  const ranks = (s?.rows ?? []).filter((r) => r.rank !== null).map((r) => r.subject_id.slice(-2) + "@" + r.rank).join(",");
  check("undated: neighbouring ranks stay dense (1..4, controls only)", ranks === "41@1,46@2,50@3,51@4", ranks);
  const h = s?.header ?? {};
  let invariant = null;
  try { assertInvariants(h, s?.rows ?? []); } catch (e) { invariant = e.message; }
  check("undated: denominator still reconciles (13 catalogued = 4 ranked + 9 withheld, all eligible)",
    invariant === null && h.n_catalogued === 13 && h.n_ranked === 4 && h.n_withheld === 9 && h.n_eligible === 13 && h.n_excluded === 0 && h.n_pending === 0, h);
}

// ---- 4. storage: publish, idempotence, freeze -----------------------------------
const env = { DB: new D1(path.join(root, "migrations")) };
const db = env.DB;
let N;
{
  const built = clone(archive); // the builder output is what gets stored
  const first = await persistSnapshot(db, { header: built.header, rows: built.rows }, { now: "2026-11-30T00:05:00.000Z" });
  N = first.snapshot_id;
  check("persist: complete crawl → published", first.result === "applied" && first.status === "published", first);
  const again = await persistSnapshot(db, await buildSnapshot(archive.input), { now: "2026-11-30T00:06:00.000Z" });
  check("persist: building the same snapshot twice is a no-op", again.result === "no-op" && again.snapshot_id === N, again);
  const changed = clone(archive.input); changed.members[0].price.amount = "9.99";
  const conflict = await persistSnapshot(db, await buildSnapshot(changed));
  check("persist: a different rebuild of a published snapshot is refused (restate instead)", conflict.result === "rejected-conflict", conflict);

  const loaded = await loadSnapshot(db, N);
  check("load: stored snapshot verifies its hash byte for byte", loaded.hash_verified && loaded.header.content_hash === archive.header.content_hash);
  check("load: rows round-trip", canonicalJson(loaded.rows) === canonicalJson(archive.rows));

  check("trigger: published row cannot be updated", sqlRejects(db, "UPDATE rank_snapshot_rows SET rank = 99 WHERE snapshot_id = ? AND rank = 1", N));
  check("trigger: published row cannot be deleted", sqlRejects(db, "DELETE FROM rank_snapshot_rows WHERE snapshot_id = ?", N));
  check("trigger: no rows can be added to a published snapshot",
    sqlRejects(db, "INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, reason, inputs) VALUES (?, 'asset', 'x', 'pending', 'p', 'null')", N));
  check("trigger: header content is frozen", sqlRejects(db, "UPDATE rank_snapshots SET n_ranked = 5, n_withheld = 3 WHERE snapshot_id = ?", N));
  check("trigger: content hash is frozen", sqlRejects(db, "UPDATE rank_snapshots SET content_hash = ? WHERE snapshot_id = ?", "0".repeat(64), N));
  check("trigger: snapshots are never deleted", sqlRejects(db, "DELETE FROM rank_snapshots WHERE snapshot_id = ?", N));
  check("trigger: published → building is not a transition", sqlRejects(db, "UPDATE rank_snapshots SET status = 'building', published_at = NULL WHERE snapshot_id = ?", N));
}

// ---- 4b. nothing is written unless header and rows match the hash (#589) ---------
{
  const db2 = new D1(path.join(root, "migrations"));
  const counts = () => [db2.db.prepare("SELECT COUNT(*) AS n FROM rank_snapshots").get().n, db2.db.prepare("SELECT COUNT(*) AS n FROM rank_snapshot_rows").get().n];
  const refusedEmpty = (r, check_, n = [0, 0]) => r.result === "rejected-integrity" && r.check === check_ && !r.snapshot_id && canonicalJson(counts()) === canonicalJson(n);
  const built = () => clone({ header: archive.header, rows: archive.rows });
  const NOW = "2026-11-30T00:05:00.000Z";

  const value = built(); value.rows.find((r) => r.subject_id === a(2)).cap_value = "999.000000";
  const pv = await persistSnapshot(db2, value, { now: NOW });
  check("persist: changed row value → rejected-integrity, no header and no rows written", refusedEmpty(pv, "content-hash") && pv.expected === archive.header.content_hash && pv.actual !== pv.expected, { pv, n: counts() });
  const rank = built(); rank.rows.find((r) => r.rank === 1).rank = 9;
  const pr = await persistSnapshot(db2, rank, { now: NOW });
  check("persist: changed rank → rejected-integrity (ranks not dense), nothing written", refusedEmpty(pr, "invariants") && /dense/.test(pr.reason), { pr, n: counts() });
  const swap = built(); const [r1, r2] = [swap.rows.find((r) => r.rank === 1), swap.rows.find((r) => r.rank === 2)]; [r1.rank, r2.rank] = [2, 1];
  const ps = await persistSnapshot(db2, swap, { now: NOW });
  check("persist: two ranks swapped (still dense) → rejected-integrity, nothing written", refusedEmpty(ps, "content-hash"), { ps, n: counts() });
  const cited = built(); cited.rows.find((r) => r.subject_id === a(5)).inputs.price = "obs-p-other";
  const pc = await persistSnapshot(db2, cited, { now: NOW });
  check("persist: changed cited input id → rejected-integrity, nothing written", refusedEmpty(pc, "content-hash"), { pc, n: counts() });
  const head = built(); head.header.max_observation_age_s = 31536000;
  const ph = await persistSnapshot(db2, head, { now: NOW });
  check("persist: changed header field → rejected-integrity, nothing written", refusedEmpty(ph, "content-hash"), { ph, n: counts() });
  const count = built(); count.header.n_ranked += 1; count.header.n_withheld -= 1;
  const pn = await persistSnapshot(db2, count, { now: NOW });
  check("persist: changed header counts → rejected-integrity, nothing written", refusedEmpty(pn, "content-hash"), { pn, n: counts() });
  const dropped = built(); dropped.rows.pop();
  const pd = await persistSnapshot(db2, dropped, { now: NOW });
  check("persist: a row removed → rejected-integrity (count), nothing written", refusedEmpty(pd, "invariants"), { pd, n: counts() });
  const hash = built(); hash.header.content_hash = "0".repeat(64);
  const pz = await persistSnapshot(db2, hash, { now: NOW });
  check("persist: replaced content_hash → rejected-integrity, nothing written", refusedEmpty(pz, "content-hash"), { pz, n: counts() });

  const ok = await persistSnapshot(db2, built(), { now: NOW });
  const full = [1, archive.rows.length];
  check("persist: the untouched build still publishes", ok.result === "applied" && ok.status === "published" && canonicalJson(counts()) === canonicalJson(full), { ok, n: counts() });
  const same = await persistSnapshot(db2, await buildSnapshot(archive.input), { now: NOW });
  check("persist: an identical rebuild is still a no-op", same.result === "no-op" && same.snapshot_id === ok.snapshot_id && canonicalJson(counts()) === canonicalJson(full), same);
  const late = await persistSnapshot(db2, value, { now: NOW });
  check("persist: a changed row under the published hash is refused, not reported as a no-op", refusedEmpty(late, "content-hash", full), late);

  const corrected = clone(archive.input);
  corrected.members.find((m) => m.subject_id === a(2)).supply.base = "12500000000000000000000000";
  const good = await buildSnapshot(corrected);
  const origState = async () => db2.prepare("SELECT status, superseded_by FROM rank_snapshots WHERE snapshot_id = ?").bind(ok.snapshot_id).first();
  const untouchedOrig = async () => { const o = await origState(); return o.status === "published" && o.superseded_by === null; };
  const badValue = clone(good); badValue.rows.find((r) => r.subject_id === a(2)).cap_value = "999.000000";
  const rv = await restateSnapshot(db2, ok.snapshot_id, badValue, { note: "correction", now: "2026-12-04T00:00:00.000Z" });
  check("restate: changed row value → rejected-integrity, no revision written, original untouched", refusedEmpty(rv, "content-hash", full) && await untouchedOrig(), { rv, n: counts(), o: await origState() });
  const badRank = clone(good); badRank.rows.find((r) => r.rank === 1).rank = 9;
  const rr = await restateSnapshot(db2, ok.snapshot_id, badRank, { note: "correction", now: "2026-12-04T00:00:00.000Z" });
  check("restate: changed rank → rejected-integrity, no revision written, original untouched", refusedEmpty(rr, "invariants", full) && await untouchedOrig(), { rr, n: counts() });
  const badHead = clone(good); badHead.header.source_policy_version = "src-9.9.9";
  const rh = await restateSnapshot(db2, ok.snapshot_id, badHead, { note: "correction", now: "2026-12-04T00:00:00.000Z" });
  check("restate: changed header field → rejected-integrity, no revision written", refusedEmpty(rh, "content-hash", full) && await untouchedOrig(), { rh, n: counts() });
  check("restate: a missing note is still reported first", (await restateSnapshot(db2, ok.snapshot_id, badValue, {})).result === "rejected-missing-evidence");
  const applied = await restateSnapshot(db2, ok.snapshot_id, good, { note: "correction", now: "2026-12-04T00:00:00.000Z" });
  const rev = await loadSnapshot(db2, applied.snapshot_id);
  check("restate: the untouched corrected build is still applied and verifies on load",
    applied.result === "applied" && rev.hash_verified && (await origState()).status === "restated" && canonicalJson(counts()) === canonicalJson([2, 2 * archive.rows.length]), { applied, n: counts() });
  const every = (await db2.prepare("SELECT snapshot_id FROM rank_snapshots").all()).results;
  let verified = 0;
  for (const x of every) if ((await loadSnapshot(db2, x.snapshot_id)).hash_verified) verified++;
  check("stored: every snapshot written in this block verifies its hash on load", verified === every.length && every.length === 2, { verified, n: every.length });
}

// ---- 4b. selection version (#169, migration 0077) ----------------------------------
{
  const d = new D1(path.join(root, "migrations"));
  const input = (selection) => ({ ...clone(archive.input), policies: { ...archive.input.policies, ...(selection === undefined ? {} : { selection }) } });
  const plain = await buildSnapshot(input()), one = await buildSnapshot(input("1.0.0")), two = await buildSnapshot(input("2.0.0"));
  // The bytes hashed before the field existed, written out here.
  const old = clone(hashedContent(plain.header, plain.rows));
  check("selection: a build without one keeps the hash it had before the field existed",
    !("selection_version" in old.header) && plain.header.content_hash === archive.header.content_hash && plain.header.selection_version === null, old.header);
  check("selection: the version is part of the content hash", new Set([plain, one, two].map((x) => x.header.content_hash)).size === 3);
  for (const bad of ["", 1, {}]) {
    let threw = null; try { await buildSnapshot(input(bad)); } catch (e) { threw = e.message; }
    check(`selection: ${JSON.stringify(bad)} is refused as a version`, /policies\.selection/.test(threw || ""), threw);
  }
  const p = await persistSnapshot(d, one, { now: "2026-12-03T00:00:00.000Z", reconcile: false });
  const l = await loadSnapshot(d, p.snapshot_id);
  check("selection: stored, read back, and the hash verifies", p.result === "applied" && l.header.selection_version === "1.0.0" && l.hash_verified, { p, v: l?.header.selection_version });
  check("selection: a frozen snapshot's version cannot be changed or removed", [["2.0.0"], [null]].every(([v]) => sqlRejects(d, "UPDATE rank_snapshots SET selection_version = ? WHERE snapshot_id = ?", v, p.snapshot_id)));
  check("selection: the older frozen fields are still protected", ["netting_policy_version", "content_hash", "snapshot_at", "restatement_note", "published_at"].every((c) => sqlRejects(d, `UPDATE rank_snapshots SET ${c} = 'x' WHERE snapshot_id = ?`, p.snapshot_id)));
  const swapped = clone(one); swapped.header.selection_version = null;
  const dropped = await persistSnapshot(new D1(path.join(root, "migrations")), swapped, { reconcile: false });
  check("selection: dropping the version after the build is refused", dropped.result === "rejected-integrity" && dropped.check === "content-hash", dropped);
  const r = await restateSnapshot(d, p.snapshot_id, two, { note: "new selection rules", now: "2026-12-04T00:00:00.000Z", reconcile: false });
  const why = explainRankChanges(l, await loadSnapshot(d, r.snapshot_id));
  check("selection: a new version is a new revision, and the change names it", r.result === "applied" && JSON.stringify(why).includes("selection_version"), { r, why });
  const replay = await replaySnapshot({ input: input("1.0.0"), header: l.header, rows: l.rows });
  const lost = { ...l.header }; delete lost.selection_version;
  const partial = await replaySnapshot({ input: input("2.0.0"), header: lost, rows: l.rows });
  check("selection: an archive replays, and one that lost its version is reported as missing it", replay.match && !partial.match && partial.header_missing.includes("selection_version"), partial.header_missing);
  // Before migration 0077: old builds still store, a build that cites a version is refused with the reason.
  const before = new D1(path.join(root, "migrations"));
  before.db.exec("DROP TRIGGER trg_rank_snapshots_frozen; ALTER TABLE rank_snapshots DROP COLUMN selection_version;");
  const refused = await persistSnapshot(before, one, { now: "2026-12-03T00:00:00.000Z", reconcile: false });
  const n0 = before.db.prepare("SELECT count(*) n FROM rank_snapshots").get().n;
  const plainStored = await persistSnapshot(before, plain, { now: "2026-12-03T00:00:00.000Z", reconcile: false });
  check("selection: without the column a citing build is refused and writes nothing; a plain one still stores and verifies",
    refused.result === "rejected-storage" && n0 === 0 && plainStored.result === "applied" && (await loadSnapshot(before, plainStored.snapshot_id)).hash_verified, { refused, plainStored });
}

// The assembler passes the version of the procedure it ran, through to the public read.
{
  const w = await cohortWorld();
  const asm = assembleCohort(await readUniverse(w.db, { at: T_COHORT, knownAt: PUB }), w.options);
  const built = await buildSnapshot(asm.input);
  const p = await persistChecked(w.db, built, { now: new Date(PUB).toISOString() });
  const res = await handleV1Rankings(new Request(`https://x.test/api/v1/rankings/fungible?snapshot=${encodeURIComponent(p.snapshot_id)}`), { HEALTH_DB: w.db }, { now: () => PUB + 60000 });
  const served = (await res.json()).meta.coverage.snapshot;
  check("selection: an assembled snapshot cites its procedure, and the public ranking shows it",
    p.result === "applied" && asm.selection.version === SELECTION_VERSION && served.policy_versions.selection === SELECTION_VERSION && served.content_hash === built.header.content_hash, { p, served });
}

// ---- 5. schema constraints ---------------------------------------------------------
{
  const cols = "snapshot_id, cohort_id, revision, snapshot_at, measure, max_observation_age_s, tie_policy, inclusion_policy_version, source_policy_version, netting_policy_version, arithmetic_version, builder_version, n_catalogued, n_eligible, n_ranked, n_withheld, n_excluded, n_pending, content_hash, status, created_at";
  const vals = (o = {}) => {
    const v = { snapshot_id: "s-x", cohort_id: "c", revision: 1, snapshot_at: T0, measure: "m", max: 60, tie: '{"a":1}', inc: "i", src: "s", net: "n", ar: "a", bv: "b", cat: 1, eli: 1, rk: 1, wh: 0, ex: 0, pe: 0, hash: "f".repeat(64), status: "building", created: T0, ...o };
    return [v.snapshot_id, v.cohort_id, v.revision, v.snapshot_at, v.measure, v.max, v.tie, v.inc, v.src, v.net, v.ar, v.bv, v.cat, v.eli, v.rk, v.wh, v.ex, v.pe, v.hash, v.status, v.created];
  };
  const ins = `INSERT INTO rank_snapshots (${cols}) VALUES (${cols.split(",").map(() => "?").join(",")})`;
  check("schema: header without a tie policy is rejected", sqlRejects(db, ins, ...vals({ tie: null })));
  check("schema: header without a policy version is rejected", sqlRejects(db, ins, ...vals({ net: null })));
  check("schema: header without snapshot time is rejected", sqlRejects(db, ins, ...vals({ snapshot_at: null })));
  check("schema: denominator that does not add up is rejected", sqlRejects(db, ins, ...vals({ cat: 2 })));
  check("schema: eligible ≠ ranked + withheld is rejected", sqlRejects(db, ins, ...vals({ eli: 0, rk: 1 })));
  check("schema: published without published_at is rejected", sqlRejects(db, ins, ...vals({ snapshot_id: "s-y", status: "published" })));
  db.db.prepare(ins).run(...vals({ snapshot_id: "s-b" }));
  const rowIns = "INSERT INTO rank_snapshot_rows (snapshot_id, subject_type, subject_id, row_status, rank, reason, cap_status, inputs) VALUES (?, 'asset', ?, ?, ?, ?, ?, 'null')";
  check("schema: rank on a non-computed cap is rejected", sqlRejects(db, rowIns, "s-b", "r1", "ranked", 1, null, "missing-fx"));
  check("schema: rank on a withheld row is rejected", sqlRejects(db, rowIns, "s-b", "r2", "withheld", 1, "stale-input", "computed"));
  check("schema: withheld row without a reason is rejected", sqlRejects(db, rowIns, "s-b", "r3", "withheld", null, null, null));
  check("schema: duplicate rank in one snapshot is rejected", !sqlRejects(db, rowIns, "s-b", "r4", "ranked", 1, null, "computed") && sqlRejects(db, rowIns, "s-b", "r5", "ranked", 1, null, "computed"));
}

// ---- 6. delisting after snapshot N ------------------------------------------------------
let N1;
{
  const inp = clone(archive.input);
  inp.snapshot_at = T1;
  for (const m of inp.members) for (const k of ["supply", "price", "fx"]) if (m[k]) m[k].observed_at = O1;
  inp.members.find((m) => m.subject_id === a(1)).decision = "tombstoned";
  inp.members.find((m) => m.subject_id === a(1)).reason = "delisted";
  const s = await buildSnapshot(inp);
  const r = await persistSnapshot(db, s, { now: "2026-12-01T00:05:00.000Z" });
  N1 = r.snapshot_id;
  const n = await loadSnapshot(db, N);
  const n1 = await loadSnapshot(db, N1);
  check("delisting: snapshot N unchanged and still ranks the asset", n.hash_verified && n.header.content_hash === archive.header.content_hash && n.rows.find((x) => x.subject_id === a(1)).rank === 2);
  const t = n1.rows.find((x) => x.subject_id === a(1));
  check("delisting: N+1 keeps the row as tombstoned, unranked", t.row_status === "tombstoned" && t.rank === null && t.reason === "delisted", t);
  check("delisting: N+1 counts the tombstone with the excluded; ranks stay dense", n1.header.n_excluded === 2 && n1.rows.filter((x) => x.rank).map((x) => x.rank).join() === "1,2,3,4,5");
}

// ---- 7. publication guard and current pointer -------------------------------------
{
  check("current: none-yet for an unknown cohort", (await currentSnapshot(db, "nobody")).state === "none-yet");
  const inp = clone(archive.input);
  inp.snapshot_at = "2026-12-02T00:00:00.000Z";
  inp.crawl = { complete: false, reason: "price crawl 412/500 pages" };
  const s = await buildSnapshot(inp);
  const r = await persistSnapshot(db, s, { now: "2026-12-02T00:05:00.000Z" });
  check("guard: incomplete crawl is stored but not published", r.status === "incomplete");
  const cur = await currentSnapshot(db, "fixture-fungibles", { now: "2026-12-02T06:00:00.000Z", budgetSeconds: 36 * 3600 });
  check("guard: current pointer still names the last complete snapshot, with its age", cur.snapshot_id === N1 && cur.age_seconds === 30 * 3600 && cur.state === "fresh", cur);
  const stale = await currentSnapshot(db, "fixture-fungibles", { now: "2026-12-03T00:00:00.000Z", budgetSeconds: 36 * 3600 });
  check("guard: older than the budget → stale", stale.state === "stale" && stale.snapshot_id === N1, stale);
  const row = await db.prepare("SELECT status, published_at, incomplete_reason FROM rank_snapshots WHERE snapshot_id = ?").bind(r.snapshot_id).first();
  check("guard: incomplete snapshot has no published_at and records why", row.published_at === null && row.incomplete_reason === "price crawl 412/500 pages", row);
  inp.crawl = { complete: true };
  const retry = await persistSnapshot(db, await buildSnapshot(inp), { now: "2026-12-02T01:00:00.000Z" });
  const link = await db.prepare("SELECT supersedes, revision FROM rank_snapshots WHERE snapshot_id = ?").bind(retry.snapshot_id).first();
  check("guard: a later complete build publishes as revision 2, linked to the incomplete attempt", retry.status === "published" && link.revision === 2 && link.supersedes === r.snapshot_id, link);
}

// ---- 8. late correction → restatement ------------------------------------------------
{
  const inp = clone(archive.input);
  inp.members.find((m) => m.subject_id === a(2)).supply.base = "12500000000000000000000000";
  const corrected = await buildSnapshot(inp);
  check("restate: refused without a note", (await restateSnapshot(db, N, corrected, {})).result === "rejected-missing-evidence");
  const r = await restateSnapshot(db, N, corrected, { note: "a(2) supply decimals corrected (#158)", now: "2026-12-04T00:00:00.000Z" });
  check("restate: new revision linked to the original", r.result === "applied" && r.supersedes === N, r);
  const orig = await loadSnapshot(db, N);
  const rev = await loadSnapshot(db, r.snapshot_id);
  check("restate: original retrievable, hash unchanged, status restated", orig.hash_verified && orig.header.content_hash === archive.header.content_hash && orig.header.status === "restated" && orig.header.superseded_by === r.snapshot_id);
  check("restate: revision carries the note and its own hash", rev.hash_verified && rev.header.restatement_note.includes("#158") && rev.header.revision === 2 && rev.header.content_hash !== orig.header.content_hash);
  const d = diffSnapshots(orig, rev);
  check("restate: diff names the corrected asset", d.rows.some((x) => x.subject === "asset:" + a(2)), d);
  check("restate: repeating the same restatement is a no-op", (await restateSnapshot(db, N, corrected, { note: "again" })).result === "no-op");
  check("restate: superseded_by cannot be rewritten", sqlRejects(db, "UPDATE rank_snapshots SET superseded_by = ? WHERE snapshot_id = ?", N1, N));
  const cur = await currentSnapshot(db, "fixture-fungibles", { now: "2026-12-04T00:00:00.000Z" });
  check("restate: current pointer unaffected by restating an older snapshot", cur.snapshot_at === "2026-12-02T00:00:00.000Z", cur);
}

// ---- 9. property test over generated universes --------------------------------------
{
  let seed = 165;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  let ok = true, permOk = true, detail = null;
  for (let u = 0; u < 60 && ok; u++) {
    const n = 1 + Math.floor(rnd() * 40);
    const members = [];
    for (let i = 0; i < n; i++) {
      const decision = pick(["eligible", "eligible", "eligible", "excluded", "pending", "tombstoned"]);
      const m = { subject_type: pick(["asset", "deployment"]), subject_id: "id-" + u + "-" + i, decision };
      if (decision === "eligible") {
        if (rnd() > 0.1) m.supply = { base: String(Math.floor(rnd() * 5) * 1000), decimals: pick([0, 3]), observed_at: "2026-11-29T23:00:00.000Z" };
        m.price = { amount: pick(["1", "1.0000001", "0.5", "2", "0.0000004"]), currency: "USD", observed_at: "2026-11-29T23:00:00.000Z" };
      }
      members.push(m);
    }
    const inp = { ...clone(archive.input), members };
    const s = await buildSnapshot(inp);
    try { assertInvariants(s.header, s.rows); } catch (e) { ok = false; detail = e.message; }
    const ranked = s.rows.filter((r) => r.rank !== null);
    for (let i = 1; i < ranked.length; i++) {
      const [x, y] = [ranked[i - 1], ranked[i]];
      const vx = Number(x.cap_value), vy = Number(y.cap_value);
      if (vx < vy || (x.cap_value === y.cap_value && x.subject_id > y.subject_id)) { ok = false; detail = { x, y }; }
    }
    const shuffled = { ...inp, members: [...members].sort(() => rnd() - 0.5) };
    if ((await buildSnapshot(shuffled)).header.content_hash !== s.header.content_hash) permOk = false;
  }
  check("property: 60 generated universes — dense unique ranks, non-increasing values, ties by subject_id, denominator holds", ok, detail);
  check("property: member order never changes the content hash", permOk);
}

// ---- 10. input validation ------------------------------------------------------------------
{
  const base = archive.input;
  check("validate: missing policy version throws", await rejects(buildSnapshot({ ...base, policies: { inclusion: "x", source: "y" } })));
  check("validate: missing crawl status throws", await rejects(buildSnapshot({ ...base, crawl: undefined })));
  check("validate: duplicate member throws", await rejects(buildSnapshot({ ...base, members: [base.members[0], base.members[0]] })));
  check("validate: unknown decision throws", await rejects(buildSnapshot({ ...base, members: [{ ...base.members[0], decision: "maybe" }] })));
  check("validate: bad snapshot time throws", await rejects(buildSnapshot({ ...base, snapshot_at: "yesterday" })));
}

// ---- 10b. publication reconciles with the stored observations (#589) ---------------------------------
{
  const rdb = new D1(path.join(root, "migrations"));
  const S = Date.parse("2026-12-05T00:00:00.000Z"), at = new Date(S).toISOString();
  const POL = { inclusion: "1.0.0", source: "1.0.0", netting: "1.0.0" };
  const E18 = "000000000000000000";
  const subj = (n) => ({ subject_type: "asset", subject_id: "ast_" + String(900 + n).padStart(26, "0") });
  const ev = (k, o = {}) => ({ source_id: "src:fixture", evidence_locator: `fixture:reconcile#${k}`, observed_at: S - 60000, ingested_at: S - 59000, status: "observed", ...o });
  const store = async (x, price, supply, o = {}) => ({
    p: await appendPrice(rdb, { subject: x, ...ev("p"), quote_currency: "USD", price, source_kind: "aggregator", ...(o.p || {}) }),
    s: await appendSupply(rdb, { subject: x, ...ev("s"), definition: "circulating", amount_base: supply + E18, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture", ...(o.s || {}) }),
  });
  const mem = (x, price, supply, refs, inputs = {}) => ({ ...x, decision: "eligible",
    price: { amount: price, currency: "USD", observed_at: new Date(S - 60000).toISOString() },
    supply: { base: supply + E18, decimals: 18, observed_at: new Date(S - 60000).toISOString() },
    inputs: { price_obs_id: refs?.p?.obs_id ?? null, supply_obs_id: refs?.s?.obs_id ?? null, ...inputs } });
  const build = (members, snapshot_at = at, complete = true) => buildSnapshot({ cohort_id: "fungible", snapshot_at, max_observation_age_s: 86400, policies: POL, crawl: complete ? { complete: true } : { complete: false, reason: "crawl timed out" }, members });
  const counts = () => rdb.db.prepare("SELECT (SELECT COUNT(*) FROM rank_snapshots) AS h, (SELECT COUNT(*) FROM rank_snapshot_rows) AS r").get();
  const NOWP = "2026-12-05T01:00:00.000Z";
  const refusedWith = async (p, reason, sid) => {
    const before = counts(); const r = await p; const after = counts();
    return r.result === "rejected-unreconciled" && before.h === after.h && before.r === after.r &&
      r.unreconciled.length === 1 && r.unreconciled[0].reason === reason && (!sid || r.unreconciled[0].subject_id === sid) ? r : null;
  };

  const [X, Y, Z] = [subj(1), subj(2), subj(3)];
  const rx = await store(X, "3", "100"), ry = await store(Y, "2", "50"), rz = await store(Z, "5", "10");

  // The study's example: a member declared at price 8 while its inputs cite stored price 3 and supply 100.
  const p8 = await refusedWith(persistChecked(rdb, await build([mem(X, "8", "100", rx), mem(Y, "2", "50", ry)]), { now: NOWP }), "value-mismatch", X.subject_id);
  check("publish: a ranked row whose cap does not follow from the cited observations is refused, nothing written", p8 && p8.unreconciled[0].cap_published === "800.000000" && p8.unreconciled[0].cap_recomputed === "300.000000", p8);
  check("publish: a row citing another subject's price is refused as foreign-subject",
    !!(await refusedWith(persistChecked(rdb, await build([mem(X, "2", "100", { p: ry.p, s: rx.s }), mem(Y, "2", "50", ry)]), { now: NOWP }), "foreign-subject", X.subject_id)));
  check("publish: a ranked row that cites nothing is refused as observation-not-found",
    !!(await refusedWith(persistChecked(rdb, await build([mem(X, "3", "100", null), mem(Y, "2", "50", ry)]), { now: NOWP }), "observation-not-found", X.subject_id)));
  check("publish: a row citing an id that is not stored is refused as observation-not-found",
    !!(await refusedWith(persistChecked(rdb, await build([mem(X, "3", "100", { p: { obs_id: "pob_missing" }, s: rx.s }), mem(Y, "2", "50", ry)]), { now: NOWP }), "observation-not-found")));
  // Netting has no contracted amounts until #164: a netted list excuses nothing.
  const net = await refusedWith(persistChecked(rdb, await build([mem(X, "3", "60", rx, { netted: [{ chain: "fixture-l2", reason: "bridged-representation" }] }), mem(Y, "2", "50", ry)]), { now: NOWP }), "value-mismatch", X.subject_id);
  check("publish: a netted row whose cited supply is the gross supply is refused, its netting list reported", net && net.unreconciled[0].netting.length === 1, net);

  const good = await build([mem(X, "3", "100", rx), mem(Y, "2", "50", ry), mem(Z, "5", "10", rz)]);
  const ok = await persistChecked(rdb, good, { now: NOWP });
  check("publish: rows that reconcile are published", ok.result === "applied" && ok.status === "published", ok);
  check("publish: the identical rebuild is still a no-op", (await persistChecked(rdb, await build([mem(X, "3", "100", rx), mem(Y, "2", "50", ry), mem(Z, "5", "10", rz)]), { now: NOWP })).result === "no-op");
  const inc = await persistChecked(rdb, await build([mem(X, "8", "100", rx)], new Date(S + 2000).toISOString(), false), { now: NOWP });
  check("publish: an incomplete build is stored as incomplete, never public, and not reconciled", inc.result === "applied" && inc.status === "incomplete", inc);
  const off = await persistChecked(rdb, await build([mem(X, "8", "100", rx)], new Date(S + 3000).toISOString()), { now: NOWP, reconcile: false });
  check("publish: reconcile:false is an explicit opt-out (fixtures with unstored inputs)", off.result === "applied", off);

  // Restatement: a corrected value must cite a stored restated observation.
  const badRestate = await refusedWith(restateChecked(rdb, ok.snapshot_id, await build([mem(X, "3", "120", rx), mem(Y, "2", "50", ry), mem(Z, "5", "10", rz)]), { note: "correction crq_fixture: X supply", now: "2026-12-05T02:00:00.000Z" }), "value-mismatch", X.subject_id);
  check("restate: a corrected supply that cites the old observation is refused, nothing written", !!badRestate, badRestate);
  const sx2 = await appendSupply(rdb, { subject: X, ...ev("s2", { ingested_at: S + 3600000 }), definition: "circulating", amount_base: "120" + E18, decimals: 18, units: "token", attribution: "third_party_computed", methodology_ref: "fixture", supersedes: rx.s.obs_id });
  const goodRestate = await restateChecked(rdb, ok.snapshot_id, await build([mem(X, "3", "120", { p: rx.p, s: sx2 }), mem(Y, "2", "50", ry), mem(Z, "5", "10", rz)]), { note: "correction crq_fixture: X supply", now: "2026-12-05T02:00:00.000Z" });
  check("restate: a corrected supply citing the stored restated observation is applied", goodRestate.result === "applied" && goodRestate.supersedes === ok.snapshot_id, goodRestate);

  // #164 per-leg contract (owner decision 15 Dec 2026): amounted legs are subtracted from the cited gross.
  {
    const N = subj(50), Q = subj(51);
    const rn = await store(N, "3", "100"), rq = await store(Q, "2", "10");
    const leg = async (k, amount, o = {}, subject = N) => {
      const row = { subject, ...ev("leg-" + k, o.ev || {}), definition: "circulating", amount_base: amount, decimals: o.decimals ?? 18, units: "token", attribution: "chain_derived", methodology_ref: "fixture", chain_ref: o.chain ?? "eip155:10", block_ref: "1" };
      return { ...(await appendSupply(rdb, row)), amount_base: row.amount_base, decimals: row.decimals, chain_ref: row.chain_ref };
    };
    const l40 = await leg("a", "40" + E18);
    const l5 = await leg("b", "5000000", { decimals: 6, chain: "eip155:8453" });
    const e = (o, x = {}) => ({ supply_obs_id: o.obs_id, amount_base: o.amount_base, decimals: o.decimals, chain: o.chain_ref, reason: "bridged-representation", ...x });
    const T = (k) => new Date(S + 10000 + k).toISOString();
    const b1 = await build([mem(N, "3", "60", rn, { netted: [e(l40)] }), mem(Q, "2", "10", rq)], T(1));
    const ws = buildWorksheet({ header: b1.header, rows: b1.rows, observations: await loadCitedObservations(rdb, b1.rows) });
    const wn = ws.rows.find((x) => x.subject_id === N.subject_id);
    check("#164: gross 100 minus an amounted 40 leg reconciles at cap 180, with the leg loaded from its own observation",
      wn.reconciled === true && wn.netting_applied?.counted_base === "60" + E18 && wn.netting_applied.legs[0].supply_obs_id === l40.obs_id && wn.netting_applied.legs[0].chain === "eip155:10" && !!wn.netting_applied.legs[0].observed_at, wn);
    const pub = await persistChecked(rdb, b1, { now: NOWP });
    check("#164: a netted row with amounted legs is published (no longer refused)", pub.result === "applied" && pub.status === "published", pub);
    const b2 = await build([mem(N, "3", "55", rn, { netted: [e(l40), e(l5)] }), mem(Q, "2", "10", rq)], T(2));
    check("#164: legs at different decimals are netted exactly at the larger scale (100 − 40 − 5 = 55)", (await persistChecked(rdb, b2, { now: NOWP })).result === "applied");
    const b3 = await build([mem(N, "3", "60", rn, { netted: [e(l40), e(l5, { counted: true })] }), mem(Q, "2", "10", rq)], T(3));
    check("#164: a leg marked counted:true is listed but not subtracted", (await persistChecked(rdb, b3, { now: NOWP })).result === "applied");
    const refuse = async (k, netted, reason, supply = "60") => !!(await refusedWith(persistChecked(rdb, await build([mem(N, "3", supply, rn, { netted }), mem(Q, "2", "10", rq)], T(k)), { now: NOWP }), reason, N.subject_id));
    check("#164: the right cap over the wrong (gross) leg-free supply is still value-mismatch", await refuse(10, [e(l40)], "value-mismatch", "100"));
    check("#164: an uncounted entry without an amount beside an amounted one → netting-incomplete", await refuse(11, [e(l40), { chain: "eip155:8453", reason: "wrapped" }], "netting-incomplete"));
    check("#164: a leg citing an unstored observation → netting-leg-not-found", await refuse(12, [e(l40, { supply_obs_id: "sob_missing" })], "netting-leg-not-found"));
    const fq = await leg("q", "40" + E18, {}, Q);
    check("#164: a leg observation of another subject → netting-foreign-subject", await refuse(13, [e(fq)], "netting-foreign-subject"));
    check("#164: an entry amount that differs from its observation → netting-amount-mismatch", await refuse(14, [e(l40, { amount_base: "30" + E18 })], "netting-amount-mismatch", "70"));
    check("#164: an entry chain that differs from the observation's chain_ref → netting-amount-mismatch", await refuse(15, [e(l40, { chain: "eip155:137" })], "netting-amount-mismatch"));
    const late = await leg("late", "40" + E18, { ev: { observed_at: S + 86400000, ingested_at: S + 86400001 } });
    check("#164: a leg observed after snapshot_at → netting-leg-after-snapshot", await refuse(16, [e(late)], "netting-leg-after-snapshot"));
    check("#164: the same leg cited twice → netting-duplicate-leg", await refuse(17, [e(l40), e(l40)], "netting-duplicate-leg", "20"));
    check("#164: the gross observation cited as a leg → netting-duplicate-leg", await refuse(18, [e({ obs_id: rn.s.obs_id, amount_base: "100" + E18, decimals: 18, chain_ref: null }, { chain: null })], "netting-duplicate-leg"));
    const huge = await leg("huge", "100" + E18);
    check("#164: legs that leave nothing → netting-exceeds-supply", await refuse(19, [e(huge)], "netting-exceeds-supply"));
  }

  // More cited ids than one statement may bind: loaded in chunks.
  const many = [];
  for (let i = 0; i < 120; i++) { const x = subj(100 + i); many.push(mem(x, "1", String(1 + i), await store(x, "1", String(1 + i)))); }
  const loaded = await loadCitedObservations(rdb, (await build(many, new Date(S + 1000).toISOString())).rows);
  check("loadCitedObservations: 120 prices and 120 supplies load across statements of at most 90 ids", loaded.price.size === 120 && loaded.supply.size === 120 && loaded.fx.size === 0, [loaded.price.size, loaded.supply.size, loaded.fx.size]);
  const big = await persistChecked(rdb, await build(many, new Date(S + 1000).toISOString()), { now: NOWP });
  check("publish: a 120-row snapshot that reconciles is published, every row ranked", big.result === "applied" && big.status === "published" &&
    rdb.db.prepare("SELECT COUNT(*) AS n FROM rank_snapshot_rows WHERE snapshot_id = ? AND row_status = 'ranked'").get(big.snapshot_id).n === 120, big);
}

// ---- 11. contract document (#589) --------------------------------------------------------------
{
  const doc = readFileSync(path.join(root, "docs/data-contracts/capitalization.md"), "utf8");
  check("contract: an undated input is withheld as stale-input, null included", /\*\*Undated inputs \(#589\)\.\*\*/.test(doc) && /missing or `null` `observed_at` on any one of them withholds the row as `stale-input`/.test(doc));
  check("contract: persist and restate refuse a build that no longer matches its hash", /`rejected-integrity` \(#589\)/.test(doc) && doc.includes('`check: "invariants"`') && doc.includes('`check: "content-hash"`') && /writes no header and no rows/.test(doc));
  check("contract: replay compares the rebuild and the stored rows", ["`rebuild_match`", "`rows_consistent`", "`stored_hash`", "`header_missing`", "as JSON text"].every((w) => doc.includes(w)));
  check("contract: reconciliation reasons, the netting rule and the publication gate are stated",
    ["`observation-not-found`", "`foreign-subject`", "`value-mismatch`", "`reconcileSnapshot`", "`netting-incomplete`", "`netting-exceeds-supply`", "`NETTING_CONTRACT_VERSION`"].every((w) => doc.includes(w)) && /\*\*Netted rows\.\*\*/.test(doc) &&
    /\*\*A condition of publication \(#589\)\.\*\*[^\n]*`rejected-unreconciled`[^\n]*`reconcile: false`/.test(doc));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
