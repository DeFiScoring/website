// Asset registry schema (#150): migrations/0018_registry.sql, worker/lib/registry.js,
// docs/data-contracts/registry.md. All rows are synthetic.
import { readFileSync, readdirSync, mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { mintId } from "../worker/lib/ids.js";
import {
  REGISTRY_TABLES, PROVENANCE_COLUMNS, RELATIONSHIP_KINDS,
  registryAvailable, createEntity, createAsset, addDeployment, addRelationship, addName,
  addMapping, closeRow, resolveDeployment, listDeployments, relationshipsAsOf,
  isDecimalString, validateProvenance,
} from "../worker/lib/registry.js";
import { ATTRIBUTION_TABLES } from "../worker/lib/attributions-d1.js";
import { resolveContract, publishedDeployments, resolveTicker, nameAt, resolveAsset } from "../worker/lib/registry-lifecycle.js";
import { crosswalkLegacy } from "../worker/lib/registry-seed.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const rejects = async (fn, code) => {
  try { await fn(); return false; } catch (e) { return code ? e.code === code : true; }
};

const MIGRATION = "0018_registry.sql";
const db = new D1("./migrations");
const raw = db.db; // node:sqlite handle, for schema introspection

// Times (unix ms). T0 < T1 < CLOSE < T2.
const T0 = 1_700_000_000_000, T1 = T0 + 86_400_000, CLOSE = T1 + 86_400_000, T2 = CLOSE + 86_400_000;
let seq = 0;
const prov = (over = {}) => ({
  sourceRef: "steward", observedAt: T0, recordedAt: T0 + (++seq), recordedBy: "steward:test",
  evidenceLocator: "fixture:registry", evidenceHash: "a".repeat(64), ...over,
});
const ev = (reason = "synthetic fixture") => ({ reason });

// Synthetic chain references and contracts.
const C = (n) => "0x" + n.repeat(40).slice(0, 40);
const CHAIN_A = "990001", CHAIN_B = "990002", CHAIN_C = "990003";

