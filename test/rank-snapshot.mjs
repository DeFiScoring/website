// Rank snapshots (#165): builder, frozen storage, restatement and replay.
// Synthetic universe only.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import {
  TIE_POLICY, WITHHELD_REASONS, buildSnapshot, persistSnapshot, restateSnapshot, loadSnapshot,
  currentSnapshot, replaySnapshot, diffSnapshots, assertInvariants, canonicalJson,
} from "../worker/lib/rank-snapshot.js";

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

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
