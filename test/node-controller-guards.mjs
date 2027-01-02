// Node controller: what a second reading of #1591 and #1594 found (#259, #214, #257).
//
//   node --import ./test/lib/net-guard.mjs test/node-controller-guards.mjs [--no-workerd]
//
// Drains, operator notices, node manifests, the dispatch gate and migration
// 0086. Offline and synthetic; no message leaves the process. The database part
// runs on D1 in local workerd as well, unless --no-workerd is given.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { D1 } from "./d1.mjs";
import * as iface from "../worker/lib/chain/interface.js";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { steady } from "./sim/scenarios/node-acceptance.mjs";
import { createHaController } from "../worker/lib/chain/ha-controller.js";
import { createD1HaStore } from "../worker/lib/chain/ha-store-d1.js";
import { relayEndpointNotices, unresolvedNotices } from "../worker/lib/chain/endpoint-notices.js";
import { dispatchGate } from "../worker/lib/chain/control-plane.js";
import { guard } from "../worker/lib/chain/enrollment.js";
import { DEFAULT_POLICY } from "../worker/lib/alert-delivery.js";
import { preflight, reconcile } from "../scripts/node-manifest-check.mjs";
import { preflightDirs, hasDuplicateKey } from "../scripts/node-manifest-preflight.mjs";