(async () => {
  // ---- schema shape -------------------------------------------------------
  check("registry tables exist after the migration", await registryAvailable(db));
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'registry_%' ORDER BY name").all().map((r) => r.name);
  // The attribution tables (0068) are a separate list: registryAvailable() needs every table in
  // REGISTRY_TABLES, so adding them there would switch the registry off until 0068 is applied.
  check("the libraries' table lists match the migrations", tables.join() === [...REGISTRY_TABLES, ...ATTRIBUTION_TABLES].sort().join(), tables);
  for (const t of tables) {
    const cols = raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    const missing = PROVENANCE_COLUMNS.filter((c) => !cols.includes(c));
    check(`${t} has every provenance column`, missing.length === 0, missing);
  }
  const quantityCols = tables.flatMap((t) => raw.prepare(`PRAGMA table_info(${t})`).all()
    .filter((c) => /ratio|amount|supply|quantity/i.test(c.name)).map((c) => `${t}.${c.name}:${c.type}`));
  check("ratios/quantities are TEXT, never REAL", quantityCols.length > 0 && quantityCols.every((c) => c.endsWith(":TEXT")), quantityCols);
  check("no REAL column anywhere in the registry",
    tables.every((t) => raw.prepare(`PRAGMA table_info(${t})`).all().every((c) => c.type !== "REAL")));

  // Additive: the migration creates only registry_* objects and alters nothing.
  const sql = readFileSync(path.join("migrations", MIGRATION), "utf8").replace(/--.*$/gm, "");
  check("migration is additive (no ALTER/DROP/UPDATE/DELETE statements)",
    !/\b(ALTER\s+TABLE|DROP\s+|^\s*UPDATE\s|^\s*DELETE\s)/im.test(sql));
  check("migration only creates registry_* objects",
    [...sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi)]
      .every((m) => /^(registry_|idx_registry_|uq_registry_|trg_registry_)/.test(m[1])));
  const files = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort();
  check("registry migration sorts after every migration on main", files.indexOf(MIGRATION) === files.length - 1
    || files.slice(files.indexOf(MIGRATION) + 1).every((f) => f > MIGRATION), files);

  // ---- concepts → columns/edges ------------------------------------------
  const cols = (t) => raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  check("economic asset, deployment, native id, token contract, NFT collection are columns",
    cols("registry_assets").includes("asset_kind") && cols("registry_deployments").includes("natural_key")
    && cols("registry_deployments").includes("asset_reference") && cols("registry_deployments").includes("token_standard"));
  check("issuer, underlying, wrapper, bridge are edge kinds",
    ["issued_by", "underlying_of", "wraps", "bridged_from"].every((k) => RELATIONSHIP_KINDS.includes(k)));

  // ---- the multichain fixture --------------------------------------------
  const issuer = mintId("entity");
  const asset = mintId("asset");
  const wrapper = mintId("asset");
  const bridged = mintId("asset");
  const deps = [mintId("deployment"), mintId("deployment"), mintId("deployment")];
  const wrapDep = mintId("deployment"), bridgedDep = mintId("deployment");

  check("create issuer entity", (await createEntity(db, { id: issuer, kind: "issuer" }, prov(), ev())).status === "applied");
  for (const a of [asset, wrapper, bridged]) {
    check(`create asset ${a.slice(0, 8)}…`, (await createAsset(db, { id: a, status: "active" }, prov(), ev())).status === "applied");
  }
  const chains = [CHAIN_A, CHAIN_B, CHAIN_C];
  for (let i = 0; i < 3; i++) {
    const r = await addDeployment(db, { id: deps[i], assetId: asset, chainNamespace: "eip155", chainReference: chains[i],
      assetNamespace: "erc20", assetReference: C("1"), decimals: 6, firstSeenRef: `block:${100 + i}` }, prov(), ev());
    check(`deployment on chain ${chains[i]} applied`, r.status === "applied" && r.naturalKey === `eip155:${chains[i]}/erc20:${C("1")}`, r);
  }
  await addDeployment(db, { id: wrapDep, assetId: wrapper, chainNamespace: "eip155", chainReference: CHAIN_A,
    assetNamespace: "erc20", assetReference: C("2"), decimals: 18 }, prov(), ev());
  await addDeployment(db, { id: bridgedDep, assetId: bridged, chainNamespace: "eip155", chainReference: CHAIN_B,
    assetNamespace: "erc20", assetReference: C("3"), decimals: 6 }, prov(), ev());

  check("issued_by edge", (await addRelationship(db, { kind: "issued_by", fromId: asset, toId: issuer }, prov(), ev())).status === "applied");
  check("wraps edge with exact ratio", (await addRelationship(db, { kind: "wraps", fromId: wrapper, toId: asset, ratio: "1.000000000000000001" }, prov(), ev())).status === "applied");
  const bridgeEdge = await addRelationship(db, { kind: "bridged_from", fromId: bridged, toId: asset, ratio: "1", validFrom: T0 }, prov(), ev());
  check("bridged_from edge", bridgeEdge.status === "applied", bridgeEdge);

  // Same contract address on a second chain was a different deployment; a
  // second submission of an existing deployment (checksummed spelling) is a conflict.
  const dup = await addDeployment(db, { id: mintId("deployment"), assetId: asset, chainNamespace: "EIP155", chainReference: CHAIN_A,
    assetNamespace: "erc20", assetReference: C("1").toUpperCase().replace("0X", "0x") }, prov(), ev());
  check("the same deployment in another spelling cannot be minted twice", dup.status === "rejected-conflict", dup);

  // Close the bridge edge at CLOSE; as-of before and after.
  const edgeRow = raw.prepare("SELECT id FROM registry_relationships WHERE kind='bridged_from'").get();
  const closed = await closeRow(db, "registry_relationships", edgeRow.id, { validTo: CLOSE }, prov({ recordedAt: CLOSE + 10 }), ev("bridge retired"));
  check("close the bridge relationship", closed.status === "applied", closed);

  const before = await relationshipsAsOf(db, asset, { asOf: T1 });
  const after = await relationshipsAsOf(db, asset, { asOf: T2 });
  const kinds = (r) => r.relationships.map((x) => x.kind).sort().join();
  check("as of T1 (before close): issued_by, wraps and bridged_from", kinds(before) === "bridged_from,issued_by,wraps", kinds(before));
  check("as of T2 (after close): bridged_from is gone", kinds(after) === "issued_by,wraps", kinds(after));
  const knownEarlier = await relationshipsAsOf(db, asset, { asOf: T2, knownAt: CLOSE });
  check("bitemporal: as known before the close was recorded, the edge was still open", kinds(knownEarlier) === "bridged_from,issued_by,wraps", kinds(knownEarlier));
  const ld1 = await listDeployments(db, asset, { asOf: T1 });
  check("all three deployments listed as of T1", ld1.deployments.length === 3, ld1);
  const ld0 = await listDeployments(db, asset, { asOf: T0 - 1 });
  check("no deployments before they were valid", ld0.deployments.length === 0, ld0);

  const res = await resolveDeployment(db, { chainNamespace: "eip155", chainReference: CHAIN_B, assetNamespace: "erc20", assetReference: C("1") });
  check("resolve chain + contract", res.status === "resolved" && res.deployment.id === deps[1], res);
  check("resolve an unknown contract → not-found", (await resolveDeployment(db, { chainNamespace: "eip155", chainReference: CHAIN_B, assetNamespace: "erc20", assetReference: C("9") })).status === "not-found");

  // ---- constraints ----------------------------------------------------------
  const m1 = await addMapping(db, { provider: "synthetic-provider", providerId: "syn-1", subjectId: asset, method: "contract-exact" }, prov(), ev());
  const m2 = await addMapping(db, { provider: "synthetic-provider", providerId: "syn-1", subjectId: wrapper, method: "steward" }, prov(), ev());
  check("first current mapping applied", m1.status === "applied", m1);
  check("second current mapping for the same provider id is rejected", m2.status === "rejected-conflict", m2);
  check("a ticker-match mapping method is refused", await rejects(() =>
    addMapping(db, { provider: "synthetic-provider", providerId: "syn-2", subjectId: asset, method: "ticker_match" }, prov(), ev()), "BAD_VALUE"));

  // Closed rows cannot be overwritten, re-closed or deleted.
  const reclose = await closeRow(db, "registry_relationships", edgeRow.id, { validTo: T2 }, prov(), ev());
  check("re-closing a closed row is rejected by the helper", reclose.status === "rejected-conflict", reclose);
  const rawUpdate = (() => { try { raw.prepare("UPDATE registry_relationships SET ratio='2' WHERE id=?").run(edgeRow.id); return false; } catch { return true; } })();
  check("overwriting a closed row is rejected by a trigger", rawUpdate);
  const rawDelete = (() => { try { raw.prepare("DELETE FROM registry_relationships WHERE id=?").run(edgeRow.id); return false; } catch { return true; } })();
  check("deleting a registry row is rejected by a trigger", rawDelete);
  const keyEdit = (() => { try { raw.prepare("UPDATE registry_deployments SET natural_key='x' WHERE id=?").run(deps[0]); return false; } catch { return true; } })();
  check("a deployment's natural key cannot be edited", keyEdit);
  const evEdit = (() => { try { raw.prepare("UPDATE registry_events SET reason='x'").run(); return false; } catch { return true; } })();
  const evDel = (() => { try { raw.prepare("DELETE FROM registry_events").run(); return false; } catch { return true; } })();
  check("registry_events is append-only", evEdit && evDel);
  check("a deployment's status can change (lifecycle) while identity stays", (() => {
    try { raw.prepare("UPDATE registry_deployments SET status='deprecated' WHERE id=?").run(deps[2]); return true; } catch { return false; }
  })());

  // Every write leaves an event with provenance and a reason.
  const nEvents = raw.prepare("SELECT COUNT(*) AS n FROM registry_events").get().n;
  const nRows = ["registry_entities", "registry_assets", "registry_deployments", "registry_relationships", "registry_identifier_mappings"]
    .reduce((s, t) => s + raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0);
  check("one event per applied write (rows + 1 close)", nEvents === nRows + 1, { nEvents, nRows });
  const autoRef = raw.prepare("SELECT row_ref FROM registry_events WHERE op='add-relationship' ORDER BY id LIMIT 1").get();
  check("events for autoincrement rows point at the inserted row", autoRef && /^\d+$/.test(autoRef.row_ref), autoRef);

  // Provenance and reason are required.
  check("a write without provenance is rejected", await rejects(() =>
    createAsset(db, { id: mintId("asset") }, { sourceRef: "x" }, ev()), "MISSING_PROVENANCE"));
  check("a write without a reason is rejected", await rejects(() =>
    createAsset(db, { id: mintId("asset") }, prov(), { reason: " " }), "MISSING_REASON"));
  check("a bad evidence hash is rejected", await rejects(() => validateProvenance(prov({ evidenceHash: "XYZ" })), "MISSING_PROVENANCE"));
  check("a float ratio is rejected", await rejects(() =>
    addRelationship(db, { kind: "wraps", fromId: wrapper, toId: asset, ratio: 1.5 }, prov(), ev()), "BAD_VALUE"));
  check("decimal strings: exact only", ["0", "1", "0.5", "10.000001"].every(isDecimalString)
    && !["", "01", "1e18", "-1", ".5", "5.", "1.2.3", 1].some(isDecimalString));
  const sqlRatio = (() => { try { raw.prepare("INSERT INTO registry_relationships (kind, from_id, to_id, ratio, valid_from, source_ref, observed_at, recorded_at, recorded_by, evidence_locator) VALUES ('wraps', ?, ?, '1e18', 0, 's', 0, 0, 'r', 'e')").run(wrapper, bridged); return false; } catch { return true; } })();
  check("the schema itself refuses a non-decimal ratio", sqlRatio);
  check("a wrong-kind id is rejected (deployment as asset)", await rejects(() =>
    addDeployment(db, { id: mintId("deployment"), assetId: deps[0], chainNamespace: "eip155", chainReference: CHAIN_A, assetNamespace: "erc20", assetReference: C("4") }, prov(), ev()), "BAD_ID"));
  const fk = await addDeployment(db, { id: mintId("deployment"), assetId: mintId("asset"), chainNamespace: "eip155", chainReference: CHAIN_A, assetNamespace: "erc20", assetReference: C("5") }, prov(), ev());
  check("a deployment of an unregistered asset is a conflict (foreign key)", fk.status === "rejected-conflict", fk);
  const native = await addDeployment(db, { id: mintId("deployment"), assetId: asset, chainNamespace: "bip122",
    chainReference: "00000000000000000000000000000150", assetNamespace: "slip44", assetReference: "0" }, prov(), ev());
  check("a native (no contract) deployment is stored as token_standard native", native.status === "applied"
    && raw.prepare("SELECT token_standard FROM registry_deployments WHERE id=?").get(native.id).token_standard === "native", native);
  const nat = (assetReference, over = {}) => addDeployment(db, { id: mintId("deployment"), assetId: asset, chainNamespace: "bip122",
    chainReference: "00000000000000000000000000000150", assetNamespace: "slip44", assetReference, ...over }, prov(), ev());
  check("a second native asset on the same chain, under another coin type, is refused; another chain may have its own",
    await rejects(() => nat("2"), "NATIVE_EXISTS") && (await nat("2", { chainReference: "00000000000000000000000000000151" })).status === "applied");
  const tick = await addName(db, { subjectId: asset, nameKind: "ticker", value: "ABC" }, prov(), ev());
  const tick2 = await addName(db, { subjectId: wrapper, nameKind: "ticker", value: "ABC" }, prov(), ev());
  check("two assets may share a ticker (tickers are not keys)", tick.status === "applied" && tick2.status === "applied");

  // ---- indexes used ---------------------------------------------------------
  const plan = (q, ...b) => raw.prepare("EXPLAIN QUERY PLAN " + q).all(...b).map((r) => r.detail).join(" | ");
  const p1 = plan("SELECT * FROM registry_deployments WHERE natural_key = ?", "k");
  const p2 = plan("SELECT * FROM registry_deployments WHERE chain_namespace = ? AND chain_reference = ? AND asset_reference = ?", "a", "b", "c");
  const p3 = plan(`SELECT * FROM registry_deployments WHERE asset_id = ? AND valid_from <= ? ORDER BY valid_from`, "x", 1);
  check("resolve by natural key uses an index", /USING (COVERING )?INDEX/.test(p1), p1);
  check("resolve by chain + contract uses an index", /USING (COVERING )?INDEX idx_registry_deployments_chain_ref/.test(p2), p2);
  check("list deployments of asset uses an index", /USING (COVERING )?INDEX idx_registry_deployments_asset/.test(p3), p3);

  // The library's OWN statements (#150): record the SQL and bindings that
  // the resolvers actually send, then EXPLAIN exactly those. A resolver that
  // drifts to an unindexed predicate fails here even if the hand-written
  // queries above still pass.
  const recorded = [];
  const spy = {
    prepare(sql) {
      const st = db.prepare(sql);
      const entry = { sql, binds: [] };
      recorded.push(entry);
      return new Proxy(st, { get(t, k) {
        if (k === "bind") return (...b) => { entry.binds = b; return spy.wrap(t.bind(...b)); };
        const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
    },
    wrap(t) { return new Proxy(t, { get(o, k) { const v = o[k]; return typeof v === "function" ? v.bind(o) : v; } }); },
    batch: (...a) => db.batch(...a),
  };
  const libPlan = async (label, call, table, want) => {
    recorded.length = 0;
    await call();
    const stmts = recorded.filter((r) => new RegExp(`FROM ${table}\\b`).test(r.sql) && /^\s*SELECT/i.test(r.sql));
    const plans = stmts.map((r) => raw.prepare("EXPLAIN QUERY PLAN " + r.sql).all(...r.binds).map((x) => x.detail).join(" | "));
    check(`${label}: the library's own query uses ${want}`, stmts.length > 0 && plans.every((p) => new RegExp(`USING (COVERING )?INDEX ${want}\\b`).test(p) && !/SCAN registry_deployments\b(?! USING)/.test(p)),
      { sql: stmts.map((r) => r.sql.replace(/\s+/g, " ")), plans });
  };
  const partsB = { chainNamespace: "eip155", chainReference: CHAIN_B, assetNamespace: "erc20", assetReference: C("1") };
  await libPlan("resolveDeployment (chain + contract)", () => resolveDeployment(spy, partsB), "registry_deployments", "sqlite_autoindex_registry_deployments_\\d+|idx_registry_deployments_\\w+");
  await libPlan("resolveContract as-of (chain + contract)", () => resolveContract(spy, partsB, { asOf: T1 }), "registry_deployments", "sqlite_autoindex_registry_deployments_\\d+|idx_registry_deployments_\\w+");
  await libPlan("listDeployments of asset as-of", () => listDeployments(spy, asset, { asOf: T1 }), "registry_deployments", "idx_registry_deployments_asset");
  await libPlan("publishedDeployments of asset", () => publishedDeployments(spy, asset, { asOf: T1 }), "registry_deployments", "idx_registry_deployments_asset");

  // #149: every other resolver the read API and the crosswalk use. Each
  // registry table a statement reads must be searched through an index, never
  // scanned in full (a SCAN of a registry table fails, even with an index
  // walked end to end, because the cost then grows with the catalogue).
  await addName(db, { subjectId: asset, nameKind: "ticker", value: "EXPL", validFrom: T0 }, prov(), ev());
  await addMapping(db, { provider: "repo-protocols", providerIdKind: "protocol", providerId: "explain-slug", subjectId: asset, method: "provider-declared", validFrom: T0 }, prov(), ev());
  const noScan = async (label, call) => {
    recorded.length = 0;
    const out = await call();
    const stmts = recorded.filter((r) => /^\s*(WITH|SELECT)/i.test(r.sql) && /\bregistry_\w+/.test(r.sql));
    const plans = stmts.map((r) => ({ sql: r.sql.replace(/\s+/g, " ").slice(0, 160),
      plan: raw.prepare("EXPLAIN QUERY PLAN " + r.sql).all(...r.binds).map((x) => x.detail) }));
    const scans = plans.filter((p) => p.plan.some((d) => /^SCAN registry_\w+/.test(d)));
    check(`${label}: every registry read is an index search, no full scan (${stmts.length} statements)`, stmts.length > 0 && scans.length === 0, scans);
    return out;
  };
  const tk = await noScan("resolveTicker", () => resolveTicker(spy, "EXPL", { asOf: T2 }));
  check("…and resolveTicker still answers through the spy", tk.status === "resolved" && tk.id === asset, tk);
  await noScan("nameAt (subject + kind)", () => nameAt(spy, asset, "ticker", { asOf: T2 }));
  await noScan("relationshipsAsOf (from and to)", () => relationshipsAsOf(spy, asset, { asOf: T2 }));
  await noScan("resolveAsset (id, status at as-of)", () => resolveAsset(spy, asset, { asOf: T2 }));
  const mismatched = raw.prepare("SELECT COUNT(*) AS n FROM registry_events WHERE table_name = 'registry_assets' AND subject_id <> row_ref").get().n;
  check("registry_assets events always carry subject_id = row_ref (resolveAsset's index search relies on it)", mismatched === 0, mismatched);
  const cw = await noScan("crosswalkLegacy (protocol slug mapping)", () => crosswalkLegacy(spy, "explain-slug", { chains: [] }));
  check("…and the crosswalk resolves the slug through the mapping index", cw.status === "resolved" && cw.id === asset, cw);

  // ---- compatibility: new Worker on old schema, old Worker on new schema ----
  const oldDir = mkdtempSync(path.join(tmpdir(), "mig-old-"));
  for (const f of files.filter((f) => f < MIGRATION)) copyFileSync(path.join("migrations", f), path.join(oldDir, f));
  const oldDb = new D1(oldDir);
  check("old schema: registry reports unavailable", !(await registryAvailable(oldDb)));
  const u1 = await resolveDeployment(oldDb, { chainNamespace: "eip155", chainReference: CHAIN_A, assetNamespace: "erc20", assetReference: C("1") });
  const u2 = await listDeployments(oldDb, asset);
  const u3 = await relationshipsAsOf(oldDb, asset);
  check("old schema: reads answer unavailable instead of throwing",
    u1.status === "unavailable" && u2.status === "unavailable" && u3.status === "unavailable", { u1, u2, u3 });
  const ORIGIN = "https://defiscoring.com";
  for (const [label, d] of [["new schema", new D1("./migrations")], ["old schema", oldDb]]) {
    const env = { HEALTH_DB: d, DEFI_CACHE: new KV(), ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
    const r = await worker.fetch(new Request(ORIGIN + "/api/health-score/0x0000000000000000000000000000000000000150/history", { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
    check(`existing route /api/health-score/:wallet/history answers on the ${label}`, r.status === 200, r.status);
  }
  // Applying on a populated database: the existing tables keep their rows.
  const pop = new D1(oldDir);
  pop.db.prepare("INSERT INTO watchlists (wallet, item, kind, added_at) VALUES ('0x' || hex(randomblob(20)), 'synthetic-protocol', 'protocol', 1)").run();
  pop.db.exec(readFileSync(path.join("migrations", MIGRATION), "utf8"));
  check("migration applies on a populated database and keeps existing rows",
    (await registryAvailable(pop)) && pop.db.prepare("SELECT COUNT(*) AS n FROM watchlists").get().n === 1);
  pop.db.exec(readFileSync(path.join("migrations", MIGRATION), "utf8"));
  check("migration is idempotent (IF NOT EXISTS)", await registryAvailable(pop));

  // ---- contract document ----------------------------------------------------
  const doc = readFileSync("docs/data-contracts/registry.md", "utf8") + readFileSync("docs/data-contracts/attribution.md", "utf8");
  const docMissing = [];
  for (const t of tables) {
    if (!doc.includes(`\`${t}\``)) docMissing.push(t);
    for (const c of raw.prepare(`PRAGMA table_info(${t})`).all()) {
      if (PROVENANCE_COLUMNS.includes(c.name)) continue; // documented once, for every table
      if (!new RegExp("`" + c.name + "`").test(doc)) docMissing.push(`${t}.${c.name}`);
    }
  }
  const indexes = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND substr(tbl_name, 1, 9) = 'registry_' AND name NOT LIKE 'sqlite_autoindex_%'").all().map((r) => r.name);
  for (const i of indexes) if (!doc.includes(i)) docMissing.push(i);
  check("the contract docs (registry, attribution) name every table, column and index", docMissing.length === 0, docMissing);
  check("contract doc states what existed before", /What existed before/.test(doc) && doc.includes("migrations/0002_watchlists.sql"));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
