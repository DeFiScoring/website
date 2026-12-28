/* Crosswalk findings, run ledger and coverage summary (#154, migration 0058).
 * Standalone: `node test/crosswalk-store.mjs`. Synthetic listings only; no network.
 */
import { D1 } from "./d1.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mintId } from "../worker/lib/ids.js";
import { createAsset, addDeployment, addMapping, closeRow } from "../worker/lib/registry.js";
import { reconcile } from "../worker/lib/reconcile.js";
import { handleV1Coverage } from "../worker/handlers/v1/coverage.js";
import { recordRun, priorFor, closeFinding, openFindings, coverageSummary, storeAvailable } from "../worker/lib/crosswalk-store.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = path.join(root, "migrations");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
async function rejects(fn, re) { try { await fn(); return false; } catch (e) { return re.test(String(e.message || e)) || re.test(String(e.code)); } }
let net = 0; globalThis.fetch = async () => { net++; throw new Error("no network"); };

const T0 = 1764000000000, DAY = 86400000;
const prov = (t, k) => ({ sourceRef: "steward", observedAt: t, recordedAt: t + 1000, recordedBy: "steward:fixture", evidenceLocator: `fixture:xws#${k}`, evidenceHash: null });

/* Capture every SQL statement the store sends, to prove it writes no registry_* table. */
function capturing(db) {
  const sql = [];
  return {
    sql,
    prepare: (s) => { sql.push(s); return db.prepare(s); },
    batch: (stmts) => db.batch(stmts),
    exec: (s) => db.exec(s),
  };
}
const mappingsHash = async (db) => createHash("sha256").update(JSON.stringify((await db.prepare("SELECT * FROM registry_identifier_mappings ORDER BY id").all()).results)).digest("hex");
const count = async (db, sql, ...b) => (await db.prepare(sql).bind(...b).first()).n;

/* ---------- 1. migration 0058 is additive ---------- */
const sql0058 = fs.readFileSync(path.join(MIGRATIONS, "0058_crosswalk_findings.sql"), "utf8");
check("0058 creates only new tables, alters and drops nothing", /CREATE TABLE IF NOT EXISTS crosswalk_runs/.test(sql0058) && /CREATE TABLE IF NOT EXISTS crosswalk_findings/.test(sql0058) && !/\bALTER\b|\bDROP\b/i.test(sql0058.replace(/^--.*$/gm, "")));
check("0058 touches no registry_* table", !/registry_\w+/.test(sql0058.replace(/^--.*$/gm, "")));

const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), "xws-old-"));
for (const f of fs.readdirSync(MIGRATIONS)) if (f.endsWith(".sql") && f < "0058") fs.copyFileSync(path.join(MIGRATIONS, f), path.join(oldDir, f));
const oldDb = new D1(oldDir);
check("old schema: store reports itself unavailable", (await storeAvailable(oldDb)) === false);
const oldCov = await coverageSummary(oldDb, { asOf: T0 });
check("old schema: coverage summary still answers from the registry alone", oldCov.store === "unavailable" && oldCov.reconciles === true && oldCov.registry.deployments === 0, oldCov);
const oldListing = [{ provider: "provider-a", observedAt: T0, run: { ok: true, pagesExpected: 1, pagesReceived: 1 }, items: [] }];
const oldRec = await recordRun(oldDb, { runId: "old-1", result: reconcile(oldListing, { deployments: [], mappings: [] }), listings: oldListing, recordedAt: T0 + 1, recordedBy: "job:old" });
check("old schema: recordRun answers unavailable and writes nothing", oldRec.status === "unavailable" && (await openFindings(oldDb)).status === "unavailable", oldRec);
check("old schema: priorFor gives an empty prior", JSON.stringify(await priorFor(oldDb, ["provider-a"])) === JSON.stringify({ missing: {}, openFindingKeys: [] }));
fs.rmSync(oldDir, { recursive: true, force: true });

/* ---------- registry fixture: duplicate tickers on three chains ---------- */
const db = new D1(MIGRATIONS);
check("new schema: store available", await storeAvailable(db));
const [A, B, C, D] = [mintId("asset"), mintId("asset"), mintId("asset"), mintId("asset")];
for (const [i, id] of [A, B, C, D].entries()) await createAsset(db, { id, validFrom: T0 }, prov(T0, `a${i}`), { reason: "fixture", eventKey: `xws:a${i}` });
const KEYS = {
  A1: "eip155:990001/erc20:0x" + "a".repeat(40),
  A2: "eip155:990002/erc20:0x" + "1".repeat(40),   // A's second deployment, other chain
  B: "eip155:990001/erc20:0x" + "b".repeat(40),    // B shares A's ticker "USDX"
  C: "eip155:990002/erc20:0x" + "c".repeat(40),
  D: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:So11111111111111111111111111111111111111112",
  NEW: "eip155:990001/erc20:0x" + "e".repeat(40),  // not in the registry
};
const parts = (k) => { const [chain, asset] = k.split("/"); const [cn, cr] = chain.split(":"); const [an, ar] = asset.split(":"); return { chainNamespace: cn, chainReference: cr, assetNamespace: an, assetReference: ar }; };
const depIds = {};
for (const [k, asset, dec] of [["A1", A, 6], ["A2", A, 6], ["B", B, 6], ["C", C, 8], ["D", D, 9]]) {
  depIds[k] = mintId("deployment");
  const r = await addDeployment(db, { id: depIds[k], assetId: asset, ...parts(KEYS[k]), decimals: dec, validFrom: T0 }, prov(T0, `d${k}`), { reason: "fixture", eventKey: `xws:d${k}` });
  if (r.status !== "applied") console.log("deployment", k, r);
}
const registryView = async () => ({
  deployments: (await db.prepare("SELECT id, natural_key, asset_id, decimals FROM registry_deployments ORDER BY id").all()).results,
  mappings: (await db.prepare("SELECT provider, provider_id_kind, provider_id, subject_id, state FROM registry_identifier_mappings WHERE state <> 'closed' ORDER BY id").all()).results,
});
await addMapping(db, { provider: "provider-a", providerId: "pa-usdx-1", subjectId: A, method: "contract-exact", validFrom: T0 + DAY }, prov(T0 + DAY, "m1"), { reason: "fixture", eventKey: "xws:m1" });
await addMapping(db, { provider: "provider-a", providerId: "pa-usdx-2", subjectId: B, method: "contract-exact", validFrom: T0 + DAY }, prov(T0 + DAY, "m2"), { reason: "fixture", eventKey: "xws:m2" });
await addMapping(db, { provider: "provider-b", providerId: "pb-c", subjectId: C, method: "contract-exact", validFrom: T0 + DAY }, prov(T0 + DAY, "m3"), { reason: "fixture", eventKey: "xws:m3" });

