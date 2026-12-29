// Registry lifecycle (#152): worker/lib/registry-lifecycle.js over the #150
// tables. Each fixture in test/fixtures/registry-lifecycle/ is a synthetic,
// replayable event log; every check asserts current and as-of resolution.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { D1 } from "./d1.mjs";
import { REGISTRY_TABLES, listDeployments, relationshipsAsOf, addMapping, addRelationship, createEntity } from "../worker/lib/registry.js";
import {
  applyEvent, resolveAsset, resolveContract, resolveTicker, nameAt, publishedDeployments,
  mintRegistryId, isIssued, rename, merge, split, createAssetOp, OP_RESULT, OPERATIONS, planEvent,
} from "../worker/lib/registry-lifecycle.js";
import { mintId } from "../worker/lib/ids.js";
import { mappingAt } from "../worker/lib/crosswalk-apply.js";
import { assertLabel, classify } from "../worker/lib/classification.js";
import { appendSupply } from "../worker/lib/observations.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const DIR = new URL("./fixtures/registry-lifecycle/", import.meta.url);
const fixtures = Object.fromEntries(readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()
  .map((f) => { const j = JSON.parse(readFileSync(new URL(f, DIR))); return [j.name, j]; }));
const DAY = 86_400_000;
const at = (fx, d) => fx.times.T0 + Math.round(d * DAY);

async function replay(fx, order) {
  const db = new D1("./migrations");
  const evs = order ? order.map((i) => fx.events[i - 1]) : fx.events;
  const out = [];
  for (const e of evs) out.push(await applyEvent(db, e));
  return { db, out };
}
const allApplied = (r) => r.out.every((x) => x.status === "applied");

// Full table contents, in primary-key order, hashed.
function stateHash(db) {
  const h = createHash("sha256");
  for (const t of REGISTRY_TABLES) h.update(t + JSON.stringify(db.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
  return h.digest("hex");
}
// Order-insensitive projection: drops surrogate ids, recorded times and event bookkeeping.
function projection(db) {
  const drop = new Set(["id", "recorded_at", "closed_at", "event_key", "row_ref", "evidence_locator", "observed_at"]);
  const out = {};
  for (const t of REGISTRY_TABLES) {
    const rows = db.db.prepare(`SELECT * FROM ${t}`).all().map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r)) if (!drop.has(k) || (k === "id" && typeof v === "string")) o[k] = v;
      return JSON.stringify(o);
    });
    out[t] = rows.sort();
  }
  return out;
}

