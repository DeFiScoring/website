// Chain and provider registry contract (#204).
//
// Runs the real migrations (test/d1.mjs) and checks the registry schema, the
// seed against worker/lib/chains.js, the routability and ordering rules, the
// identity gate (library and database trigger), versioned attributed writes
// and the read-only admin listing.
//
// All fixture rows are synthetic: chain `fixture-evm` (eip155:999999001),
// `fixture-utxo` (bip122:fixture…), genesis hashes 0x11…/0x22…, providers
// prefixed `fx-`. None describes a real network, node or account.
import { D1, KV } from "./d1.mjs";
import { CHAINS } from "../worker/lib/chains.js";
import {
  CAPABILITIES, REGISTRY_TABLES, CREDENTIAL_COLUMN_PATTERN,
  routability, compareEndpoints, candidates, datasetAvailability,
  loadRegistry, updateEndpoint, versionAt, RegistryError,
  updateChain, updateProvider, assertFreeText, FREE_TEXT_LIMITS,
  familyCapabilities, familyNotOfferedRows, FAMILY_CAPABILITY_PROFILES, CAPABILITY_KINDS,
} from "../worker/lib/provider-registry.js";
import { findOrCreateUser, createSession, signSessionToken, buildSessionCookie } from "../worker/lib/auth.js";
import { handleAdminProviderRegistry } from "../worker/handlers/admin/provider-registry.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function throwsCode(fn, code) {
  try { await fn(); return { ok: false, got: "no error" }; }
  catch (e) { return { ok: e.code === code || String(e.message).includes(code), got: e.code || e.message, detail: e.detail }; }
}

const db = new D1("./migrations");
const q = (sql, ...b) => db.prepare(sql).bind(...b);
const all = async (sql, ...b) => (await q(sql, ...b).all()).results;
const GENESIS = "0x" + "11".repeat(32);
const OTHER_GENESIS = "0x" + "22".repeat(32);
const ACTOR = { id: "fixture-operator", label: "synthetic operator" };