const ok = { ok: true, timedOut: false, pagesExpected: 1, pagesReceived: 1 };
const partialRun = { ok: true, timedOut: false, pagesExpected: 3, pagesReceived: 1 };
const listingA = (t, extra = []) => ({ provider: "provider-a", observedAt: t, run: ok, items: [
  { providerId: "pa-usdx-1", providerIdKind: "asset", ticker: "USDX", deployments: [{ ...parts(KEYS.A1), decimals: 6 }] },
  // same ticker, different asset: never merged, never a conflict on ticker
  { providerId: "pa-usdx-2", providerIdKind: "asset", ticker: "USDX", deployments: [{ ...parts(KEYS.B), decimals: 18 }] },
  ...extra,
] });
const listingB = (t, items) => ({ provider: "provider-b", observedAt: t, run: ok, items });

const store = capturing(db);
const before = await mappingsHash(db);

/* ---------- 2. a complete run opens findings with both sides ---------- */
const t1 = T0 + 2 * DAY;
const L1 = [listingA(t1, [{ providerId: "pa-new", providerIdKind: "asset", ticker: "USDX", deployments: [parts(KEYS.NEW)] }]),
  listingB(t1, [{ providerId: "pb-c", providerIdKind: "asset", ticker: "CCC", deployments: [parts(KEYS.C)] },
    // provider-b lists A's contract under its own id while claiming it is B (cross-provider conflict below)
    { providerId: "pb-a", providerIdKind: "asset", ticker: "USDX", deployments: [parts(KEYS.A1)] }])];