(async () => {
  // ---- 1. ticker collision -------------------------------------------------
  {
    const fx = fixtures["01-ticker-collision"]; const { A, B } = fx.ids;
    const r = await replay(fx);
    check("01 all events applied", allApplied(r), r.out);
    const overlap = await resolveTicker(r.db, "ABC", { asOf: at(fx, 2) });
    check("01 overlapping tickers resolve as ambiguous with both candidates",
      overlap.status === "ambiguous" && overlap.candidates.sort().join() === [A, B].sort().join(), overlap);
    const early = await resolveTicker(r.db, "abc", { asOf: at(fx, 0.5) });
    check("01 before the collision the ticker resolves to A", early.status === "resolved" && early.id === A, early);
    const now = await resolveTicker(r.db, "ABC");
    check("01 after A renames away the ticker resolves to B (now)", now.status === "resolved" && now.id === B, now);
    check("01 A's ID is unchanged by its renames; current ticker XYZ, historic ABC",
      (await resolveAsset(r.db, A)).status === "resolved" && (await nameAt(r.db, A, "ticker")) === "XYZ"
      && (await nameAt(r.db, A, "ticker", { asOf: at(fx, 2) })) === "ABC");
  }

  // ---- 2. contract migration ------------------------------------------------
  {
    const fx = fixtures["02-contract-migration"]; const { A, D1: d1, D2: d2, C1, C2, CHAIN } = fx.ids;
    const r = await replay(fx);
    check("02 all events applied", allApplied(r), r.out);
    const parts = (c) => ({ chainNamespace: "eip155", chainReference: CHAIN, assetNamespace: "erc20", assetReference: c });
    const before = await resolveContract(r.db, parts(C1), { asOf: at(fx, 1) });
    check("02 old contract before the cut-over: resolved-historical, same asset",
      before.status === "resolved-historical" && before.assetId === A && before.deployment.id === d1, before);
    const after = await resolveContract(r.db, parts(C1), { asOf: at(fx, 3) });
    check("02 old contract after the cut-over: deprecated deployment with successor",
      after.status === "tombstoned" && after.deployment.status === "deprecated" && after.tombstone.successor === d2 && after.assetId === A, after);
    const now = await resolveContract(r.db, parts(C1));
    check("02 old contract now: tombstoned, never not-found", now.status === "tombstoned", now);
    const newNow = await resolveContract(r.db, parts(C2));
    const newBefore = await resolveContract(r.db, parts(C2), { asOf: at(fx, 1) });
    check("02 new contract resolves to the same asset from the cut-over only",
      newNow.status === "resolved" && newNow.assetId === A && newBefore.status === "not-found", { newNow, newBefore });
    const rel = await relationshipsAsOf(r.db, d1, { asOf: at(fx, 3) });
    check("02 migrated_to edge from old to new deployment",
      rel.relationships.some((e) => e.kind === "migrated_to" && e.from_id === d1 && e.to_id === d2), rel);
    check("02 asset itself unchanged and resolved", (await resolveAsset(r.db, A)).status === "resolved");
  }

  // ---- 3. redenomination ----------------------------------------------------
  {
    const fx = fixtures["03-redenomination"]; const { A, S, D1: d1 } = fx.ids;
    const r = await replay(fx);
    check("03 all events applied", allApplied(r), r.out);
    const before = await resolveAsset(r.db, A, { asOf: at(fx, 1) });
    check("03 before T: the old asset is resolved-historical and active", before.status === "resolved-historical" && before.lifecycle === "active", before);
    const after = await resolveAsset(r.db, A, { asOf: at(fx, 3) });
    check("03 after T: tombstone with reason, effective time, successor and evidence",
      after.status === "tombstoned" && after.tombstone.reason === "redenominated" && after.tombstone.successor === S
      && after.tombstone.effective_at === at(fx, 2) && /fixture:03-redenomination#3/.test(after.tombstone.evidence), after);
    const edge = r.db.db.prepare("SELECT ratio, typeof(ratio) AS ty FROM registry_relationships WHERE kind='redenominated_to'").get();
    check("03 the ratio edge is exact (TEXT \"1000\")", edge && edge.ratio === "1000" && edge.ty === "text", edge);
    const dep = r.db.db.prepare("SELECT * FROM registry_deployments WHERE id = ?").get(d1);
    check("03 pre-T rows are not rescaled in place (deployment untouched, still on the old asset)",
      dep.asset_id === A && dep.decimals === 18 && dep.valid_to === null, dep);
    check("03 successor resolves from T only",
      (await resolveAsset(r.db, S)).status === "resolved" && (await resolveAsset(r.db, S, { asOf: at(fx, 1) })).status === "not-found");
  }

  // ---- 3b. collision vs redenomination (#149) -------------------------------
  // Two assets sharing a ticker are two identities: neither is tombstoned and
  // no succession edge is inferred. Only an explicit redenominate event links
  // an old id to a successor.
  {
    const SUCC = "('redenominated_to','migrated_to','merged_into','split_into')";
    const fc = fixtures["01-ticker-collision"]; const c = await replay(fc);
    const ca = await resolveAsset(c.db, fc.ids.A), cb = await resolveAsset(c.db, fc.ids.B);
    const cEdges = c.db.db.prepare(`SELECT COUNT(*) AS n FROM registry_relationships WHERE kind IN ${SUCC}`).get().n;
    check("03b collision: both ids stay resolved, none tombstoned, no succession edge inferred from the shared ticker",
      ca.status === "resolved" && cb.status === "resolved" && !ca.tombstone && !cb.tombstone && cEdges === 0, { ca, cb, cEdges });
    const overlap = await resolveTicker(c.db, "ABC", { asOf: at(fc, 2) });
    check("03b collision: the shared ticker is ambiguous, never resolved to a successor", overlap.status === "ambiguous" && !overlap.successor, overlap);
    const fr = fixtures["03-redenomination"]; const r = await replay(fr);
    const ra = await resolveAsset(r.db, fr.ids.A);
    const rEdges = r.db.db.prepare(`SELECT from_id, to_id FROM registry_relationships WHERE kind IN ${SUCC}`).all();
    check("03b redenomination: the old id is tombstoned with the successor, through exactly one explicit edge",
      ra.status === "tombstoned" && ra.tombstone.successor === fr.ids.S && rEdges.length === 1 && rEdges[0].from_id === fr.ids.A && rEdges[0].to_id === fr.ids.S, { ra, rEdges });
    check("03b the two cases never share an outcome: collision ids keep their own identity, the redenominated id does not",
      [ca.status, cb.status].every((x) => x !== ra.status));
  }

  // ---- 4. delisting ---------------------------------------------------------
  {
    const fx = fixtures["04-delisting"]; const { A } = fx.ids;
    const r = await replay(fx);
    check("04 all events applied", allApplied(r), r.out);
    const now = await resolveAsset(r.db, A);
    check("04 delisted asset still resolves with status delisted", now.status === "resolved" && now.lifecycle === "delisted", now);
    const before = await resolveAsset(r.db, A, { asOf: at(fx, 1) });
    check("04 as of before the delisting it was active", before.status === "resolved" && before.lifecycle === "active", before);
    const maps = r.db.db.prepare("SELECT state, valid_to FROM registry_identifier_mappings WHERE subject_id = ?").all(A);
    check("04 last-known mappings are closed at the delisting time, not deleted",
      maps.length === 2 && maps.every((m) => m.state === "closed" && m.valid_to === at(fx, 2)), maps);
    const hist = r.db.db.prepare("SELECT COUNT(*) AS n FROM registry_events WHERE subject_id = ?").get(A).n;
    check("04 history intact (one event per write)", hist === 1 + 2 + 1 + 2, hist);
  }

  // ---- 5. multichain issuance -----------------------------------------------
  {
    const fx = fixtures["05-multichain-issuance"]; const { A, D } = fx.ids;
    const r = await replay(fx);
    check("05 all events applied", allApplied(r), r.out);
    const b = await listDeployments(r.db, A, { asOf: at(fx, 1) });
    const a = await listDeployments(r.db, A, { asOf: at(fx, 3) });
    check("05 three deployments before the effective time, four after",
      b.deployments.length === 3 && a.deployments.length === 4 && a.deployments.some((x) => x.id === D[3]), { b: b.deployments.length, a: a.deployments.length });
    check("05 asset ID unchanged", (await resolveAsset(r.db, A)).id === A);
    // Current resolution (no as_of) and as published before the fourth was recorded.
    const cur = await listDeployments(r.db, A);
    check("05 current list: all four deployments", cur.deployments.length === 4 && D.every((d) => cur.deployments.some((x) => x.id === d)), cur.deployments.map((x) => x.id));
    const pub = await listDeployments(r.db, A, { knownAt: fx.events[4].prov.recordedAt - 1 });
    check("05 as published before the fourth was recorded: three, even for the current time",
      pub.deployments.length === 3 && !pub.deployments.some((x) => x.id === D[3]), pub.deployments.map((x) => x.id));
  }

  // ---- 6. reorganization ----------------------------------------------------
  {
    const fx = fixtures["06-reorganization"]; const { A, D1: d1, C1, CHAIN } = fx.ids;
    const r = await replay(fx);
    check("06 all events applied", allApplied(r), r.out);
    const parts = { chainNamespace: "eip155", chainReference: CHAIN, assetNamespace: "erc20", assetReference: C1 };
    const now = await resolveContract(r.db, parts);
    check("06 withdrawn deployment resolves to a tombstone, not 404", now.status === "tombstoned" && now.deployment.status === "withdrawn", now);
    const early = await resolveContract(r.db, parts, { asOf: at(fx, 0.5), knownAt: fx.events[1].prov.recordedAt });
    check("06 before the withdrawal was recorded it was provisional", early.status === "provisional", early);
    check("06 a provisional or withdrawn deployment is never published",
      (await publishedDeployments(r.db, A, { asOf: at(fx, 0.5) })).length === 0 && (await publishedDeployments(r.db, A)).length === 0);
    const h1 = stateHash(r.db);
    const again = []; for (const e of fx.events) again.push((await applyEvent(r.db, e)).status);
    check("06 replaying the same events twice is a no-op", again.every((s) => s === OP_RESULT.noop) && stateHash(r.db) === h1, again);
  }

  // ---- 7. out-of-order arrival ----------------------------------------------
  {
    const fx = fixtures["07-out-of-order"];
    const inOrder = await replay(fx, fx.ids.inOrder);
    const arrival = await replay(fx, fx.ids.arrival);
    check("07 both orders apply every event", allApplied(inOrder) && allApplied(arrival), { a: arrival.out, i: inOrder.out });
    check("07 final state equals in-order ingestion", JSON.stringify(projection(inOrder.db)) === JSON.stringify(projection(arrival.db)),
      { inOrder: projection(inOrder.db), arrival: projection(arrival.db) });
    for (const [label, r] of [["in order", inOrder], ["arrival order", arrival]]) {
      check(`07 (${label}) ticker NEW now, OLD as of T0+0.5d`,
        (await nameAt(r.db, fx.ids.A, "ticker")) === "NEW" && (await nameAt(r.db, fx.ids.A, "ticker", { asOf: at(fx, 0.5) })) === "OLD");
      // As published (#152): what a reader saw at a recorded date, whichever order the events arrived in.
      const renameRec = fx.events[3].prov.recordedAt, migrateRec = fx.events[4].prov.recordedAt;
      check(`07 (${label}) as published before the rename was recorded: OLD, even for the current time`,
        (await nameAt(r.db, fx.ids.A, "ticker", { knownAt: renameRec - 1 })) === "OLD" && (await nameAt(r.db, fx.ids.A, "ticker", { knownAt: renameRec })) === "NEW");
      const parts2 = (d) => ({ chainNamespace: d.chainNamespace, chainReference: d.chainReference, assetNamespace: d.assetNamespace, assetReference: d.assetReference });
      const from = fx.events[2].args.deployment, to = fx.events[4].args.to;
      const late = at(fx, 3);
      const beforeMig = [await resolveContract(r.db, parts2(from), { asOf: late, knownAt: migrateRec - 1 }), await resolveContract(r.db, parts2(to), { asOf: late, knownAt: migrateRec - 1 })];
      const afterMig = [await resolveContract(r.db, parts2(from), { asOf: late }), await resolveContract(r.db, parts2(to), { asOf: late })];
      check(`07 (${label}) as published before the migration was recorded: old contract resolves, new one unknown`,
        beforeMig[0].status === "resolved" && beforeMig[1].status === "not-found", beforeMig.map((x) => x.status));
      check(`07 (${label}) now: old contract is a tombstone pointing at the new deployment, new one resolves`,
        afterMig[0].status === "tombstoned" && afterMig[0].tombstone.successor === to.id && afterMig[1].status === "resolved", afterMig.map((x) => [x.status, x.tombstone]));
    }
  }

  // ---- 8. correction: state as published on recorded date D ----------------
  {
    const fx = fixtures["08-correction"]; const { A } = fx.ids;
    const r = await replay(fx);
    check("08 all events applied", allApplied(r), r.out);
    const D = fx.events[1].prov.recordedAt; // published before the correction
    check("08 as published on D: the pre-correction value", (await nameAt(r.db, A, "ticker", { knownAt: D })) === "WRNG");
    check("08 now: the corrected value, over the same valid interval",
      (await nameAt(r.db, A, "ticker")) === "RIGHT" && (await nameAt(r.db, A, "ticker", { asOf: at(fx, 0) })) === "RIGHT");
    check("08 the wrong row is kept (closed), not deleted",
      r.db.db.prepare("SELECT COUNT(*) AS n FROM registry_names WHERE subject_id = ?").get(A).n === 2);
  }

  // ---- replay from empty is deterministic -----------------------------------
  for (const fx of Object.values(fixtures)) {
    const a = await replay(fx), b = await replay(fx);
    check(`replay ${fx.name} from empty twice → identical table contents (hash)`, stateHash(a.db) === stateHash(b.db));
  }

  // ---- operation guards -----------------------------------------------------
  {
    const db = new D1("./migrations");
    const T = 1_700_000_000_000;
    const prov = (n, over = {}) => ({ sourceRef: "steward", observedAt: T, recordedAt: T + n, recordedBy: "steward:t", evidenceLocator: "fixture:guards", ...over });
    const A = await mintRegistryId(db, "asset"), B = await mintRegistryId(db, "asset");
    await createAssetOp(db, { id: A, effectiveAt: T }, prov(1), { reason: "r", eventKey: "g1" });
    await createAssetOp(db, { id: B, effectiveAt: T }, prov(2), { reason: "r", eventKey: "g2" });
    const noEvidence = await rename(db, { subjectId: A, value: "X", effectiveAt: T }, prov(3, { evidenceLocator: "" }), { reason: "r", eventKey: "g3" });
    const noReason = await rename(db, { subjectId: A, value: "X", effectiveAt: T }, prov(3), { reason: "", eventKey: "g3" });
    check("missing evidence → rejected-missing-evidence, nothing written",
      noEvidence.status === OP_RESULT.missingEvidence && noReason.status === OP_RESULT.missingEvidence
      && db.db.prepare("SELECT COUNT(*) AS n FROM registry_names").get().n === 0, { noEvidence, noReason });

    // Every operation, not only rename (#152): no evidence or no reason writes
    // nothing. The mapping write (#150) throws instead of returning a result.
    {
      const writes = () => db.db.prepare("SELECT (SELECT COUNT(*) FROM registry_events) + (SELECT COUNT(*) FROM registry_identifier_mappings) AS n").get().n;
      const before = writes(), bad = [];
      for (const [name, fn] of Object.entries(OPERATIONS)) {
        for (const [what, p, reason] of [["evidence", prov(9, { evidenceLocator: "" }), "r"], ["reason", prov(9), ""]]) {
          let r; try { r = await fn(db, {}, p, { reason, eventKey: `gx-${name}-${what}` }); } catch (e) { r = { threw: e.code }; }
          const ok = name === "add-mapping" ? !!r.threw : r.status === OP_RESULT.missingEvidence;
          if (!ok) bad.push([name, what, r]);
        }
      }
      check(`every lifecycle operation (${Object.keys(OPERATIONS).length}) refuses a missing evidence locator or reason, nothing written`, bad.length === 0 && writes() === before, bad);
    }
    const m = await merge(db, { survivorId: A, mergedId: B, effectiveAt: T + DAY }, prov(4), { reason: "duplicate rows", eventKey: "g4" });
    const tomb = await resolveAsset(db, B);
    check("merge: merged id resolves to a tombstone carrying reason, time and successor",
      m.status === "applied" && tomb.status === "tombstoned" && tomb.tombstone.reason === "merged"
      && tomb.tombstone.successor === A && tomb.tombstone.effective_at === T + DAY, tomb);
    let reuse = null;
    const bytesOf = (id) => { let n = 0n; for (const ch of id.slice(4)) n = n * 32n + BigInt("0123456789abcdefghjkmnpqrstvwxyz".indexOf(ch)); return Uint8Array.from({ length: 16 }, (_, i) => Number((n >> BigInt(8 * (15 - i))) & 255n)); };
    try { await mintRegistryId(db, "asset", { random: () => bytesOf(B) }); } catch (e) { reuse = e; }
    check("minting a tombstoned id again fails", reuse && reuse.code === "ID_REUSE" && await isIssued(db, B), reuse && reuse.message);
    const dupe = await createAssetOp(db, { id: B, effectiveAt: T }, prov(5), { reason: "r", eventKey: "g5" });
    check("re-creating a tombstoned id is a conflict", dupe.status === OP_RESULT.conflict, dupe);
    const again = await merge(db, { survivorId: A, mergedId: B, effectiveAt: T + DAY }, prov(6), { reason: "x", eventKey: "g6" });
    check("operating on a closed asset is a conflict", again.status === OP_RESULT.conflict, again);

    const C = await mintRegistryId(db, "asset"), S1 = await mintRegistryId(db, "asset"), S2 = await mintRegistryId(db, "asset");
    await createAssetOp(db, { id: C, effectiveAt: T }, prov(7), { reason: "r", eventKey: "g7" });
    const sp = await split(db, { sourceId: C, intoIds: [S1, S2], effectiveAt: T + DAY }, prov(8), { reason: "two assets", eventKey: "g8" });
    const ts = await resolveAsset(db, C);
    check("split: source tombstoned with both successors listed",
      sp.status === "applied" && ts.status === "tombstoned" && ts.tombstone.successors.sort().join() === [S1, S2].sort().join(), ts);

    // Atomicity: a failing step leaves nothing behind.
    const before = stateHash(db);
    const bad = await split(db, { sourceId: A, intoIds: [S1, await mintRegistryId(db, "asset")], effectiveAt: T + DAY }, prov(9), { reason: "r", eventKey: "g9" });
    check("a failing step rolls back the whole operation", bad.status === OP_RESULT.conflict && stateHash(db) === before, bad);

    // Identity columns are never updated: the guard triggers are present and every op above succeeded under them.
    const trig = db.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_registry_%_immutable'").all().length;
    check("lifecycle ops ran under the identity-immutability triggers", trig === 8, trig);
    const edit = (() => { try { db.db.prepare("UPDATE registry_assets SET asset_kind='nft_collection' WHERE id=?").run(A); return false; } catch { return true; } })();
    check("…and those triggers refuse an identity edit", edit);
  }

  // ---- Two changes prepared from the same state ---------------------------------
// The second change lands after the first has read the registry and before it
// writes. The first must then be refused whole: no row, no event.
{
  const T = Date.UTC(2026, 0, 1), t1 = T + DAY;
  const prov = (k) => ({ sourceRef: "fixture", observedAt: T, recordedAt: T, recordedBy: "fixture", evidenceLocator: `fixture:${k}` });
  const act = (db, k, op, args) => applyEvent(db, { eventKey: k, op, args, reason: "fixture", prov: prov(k) });
  async function world() {
    const db = new D1("./migrations"), a = [], d = [], e = [];
    for (let i = 0; i < 4; i++) { a.push(await mintRegistryId(db, "asset")); await act(db, `a${i}`, "create-asset", { id: a[i], effectiveAt: T }); }
    for (let i = 0; i < 4; i++) d.push(await mintRegistryId(db, "deployment"));
    for (let i = 0; i < 3; i++) { e.push(await mintRegistryId(db, "entity")); await createEntity(db, { id: e[i], kind: "issuer", validFrom: T }, prov(`e${i}`), { reason: "fixture", eventKey: `e${i}` }); }
    const dep = (i, h) => ({ id: d[i], assetId: a[0], chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + h.repeat(20), decimals: 18, finalized: true, firstSeenRef: "fixture:1" });
    await act(db, "n0", "rename", { subjectId: a[0], value: "OLD", effectiveAt: T });
    await act(db, "d0", "add-deployment", { deployment: dep(0, "11"), effectiveAt: T });
    await addRelationship(db, { kind: "issued_by", fromId: a[0], toId: e[0], validFrom: T }, prov("r0"), { reason: "fixture", eventKey: "r0" });
    return { db, a, d, e, dep };
  }
  const rename0 = (value) => ({ op: "rename", args: (w) => ({ subjectId: w.a[0], value, effectiveAt: t1 }) });
  const first1 = (value) => ({ op: "rename", args: (w) => ({ subjectId: w.a[1], value, effectiveAt: t1 }) });
  const fix0 = (value) => ({ op: "correct", args: (w) => ({ subjectId: w.a[0], value }) });
  const into = (from, to) => ({ op: "merge", args: (w) => ({ mergedId: w.a[from], survivorId: w.a[to], effectiveAt: t1 }) });
  const move = (i, h) => ({ op: "migrate-contract", args: (w) => ({ fromDeploymentId: w.d[0], to: w.dep(i, h), effectiveAt: t1 }) });
  const issuer = (i) => ({ op: "repoint-relationship", args: (w) => ({ kind: "issued_by", fromId: w.a[0], oldToId: w.e[0], newToId: w.e[i], effectiveAt: t1 }) });
  const delist0 = { op: "delist", args: (w) => ({ assetId: w.a[0], effectiveAt: t1 }) };
  const withdraw0 = { op: "withdraw-deployment", args: (w) => ({ deploymentId: w.d[0], effectiveAt: t1 }) };
  const map0 = (w) => addMapping(w.db, { subjectId: w.a[0], provider: "test-provider", providerId: "test-id", method: "steward" }, prov("m0"), { reason: "fixture", eventKey: "m0" });
  const add0 = { op: "add-deployment", args: (w) => ({ deployment: w.dep(1, "22"), effectiveAt: t1 }) };
  const swap0 = { op: "redenominate", args: (w) => ({ assetId: w.a[0], successorId: w.fresh[0], ratio: "0.001", effectiveAt: t1 }) };
  const split0 = { op: "split", args: (w) => ({ sourceId: w.a[0], intoIds: w.fresh, effectiveAt: t1 }) };
  async function overlap(mine, theirs) {
    const w = await world();
    w.fresh = [await mintRegistryId(w.db, "asset"), await mintRegistryId(w.db, "asset")];
    let other = null, theirState = null;
    const late = { prepare: (sql) => w.db.prepare(sql), batch: async (st) => {
      other = typeof theirs === "function" ? await theirs(w) : await act(w.db, "theirs", theirs.op, theirs.args(w));
      theirState = stateHash(w.db);
      return w.db.batch(st);
    } };
    const r = await act(late, "mine", mine.op, mine.args(w));
    return { r, other, untouched: theirState !== null && stateHash(w.db) === theirState, retry: () => act(w.db, "mine", mine.op, mine.args(w)) };
  }
  for (const [name, mine, theirs] of [
    ["two renames of one asset", rename0("AAA"), rename0("BBB")],
    ["two first names of one asset", first1("AAA"), first1("BBB")],
    ["two corrections of one name", fix0("AAA"), fix0("BBB")],
    ["a name correction and a rename", fix0("AAA"), rename0("BBB")],
    ["one asset merged into two", into(0, 1), into(0, 2)],
    ["two assets merged into each other", into(0, 1), into(1, 0)],
    ["a merge into an asset that was merged away", into(0, 1), into(1, 2)],
    ["two migrations of one contract", move(1, "22"), move(2, "33")],
    ["a migration and a withdrawal of one contract", move(1, "22"), withdraw0],
    ["a withdrawal and a migration of one contract", withdraw0, move(1, "22")],
    ["two new issuers of one asset", issuer(1), issuer(2)],
    ["a delisting and a merge", delist0, into(0, 1)],
    ["a merge and a delisting", into(0, 1), delist0],
    ["a delisting and a new provider mapping", delist0, map0],
    ["a new deployment of an asset that was merged away", add0, into(0, 1)],
    ["a redenomination and a merge", swap0, into(0, 1)],
    ["a split and a merge", split0, into(0, 1)],
  ]) {
    const o = await overlap(mine, theirs);
    check(`overlap, ${name}: the later one is refused and stores nothing`,
      o.other?.status === "applied" && o.r.status === OP_RESULT.conflict && /changed while/.test(o.r.error || "") && o.untouched, { r: o.r, other: o.other, untouched: o.untouched });
  }
  const free = await overlap(rename0("AAA"), first1("BBB"));
  check("overlap, two different assets: both are applied", free.other.status === "applied" && free.r.status === "applied", free);
  const again = await overlap(rename0("AAA"), rename0("BBB"));
  check("overlap, a refused rename can be retried under the same key after a new read", (await again.retry()).status === "applied");
}

// ---- undoing and correcting (#149, #154, #158) ------------------------------------
{
  const db = new D1("./migrations"), T = 1_700_000_000_000, D = 86400000;
  let n = 0;
  const prov = (t) => ({ sourceRef: "steward", observedAt: t, recordedAt: t, recordedBy: "steward:t", evidenceLocator: `fixture:undo#${++n}` });
  const op = (name, at, args) => OPERATIONS[name](db, args, prov(at), { reason: "fixture", eventKey: `undo:${++n}` });
  const mint = (k) => mintRegistryId(db, k), sql = (q, ...b) => db.db.prepare(q).all(...b);
  const A = await mint("asset"), B = await mint("asset"), d1 = await mint("deployment"), E1 = await mint("entity"), E2 = await mint("entity");
  for (const id of [A, B]) await op("create-asset", T, { id, effectiveAt: T });
  for (const id of [E1, E2]) await createEntity(db, { id, kind: "issuer", validFrom: T }, prov(T), { reason: "fixture", eventKey: `undo:${id}` });
  const refused = async (name, r, why) => check(name, (await r).status === OP_RESULT.conflict && why.test((await r).error), await r);

  // Relisting
  await refused("relist: an asset that is not delisted is refused", op("relist", T + D, { assetId: A, effectiveAt: T + D }), /not delisted/);
  await op("delist", T + 2 * D, { assetId: A, effectiveAt: T + 2 * D });
  await refused("relist: a date before the delisting is refused", op("relist", T + 3 * D, { assetId: A, effectiveAt: T + D }), /predates/);
  const re = await op("relist", T + 4 * D, { assetId: A, effectiveAt: T + 4 * D });
  const life = async (asOf, knownAt = asOf) => (await resolveAsset(db, A, { asOf, knownAt })).lifecycle;
  check("relist: active, delisted, active again, each on its own dates and as known then", re.status === "applied" && [await life(T + D), await life(T + 3 * D), await life(T + 4 * D), await life(T + 4 * D, T + 4 * D - 1)].join() === "active,delisted,active,delisted", re);

  // Finalizing
  const parts = { chainNamespace: "eip155", chainReference: "1", assetNamespace: "erc20", assetReference: "0x" + "4d".repeat(20) };
  await op("add-deployment", T, { effectiveAt: T, deployment: { id: d1, assetId: A, ...parts, decimals: 18, finalized: false } });
  const seen = async (asOf, knownAt) => [(await resolveContract(db, parts, { asOf, knownAt })).status, (await publishedDeployments(db, A, { asOf, knownAt })).length].join();
  const before = await seen(T + D, T + D);
  let threw = null; try { await op("finalize-deployment", T + 2 * D, { deploymentId: d1, effectiveAt: T }); } catch (e) { threw = e.code; }
  const fin = await op("finalize-deployment", T + 2 * D, { deploymentId: d1, finalizedRef: "eip155:1/block:100", effectiveAt: T });
  check("finalize: needs the final block, then the contract is public", threw === "BAD_VALUE" && fin.status === "applied" && before === "provisional,0" && await seen(T + D, T + 2 * D) === "resolved,1", [threw, fin]);
  check("finalize: a read as known before it still finds a provisional contract, not published", await seen(T + D, T + D) === "provisional,0", await seen(T + D, T + D));
  await refused("finalize: only once", op("finalize-deployment", T + 3 * D, { deploymentId: d1, finalizedRef: "x", effectiveAt: T }), /is active/);
  await op("withdraw-deployment", T + 5 * D, { deploymentId: d1, effectiveAt: T + 5 * D });
  check("finalize, then withdraw: provisional, public and withdrawn, each as known then", [await seen(T + D, T + D), await seen(T + D, T + 4 * D), await seen(T + D, T + 5 * D)].join(" ") === "provisional,0 resolved,1 tombstoned,0", [await seen(T + D, T + 4 * D), await seen(T + D, T + 5 * D)]);
  const d2 = await mint("deployment"), parts2 = { ...parts, assetReference: "0x" + "5e".repeat(20) };
  await op("add-deployment", T, { effectiveAt: T, deployment: { id: d2, assetId: A, ...parts2, decimals: 18, finalized: false } });
  await op("withdraw-deployment", T + 5 * D, { deploymentId: d2, effectiveAt: T + 5 * D });
  await refused("finalize: a withdrawn contract cannot be finalized", op("finalize-deployment", T + 6 * D, { deploymentId: d2, finalizedRef: "x", effectiveAt: T }), /is withdrawn/);

  // A mapping to the wrong subject
  await op("add-mapping", T + D, { provider: "fixture-px", providerId: "p-1", subjectId: A, method: "steward", validFrom: T + D });
  const mapped = async (at, knownAt) => (await mappingAt(db, { provider: "fixture-px", providerId: "p-1", at, knownAt })).subject_id;
  await refused("mapping: the same subject again is refused", op("correct-mapping", T + 6 * D, { provider: "fixture-px", providerId: "p-1", subjectId: A }), /already names/);
  await refused("mapping: an unknown subject is refused", op("correct-mapping", T + 6 * D, { provider: "fixture-px", providerId: "p-1", subjectId: mintId("asset") }), /not registered/);
  const cm = await op("correct-mapping", T + 6 * D, { provider: "fixture-px", providerId: "p-1", subjectId: B });
  check("mapping: corrected for its whole time, and as known before it still names the old subject", cm.status === "applied" && await mapped(T + 2 * D, T + 6 * D) === B && await mapped(T + 2 * D, T + 5 * D) === A, cm);
  const cl = await op("correct-mapping", T + 8 * D, { provider: "fixture-px", providerId: "p-1", effectiveAt: T + 7 * D });
  check("mapping: with a date it only ends there, and with no subject nothing replaces it", cl.status === "applied" && await mapped(T + 7 * D - 1, T + 8 * D) === B && await mapped(T + 7 * D, T + 8 * D) === null, cl);
  check("mapping: the event, which the public log shows, carries no provider id", !sql("SELECT before_json, after_json FROM registry_events WHERE op = 'correct-mapping'").some((e) => JSON.stringify(e).includes("p-1")));

  // A wrong class
  const lab = (subjectId, label, x = {}) => assertLabel(db, { subjectId, label, effectiveAt: T, ...x }, prov(T), { reason: "fixture", eventKey: `undo:l${++n}` });
  await lab(A, "stablecoin"); await lab(A, "rwa");
  const cls = async (asOf, knownAt) => classify(sql(`SELECT * FROM registry_labels WHERE subject_id = '${A}' AND valid_from <= ${asOf} AND recorded_at <= ${knownAt} AND (valid_to IS NULL OR valid_to > ${asOf} OR closed_at > ${knownAt})`)).primary;
  const from0 = await cls(T + D, T + D), other = from0 === "rwa" ? "stablecoin" : "rwa";
  const wrong = await op("correct-class", T + 9 * D, { subjectId: A, from: from0, to: "governance_token" }).catch((e) => ({ threw: e.code }));
  check("class: a label outside the vocabulary is an error", wrong.threw === "BAD_LABEL", wrong);
  const cc = await op("correct-class", T + 9 * D, { subjectId: A, from: from0, to: "protocol_token" });
  check("class: the corrected one decides at once, even over a label that comes first in precedence", cc.status === "applied" && await cls(T + D, T + 9 * D) === "protocol_token" && await cls(T + D, T + 8 * D) === from0, [cc, await cls(T + D, T + 9 * D)]);
  await refused("class: a label it does not carry cannot be corrected", op("correct-class", T + 9 * D, { subjectId: A, from: from0, to: null }), /carries no open label/);
  await refused("class: refused while another marked label would still decide", op("correct-class", T + 9 * D, { subjectId: A, from: other, to: "native_crypto" }), /still be classed protocol_token/);
  const rm = await op("correct-class", T + 10 * D, { subjectId: A, from: "protocol_token", to: null });
  check("class: removing one leaves the other label to decide", rm.status === "applied" && await cls(T + 9 * D, T + 10 * D) === other, rm);

  // A wrong supply figure
  const sup = (o = {}) => ({ subject: { subject_type: "asset", subject_id: A }, observed_at: T + D, ingested_at: T + D, source_id: "fixture-src", evidence_locator: "fixture:s", status: "observed", definition: "circulating", amount_base: "1000", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture", ...o });
  const s1 = await appendSupply(db, sup()), old = sql("SELECT * FROM supply_observations")[0];
  const fix = (o) => op("correct-supply", T + 11 * D, { observation: { observed_at: T + D, source_id: "fixture-src", status: "observed", amount_base: "900", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture", supersedes: s1.obs_id, ...o } });
  await refused("supply: the observation it replaces must exist", fix({ supersedes: "sob_none" }), /must name a recorded/);
  await refused("supply: the same figure again is refused", fix({ amount_base: "1000" }), /repeats/);
  const cs = await fix({ definition: "total", subject: { subject_type: "asset", subject_id: B } }), after = sql("SELECT * FROM supply_observations ORDER BY rowid");
  check("supply: a restatement is appended for the same series whatever the arguments say, and the old row is byte-identical", cs.status === "applied" && after.length === 2 && JSON.stringify(after[0]) === JSON.stringify(old) && after[1].supersedes === s1.obs_id && after[1].definition === "circulating" && after[1].subject_id === A && after[1].amount_base === "900" && after[1].ingested_at === T + 11 * D, [cs, after]);
  await refused("supply: a figure is replaced once; the next correction names the newer one", fix({ amount_base: "800" }), /changed while/);
  // Compared whole, not searched for digits: a random observation id can hold "900" or "1000".
  const logged = sql("SELECT before_json, after_json FROM registry_events WHERE op = 'correct-supply'").map((e) => [JSON.parse(e.before_json), JSON.parse(e.after_json)]);
  check("supply: the public log gets the two observation ids and no amount", JSON.stringify(logged) === JSON.stringify([[{ supply_obs_id: s1.obs_id, definition: "circulating" },
    { supply_obs_id: after[1].obs_id, definition: "circulating", effective_at: T + D }]]), logged);
  check("supply: it is not a change of the asset's status", (await resolveAsset(db, A, { asOf: T + 12 * D, knownAt: T + 12 * D })).lifecycle === "active");

  // A wrong relationship
  await addRelationship(db, { kind: "wraps", fromId: A, toId: B, validFrom: T }, prov(T), { reason: "fixture", eventKey: "undo:edge" });
  const C = await mint("asset"); await op("create-asset", T, { id: C, effectiveAt: T });
  const edges = async (asOf, knownAt) => (await relationshipsAsOf(db, A, { asOf, knownAt })).relationships.filter((e) => e.kind === "wraps").map((e) => e.to_id).join();
  await refused("relationship: a target of another kind is refused", op("correct-relationship", T + 12 * D, { kind: "wraps", fromId: A, toId: B, newToId: E1 }), /cannot replace/);
  await refused("relationship: an unknown target is refused", op("correct-relationship", T + 12 * D, { kind: "wraps", fromId: A, toId: B, newToId: mintId("asset") }), /not registered/);
  let lineage = null; try { await op("correct-relationship", T + 12 * D, { kind: "merged_into", fromId: A, toId: B }); } catch (e) { lineage = e.code; }
  const cr = await op("correct-relationship", T + 12 * D, { kind: "wraps", fromId: A, toId: B, newToId: C });
  check("relationship: corrected for its whole time, kept as known before, and lineage edges are refused", cr.status === "applied" && lineage === "BAD_VALUE" && await edges(T + D, T + 12 * D) === C && await edges(T + D, T + 11 * D) === B, [cr, lineage]);

  // Two corrections prepared from the same state: one is stored.
  await op("add-mapping", T + 13 * D, { provider: "fixture-px", providerId: "p-2", subjectId: A, method: "steward", validFrom: T });
  await lab(B, "rwa");
  const s3 = await appendSupply(db, sup({ definition: "total", amount_base: "5000" }));
  await op("delist", T + 13 * D, { assetId: C, effectiveAt: T + 13 * D });
  const d3 = await mint("deployment"); await op("add-deployment", T, { effectiveAt: T, deployment: { id: d3, assetId: B, ...parts, assetReference: "0x" + "6f".repeat(20), decimals: 18, finalized: false } });
  const base = { observed_at: T + D, source_id: "fixture-src", status: "observed", decimals: 0, units: "token", attribution: "issuer_reported", methodology_ref: "fixture", supersedes: s3.obs_id };
  for (const [name, a, b] of [
    ["correct-mapping", { provider: "fixture-px", providerId: "p-2", subjectId: B }, { provider: "fixture-px", providerId: "p-2", subjectId: C }],
    ["correct-class", { subjectId: B, from: "rwa", to: "protocol_token" }, { subjectId: B, from: "rwa", to: "native_crypto" }],
    ["correct-supply", { observation: { ...base, amount_base: "1" } }, { observation: { ...base, amount_base: "2" } }],
    ["correct-relationship", { kind: "wraps", fromId: A, toId: C, newToId: B }, { kind: "wraps", fromId: A, toId: C }],
    ["relist", { assetId: C, effectiveAt: T + 14 * D }, { assetId: C, effectiveAt: T + 15 * D }],
    ["finalize-deployment", { deploymentId: d3, finalizedRef: "b1", effectiveAt: T }, { deploymentId: d3, finalizedRef: "b2", effectiveAt: T }],
  ]) {
    const plans = []; for (const args of [a, b]) plans.push(await planEvent(db, { op: name, args, reason: "fixture", eventKey: `undo:race${++n}`, prov: prov(T + 16 * D) }));
    const out = []; for (const p of plans) out.push(p.status === "ready" ? await db.batch(p.statements).then(() => "stored", (e) => (/cas_conflict/.test(e.message) ? "refused" : e.message)) : p);
    check(`${name}: of two prepared from the same state, the second is refused`, out.join() === "stored,refused", out);
  }
}

// ---- one native asset per chain (#149) ------------------------------------
{
  const db = new D1("./migrations"), T = Date.UTC(2026, 0, 1); let n = 0;
  const A = mintId("asset"), B = mintId("asset"), first = mintId("deployment");
  const p = { sourceRef: "steward", observedAt: T, recordedAt: T + 1, recordedBy: "steward:fixture", evidenceLocator: "fixture:native" };
  const go = (op, args, f = applyEvent) => f(db, { op, args, reason: "fixture", eventKey: `native:${++n}`, prov: p });
  for (const id of [A, B]) await go("create-asset", { id, effectiveAt: T });
  const coin = (id, assetId, assetReference, chainReference = "990021") => ({ id, assetId, chainNamespace: "eip155", chainReference, assetNamespace: "slip44", assetReference, finalized: true, firstSeenRef: "b1" });
  const add = (d, f) => go("add-deployment", { deployment: d, effectiveAt: T }, f);
  check("native: the first is recorded", (await add(coin(first, A, "60"))).status === "applied");
  const second = await add(coin(mintId("deployment"), B, "614"));
  check("native: a second coin type on that chain is a conflict naming the first", second.status === "rejected-conflict" && /990021\/slip44:60/.test(second.error), second);
  const plans = [await add(coin(mintId("deployment"), A, "60", "990022"), planEvent), await add(coin(mintId("deployment"), B, "614", "990022"), planEvent)];
  const stored = []; for (const x of plans) stored.push(await db.batch(x.statements).then(() => "stored", (e) => (/cas_conflict/.test(e.message) ? "refused" : e.message)));
  check("native: of two prepared before either is stored, the second is refused", stored.join() === "stored,refused", stored);
  const moved = await go("migrate-contract", { fromDeploymentId: first, to: coin(mintId("deployment"), A, "966"), effectiveAt: T + 1000 });
  check("native: correcting the coin type closes the first and records the other", moved.status === "applied"
    && db.db.prepare("SELECT natural_key k FROM registry_deployments WHERE chain_reference = '990021' AND valid_to IS NULL").all().map((x) => x.k).join() === "eip155:990021/slip44:966", moved);
}

const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