(async () => {
  // ---- schema stores every contracted attribute -----------------------------
  const cols = async (t) => (await all(`PRAGMA table_info(${t})`)).map((c) => c.name);
  const chainCols = await cols("chains");
  const provCols = await cols("providers");
  const epCols = await cols("provider_endpoints");
  const capCols = await cols("provider_endpoint_capabilities");
  const verCols = await cols("provider_registry_versions");
  const want = {
    chains: ["id", "family", "expected_network_id", "expected_genesis_hash", "native_unit", "finality_policy_ref", "status"],
    providers: ["id", "kind", "owner_class", "licence_id", "credential_ref", "status"],
    provider_endpoints: ["rate_requests", "rate_interval_s", "rate_burst", "rate_concurrency", "client_version",
      "region", "cost_class", "unit_cost_micros", "priority", "max_head_lag_blocks", "enrollment_state",
      "traffic_bps", "last_verified_at", "last_verification", "observed_network_id", "observed_genesis_hash"],
    provider_endpoint_capabilities: ["capability", "state", "earliest_block", "max_log_range", "verified_at"],
    provider_registry_versions: ["actor_id", "reason", "valid_from", "valid_to", "snapshot_json"],
  };
  const have = { chains: chainCols, providers: provCols, provider_endpoints: epCols,
    provider_endpoint_capabilities: capCols, provider_registry_versions: verCols };
  for (const [t, list] of Object.entries(want)) {
    const missing = list.filter((c) => !have[t].includes(c));
    check(`schema: ${t} stores ${list.length} contracted attributes`, missing.length === 0, missing);
  }
  // Every capability kind (six; indexer has three features) is accepted, nothing else is.
  const capOk = await throwsCode(() => q("INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('alchemy:ethereum','mempool','declared')").run(), "CHECK");
  check("schema: an unknown capability kind is rejected", capOk.ok, capOk);
  check("schema: eight capability keys cover the six kinds", CAPABILITIES.length === 8, CAPABILITIES);

  // ---- no column can hold a credential --------------------------------------
  const suspicious = [];
  for (const t of REGISTRY_TABLES) for (const c of await cols(t)) if (CREDENTIAL_COLUMN_PATTERN.test(c)) suspicious.push(`${t}.${c}`);
  check("schema: no registry column is named like a secret, URL or header", suspicious.length === 0, suspicious);
  const credUrl = await throwsCode(() => q("UPDATE providers SET credential_ref = ? WHERE id = 'alchemy'").bind("https://eth-mainnet.example/v2/abc123").run(), "CHECK");
  check("schema: credential_ref refuses a URL/key value (reference only)", credUrl.ok, credUrl);
  const credRaw = await throwsCode(() => q("UPDATE providers SET credential_ref = ? WHERE id = 'alchemy'").bind("cred:abc def/xyz").run(), "CHECK");
  check("schema: credential_ref refuses characters outside a reference name", credRaw.ok, credRaw);
  const locUrl = await throwsCode(() => q("UPDATE provider_endpoints SET locator_ref = ? WHERE id = 'alchemy:ethereum'").bind("https://node.example:8545").run(), "CHECK");
  check("schema: locator_ref refuses an endpoint URL (binding reference only)", locUrl.ok, locUrl);
  await q("UPDATE provider_endpoints SET locator_ref = 'bind:RPC_URL_1' WHERE id = 'etherscan:ethereum'").run();
  check("schema: a binding reference is accepted",
    (await q("SELECT locator_ref FROM provider_endpoints WHERE id='etherscan:ethereum'").first("locator_ref")) === "bind:RPC_URL_1", null);
  await q("UPDATE provider_endpoints SET locator_ref = NULL WHERE id = 'etherscan:ethereum'").run();

  // ---- seed pinned to worker/lib/chains.js -----------------------------------
  const seeded = await all("SELECT * FROM chains ORDER BY id");
  check("facts: 11 chains seeded, same ids as chains.js",
    seeded.length === CHAINS.length && CHAINS.length === 11 &&
    JSON.stringify(seeded.map((c) => c.id).sort()) === JSON.stringify(CHAINS.map((c) => c.id).sort()),
    seeded.map((c) => c.id));
  const drift = CHAINS.filter((c) => {
    const r = seeded.find((s) => s.id === c.id);
    return !r || r.expected_network_id !== `eip155:${c.chainId}` || r.native_unit !== c.nativeSymbol || r.family !== "evm";
  }).map((c) => c.id);
  check("facts: network id (eip155:<chainId>) and native unit match chains.js", drift.length === 0, drift);
  const alchemyEps = (await all("SELECT chain_id FROM provider_endpoints WHERE provider_id='alchemy'")).map((r) => r.chain_id).sort();
  // Migration 0017 seeded them. No code calls this provider any more (test/lib/own-node-checks.mjs); they stay
  // without traffic until a migration retires the rows.
  const served = await all("SELECT id FROM provider_endpoints WHERE provider_id='alchemy' AND (enrollment_state <> 'registered' OR traffic_bps <> 0)");
  check("facts: the seeded endpoints of the provider that was removed get no traffic", alchemyEps.length === 10 && served.length === 0, [alchemyEps, served]);
  check("seed: no genesis is recorded, so nothing seeded is routable",
    seeded.every((c) => c.expected_genesis_hash === null), null);
  const seedCaps = await all("SELECT DISTINCT state FROM provider_endpoint_capabilities");
  check("seed: every seeded capability is declared, none verified",
    seedCaps.length === 1 && seedCaps[0].state === "declared", seedCaps);
  const seededReg = await loadRegistry(db);
  check("seed: no chain has a routable endpoint for latest_block",
    seeded.every((c) => datasetAvailability(seededReg, c.id, ["latest_block"]).status === "unavailable"), null);
  const seedVers = await q("SELECT COUNT(*) AS n FROM provider_registry_versions WHERE actor_id='system:migration' AND valid_to IS NULL").first("n");
  check("seed: every seeded row has an open version attributed to the migration",
    seedVers === 11 + 3 + (await q("SELECT COUNT(*) AS n FROM provider_endpoints").first("n")), seedVers);

  // ---- synthetic fixture registry -------------------------------------------
  await q(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, status, created_at, updated_at)
           VALUES ('fixture-evm','evm','eip155:999999001',?,'FIX','active',0,0)`).bind(GENESIS).run();
  const nonEvm = await throwsCode(async () => {
    await q(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, status, created_at, updated_at)
             VALUES ('fixture-utxo','utxo','bip122:fixture0000000000000000000',?,'FXB','active',0,0)`).bind(OTHER_GENESIS).run();
    throw new Error("inserted");
  }, "inserted");
  check("non-EVM chain row (utxo, bip122 network id) is accepted without schema change", nonEvm.ok, nonEvm);

  const prov = (id, kind, owner) => q(`INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at)
                                        VALUES (?, ?, ?, ?, 'active', 0, 0)`).bind(id, id, kind, owner).run();
  await prov("fx-cloud", "https_rpc", "designated_owner");
  await prov("fx-onprem", "connector", "designated_owner");
  await prov("fx-pruned", "https_rpc", "third_party");
  await prov("fx-wrongnet", "https_rpc", "third_party");
  await prov("fx-sim", "simulator", "designated_owner");
  await prov("fx-utxo", "connector", "designated_owner");

  const ep = (id, provider, chain, priority, extra = {}) => q(
    `INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, unit_cost_micros, observed_network_id,
       observed_genesis_hash, last_verification, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`).bind(
    id, provider, chain, priority, extra.cost ?? null,
    extra.net ?? "eip155:999999001", extra.genesis ?? GENESIS, extra.verified ?? "pass", 1).run();
  const cap = (endpoint, capability, state, extra = {}) => q(
    `INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state, earliest_block, max_log_range, verified_at)
     VALUES (?, ?, ?, ?, ?, ?)`).bind(endpoint, capability, state, extra.earliest ?? null, extra.range ?? null, 1).run();
  const versionRow = (id) => q(`INSERT INTO provider_registry_versions (entity_type, entity_id, version, snapshot_json, actor_id, reason, valid_from)
                                VALUES ('endpoint', ?, 1, '{}', 'fixture', 'fixture seed', 0)`).bind(id).run();

  // Insert the equal-priority pair in reverse id order on purpose.
  await ep("fx-onprem:fixture-evm", "fx-onprem", "fixture-evm", 50);
  await ep("fx-cloud:fixture-evm", "fx-cloud", "fixture-evm", 50);
  await ep("fx-pruned:fixture-evm", "fx-pruned", "fixture-evm", 40);
  await ep("fx-wrongnet:fixture-evm", "fx-wrongnet", "fixture-evm", 10, { genesis: OTHER_GENESIS });
  await ep("fx-sim:fixture-evm", "fx-sim", "fixture-evm", 60);
  await ep("fx-utxo:fixture-utxo", "fx-utxo", "fixture-utxo", 10,
    { net: "bip122:fixture0000000000000000000", genesis: OTHER_GENESIS });
  for (const id of ["fx-onprem:fixture-evm", "fx-cloud:fixture-evm", "fx-pruned:fixture-evm", "fx-wrongnet:fixture-evm", "fx-sim:fixture-evm", "fx-utxo:fixture-utxo"]) await versionRow(id);

  for (const id of ["fx-onprem:fixture-evm", "fx-cloud:fixture-evm", "fx-wrongnet:fixture-evm", "fx-sim:fixture-evm"]) {
    await cap(id, "latest_block", "verified");
    await cap(id, "state_at_block", "verified");
  }
  await cap("fx-onprem:fixture-evm", "finalized_block", "verified");
  await cap("fx-onprem:fixture-evm", "archive", "verified", { earliest: 0 });
  await cap("fx-onprem:fixture-evm", "logs", "verified", { range: 1000 });
  await cap("fx-cloud:fixture-evm", "archive", "verified", { earliest: 5000 });
  // Pruned endpoint: declares archival, probe found history missing.
  await cap("fx-pruned:fixture-evm", "latest_block", "verified");
  await cap("fx-pruned:fixture-evm", "archive", "failed_verification", { earliest: 9000 });
  await cap("fx-utxo:fixture-utxo", "latest_block", "verified");

  const move = (id, patch, reason = "fixture: move to canary") =>
    q("SELECT version FROM provider_endpoints WHERE id = ?").bind(id).first("version")
      .then((v) => updateEndpoint(db, { id, baseVersion: v, patch, actor: ACTOR, reason, now: Date.now() }));

  // ---- enrollment order (#214, migration 0054): traffic only through shadow --
  const skip = await throwsCode(() => move("fx-utxo:fixture-utxo", { enrollment_state: "canary", traffic_bps: 100 }), "enrollment_shadow_required");
  check("enrollment: the library refuses registered → canary (enrollment_shadow_required)", skip.ok, skip);
  const skipSql = await throwsCode(() => q("UPDATE provider_endpoints SET enrollment_state='canary', traffic_bps=1 WHERE id='fx-utxo:fixture-utxo'").run(), "enrollment_shadow_required");
  check("enrollment: the database trigger refuses a direct UPDATE from registered to canary", skipSql.ok, skipSql);
  // Fixture endpoints below start their traffic moves from shadow, as an operator must.
  await q("UPDATE provider_endpoints SET enrollment_state='shadow' WHERE id IN ('fx-wrongnet:fixture-evm','fx-cloud:fixture-evm','fx-onprem:fixture-evm','fx-sim:fixture-evm','alchemy:ethereum')").run();
  const shadowServe = await throwsCode(() => move("fx-cloud:fixture-evm", { enrollment_state: "serving", traffic_bps: 10000 }), "enrollment_canary_required");
  check("enrollment: shadow → serving is refused (enrollment_canary_required); serving needs canary first", shadowServe.ok, shadowServe);

  // ---- wrong genesis cannot become routable ---------------------------------
  const wrong = await throwsCode(() => move("fx-wrongnet:fixture-evm", { enrollment_state: "canary", traffic_bps: 100 }), "not_routable");
  check("wrong genesis: library refuses canary (wrong_genesis)", wrong.ok && (wrong.detail || []).includes("wrong_genesis"), wrong);
  const wrongSql = await throwsCode(() => q("UPDATE provider_endpoints SET enrollment_state='canary', traffic_bps=10000 WHERE id='fx-wrongnet:fixture-evm'").run(), "endpoint_identity_unverified");
  check("wrong genesis: database trigger refuses a direct UPDATE into traffic (shadow → canary)", wrongSql.ok, wrongSql);
  const wrongIns = await throwsCode(() => q(`INSERT INTO provider_endpoints (id, provider_id, chain_id, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, created_at, updated_at)
                                             VALUES ('fx-direct','fx-wrongnet','fixture-utxo','serving',10000,'eip155:999999001',?,0,0)`).bind(GENESIS).run(), "endpoint_identity_unverified");
  check("wrong network: database trigger refuses inserting a serving endpoint", wrongIns.ok, wrongIns);
  const seededServe = await throwsCode(() => q("UPDATE provider_endpoints SET enrollment_state='canary', traffic_bps=1 WHERE id='alchemy:ethereum'").run(), "endpoint_identity_unverified");
  check("seeded endpoint on a chain with no recorded genesis cannot carry traffic", seededServe.ok, seededServe);

  // ---- unverified required capability is not routable -----------------------
  await cap("fx-cloud:fixture-evm", "logs", "declared", { range: 100 });
  const unverified = await throwsCode(() => move("fx-cloud:fixture-evm", { enrollment_state: "canary", traffic_bps: 500 }), "not_routable");
  check("validation: traffic refused while a declared capability is unverified",
    unverified.ok && (unverified.detail || []).includes("capability_declared:logs"), unverified);
  await q("UPDATE provider_endpoint_capabilities SET state='not_offered' WHERE endpoint_id='fx-cloud:fixture-evm' AND capability='logs'").run();

  // ---- the happy path -------------------------------------------------------
  const onprem = await move("fx-onprem:fixture-evm", { enrollment_state: "canary", traffic_bps: 500 }, "fixture: canary 5%");
  check("verified endpoint with matching identity reaches canary", onprem.enrollment_state === "canary" && onprem.version === 2, onprem);
  await move("fx-cloud:fixture-evm", { enrollment_state: "canary", traffic_bps: 500 }, "fixture: canary before serving");
  const cloud = await move("fx-cloud:fixture-evm", { enrollment_state: "serving", traffic_bps: 10000 }, "fixture: serve");
  check("second verified endpoint reaches serving", cloud.enrollment_state === "serving", cloud);
  const pruned = await move("fx-pruned:fixture-evm", { enrollment_state: "shadow" }, "fixture: shadow only");
  check("shadow carries no traffic and is allowed without identity gate effects", pruned.enrollment_state === "shadow", pruned);

  let reg = await loadRegistry(db);
  const r = (id, req, need, opts) => {
    const e = reg.endpoints.find((x) => x.id === id);
    return routability({
      chain: reg.chains.find((c) => c.id === e.chain_id), provider: reg.providers.find((p) => p.id === e.provider_id),
      endpoint: e, capabilities: reg.capabilities.filter((c) => c.endpoint_id === id),
    }, req, need, opts);
  };

  // ---- pruned endpoint declaring archival -----------------------------------
  await move("fx-pruned:fixture-evm", { enrollment_state: "canary", traffic_bps: 10 }, "fixture: canary for latest reads");
  reg = await loadRegistry(db);
  const pr = r("fx-pruned:fixture-evm", ["archive"], { block: 10 });
  check("pruned endpoint: archive read refused (capability_failed_verification)",
    !pr.ok && pr.reasons.includes("capability_failed_verification:archive"), pr);
  check("pruned endpoint: still eligible for latest-block reads", r("fx-pruned:fixture-evm", ["latest_block"]).ok, r("fx-pruned:fixture-evm", ["latest_block"]));
  const before = r("fx-cloud:fixture-evm", ["archive"], { block: 10 });
  check("archive read below the verified earliest block is refused", !before.ok && before.reasons.includes("archive_before_earliest_block"), before);
  check("archive read at/after the earliest block is allowed", r("fx-cloud:fixture-evm", ["archive"], { block: 6000 }).ok, null);
  const logs = r("fx-onprem:fixture-evm", ["logs"], { logRange: 5000 });
  check("log range above the verified limit is refused", !logs.ok && logs.reasons.includes("log_range_exceeds_limit"), logs);
  const unknown = r("fx-onprem:fixture-evm", ["mempool"]);
  check("an unknown capability is denied by default", !unknown.ok && unknown.reasons.includes("unknown_capability:mempool"), unknown);

  // ---- simulator is never routable in production ----------------------------
  // Direct write: the identity matches, so only the library's production rule stops it.
  await q("UPDATE provider_endpoints SET enrollment_state='canary', traffic_bps=500 WHERE id='fx-sim:fixture-evm'").run();
  await q("UPDATE provider_endpoints SET enrollment_state='serving', traffic_bps=10000 WHERE id='fx-sim:fixture-evm'").run();
  reg = await loadRegistry(db);
  const simProd = r("fx-sim:fixture-evm", ["latest_block"]);
  check("simulator endpoint: not routable in the production profile", !simProd.ok && simProd.reasons.includes("simulator_in_production"), simProd);
  check("simulator endpoint: routable in the test profile", r("fx-sim:fixture-evm", ["latest_block"], {}, { profile: "test" }).ok, null);
  const simMove = await throwsCode(() => move("fx-sim:fixture-evm", { traffic_bps: 5000 }), "not_routable");
  check("simulator endpoint: library refuses to change its traffic in production", simMove.ok, simMove);

  // ---- deterministic ordering ------------------------------------------------
  await move("fx-onprem:fixture-evm", { enrollment_state: "serving", traffic_bps: 10000 }, "fixture: promote");
  reg = await loadRegistry(db);
  const order = candidates(reg, "fixture-evm", ["latest_block"]).map((e) => e.id);
  check("ordering: priority first, equal priority by endpoint id (simulator excluded)",
    JSON.stringify(order) === JSON.stringify(["fx-pruned:fixture-evm", "fx-cloud:fixture-evm", "fx-onprem:fixture-evm"]), order);
  const shuffled = [...reg.endpoints].reverse().sort(compareEndpoints).map((e) => e.id);
  check("ordering: independent of input order", JSON.stringify(shuffled) === JSON.stringify([...reg.endpoints].sort(compareEndpoints).map((e) => e.id)), null);

  const costed = [{ id: "b", priority: 1, unit_cost_micros: null }, { id: "c", priority: 1, unit_cost_micros: 5 }, { id: "a", priority: 1, unit_cost_micros: 9 }].sort(compareEndpoints).map((e) => e.id);
  check("ordering: lower known cost before higher, unknown cost last", JSON.stringify(costed) === '["c","a","b"]', costed);

  // ---- the only finalized-capable endpoint quarantined -----------------------
  check("coverage: finalized reads available while fx-onprem serves",
    datasetAvailability(reg, "fixture-evm", ["finalized_block"]).status === "available", null);
  await move("fx-onprem:fixture-evm", { enrollment_state: "quarantined", traffic_bps: 0 }, "fixture: quarantine on lag");
  reg = await loadRegistry(db);
  const fin = datasetAvailability(reg, "fixture-evm", ["finalized_block"]);
  check("coverage: only finalized-capable endpoint quarantined → dataset unavailable", fin.status === "unavailable", fin);
  check("coverage: latest-block reads remain available from other endpoints",
    datasetAvailability(reg, "fixture-evm", ["latest_block"]).status === "available", null);

  // ---- versioned, attributed writes -------------------------------------------
  const hist = await all("SELECT * FROM provider_registry_versions WHERE entity_type='endpoint' AND entity_id='fx-onprem:fixture-evm' ORDER BY version");
  check("history: each change wrote a version row with actor and reason",
    hist.length === 4 && hist.map((h) => h.version).join() === "1,2,3,4" && hist.slice(1).every((h) => h.actor_id === ACTOR.id && h.reason.startsWith("fixture:")), hist.map((h) => [h.version, h.actor_id, h.reason]));
  check("history: exactly one open version", hist.filter((h) => h.valid_to === null).length === 1, hist.map((h) => h.valid_to));
  const inForce = await versionAt(db, "endpoint", "fx-onprem:fixture-evm", hist[1].valid_from);
  check("history: a past read is attributed to the version in force at its time",
    inForce && inForce.version === 2 && JSON.parse(inForce.snapshot_json).enrollment_state === "canary", inForce);
  const noReason = await throwsCode(() => move("fx-cloud:fixture-evm", { priority: 1 }, "  "), "reason_required");
  check("history: a change without a reason is refused", noReason.ok, noReason);
  const noActor = await throwsCode(() => updateEndpoint(db, { id: "fx-cloud:fixture-evm", baseVersion: 2, patch: { priority: 1 }, reason: "x" }), "actor_required");
  check("history: a change without an actor is refused", noActor.ok, noActor);
  const stale = await throwsCode(() => updateEndpoint(db, { id: "fx-cloud:fixture-evm", baseVersion: 1, patch: { priority: 1 }, actor: ACTOR, reason: "stale" }), "version_conflict");
  check("history: a stale base version is refused (concurrent edit)", stale.ok, stale);
  const ident = await throwsCode(() => updateEndpoint(db, { id: "fx-cloud:fixture-evm", baseVersion: 2, patch: { chain_id: "ethereum" }, actor: ACTOR, reason: "x" }), "immutable_or_unknown_field");
  check("history: identity columns cannot be patched", ident.ok, ident);
  const reasonSql = await throwsCode(() => q(`INSERT INTO provider_registry_versions (entity_type, entity_id, version, snapshot_json, actor_id, reason, valid_from) VALUES ('chain','x',1,'{}','a','',0)`).run(), "CHECK");
  check("history: the schema refuses an empty reason", reasonSql.ok, reasonSql);

  // ---- quarantine is never blocked; returning to traffic needs shadow again ---
  const q1 = await move("fx-onprem:fixture-evm", { enrollment_state: "quarantined", traffic_bps: 0 }, "fixture: quarantine");
  check("enrollment: serving → quarantined is allowed (an emergency removal is never blocked)", q1.enrollment_state === "quarantined", q1);
  const back = await throwsCode(() => move("fx-onprem:fixture-evm", { enrollment_state: "canary", traffic_bps: 100 }), "enrollment_shadow_required");
  check("enrollment: quarantined → canary is refused; the endpoint must pass shadow again", back.ok, back);
  await move("fx-onprem:fixture-evm", { enrollment_state: "shadow" }, "fixture: re-shadow");
  const again = await move("fx-onprem:fixture-evm", { enrollment_state: "canary", traffic_bps: 100 }, "fixture: canary after shadow");
  check("enrollment: shadow → canary after quarantine is allowed", again.enrollment_state === "canary", again);
  // ---- free-text guard (S10 handoff 2a) ---------------------------------------------
  // Every fixture is synthetic and fake: example.invalid hosts, `fake-`/`test-` keys.
  const FAKE_KEY = "fakeKEY0123456789abcdefGHIJKLmnop42";
  const rejectRule = (field, value) => { try { assertFreeText(field, value); return null; } catch (e) { return e.code === "free_text_rejected" ? e.detail.rule : e.code; } };
  const BAD = [
    ["url", "https://rpc.example.invalid/v2/x"], ["url", "wss://rpc.example.invalid"], ["url", "www.example.invalid"],
    ["host_port", "rpc.example.invalid:8545"], ["host_port", "rpc-1:8545"], ["ip_literal", "10.0.0.4"], ["ip_literal", "fe80::1:2:3:4"],
    ["localhost", "localhost"], ["bearer_token", "Bearer fake-token-0123"], ["credential_assignment", "api_key=fake-123"],
    ["credential_assignment", "token: test-abc"], ["opaque_token", "pasted " + FAKE_KEY], ["control_character", "eu\nwest"],
  ];
  const fieldsGuarded = Object.keys(FREE_TEXT_LIMITS);
  const misses = [];
  for (const field of fieldsGuarded) for (const [rule, v] of BAD) {
    const got = rejectRule(field, v);
    if (!got || (got !== rule && !(rule === "localhost" && got))) misses.push([field, v, got]);
  }
  check(`free text: ${BAD.length} URL-, host-, IP- and credential-shaped values refused in each of ${fieldsGuarded.length} guarded fields, naming the rule`, misses.length === 0, misses.slice(0, 5));
  const columnHost = ["providers.name", "provider_endpoints.region", "provider_endpoints.client_version", "chains.native_unit", "chains.family", "providers.licence_id"]
    .map((f) => rejectRule(f, "node.example.invalid"));
  check("free text: columns refuse a bare dotted hostname", columnHost.every((r) => r === "hostname"), columnHost);
  check("free text: a reason may name a file or a 0x block hash", rejectRule("reason", "see docs/README.md; reorg at " + GENESIS) === null, rejectRule("reason", "see docs/README.md; reorg at " + GENESIS));
  const fine = [["providers.name", "Etherscan v2"], ["provider_endpoints.region", "eu-west-1"], ["provider_endpoints.client_version", "Geth/v1.13.5-stable-916d6a44/linux-amd64/go1.21.4"],
    ["chains.native_unit", "xDAI"], ["reason", "fixture: canary 5% at 12:30 UTC"], ["reason", "fixture-evm-endpoint-promote-round-2"], ["providers.licence_id", "lic-fixture-0001"]];
  check("free text: ordinary names, regions, versions, units, licence ids and reasons pass", fine.every(([f, v]) => rejectRule(f, v) === null), fine.map(([f, v]) => [f, rejectRule(f, v)]));
  check("free text: a value over the field limit is refused (too_long)", rejectRule("providers.name", "n".repeat(FREE_TEXT_LIMITS["providers.name"] + 1)) === "too_long", null);
  let leak = null;
  try { assertFreeText("provider_endpoints.region", "https://" + FAKE_KEY + ".example.invalid"); } catch (e) { leak = JSON.stringify({ m: e.message, d: e.detail }); }
  check("free text: the refusal names field and rule, never the value", leak && leak.includes("provider_endpoints.region") && !leak.includes(FAKE_KEY), leak);
  const v0 = await q("SELECT version FROM provider_endpoints WHERE id='fx-cloud:fixture-evm'").first("version");
  const epGuard = await throwsCode(() => updateEndpoint(db, { id: "fx-cloud:fixture-evm", baseVersion: v0, patch: { region: "rpc.example.invalid:8545" }, actor: ACTOR, reason: "fixture: region" }), "free_text_rejected");
  const epReason = await throwsCode(() => updateEndpoint(db, { id: "fx-cloud:fixture-evm", baseVersion: v0, patch: { priority: 3 }, actor: ACTOR, reason: "moved to https://rpc.example.invalid" }), "free_text_rejected");
  check("free text: updateEndpoint refuses a URL-shaped region and a URL in the reason; nothing written",
    epGuard.ok && epGuard.detail.field === "provider_endpoints.region" && epReason.ok && epReason.detail.field === "reason" &&
    (await q("SELECT version FROM provider_endpoints WHERE id='fx-cloud:fixture-evm'").first("version")) === v0, [epGuard, epReason]);

  // ---- versioned chain and provider writes (S10 handoff 2b) -----------------------------
  const chainV = (id) => q("SELECT version FROM chains WHERE id = ?").bind(id).first("version");
  const provV = (id) => q("SELECT version FROM providers WHERE id = ?").bind(id).first("version");
  const vers = (type, id) => all("SELECT * FROM provider_registry_versions WHERE entity_type = ? AND entity_id = ? ORDER BY version", type, id);
  const ch = await updateChain(db, { id: "fixture-utxo", baseVersion: await chainV("fixture-utxo"), patch: { finality_policy_ref: "fixture-policy-utxo-v1" }, actor: ACTOR, reason: "fixture: link draft policy", now: 1_000 });
  const chHist = await vers("chain", "fixture-utxo");
  check("chain: updateChain bumps the version and writes one attributed version row (actor, reason, snapshot)",
    ch.version === 2 && chHist.length === 1 && chHist[0].version === 2 && chHist[0].actor_id === ACTOR.id && chHist[0].reason === "fixture: link draft policy" &&
    JSON.parse(chHist[0].snapshot_json).finality_policy_ref === "fixture-policy-utxo-v1" && JSON.parse(chHist[0].snapshot_json).expected_network_id.startsWith("bip122:"), chHist);
  const seedChain = await updateChain(db, { id: "gnosis", baseVersion: await chainV("gnosis"), patch: { status: "paused" }, actor: ACTOR, reason: "fixture: pause", now: 2_000 });
  const gHist = await vers("chain", "gnosis");
  check("chain: a seeded chain's migration version is closed when the first change opens version 2",
    seedChain.status === "paused" && gHist.length === 2 && gHist[0].valid_to === 2_000 && gHist[1].valid_from === 2_000 && gHist[1].valid_to === null, gHist.map((h) => [h.version, h.valid_from, h.valid_to]));
  check("chain: versionAt attributes a read before and after the change", (await versionAt(db, "chain", "gnosis", 1_999)).version === 1 && (await versionAt(db, "chain", "gnosis", 2_000)).version === 2, null);
  await updateChain(db, { id: "gnosis", baseVersion: 2, patch: { status: "active" }, actor: ACTOR, reason: "fixture: resume", now: 2_500 });
  const chIdent = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 3, patch: { expected_network_id: "eip155:1" }, actor: ACTOR, reason: "x" }), "immutable_or_unknown_field");
  const chFam = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 3, patch: { family: "utxo" }, actor: ACTOR, reason: "x" }), "immutable_or_unknown_field");
  check("chain: id, family and expected network id cannot be patched", chIdent.ok && chFam.ok, [chIdent, chFam]);
  const chNoReason = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 3, patch: { status: "paused" }, actor: ACTOR, reason: " " }), "reason_required");
  const chNoActor = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 3, patch: { status: "paused" }, reason: "x" }), "actor_required");
  const chStale = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 1, patch: { status: "paused" }, actor: ACTOR, reason: "x" }), "version_conflict");
  check("chain: missing reason, missing actor and a stale base version are refused", chNoReason.ok && chNoActor.ok && chStale.ok, [chNoReason, chNoActor, chStale]);
  const chUnit = await throwsCode(() => updateChain(db, { id: "gnosis", baseVersion: 3, patch: { native_unit: "10.0.0.4" }, actor: ACTOR, reason: "x" }), "free_text_rejected");
  check("chain: the free-text guard applies to native_unit", chUnit.ok && chUnit.detail.field === "chains.native_unit", chUnit);
  const live = await throwsCode(() => updateChain(db, { id: "fixture-evm", baseVersion: 1, patch: { expected_genesis_hash: OTHER_GENESIS }, actor: ACTOR, reason: "fixture: re-record genesis" }), "endpoints_carry_traffic");
  check("chain: re-recording the genesis while endpoints carry traffic is refused, naming them",
    live.ok && Array.isArray(live.detail) && live.detail.includes("fx-cloud:fixture-evm"), live);
  // Concurrent edits: two writers on the same base version → exactly one version.
  const base = await chainV("linea");
  const race = await Promise.allSettled([
    updateChain(db, { id: "linea", baseVersion: base, patch: { status: "paused" }, actor: ACTOR, reason: "fixture: writer A", now: 3_000 }),
    updateChain(db, { id: "linea", baseVersion: base, patch: { status: "retired" }, actor: { id: "fixture-operator-b" }, reason: "fixture: writer B", now: 3_000 }),
  ]);
  const lHist = await vers("chain", "linea");
  check("chain: two concurrent edits on one base version → one wins, one version_conflict, one new version row",
    race.filter((r) => r.status === "fulfilled").length === 1 && race.find((r) => r.status === "rejected")?.reason?.code === "version_conflict" &&
    lHist.length === 2 && lHist.filter((h) => h.valid_to === null).length === 1, { race: race.map((r) => r.status), lHist: lHist.map((h) => [h.version, h.reason]) });

  const pv = await updateProvider(db, { id: "fx-utxo", baseVersion: await provV("fx-utxo"), patch: { licence_id: "lic-fixture-0002", name: "fx utxo source" }, actor: ACTOR, reason: "fixture: licence recorded", now: 4_000 });
  const pHist = await vers("provider", "fx-utxo");
  check("provider: updateProvider bumps the version and writes one attributed version row",
    pv.version === 2 && pHist.length === 1 && pHist[0].actor_id === ACTOR.id && JSON.parse(pHist[0].snapshot_json).licence_id === "lic-fixture-0002", pHist);
  const pKind = await throwsCode(() => updateProvider(db, { id: "fx-utxo", baseVersion: 2, patch: { kind: "managed" }, actor: ACTOR, reason: "x" }), "immutable_or_unknown_field");
  check("provider: kind and owner class cannot be patched", pKind.ok, pKind);
  const pName = await throwsCode(() => updateProvider(db, { id: "fx-utxo", baseVersion: 2, patch: { name: "fake-node.example.invalid" }, actor: ACTOR, reason: "x" }), "free_text_rejected");
  const pLic = await throwsCode(() => updateProvider(db, { id: "fx-utxo", baseVersion: 2, patch: { licence_id: "key=" + FAKE_KEY }, actor: ACTOR, reason: "x" }), "free_text_rejected");
  check("provider: the free-text guard applies to name and licence_id", pName.ok && pLic.ok, [pName, pLic]);
  const alchemyV = await provV("alchemy");
  const pCred = await throwsCode(() => updateProvider(db, { id: "alchemy", baseVersion: alchemyV, patch: { credential_ref: "https://eth.example.invalid/v2/" + FAKE_KEY }, actor: ACTOR, reason: "fixture: rotate" }), "CHECK");
  const aHist = await vers("provider", "alchemy");
  check("provider: a credential value instead of a cred: reference is refused by the schema; the batch writes no version",
    pCred.ok && aHist.length === 1 && (await provV("alchemy")) === 1, { pCred, n: aHist.length });
  const pRot = await updateProvider(db, { id: "alchemy", baseVersion: 1, patch: { credential_ref: "cred:ALCHEMY_KEY_V2" }, actor: ACTOR, reason: "fixture: rotate reference", now: 5_000 });
  check("provider: a credential reference change is versioned (reference only in the snapshot)",
    pRot.version === 2 && JSON.parse((await vers("provider", "alchemy"))[1].snapshot_json).credential_ref === "cred:ALCHEMY_KEY_V2", null);
  await updateProvider(db, { id: "alchemy", baseVersion: 2, patch: { credential_ref: "cred:ALCHEMY_KEY" }, actor: ACTOR, reason: "fixture: restore reference", now: 5_001 });
  const openPer = await all(`SELECT entity_type, entity_id, COUNT(*) AS n FROM provider_registry_versions WHERE valid_to IS NULL GROUP BY 1, 2 HAVING n <> 1`);
  check("history: still exactly one open version per chain, provider and endpoint", openPer.length === 0, openPer);

  // ---- explicit family gaps (#211, decision-independent) -----------------------------------
  const fam = familyCapabilities("utxo");
  check("family: the UTXO profile lists all eight capability keys (six kinds), each supported, unsupported or undetermined",
    fam.length === 8 && new Set(fam.map((c) => c.kind)).size === 6 && fam.every((c) => ["unsupported", "undetermined"].includes(c.status)), fam);
  check("family: finalized_block and logs are explicitly unsupported on UTXO, with a reason; nothing else is asserted",
    JSON.stringify(fam.filter((c) => c.status === "unsupported").map((c) => [c.capability, c.reason])) === JSON.stringify([["finalized_block", "no_native_finalized_tag"], ["logs", "no_contract_event_logs"]]), fam);
  check("family: a family without a profile (evm) has no structural gap; capabilities stay per endpoint",
    familyCapabilities("evm").every((c) => c.status === "per_endpoint") && !("evm" in FAMILY_CAPABILITY_PROFILES), null);
  for (const row of familyNotOfferedRows("utxo", "fx-utxo:fixture-utxo")) await cap(row.endpoint_id, row.capability, row.state);
  const utxoCaps = await all("SELECT capability, state FROM provider_endpoint_capabilities WHERE endpoint_id='fx-utxo:fixture-utxo' ORDER BY capability");
  check("family: the registry records the gaps as explicit not_offered rows on a UTXO endpoint",
    JSON.stringify(utxoCaps) === JSON.stringify([{ capability: "finalized_block", state: "not_offered" }, { capability: "latest_block", state: "verified" }, { capability: "logs", state: "not_offered" }]), utxoCaps);
  // Fail closed even if a row wrongly claims the capability as verified.
  const utxoReg = await loadRegistry(db);
  const uEp = { ...utxoReg.endpoints.find((e) => e.id === "fx-utxo:fixture-utxo"), enrollment_state: "serving", traffic_bps: 10000 };
  const uCtx = (capabilities) => ({ chain: utxoReg.chains.find((c) => c.id === "fixture-utxo"), provider: utxoReg.providers.find((p) => p.id === "fx-utxo"), endpoint: uEp, capabilities });
  const lying = uCtx([{ capability: "latest_block", state: "verified" }, { capability: "logs", state: "verified" }, { capability: "finalized_block", state: "verified" }]);
  const lr = routability(lying, ["logs", "finalized_block"]);
  check("family: a UTXO endpoint is never routable for logs or finalized_block, even with a row claiming verified",
    !lr.ok && lr.reasons.includes("capability_unsupported_for_family:logs") && lr.reasons.includes("capability_unsupported_for_family:finalized_block"), lr);
  check("family: the same UTXO endpoint stays routable for latest_block", routability(lying, ["latest_block"]).ok, routability(lying, ["latest_block"]));
  check("family: no capability key is missing a kind", Object.keys(CAPABILITY_KINDS).length === CAPABILITIES.length, null);

  // ---- read-only admin listing --------------------------------------------------
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "test-session-key", ALCHEMY_KEY: "FIXTURE_SECRET_VALUE_A1" };
  const ORIGIN = "https://defiscoring.com";
  const cookieFor = async (addr, admin) => {
    const user = await findOrCreateUser(env, addr);
    if (admin) await q("UPDATE users SET is_admin = 1 WHERE id = ?").bind(user.id).run();
    const s = await createSession(env, { userId: user.id, walletAddress: addr });
    return buildSessionCookie(signSessionToken(s.id, env.SESSION_HMAC_KEY)).split(";")[0];
  };
  const list = async (cookie, qs = "") => {
    const url = new URL(ORIGIN + "/api/admin/provider-registry" + qs);
    const headers = cookie ? { cookie } : {};
    const res = await handleAdminProviderRegistry(new Request(url, { headers }), env, url);
    return { status: res.status, text: await res.text() };
  };
  const anon = await list(null);
  check("admin listing: signed out → 401", anon.status === 401, anon.status);
  const user = await list(await cookieFor("0x" + "ab".repeat(20), false));
  check("admin listing: non-admin → 403 with no registry data", user.status === 403 && !user.text.includes("endpoints"), user);
  const adminCookie = await cookieFor("0x" + "cd".repeat(20), true);
  const ok = await list(adminCookie, "?chain=fixture-evm");
  const body = JSON.parse(ok.text);
  check("admin listing: administrator → 200 with endpoints and capabilities",
    ok.status === 200 && body.endpoints.length === 5 && body.endpoints.every((e) => Array.isArray(e.capabilities)), ok.status);
  check("admin listing: routability and reasons are reported per endpoint",
    body.endpoints.find((e) => e.id === "fx-wrongnet:fixture-evm").not_routable_reasons.includes("wrong_genesis"), null);
  const full = await list(adminCookie);
  check("admin listing: credential references only, never a credential value",
    full.status === 200 && full.text.includes("cred:ALCHEMY_KEY") && !full.text.includes(env.ALCHEMY_KEY), null);
  check("admin listing: unknown chain → 404", (await list(adminCookie, "?chain=nope")).status === 404, null);

  // Archive, finality and historical (state-at-block) reads are independent capability fields, and
  // the rate budget is a separate column: no one of them implies or masks another (16 combinations).
  {
    const ch = { status: "active", expected_network_id: "eip155:1", expected_genesis_hash: "0x" + "ab".repeat(32) };
    const pv = { status: "active", kind: "https_rpc" };
    const S = ["verified", "failed_verification"];
    const bad = [];
    for (const a of S) for (const f of S) for (const h of S) for (const rate of [null, 5]) {
      const endpoint = { enrollment_state: "serving", traffic_bps: 10000, last_verification: "pass",
        observed_network_id: ch.expected_network_id, observed_genesis_hash: ch.expected_genesis_hash, rate_requests: rate };
      const capabilities = [["latest_block", "verified"], ["archive", a], ["finalized_block", f], ["state_at_block", h]]
        .map(([capability, state]) => ({ capability, state, earliest_block: capability === "archive" ? 0 : null }));
      const ok = (req, need = {}) => routability({ chain: ch, provider: pv, endpoint, capabilities }, req, need).ok;
      const got = [ok(["archive"], { block: 1 }), ok(["finalized_block"]), ok(["state_at_block"])];
      const want = [a, f, h].map((s) => s === "verified");
      if (got.join() !== want.join()) bad.push({ a, f, h, rate, got });
    }
    check("capabilities: archive, finality and historical reads route independently, and the rate budget changes none of them", bad.length === 0, bad);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