let pass = 0, fail = 0, label = "";
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log((ok ? "PASS  " : "FAIL  ") + label + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const refused = async (fn) => { try { await fn(); return null; } catch (e) { return e.name === "Error" && !/^ERR_/.test(e.code || "") && e.code ? String(e.code) : String(e.message || e); } };
const here = import.meta.dirname, T = Date.UTC(2026, 0, 5), MIN = 60_000, LEASE = DEFAULT_POLICY.sending_lease_ms;
const topology = JSON.parse(fs.readFileSync(path.join(here, "sim/scenarios/ha/topology.json"), "utf8"));

function controller(chain, store, wrap = (a) => a) {
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const nodes = topology.nodes.map((n) => ({ ...n, adapter: wrap(createSimulator205Adapter(iface, createEndpoint(chain, { id: n.id }), { expected }), n.id) }));
  return createHaController({ nodes, instances: topology.instances, expected, minVersion: topology.minVersion, leaseSeconds: topology.leaseSeconds, store,
    checkpoint: () => ({ number: chain.finalizedNumber, hash: chain.blockByNumber(chain.finalizedNumber).hash }),
    credentialState: () => "active", readValue: async () => ({ ok: false }), clock: () => chain.clock.now() });
}

async function database(db) {
  // ---- a drain without a reason ----
  {
    const { chain } = steady("guards-reason");
    const durable = createD1HaStore(db, "g-reason", { clock: () => chain.clock.now() });
    const store = await durable.load(), co = controller(chain, store);
    for (const id of ["a1", "a2", "b1"]) await co.connect(id);
    await durable.commit(store);
    const answers = [];
    for (const reason of ["", "  ", null, 7]) answers.push((await co.startDrain("a1", { reason, force: true })).reason);
    check("a drain with no usable reason is refused and changes nothing", answers.every((r) => r === "drain_reason_required") && !store.dump().drains?.a1, answers);
    const ok = await co.startDrain("a1", { reason: "os-update" });
    check("…and later commits still work", ok.ok && (await refused(() => durable.commit(store))) === null, ok);
    const bad = await durable.load();
    bad.put("drains", { ...bad.dump().drains, a2: { state: "draining", reason: "", requested: 1, forced: false } });
    check("the store names a drain it cannot hold, before writing", (await refused(() => durable.commit(bad))) === "invalid_drain");
  }

  // ---- 0086 ----
  {
    const run = (sql) => refused(() => db.prepare(sql).run());
    const before = await db.prepare("SELECT * FROM ha_routes WHERE chain_id = 'g-reason'").first();
    const moves = [await run("UPDATE ha_routes SET chain_id = 'elsewhere' WHERE chain_id = 'g-reason'"),
      await run("UPDATE OR REPLACE ha_drains SET instance_id = 'z' WHERE chain_id = 'g-reason'"),
      await run("DELETE FROM ha_drains WHERE chain_id = 'g-reason'")];
    check("a route cannot move to another chain; a drain cannot be renamed or removed", moves.every((m) => /ha_(routes|drains)/.test(m || "")), moves);
    await db.prepare("UPDATE ha_drains SET state = 'complete' WHERE chain_id = 'g-reason'").run();
    const swap = await run("INSERT OR REPLACE INTO ha_drains (chain_id, instance_id, state, reason, requested_at, forced, updated_at) VALUES ('g-reason','a1','cancelled','x',1,0,1)");
    check("a finished drain cannot be replaced by another ending", /only reopens/.test(swap || ""), swap);
    const after = await db.prepare("SELECT * FROM ha_routes WHERE chain_id = 'g-reason'").first();
    check("…and the route is untouched", JSON.stringify(before) === JSON.stringify(after), { before, after });
  }

  // ---- notices ----
  const env = { HEALTH_DB: db, AUDIT_ENV: "test", AUTHZ_MODE: "roles" }, G = "0x" + "11".repeat(32), NET = "eip155:999999001";
  await db.prepare("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)").bind(NET, G).run();
  const quarantine = async (id, at) => {
    await db.prepare("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)").bind("p-" + id, "p-" + id).run();
    await db.prepare(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, locator_ref, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
      VALUES (?, ?, 'fixture-evm', 1, 'serving', 1000, 'bind:fixture', ?, ?, 'pass', 0, 0)`).bind(id, "p-" + id, NET, G).run();
    await guard(env, id, "unhealthy", {}, { now: at });
  };
  const states = async () => Object.fromEntries((await db.prepare("SELECT e.endpoint_id id, n.status, n.reason, n.claimed_at, n.delivered_at FROM endpoint_events e JOIN endpoint_notices n ON n.event_id = e.id").all()).results.map((r) => [r.id, r]));
  {
    for (const id of ["A", "B", "C"]) await quarantine(id, T);
    let t = T + MIN;
    const sent = [], step = LEASE / 4 + 1;
    const slow = { async send(m) { sent.push(m.id); t += step; } };
    const r = await relayEndpointNotices(db, { sender: slow, clock: () => t });
    const s = await states();
    check("each notice is claimed when it is sent, not when the run began", s.B.claimed_at === T + MIN + step && s.B.delivered_at === s.B.claimed_at, s);
    check("a run stops claiming once half its lease is used", sent.length === 2 && !s.C && r.outcomes.sent === 2, { sent, r });
    const r2 = await relayEndpointNotices(db, { sender: slow, clock: () => t });
    check("…and the next run sends the rest, once", r2.outcomes.sent === 1 && r2.abandoned === 0 && new Set(sent).size === 3 && sent.length === 3, r2);
  }
  {
    await quarantine("D", T);
    const r = await relayEndpointNotices(db, { sender: { send: () => new Promise(() => {}) }, now: T + 100 * MIN, send_timeout_ms: 20 });
    check("a send that never answers has an unknown outcome, and the run ends", r.outcomes.outcome_unknown === 1 && (await states()).D.reason === "outcome_unknown", r);
  }
  {
    await quarantine("E", T + 200 * MIN); await quarantine("F", T + 201 * MIN);
    await db.prepare("INSERT INTO endpoint_events (id, endpoint_id, kind, signal, detail_json, created_at) VALUES ('ev-odd','E','guard_quarantine','unhealthy','{}',9e15)").run().catch((e) => check("the odd-time fixture is accepted", false, String(e)));
    const got = [];
    const r = await relayEndpointNotices(db, { sender: { async send(m) { got.push(m.content.text); } }, now: T + 300 * MIN });
    check("one unreadable time does not stop the other notices", r.outcomes.sent === 3 && got.some((x) => /Time: unknown/.test(x)), { r, got });
    check("the message says what the guard set, not what holds now", got.every((x) => /The guard set that to none/.test(x) && !/Now it receives/.test(x)), got);
  }
  {
    await quarantine("H", T + 400 * MIN);
    const l = await unresolvedNotices(db, { limit: 1 });
    check("the newest unresolved notice is listed first, so old ones cannot hide it", l[0]?.endpoint_id === "H", l);
  }
}

await database(new D1(path.join(here, "../migrations")));

// ---- a spare that starts draining while another drain is being checked ----
{
  const { chain } = steady("guards-two-drains");
  let hold = null;
  const co = controller(chain, undefined, (a) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v !== "function" ? v : async (...x) => { if (hold) await hold; return v(...x); }])));
  for (const i of topology.instances) await co.connect(i.id);
  const ids = topology.instances.map((i) => i.id);
  let open; hold = new Promise((r) => { open = r; });
  const all = ids.map((id) => co.startDrain(id, { reason: "maintenance" }));
  open(); hold = null;
  const r = await Promise.all(all);
  const left = ids.filter((id, i) => !r[i].ok);
  check("drains asked for together never take the last independent instance", left.length >= 1 && r.some((x) => x.ok), r.map((x) => [x.ok, x.reason]));
}

// ---- manifests ----
const fx = (f) => JSON.parse(fs.readFileSync(path.join(here, "fixtures/node-manifests", f), "utf8"));
const desired = () => fx("staging.desired.json"), effective = () => fx("staging.effective.json");
{
  check("the reviewed manifests still pass", preflight(desired()).ok && reconcile(desired(), effective()).status === "ready");
  const e = effective(), ref = e.credential_refs[0].ref;
  const d = desired(); d.credential_refs.find((c) => c.ref === ref).state = "revoked";
  e.credential_refs = [{ ref, state: "active" }, { ref, state: "revoked" }, ...e.credential_refs.slice(1)];
  check("a revoked credential that is active cannot hide behind a second entry", reconcile(d, e).status === "blocked", reconcile(d, e));
  for (const [k, code] of [["credential_refs", "duplicate_credential_ref"], ["network_targets", "duplicate_network_target"], ["bindings", "duplicate_binding"]]) {
    const m = desired(); m[k].push(structuredClone(m[k][0]));
    const o = effective(); o[k].push(structuredClone(o[k][0]));
    check(`a second entry in ${k} is refused in both manifests`, preflight(m).errors.some((x) => x.code === code) && reconcile(desired(), o).status === "blocked", preflight(m).errors);
  }
  const odd = [];
  for (const k of ["bindings", "consumers", "triggers", "credential_refs", "network_targets", "required_bindings"]) for (const v of ["x", [null], {}]) {
    try { odd.push(preflight({ ...desired(), [k]: v }).ok); } catch (err) { odd.push(`${k}: ${err}`); }
  }
  check("a list of the wrong shape is reported, never thrown", odd.every((x) => x === false), odd);
  const host = "https://user:hidden@node.invalid/x";
  const keyed = desired(); keyed[host] = { a: 1 };
  const p = preflight(keyed);
  check("a secret-shaped key is refused and not repeated", !p.ok && !JSON.stringify(p).includes("hidden"), p);
  const need = desired(); need.required_bindings = [host];
  check("a required binding is named by its place, not its text", !preflight(need).ok && !JSON.stringify(preflight(need)).includes("hidden"), preflight(need));
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guards-pf-"));
  try {
    const codes = (files) => {
      const d = fs.mkdtempSync(path.join(dir, "d-"));
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text);
      return preflightDirs([d]).failures.map((f) => f.code);
    };
    const good = { "staging.desired.json": JSON.stringify(desired()), "staging.effective.json": JSON.stringify(effective()) };
    check("a good directory passes", codes(good).length === 0, codes(good));
    const blank = ["null", "false", "0", '""', "[]"].map((t) => codes({ ...good, "staging.effective.json": t }));
    check("an observation that is not an object fails; it is not skipped", blank.every((c) => c.includes("not_an_object")), blank);
    check("a directory with no manifest fails", codes({}).includes("no_desired_manifest"));
    const twice = JSON.stringify(desired()).replace(/^\{/, '{"activation":"live",');
    check("a key written twice fails", codes({ ...good, "staging.desired.json": twice }).includes("duplicate_json_key"), codes({ ...good, "staging.desired.json": twice }));
    check("the duplicate-key reader is not confused by nesting, escapes or values",
      !hasDuplicateKey('{"a":{"a":1},"b":["a","a"],"c":"a\\":","d":[{"a":1},{"a":2}]}') && hasDuplicateKey('{"a":1,"\\u0061":2}') && hasDuplicateKey('{"x":[{"a":1,"b":{},"a":2}]}'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---- the dispatch gate ----
{
  const gate = (edit = () => {}, d = desired()) => { const m = effective(); edit(m, d); return dispatchGate({ manifest: m, identity_unverified: [] }, d); };
  check("the reviewed staging manifest may dispatch", gate().allowed, gate());
  const live = desired().credential_refs.find((c) => c.state === "active").ref;
  const cases = {
    "a revoked credential is active": [(m, d) => { d.credential_refs.find((c) => c.ref === live).state = "revoked"; }, "revoked_credential_active:" + live],
    "an unlisted credential is active": [(m) => { m.credential_refs.push({ ref: "cred:SIM_EXTRA", state: "active" }); }, "unexpected_credential_active:cred:SIM_EXTRA"],
    "the reviewed credential is not active": [(m) => { m.credential_refs = m.credential_refs.filter((c) => c.ref !== live); }, "credential_not_active:" + live],
    "a consumer was added": [(m) => { m.consumers.push({ queue: "queue:staging/other", service: "svc:staging/other" }); }, "consumers_differ"],
    "a trigger was added": [(m) => { m.triggers.push({ cron: "* * * * *", job: "other" }); }, "triggers_differ"],
    "the target is another one": [(m) => { m.network_targets = [{ ...m.network_targets[0], endpoint: "ep:staging/other" }]; }, "network_targets_differ"],
    "another service runs it": [(m) => { m.service_identity = "svc:staging/other"; }, "service_identity_mismatch"],
  };
  for (const [name, [edit, reason]] of Object.entries(cases)) { const g = gate(edit); check(`no dispatch when ${name}`, !g.allowed && g.reasons.includes(reason), g); }
}

if (!process.argv.includes("--no-workerd")) {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { applyMigrations, migrationFiles } = await import("../scripts/workerd-harness.mjs");
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false, modules: true, compatibilityDate: "2025-01-01", script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "guards" }, outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  try {
    const db = await mf.getD1Database("DB");
    const m = await applyMigrations(db, migrationFiles());
    check("workerd: migrations apply", !m.failedAt, m);
    label = "workerd: ";
    await database(db);
  } finally { await mf.dispose(); }
}

console.log(`\nnode-controller-guards: ${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