const r1 = reconcile(L1, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
const w1 = await recordRun(store, { runId: "run-1", result: r1, listings: L1, recordedAt: t1 + 1000, recordedBy: "job:reconcile-1" });
check("run 1 applied; one ledger row per provider", w1.status === "applied" && w1.runs.length === 2, w1);
const types1 = (await openFindings(db)).findings.map((f) => f.type).sort();
check("run 1 stores a decimals divergence and a new candidate", types1.includes("attribute-divergence") && types1.includes("new-candidate"), types1);
const div = (await openFindings(db)).findings.find((f) => f.type === "attribute-divergence");
check("each finding keeps both sides' values and sources", div.sides.length === 2 && div.sides.some((s) => s.source === "registry" && s.value === "6") && div.sides.some((s) => s.source === "provider-a" && s.value === "18"), div);
check("each finding carries observed_at from the listing and a 64-hex dedupe key", div.observed_at === t1 && /^[0-9a-f]{64}$/.test(div.dedupe_key), div);
const nc = (await openFindings(db)).findings.find((f) => f.type === "new-candidate");
check("a new candidate is keyed by contract; the ticker is carried, never matched", nc.subject_key === KEYS.NEW && nc.sides[0].ticker === "USDX" && nc.subjects.length === 0, nc);
check("duplicate tickers on different contracts raise no conflict", !(await openFindings(db)).findings.some((f) => f.type === "mapping-conflict" && f.provider === "provider-a"));
const run1 = await db.prepare("SELECT * FROM crosswalk_runs WHERE run_id = 'run-1' AND provider = 'provider-a'").first();
check("ledger row keeps the listing's evidence hash, status and counts", run1.status === "complete" && /^[0-9a-f]{64}$/.test(run1.evidence_hash) && run1.evidence_locator.startsWith("provider-listing:provider-a@") && run1.items_listed === 3 && run1.findings_opened >= 2, run1);

/* ---------- 3. replay ---------- */
const nF = await count(db, "SELECT COUNT(*) AS n FROM crosswalk_findings");
const w1b = await recordRun(store, { runId: "run-1", result: r1, listings: L1, recordedAt: t1 + 5000, recordedBy: "job:reconcile-1" });
check("replaying a run id is a no-op", w1b.status === "no-op" && (await count(db, "SELECT COUNT(*) AS n FROM crosswalk_findings")) === nF && (await count(db, "SELECT COUNT(*) AS n FROM crosswalk_runs")) === 2, w1b);
const w1c = await recordRun(store, { runId: "run-1", result: reconcile([L1[0]], await registryView()), listings: [L1[0]], recordedAt: t1 + 6000, recordedBy: "job:x" });
check("a run id reused with other providers is refused", w1c.status === "rejected-conflict", w1c);

/* ---------- 4. same listing in a new run: re-observed, not duplicated ---------- */
const t2 = T0 + 3 * DAY;
const L2 = [listingA(t2, [{ providerId: "pa-new", providerIdKind: "asset", ticker: "USDX", deployments: [parts(KEYS.NEW)] }]), listingB(t2, L1[1].items)];
const r2 = reconcile(L2, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
const w2 = await recordRun(store, { runId: "run-2", result: r2, listings: L2, recordedAt: t2 + 1000, recordedBy: "job:reconcile-2" });
check("a new run with the same findings re-observes them and opens none", w2.status === "applied" && w2.opened === 0 && w2.reobserved === r2.findings.length && (await count(db, "SELECT COUNT(*) AS n FROM crosswalk_findings")) === nF, w2);
const div2 = await db.prepare("SELECT * FROM crosswalk_findings WHERE id = ?").bind(div.id).first();
check("re-observation moves last_run_id and last_observed_at only", div2.last_run_id === "run-2" && div2.last_observed_at === t2 && div2.first_run_id === "run-1" && div2.observed_at === t1, div2);

/* ---------- 5. the prior-dedupe guard ---------- */
const rStale = reconcile(L2, await registryView(), { openFindingKeys: r2.findings.map((f) => f.dedupe_key) });
check("a result computed against earlier open keys is refused", await rejects(() => recordRun(store, { runId: "run-x", result: rStale, listings: L2, recordedAt: t2 + 2000, recordedBy: "job:x" }), /PRIOR_DEDUPE/));

/* ---------- 6. a partial run clears nothing and changes no mapping ---------- */
const t3 = T0 + 4 * DAY;
const L3 = [{ ...listingA(t3), run: partialRun, items: [] }, { ...listingB(t3, []), run: { ok: false } }];
const r3 = reconcile(L3, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
const openBefore = (await openFindings(db)).findings.length;
const w3 = await recordRun(store, { runId: "run-3", result: r3, listings: L3, recordedAt: t3 + 1000, recordedBy: "job:reconcile-3" });
check("partial and unavailable runs are recorded with their status", w3.status === "applied" && w3.runs.map((r) => r.status).join(",") === "partial,unavailable", w3);
check("a partial or failed run clears no finding", w3.cleared === 0 && (await openFindings(db)).findings.length === openBefore, w3);
check("the mapping table is byte-identical after every store write so far", (await mappingsHash(db)) === before);
check("the store sent no statement that writes a registry_* table", !store.sql.some((s) => /\b(INSERT|UPDATE|DELETE)\b[\s\S]*\bregistry_/i.test(s)), store.sql.filter((s) => /registry_/.test(s)));
check("CHECK: a non-complete ledger row with cleared findings is refused", await rejects(() => db.prepare(
  "INSERT INTO crosswalk_runs (run_id, provider, status, reconcile_version, items_listed, findings_opened, findings_reobserved, findings_suppressed, findings_cleared, observed_at, recorded_at, recorded_by, evidence_locator) VALUES ('x','provider-a','partial','1.0.0',0,0,0,0,1,1,1,'job','loc')").run(), /CHECK/));

/* ---------- 7. a complete run without the finding clears it ---------- */
const t4 = T0 + 5 * DAY;
const L4 = [listingA(t4), listingB(t4, L1[1].items)]; // pa-new is gone from provider-a
const r4 = reconcile(L4, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
const w4 = await recordRun(store, { runId: "run-4", result: r4, listings: L4, recordedAt: t4 + 1000, recordedBy: "job:reconcile-4" });
const ncRow = await db.prepare("SELECT * FROM crosswalk_findings WHERE id = ?").bind(nc.id).first();
check("a complete run that no longer reports a finding clears it, naming the run", w4.cleared >= 1 && ncRow.state === "cleared" && ncRow.closed_run_id === "run-4" && ncRow.closed_at === t4 + 1000, { w4, ncRow });
check("a cleared row is frozen", await rejects(() => db.prepare("UPDATE crosswalk_findings SET state = 'open', closed_at = NULL, closed_by = NULL, close_reason = NULL, closed_run_id = NULL WHERE id = ?").bind(nc.id).run(), /immutable/));
check("findings are never deleted", await rejects(() => db.prepare("DELETE FROM crosswalk_findings WHERE id = ?").bind(nc.id).run(), /never deleted/));
check("the ledger is append-only", await rejects(() => db.prepare("UPDATE crosswalk_runs SET status = 'complete' WHERE run_id = 'run-3'").run(), /append-only/) && await rejects(() => db.prepare("DELETE FROM crosswalk_runs").run(), /append-only/));

/* ---------- 8. recurrence after clear opens a new occurrence ---------- */
const t5 = T0 + 6 * DAY;
const L5 = [listingA(t5, [{ providerId: "pa-new", providerIdKind: "asset", ticker: "USDX", deployments: [parts(KEYS.NEW)] }]), listingB(t5, L1[1].items)];
const r5 = reconcile(L5, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
await recordRun(store, { runId: "run-5", result: r5, listings: L5, recordedAt: t5 + 1000, recordedBy: "job:reconcile-5" });
const occ = (await db.prepare("SELECT id, state, first_run_id FROM crosswalk_findings WHERE dedupe_key = ? ORDER BY id").bind(nc.dedupe_key).all()).results;
check("a recurring cleared finding is a new open occurrence; the old row stays", occ.length === 2 && occ[0].state === "cleared" && occ[1].state === "open" && occ[1].first_run_id === "run-5", occ);
check("unique index: two open rows for one key are refused", await rejects(() => db.prepare(
  "INSERT INTO crosswalk_findings (dedupe_key, finding_type, provider, subject_key, sides_json, reconcile_version, observed_at, first_run_id, recorded_at, recorded_by, last_run_id, last_observed_at) SELECT dedupe_key, finding_type, provider, subject_key, sides_json, reconcile_version, observed_at, 'r', 1, 'job', 'r', observed_at FROM crosswalk_findings WHERE id = ?").bind(occ[1].id).run(), /UNIQUE/));

/* ---------- 9. steward close; dismissed findings stay dismissed ---------- */
check("closeFinding needs a steward", await rejects(() => closeFinding(db, { id: occ[1].id, state: "dismissed", steward: "job:x", reason: "r", at: t5 + 2000 }), /steward/));
check("closeFinding needs a reason", await rejects(() => closeFinding(db, { id: occ[1].id, state: "dismissed", steward: "steward:alice", reason: " ", at: t5 + 2000 }), /reason/));
check("closeFinding cannot set cleared (runs only)", await rejects(() => closeFinding(db, { id: occ[1].id, state: "cleared", steward: "steward:alice", reason: "r", at: t5 + 2000 }), /state/));
const before9 = await mappingsHash(db);
const cf = await closeFinding(db, { id: occ[1].id, state: "dismissed", steward: "steward:alice", reason: "test contract, not an asset", at: t5 + 2000 });
check("a steward dismisses an open finding; no mapping changes", cf.status === "applied" && (await mappingsHash(db)) === before9, cf);
check("closing a closed finding is a conflict", (await closeFinding(db, { id: occ[1].id, state: "accepted", steward: "steward:bob", reason: "r", at: t5 + 3000 })).status === "rejected-conflict");
const t6 = T0 + 7 * DAY;
const L6 = [listingA(t6, [{ providerId: "pa-new", providerIdKind: "asset", ticker: "USDX", deployments: [parts(KEYS.NEW)] }]), listingB(t6, L1[1].items)];
const w6 = await recordRun(store, { runId: "run-6", result: reconcile(L6, await registryView(), await priorFor(db, ["provider-a", "provider-b"])), listings: L6, recordedAt: t6 + 1000, recordedBy: "job:reconcile-6" });
check("a dismissed finding is suppressed on recurrence, not reopened", w6.suppressed === 1 && (await count(db, "SELECT COUNT(*) AS n FROM crosswalk_findings WHERE dedupe_key = ?", nc.dedupe_key)) === 2, w6);
check("the ledger records the suppression", (await db.prepare("SELECT findings_suppressed AS n FROM crosswalk_runs WHERE run_id = 'run-6' AND provider = 'provider-a'").first()).n === 1);

/* ---------- 10. cross-provider findings clear only when every provider ran complete ---------- */
const conflictMap = await addMapping(db, { provider: "provider-b", providerId: "pb-a", subjectId: B, method: "steward", validFrom: T0 + DAY }, prov(T0 + 7 * DAY, "m4"), { reason: "fixture: wrong mapping", eventKey: "xws:m4" });
const t7 = T0 + 8 * DAY;
const L7 = [listingA(t7), listingB(t7, L1[1].items)];
const r7 = reconcile(L7, await registryView(), await priorFor(db, ["provider-a", "provider-b"]));
await recordRun(store, { runId: "run-7", result: r7, listings: L7, recordedAt: t7 + 1000, recordedBy: "job:reconcile-7" });
const cross = (await openFindings(db)).findings.find((f) => f.type === "mapping-conflict" && f.provider.includes("+"));
check("a cross-provider conflict is stored with both providers and the subjects it blocks", conflictMap.status === "applied" && cross && cross.provider === "provider-a+provider-b" && cross.subjects.includes(A) && cross.subjects.includes(B), { conflictMap, cross, f: r7.findings.map((f) => [f.type, f.provider]) });
const t8 = T0 + 9 * DAY;
const L8 = [listingA(t8)]; // only provider-a ran
const r8 = reconcile(L8, await registryView(), await priorFor(db, ["provider-a"]));
await recordRun(store, { runId: "run-8", result: r8, listings: L8, recordedAt: t8 + 1000, recordedBy: "job:reconcile-8" });
check("a cross-provider finding stays open when only one of its providers ran", (await db.prepare("SELECT state FROM crosswalk_findings WHERE id = ?").bind(cross.id).first()).state === "open");
check("openFindings filters by provider, including cross-provider rows", (await openFindings(db, { provider: "provider-b" })).findings.some((f) => f.id === cross.id) && !(await openFindings(db, { provider: "provider-b" })).findings.some((f) => f.provider === "provider-a"));

/* ---------- 11. delisting counters survive partial runs through the ledger ---------- */
const dbD = new D1(MIGRATIONS);
const [E] = [mintId("asset")];
await createAsset(dbD, { id: E, validFrom: T0 }, prov(T0, "e"), { reason: "fixture", eventKey: "xwd:e" });
const depE = mintId("deployment");
await addDeployment(dbD, { id: depE, assetId: E, ...parts(KEYS.A1), decimals: 6, validFrom: T0 }, prov(T0, "de"), { reason: "fixture", eventKey: "xwd:de" });
await addMapping(dbD, { provider: "provider-a", providerId: "pa-e", subjectId: E, method: "contract-exact", validFrom: T0 }, prov(T0, "me"), { reason: "fixture", eventKey: "xwd:me" });
const regD = { deployments: [{ id: depE, natural_key: KEYS.A1, asset_id: E, decimals: 6 }], mappings: [{ provider: "provider-a", provider_id_kind: "asset", provider_id: "pa-e", subject_id: E, state: "current" }] };
const other = { providerId: "pa-other", providerIdKind: "asset", deployments: [parts(KEYS.NEW)] };
const seq = [["d1", ok], ["d2", partialRun], ["d3", ok]];
const delisted = [];
for (const [i, [id, run]] of seq.entries()) {
  const L = [{ provider: "provider-a", observedAt: T0 + (i + 1) * DAY, run, items: run === ok ? [other] : [] }];
  const r = reconcile(L, regD, await priorFor(dbD, ["provider-a"]));
  await recordRun(dbD, { runId: id, result: r, listings: L, recordedAt: T0 + (i + 1) * DAY + 1, recordedBy: "job:d" });
  delisted.push(r.findings.some((f) => f.type === "delisted-at-provider"));
}
const missingAfterPartial = JSON.parse((await dbD.prepare("SELECT missing_json FROM crosswalk_runs WHERE run_id = 'd2'").first()).missing_json);
check("a partial run carries the delisting counter unchanged in the ledger", missingAfterPartial["provider-a|asset|pa-e"] === 1, missingAfterPartial);
check("delisting needs two complete runs; the partial run between them neither counts nor resets", delisted.join() === "false,false,true", delisted);
check("the delisting finding is a report: the mapping stays current", (await dbD.prepare("SELECT state FROM registry_identifier_mappings WHERE provider_id = 'pa-e'").first()).state === "current");

/* ---------- 12. coverage summary reconciles to registry totals ---------- */
const cov = await coverageSummary(db, { asOf: t8 + 2000 });
const pa = cov.providers["provider-a"], pb = cov.providers["provider-b"];
check("coverage reconciles for every provider and chain", cov.reconciles === true, cov);
check("registry totals per chain: 990001 has 2, 990002 has 2, solana has 1", cov.registry.by_chain["eip155:990001"] === 2 && cov.registry.by_chain["eip155:990002"] === 2 && cov.registry.by_chain["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] === 1 && cov.registry.deployments === 5, cov.registry);
check("provider-a: an asset mapping covers both of its deployments on two chains", pa.by_chain["eip155:990002"].mapped === 1 && pa.by_chain["eip155:990001"].mapped === 2 && pa.totals.mapped === 3 && pa.totals.unmapped === 2, pa);
check("provider-b: per-chain mapped + disputed + unmapped equals the registry total", Object.entries(pb.by_chain).every(([c, x]) => x.mapped + x.disputed + x.unmapped === cov.registry.by_chain[c]), pb);
check("coverage names each provider's last run and its open findings", pa.last_run?.run_id === "run-8" && pa.last_run.status === "complete" && pb.last_run?.run_id === "run-7" && (pa.open_findings["mapping-conflict"] || 0) >= 1, { pa: pa.last_run, pb: pb.last_run, o: pa.open_findings });
const covEarly = await coverageSummary(db, { asOf: T0 + DAY / 2 });
check("as of before any mapping or run, no provider is listed and the registry total stands", covEarly.reconciles && Object.keys(covEarly.providers).length === 0 && covEarly.registry.deployments === 5, covEarly);
const covGap = await coverageSummary(db, { asOf: T0 + DAY + 5000, knownAt: t1 });
check("a provider with mappings but no run yet is listed with last_run null", covGap.providers["provider-a"]?.last_run === null && covGap.providers["provider-a"].totals.mapped === 3 && covGap.reconciles, covGap.providers["provider-a"]);
const covKnown = await coverageSummary(db, { asOf: t8 + 2000, knownAt: t3 + 1000 });
check("known-at selects the ledger as it stood then (run-3, partial)", covKnown.providers["provider-a"].last_run?.run_id === "run-3" && covKnown.providers["provider-a"].last_run.status === "partial", covKnown.providers["provider-a"].last_run);
check("known-at restores findings later cleared", covKnown.providers["provider-a"].open_findings["new-candidate"] === 1, covKnown.providers["provider-a"].open_findings);
const mapRow = await db.prepare("SELECT id FROM registry_identifier_mappings WHERE provider = 'provider-b' AND provider_id = 'pb-c'").first();
await closeRow(db, "registry_identifier_mappings", mapRow.id, { validTo: t8 }, prov(t8, "close"), { reason: "fixture: delisted", eventKey: "xws:close" });
const covAfter = await coverageSummary(db, { asOf: t8 + 2000 }), covBeforeClose = await coverageSummary(db, { asOf: t8 - 1 });
check("a closed mapping stops counting from its valid_to; history keeps it", covAfter.providers["provider-b"].by_chain["eip155:990002"].mapped === 0 && covBeforeClose.providers["provider-b"].by_chain["eip155:990002"].mapped === 1 && covAfter.reconciles, { a: covAfter.providers["provider-b"].by_chain, b: covBeforeClose.providers["provider-b"].by_chain });

await addMapping(db, { provider: "provider-c", providerId: "pc-d", subjectId: D, method: "steward", validFrom: T0 + DAY }, prov(T0 + DAY, "m5"), { reason: "fixture", eventKey: "xws:m5" });
await db.prepare("UPDATE registry_identifier_mappings SET state = 'disputed' WHERE provider = 'provider-c'").run();
const covDisp = await coverageSummary(db, { asOf: t8 + 2000 });
const pc = covDisp.providers["provider-c"];
check("a disputed mapping counts as disputed, never as mapped, and still reconciles", covDisp.reconciles && pc.totals.disputed === 1 && pc.totals.mapped === 0 && pc.totals.unmapped === 4 && pc.by_chain["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"].disputed === 1 && pc.last_run === null, pc);

/* ---------- 12b. the same summary over HTTP ---------- */
{
  const read = async (q, d = db) => { const r = await handleV1Coverage(new Request(`https://defiscoring.test/api/v1/coverage?${q}`), { HEALTH_DB: d }, { now: () => t8 + 5000 }); return { status: r.status, cc: r.headers.get("cache-control"), body: await r.json() }; };
  const h = await read(`scope=crosswalk&as_of=${t8 + 2000}&known_at=${t8 + 2000}`);
  check("HTTP: every provider with its own totals, per chain, reconciling to the registry", h.status === 200 && h.body.data.length === 3 && h.body.meta.coverage.registry.deployments === 5
    && h.body.data.every((p) => p.totals.mapped + p.totals.disputed + p.totals.unmapped === 5 && p.by_chain.reduce((n, c) => n + c.registry, 0) === 5), h.body);
  check("HTTP: states its as-of time; pinned on both times it is cached for five minutes", h.body.meta.as_of === new Date(t8 + 2000).toISOString() && h.cc.includes("max-age=300"), h.body.meta);
  const c = h.body.data.find((p) => p.provider === "provider-c"), a = h.body.data.find((p) => p.provider === "provider-a");
  check("HTTP: the newest compared listing carries its age and the kind of budget; a provider never compared has none",
    /^\d{4}-.*Z$/.test(a.last_complete.observed_at) && ["fresh", "stale", "expired"].includes(a.last_complete.freshness) && a.last_complete.budget === "provisional" && c.last_complete === null, { a, c });
  check("HTTP: a provider never run has last_run null with a reason", c.last_run === null && c.reason === "no-run-recorded", c);
  check("HTTP: no provider id, run id or finding detail is served", !/pb-c|pc-d|run-\d/.test(JSON.stringify(h.body)));
  const none = await read(`scope=crosswalk&as_of=${T0 + DAY / 2}`);
  check("HTTP: before any mapping or run → none-yet, with the registry total stated", none.body.status === "none-yet" && none.body.data.length === 0 && none.body.meta.coverage.registry.deployments === 5, none.body);
  const broken = await read("scope=crosswalk", { prepare() { throw new Error("D1_ERROR"); } });
  check("HTTP: unreadable registry → 503, not zero coverage", broken.status === 503 && broken.body.status === "unavailable", broken.body);
  check("HTTP: unknown scope or malformed as_of → 400; the cohort read still needs a cohort", (await read("scope=x")).status === 400 && (await read("scope=crosswalk&as_of=soon")).status === 400 && (await read("")).status === 400);
}

/* ---------- 13. query plans ---------- */
const plan = async (sql, ...b) => (await db.prepare("EXPLAIN QUERY PLAN " + sql).bind(...b).all()).results.map((r) => r.detail).join(" | ");
const p1 = await plan("SELECT id, dedupe_key, state FROM crosswalk_findings WHERE dedupe_key IN (?, ?) ORDER BY dedupe_key, id", "a", "b");
check("finding lookup by dedupe key uses an index", /USING (COVERING )?INDEX (idx_crosswalk_findings_key|uq_crosswalk_findings_open)/.test(p1) && !/SCAN crosswalk_findings\b(?! USING)/.test(p1), p1);
const p2 = await plan("SELECT id, dedupe_key, provider FROM crosswalk_findings WHERE state = 'open' ORDER BY id");
check("open findings use an index", /USING (COVERING )?INDEX (idx_crosswalk_findings_state|uq_crosswalk_findings_open)/.test(p2), p2);
const p3 = await plan("SELECT missing_json FROM crosswalk_runs WHERE provider = ? ORDER BY recorded_at DESC, run_id DESC LIMIT 1", "provider-a");
check("latest run per provider uses the provider index", /USING INDEX idx_crosswalk_runs_provider/.test(p3), p3);

check("no network access in this suite", net === 0, net);

/* ---------- the reconciliation job, end to end (#154) ---------- */
{
  const { runRegistryReconciliation } = await import("../worker/handlers/reconcile-registry.js");
  const { blockedSubjects } = await import("../worker/lib/crosswalk-store.js");
  const { runScheduledJob } = await import("../worker/lib/scheduled-run.js");
  const jdb = new D1(MIGRATIONS);
  const [X, Y, Z] = [mintId("asset"), mintId("asset"), mintId("asset")];
  const KX = { X: "eip155:990001/erc20:0x" + "7".repeat(40), Y: "eip155:990001/erc20:0x" + "8".repeat(40), Z: "eip155:990002/erc20:0x" + "9".repeat(40) };
  for (const [k, id] of Object.entries({ X, Y, Z })) {
    await createAsset(jdb, { id, validFrom: T0 }, prov(T0, "j" + k), { reason: "fixture", eventKey: "job:" + k });
    await addDeployment(jdb, { id: mintId("deployment"), assetId: id, ...parts(KX[k]), decimals: 6, validFrom: T0 }, prov(T0, "jd" + k), { reason: "fixture", eventKey: "job:d" + k });
  }
  await addMapping(jdb, { provider: "feed-a", providerId: "fa-x", subjectId: X, method: "contract-exact", validFrom: T0 }, prov(T0, "jm"), { reason: "fixture", eventKey: "job:m" });
  const it = (providerId, ...ks) => ({ providerId, providerIdKind: "asset", ticker: "SAME", deployments: ks.map((k) => parts(KX[k])) });
  const src = (provider, answer, extra = {}) => ({ provider, source_id: "src:" + provider, recorded: true, fetchListing: async (o) => (typeof answer === "function" ? answer(o) : { run: ok, items: answer }), ...extra });
  const envOn = { HEALTH_DB: jdb, RECONCILE_ENABLED: "1" };
  let day = 1;
  const tick = async (sources, extra = {}, env = envOn) => {
    const { log, warn } = console; console.log = console.warn = () => {};
    const now = T0 + ++day * DAY;
    try { return await runScheduledJob(env, "reconcile-registry", (run) => runRegistryReconciliation(env, { run, now, sources, allowRecorded: true, ...extra })); }
    finally { console.log = log; console.warn = warn; }
  };
  const lastRun = () => jdb.prepare("SELECT outcome, items_attempted a, items_succeeded s, error_class, detail FROM job_runs ORDER BY id DESC LIMIT 1").first();
  const maps = () => mappingsHash(jdb), m0 = await maps();
  let asked = 0; const spy = src("feed-a", () => { asked++; return { run: ok, items: [it("fa-x", "X")] }; });

  check("job: off by default, and then it asks no provider", (await tick([spy], {}, { HEALTH_DB: jdb })).skipped === "disabled" && asked === 0);
  check("job: no source registered is a skipped run", (await tick([])).skipped === "no_sources");
  const live = await tick([{ ...spy, recorded: false }]);
  check("job: a live source without a recorded licence is refused before any request", live.skipped === "all_refused" && live.refused[0].reason === "unlicensed" && asked === 0, live);

  const a1 = await tick([src("feed-a", [it("fa-x", "X"), it("fa-y", "Y")]), src("feed-b", [it("fb-z", "Z")])]);
  check("job: a complete tick is recorded, and new exact matches wait for a steward", a1.outcome === "ok" && a1.proposals.length === 2 && JSON.parse((await lastRun()).detail).awaiting_steward === 2 && (await maps()) === m0, a1);
  const cov = await coverageSummary(jdb, { asOf: T0 + day * DAY });
  check("job: the coverage summary counts from the ledger it wrote and still adds up", cov.reconciles === true && cov.registry.deployments === 3, cov);

  const bad = await tick([src("feed-a", () => { throw new Error("socket hang up"); }), src("feed-b", [it("fb-z", "Z")])]);
  check("job: one failing source makes the run partial; the other is still compared", bad.outcome === "partial" && bad.runs["feed-a"] === "unavailable" && bad.runs["feed-b"] === "complete" && (await lastRun()).a === 2, bad);
  const slow = await tick([src("feed-a", () => new Promise(() => {}))], { timeoutMs: 20 });
  const odd = await tick([src("feed-a", [it("fa-y", "Y"), { providerId: "fa-x" }])]);
  const part = await tick([src("feed-a", () => ({ run: partialRun, items: [it("fa-y", "Y")] }))]);
  const quiet = await tick([src("feed-a", [])]);
  check("job: a timeout, an unreadable item, a missing page and an empty answer are four incomplete runs",
    slow.runs["feed-a"] === "unavailable" && odd.runs["feed-a"] === "unavailable" && part.runs["feed-a"] === "partial" && quiet.runs["feed-a"] !== "complete" && [slow, odd, part, quiet].every((r) => r.outcome === "failed"), { slow, odd, part, quiet });
  check("job: none of them moved X toward a delisting", !(await openFindings(jdb)).findings.some((f) => f.type === "delisted-at-provider") && JSON.stringify((await priorFor(jdb, ["feed-a"])).missing) === "{}");

  await tick([src("feed-a", [it("fa-y", "Y")])]);
  const once = (await openFindings(jdb)).findings.filter((f) => f.type === "delisted-at-provider").length;
  await tick([src("feed-a", [it("fa-y", "Y")])]);
  check("job: only a second complete listing without X opens a delisting finding, and the mapping stays", once === 0 && (await openFindings(jdb)).findings.filter((f) => f.type === "delisted-at-provider").length === 1 && (await maps()) === m0);

  // An answer that is not a new observation (#154). Each case leaves out X.
  const xMissing = async () => (await priorFor(jdb, ["feed-a"])).missing["feed-a|asset|fa-x"];
  const at = (observedAt) => src("feed-a", () => ({ run: ok, observedAt, items: [it("fa-y", "Y")] }));
  await tick([src("feed-a", [it("fa-x", "X"), it("fa-y", "Y")])]);
  const cachedAt = T0 + (day + 1) * DAY;
  const first = await tick([at(cachedAt)]), earlier = await tick([at(cachedAt - 1)]), again = await tick([at(cachedAt)]);
  check("job: the same cached listing served twice counts once toward a delisting", first.outcome === "ok" && again.outcome === "failed" && again.errorClass === "stale_listing" && again.aged["feed-a"] === "repeated" && (await xMissing()) === 1, { first, again, m: await xMissing() });
  const ahead = await tick([at(T0 + (day + 30) * DAY)]);
  check("job: a listing older than the last one, or dated ahead, is not compared", earlier.aged["feed-a"] === "repeated" && ahead.aged["feed-a"] === "stale" && (await xMissing()) === 1, { earlier, ahead });
  check("job: the last run is unavailable, and the coverage still names the age of the last listing compared", await (async () => {
    const c = async (d) => (await coverageSummary(jdb, { asOf: cachedAt + d })).providers["feed-a"];
    const [fresh, stale, expired] = [await c(DAY), await c(2 * DAY + 1), await c(7 * DAY)];
    return (await c(3 * DAY)).last_run.status === "unavailable" && fresh.last_complete.observed_at === cachedAt && fresh.last_complete.freshness === "fresh" && stale.last_complete.freshness === "stale" && expired.last_complete.freshness === "expired" && fresh.last_complete.budget === "provisional";
  })());
  day += 9;
  const old = await tick([at(T0 + (day + 1 - 3) * DAY)]);
  check("job: a listing past its budget is stale even when it is the newest one", old.aged["feed-a"] === "stale" && (await xMissing()) === 1 && (await maps()) === m0, old);
  check("job: a refused answer does not become the newest listing compared", (await coverageSummary(jdb, { asOf: T0 + day * DAY })).providers["feed-a"].last_complete.observed_at === cachedAt);
  const back = await tick([src("feed-a", [it("fa-x", "X"), it("fa-y", "Y")])]);
  check("job: a refused answer, even one dated weeks ahead, does not hold back the next real listing", back.outcome === "ok" && Object.keys(back.aged).length === 0 && (await xMissing()) === undefined, back);

  check("job: nothing is blocked while there is no conflict", JSON.stringify(await blockedSubjects(jdb)) === '{"status":"ok","subjects":[]}');
  const before = T0 + day * DAY;
  await tick([src("feed-a", [it("fa-x", "X", "Y")])]);
  check("job: one provider id over two assets blocks both from ranking, changes no mapping, and an earlier date is unaffected",
    JSON.stringify((await blockedSubjects(jdb)).subjects) === JSON.stringify([X, Y].sort()) && (await maps()) === m0 && (await blockedSubjects(jdb, { knownAt: before })).subjects.length === 0);
  await tick([src("feed-a", [it("fa-x", "X"), it("fa-y", "Y")])]);
  check("job: a later complete listing without the conflict lifts the block", (await blockedSubjects(jdb)).subjects.length === 0);

  // A steward's answer to a conflict: dismissing says there is none; accepting says it is real, which settles nothing yet.
  const settle = async (state) => { const f = (await openFindings(jdb)).findings.find((x) => x.type === "mapping-conflict"); return closeFinding(jdb, { id: f.id, state, steward: "steward:s1", reason: "fixture", at: T0 + day * DAY + 1 }); };
  const blockedNow = async (o) => (await blockedSubjects(jdb, o)).subjects.join() === [X, Y].sort().join();
  await tick([src("feed-a", [it("fa-x", "X", "Y")])]);
  await settle("accepted");
  await tick([src("feed-a", [it("fa-x", "X", "Y")])]);
  const held = await blockedNow(), openThen = (await openFindings(jdb)).findings.filter((f) => f.type === "mapping-conflict").length, settledAt = T0 + day * DAY + 10;
  await closeRow(jdb, "registry_identifier_mappings", (await jdb.prepare("SELECT id FROM registry_identifier_mappings WHERE provider_id = 'fa-x' AND valid_to IS NULL").first()).id, { validTo: settledAt }, { ...prov(settledAt, "fix"), recordedAt: settledAt }, { reason: "conflict settled", eventKey: "job:fix" });
  check("job: an accepted conflict keeps blocking until a mapping of one of its assets changes, and an earlier date still shows the block", held && openThen === 0 && (await blockedSubjects(jdb)).subjects.length === 0 && await blockedNow({ knownAt: settledAt - 1 }), { held, openThen, now: await blockedSubjects(jdb) });
  await tick([src("feed-a", [it("fa-w", "Y", "Z")])]);
  const other = (await blockedSubjects(jdb)).subjects.length;
  await settle("dismissed");
  check("job: a dismissed conflict blocks nothing", other === 2 && (await blockedSubjects(jdb)).subjects.length === 0, other);

  const noStore = new D1(MIGRATIONS); noStore.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE crosswalk_findings");
  asked = 0;
  const gone = await tick([spy], {}, { HEALTH_DB: noStore, RECONCILE_ENABLED: "1" });
  check("job: without its tables the run fails before any request", gone.outcome === "failed" && gone.errorClass === "tables_missing" && asked === 0, gone);
}

const failed = results.filter((r) => !r.ok);
console.log(`\ncrosswalk-store: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
