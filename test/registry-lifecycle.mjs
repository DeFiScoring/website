// Registry lifecycle (#152): worker/lib/registry-lifecycle.js over the #150
// tables. Each fixture in test/fixtures/registry-lifecycle/ is a synthetic,
// replayable event log; every check asserts current and as-of resolution.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { D1 } from "./d1.mjs";
import { REGISTRY_TABLES, listDeployments, relationshipsAsOf } from "../worker/lib/registry.js";
import {
  applyEvent, resolveAsset, resolveContract, resolveTicker, nameAt, publishedDeployments,
  mintRegistryId, isIssued, rename, merge, split, createAssetOp, OP_RESULT, OPERATIONS,
} from "../worker/lib/registry-lifecycle.js";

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

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
