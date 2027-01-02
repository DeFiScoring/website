// The replica controller (#259), the dispatch gate (#257) and the operator
// notices (#214) in a real Worker: local workerd, Durable Objects, a service
// binding, and D1 with every migration. Requests run in parallel.
//
//   node --import ./test/lib/net-guard.mjs test/workerd-node-controller.mjs
//
// The Worker is test/fixtures/node-controller/entry.js; no production config
// names it. The nodes and the message channel are functions in this process,
// so a test can hold a reply, revoke a credential meanwhile, and let it go.
// Synthetic data only; nothing leaves the machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import * as H from "../scripts/workerd-harness.mjs";
import { reconcile } from "../scripts/node-manifest-check.mjs";
import { addCredential, verifyCredential, activateCredential, retireCredential, revokeCredential } from "../worker/lib/chain/credentials.js";
import { guard } from "../worker/lib/chain/enrollment.js";
import { storedHealthView } from "../worker/lib/chain/health-view.js";
import { DEFAULT_POLICY } from "../worker/lib/alert-delivery.js";

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)));
}
const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-node-controller-"));
const script = path.join(TMP, "worker.js");
await build({ entryPoints: [path.join(H.ROOT, "test/fixtures/node-controller/entry.js")], bundle: true, format: "esm", platform: "neutral", external: ["node:*"], outfile: script, logLevel: "silent" });

const PROD = H.readProdConfig();
const LEASE = DEFAULT_POLICY.sending_lease_ms, G = "0x" + "11".repeat(32), NET = "eip155:999999001";
const SECRETS = Object.fromEntries(["A1", "A2", "B1", "A1_NEXT"].map((n) => ["FIXTURE_" + n, "fixture-value-" + n.toLowerCase()]));
const LATEST = path.basename(H.migrationFiles().at(-1)).slice(0, 4);
const service = "svc:staging/node-reader";
const TOPOLOGY = { "fixture-evm": {
  nodes: [{ id: "node-a", site: "site-1" }, { id: "node-b", site: "site-2" }], lease_seconds: 600,
  instances: [{ id: "a1", node: "node-a", version: 2 }, { id: "a2", node: "node-a", version: 2 }, { id: "b1", node: "node-b", version: 2 }],
} };
const desired = (edit = () => {}) => {
  const d = {
    schema: "node-control-plane-manifest/1", environment: "staging", activation: "shadow", service_identity: service,
    bindings: [
      { name: "HEALTH_DB", type: "d1", ref: "d1:staging/health", scope: ["read:registry"] },
      { name: "NODE_CACHE", type: "kv", ref: "kv:staging/node-cache", scope: ["read:cache"] },
      { name: "NODE_RELAY", type: "service", ref: "svc:staging/node-relay", scope: ["read:chain"] },
      { name: "NOTICE_SENDER", type: "service", ref: "svc:staging/notice-sender", scope: [] },
    ],
    required_bindings: ["HEALTH_DB", "NODE_RELAY"], consumers: [], triggers: [], migrations: { latest: LATEST },
    credential_refs: ["cred:SIM_A1", "cred:SIM_A2", "cred:SIM_B1"].map((ref) => ({ ref, state: "active" })),
    network_targets: ["a1", "a2", "b1"].map((n) => ({ endpoint: "ep:staging/" + n, via: "connector" })),
    allowed: { consumers: [], triggers: [] },
  };
  edit(d);
  return d;
};

// ---- the outside world ----
const holds = [];
/** Hold the next request that matches until release(); `reached` settles when it has arrived, or fails after 10 s. */
function hold(match) {
  let release, arrived;
  const h = { match, gate: new Promise((r) => { release = r; }), reached: null };
  h.reached = new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error("never asked: " + JSON.stringify(match))), 10_000);
    arrived = () => { clearTimeout(timer); ok(); };
  });
  h.reached.catch(() => {});
  Object.assign(h, { release, arrived });
  holds.push(h);
  return h;
}
const calls = [];
const broken = {};   // op → a reply that replaces the normal one
const json = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
async function nodeHost(request) {
  const q = await request.json();
  if (q.op === "call") calls.push({ ...q, credential: request.headers.get("authorization") });
  const i = holds.findIndex((h) => Object.entries(h.match).every(([k, v]) => q[k] === v));
  if (i >= 0) { const [h] = holds.splice(i, 1); h.arrived(); await h.gate; }
  const instead = broken[q.op]?.(q);
  if (instead) return instead;
  const block = (n) => ({ number: n, hash: "a" + n, parentHash: "a" + (n - 1), timestamp: n });
  if (q.op === "identify") return json({ ok: true, value: { networkId: NET, genesisHash: G } });
  if (q.op === "head") return json({ ok: true, value: block(5) });
  if (q.op === "block") return json({ ok: true, value: block(q.block) });
  if (q.op === "call") return json({ ok: true, value: "7", block: block(q.block) });
  return json({ ok: true });
}
const sent = [];
let channel = async () => 200;
async function noticeHost(request) {
  const m = await request.json();
  sent.push(m);
  return new Response("", { status: await channel(m) });
}

async function boot(name, vars = {}) {
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    name: "node-controller", modules: true, modulesRoot: TMP, scriptPath: script,
    compatibilityDate: PROD.compatibility_date, compatibilityFlags: PROD.compatibility_flags,
    d1Databases: { HEALTH_DB: "node-controller-db" }, kvNamespaces: ["NODE_CACHE"],
    durableObjects: { NODE_CONTROLLER: { className: "NodeControllerDO", useSQLite: true } },
    serviceBindings: { NODE_RELAY: nodeHost, NOTICE_SENDER: noticeHost },
    bindings: { ...SECRETS, NODE_TOPOLOGY: JSON.stringify(TOPOLOGY), ...vars, CP_DEPLOYMENT: JSON.stringify({ environment: "staging", activation: "shadow", service_identity: service, consumers: [], triggers: [] }) },
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }), ...H.OFFLINE_RUNTIME_OPTIONS, resourcePersistencePath: path.join(TMP, name) });
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB");
  await (await mf.getKVNamespace("NODE_CACHE")).put("cp:identity", "kv:staging/node-cache");
  // A request that hangs fails its group; it does not hang the suite.
  const post = async (p, body = {}) => {
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("no answer: " + p)), 20_000); });
    try { return await Promise.race([mf.dispatchFetch("http://worker.test/" + p, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json()), late]); }
    finally { clearTimeout(timer); }
  };
  const env = { HEALTH_DB: db, AUDIT_ENV: "test", ...SECRETS };
  return { mf, db, env, post, ha: (holder, op, o = {}) => post("ha/" + holder, { op, ...o }) };
}

// ---- seeding, through the real library calls ----
const auth = { user: { id: "test-operator", primary_wallet: "" }, principal: { id: "test-operator", is_admin: 0, assignments: [{ status: "active", role_id: "owner", scope_json: null, expires_at: null }] }, mode: "roles" };
async function credential(rt, endpointId, ref, secretName) {
  await addCredential(rt.env, auth, { endpointId, ref, secretName, envClass: "fixture" }, { reason: "test" });
  await verifyCredential(rt.env, auth, ref, { probe: async () => ({ ok: true, networkId: NET }), reason: "test" });
  await activateCredential(rt.env, auth, ref, { reason: "test" });
}
async function endpoint(db, id) {
  await db.prepare("INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)").bind("p-" + id, "p-" + id).run();
  await db.prepare(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, locator_ref, hosting, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
    VALUES (?, ?, 'fixture-evm', 1, 'serving', 1000, 'bind:fixture', 'private_vm', ?, ?, 'pass', 0, 0)`).bind(id, "p-" + id, NET, G).run();
}
/** A migrated and seeded database, built once; every group starts from its own copy. */
async function seed(name) {
  const rt = await boot(name);
  const m = await H.applyMigrations(rt.db, H.migrationFiles());
  if (m.failedAt) throw new Error(`migration ${m.failedAt}: ${m.error}`);
  await rt.db.batch([
    rt.db.prepare("CREATE TABLE cp_identity (ref TEXT NOT NULL)"), rt.db.prepare("INSERT INTO cp_identity VALUES ('d1:staging/health')"),
    rt.db.prepare("CREATE TABLE test_observations (key TEXT, checkpoint INTEGER, value TEXT, instance TEXT, session TEXT, epoch INTEGER, PRIMARY KEY (key, checkpoint))"),
    rt.db.prepare("INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('fixture-evm','evm',?,?,'FIX',0,0)").bind(NET, G),
    rt.db.prepare("INSERT INTO chain_checkpoints (chain_id, number, hash, version, commit_id, updated_at) VALUES ('fixture-evm', 5, 'a5', 1, 'test', 0)"),
  ]);
  for (const id of ["a1", "a2", "b1"]) { await endpoint(rt.db, id); await credential(rt, id, "cred:SIM_" + id.toUpperCase(), "FIXTURE_" + id.toUpperCase()); }
  await rt.mf.dispose();
}
await seed("seeded");
const connectAll = async (rt, h) => { for (const id of ["a1", "a2", "b1"]) await rt.ha(h, "connect", { id }); return rt.ha(h, "state"); };
const row = (rt, key) => rt.db.prepare("SELECT * FROM test_observations WHERE key = ?").bind(key).first();
const drains = async (rt) => Object.fromEntries((await rt.db.prepare("SELECT instance_id id, state FROM ha_drains").all()).results.map((d) => [d.id, d.state]));
const history = async (rt) => (await rt.db.prepare("SELECT seq, instance_id id, state FROM ha_drain_events ORDER BY seq").all()).results;
const routeRow = (rt) => rt.db.prepare("SELECT * FROM ha_routes").first();

async function run(name, fn, vars) {
  fs.cpSync(path.join(TMP, "seeded"), path.join(TMP, name), { recursive: true });
  const rt = await boot(name, vars);
  rt.restart = async () => { await rt.mf.dispose(); Object.assign(rt, await boot(name, vars)); };
  try { await fn(rt); } catch (e) { check(`${name}: runs to the end`, false, String(e.stack || e)); } finally { for (const h of holds.splice(0)) h.release(); await rt.mf.dispose(); }
}

// ---- drains ----
await run("drains", async (rt) => {
  const s = await connectAll(rt, "X");
  check("the controller serves from D1 in a Worker", s.route.serving === "a1" && (await routeRow(rt)).serving === "a1", s);

  const flight = hold({ op: "call", key: "k1" });
  const reading = rt.ha("X", "read", { key: "k1" });
  await flight.reached;
  const d1 = await rt.ha("X", "drain", { id: "a1", reason: "os-update" });
  const early = await rt.ha("X", "complete", { id: "a1" });
  check("a drain cannot complete while the node is still answering a read", d1.ok && !early.ok && early.reason === "in_flight", { d1, early });
  flight.release();
  const got = await reading;
  check("…the drained instance finishes that read, and it is stored", got.ok && got.stored && got.instance === "a1" && (await row(rt, "k1"))?.instance === "a1", got);
  const done = await rt.ha("X", "complete", { id: "a1" });
  check("…and then the drain completes", done.ok && (await drains(rt)).a1 === "complete", done);

  // The route is now on a2 (same node). Hold the handover of its drain.
  const from = (await rt.ha("X", "state")).route.serving;
  const check1 = hold({ op: "head", node: "node-b" }); // the spare is checked first
  const draining = rt.ha("X", "drain", { id: from, reason: "disk" });
  await check1.reached;
  const handover = hold({ op: "head" });               // then the next instance is
  check1.release();
  await handover.reached;
  const mid = await rt.ha("X", "complete", { id: from });
  check("a drain cannot complete while its instance still has the route", !mid.ok && mid.reason === "still_serving", mid);
  handover.release();
  const d2 = await draining;
  check("…the handover then finishes", d2.ok && d2.route.serving && d2.route.serving !== from, d2);

  const odd = await rt.ha("X", "drain", { id: "nobody", reason: "x", force: true });
  check("a drain of an unknown instance is refused and not stored", !odd.ok && odd.reason === "unknown_instance" && !("nobody" in (await drains(rt))), odd);
  const nul = await rt.ha("X", "drain", { id: "b1", reason: "\u0000x", force: true });
  const next = await rt.ha("X", "tick");
  check("a reason the database cannot hold is refused, and later saves work", !nul.ok && nul.reason === "drain_reason_required" && next.ok, { nul, next });
});

await run("drain-races", async (rt) => {
  await connectAll(rt, "X");
  const all = await Promise.all(["a1", "a2", "b1"].map((id) => rt.ha("X", "drain", { id, reason: "maintenance" })));
  const open = await drains(rt), h = await history(rt);
  check("three drains in parallel: at least one instance keeps serving", all.some((r) => r.ok) && Object.keys(open).length < 3 && !(( await routeRow(rt)).serving in open) && (await routeRow(rt)).serving, { all, open });
  check("…and the database holds each accepted drain once", Object.keys(open).length === all.filter((r) => r.ok).length && h.length === Object.keys(open).length, { open, h });

  const id = Object.keys(open)[0];
  await Promise.all([rt.ha("X", "cancel", { id }), rt.ha("X", "complete", { id }), rt.ha("X", "cancel", { id }), rt.ha("X", "complete", { id })]).then((r) =>
    check("cancel and complete in parallel: one of them ends the drain", r.filter((x) => x.ok).length === 1 && r.filter((x) => x.reason === "not_draining").length === 3, r));
  const h2 = await history(rt), last = h2.filter((e) => e.id === id);
  check("…with one ending in the history, the same as the current state", last.length === 2 && last[1].state === (await drains(rt))[id], { last, now: await drains(rt) });
  const same = await rt.ha("X", "commit-twice");
  check("two saves at once from one controller do not lose the route", same.ok, same);


  // Two controllers for one chain ask for a drain at the same moment.
  const v = (await routeRow(rt)).version;
  await Promise.all([rt.ha("Y", "state"), rt.ha("Z", "state")]);
  const two = await Promise.all([rt.ha("Y", "drain", { id: "a1", reason: "y", force: true }), rt.ha("Z", "drain", { id: "b1", reason: "z", force: true })]);
  const after = await drains(rt), h3 = (await history(rt)).slice(h2.length).filter((e) => e.state === "draining");
  check("two controllers at once: one drain is stored, the other gets version_conflict",
    two.filter((r) => r.ok).length === 1 && two.some((r) => r.reason === "version_conflict") && h3.length === 1 && h3[0].id === (two[0].ok ? "a1" : "b1") && (await routeRow(rt)).version === v + 1, { two, after, h3 });
});

// ---- the fence on stored results ----
await run("fencing", async (rt) => {
  await connectAll(rt, "X");
  const r0 = await rt.ha("X", "read", { key: "k0" });
  const held = hold({ op: "call", key: "late" });
  const late = rt.ha("X", "read", { key: "late" });
  await held.reached;
  const y = await connectAll(rt, "Y"); // a second controller takes the chain over
  held.release();
  const lost = await late;
  check("a delayed reply through a controller that lost the route is not stored", r0.stored && lost.reason === "version_conflict" && (await row(rt, "late")) === null, { lost });
  check("the new controller continues above the old epoch and session numbers", y.route.epoch > r0.epoch && (await routeRow(rt)).session_seq === 6, y);
  const fresh = await Promise.all(Array.from({ length: 6 }, () => rt.ha("Y", "read", { key: "k2" })));
  check("six parallel reads of one key: one stored row, under the new epoch", fresh.filter((r) => r.stored).length === 1 && fresh.filter((r) => r.reason === "duplicate").length === 5 && (await row(rt, "k2")).epoch === y.route.epoch, fresh);

  // X comes back from the database, so it has loaded Y's commit but owns nothing yet.
  const idle = await rt.ha("X", "read", { key: "k3" });
  const claim = await rt.ha("X", "publish", { key: "k3" });
  check("a controller that only loaded the state cannot serve or store", !idle.ok && claim.reason === "commit_first" && (await row(rt, "k3")) === null, { idle, claim });

  // A reply that is late inside one controller: the route moved while the node was silent.
  const h2 = hold({ op: "call", key: "moved" });
  const moved = rt.ha("Y", "read", { key: "moved" });
  await h2.reached;
  await rt.ha("Y", "failback", { id: "b1" });
  h2.release();
  const m = await moved;
  check("a reply that carries an older epoch is refused; the read is repeated under the new one", m.ok && m.instance === "b1" && m.epoch > y.route.epoch && (await row(rt, "moved")).epoch === m.epoch, m);

  const before = await routeRow(rt);
  await rt.restart();
  const cold = await rt.ha("X", "read", { key: "k4" });
  const again = await connectAll(rt, "X");
  const now = await routeRow(rt);
  check("after a restart nothing is served until a new session, and no number is reused",
    cold.reason === "no_eligible_instance" && again.route.epoch > before.epoch && now.session_seq === before.session_seq + 3 && (await rt.ha("X", "read", { key: "k4" })).stored, { cold, again, before });
});

// ---- credentials between the check and the read ----
await run("credentials", async (rt) => {
  await connectAll(rt, "X");
  const ask = (key, d = desired()) => rt.post("dispatch", { holder: "X", key, desired: d });
  const seen = (key) => calls.filter((c) => c.key === key);
  const first = await ask("c0");
  check("the gate opens on real bindings, and the read carries this instance's credential", first.stored && seen("c0")[0].credential === SECRETS.FIXTURE_A1, first);

  // Rotation: the old reference stays valid while the overlap lasts.
  await addCredential(rt.env, auth, { endpointId: "a1", ref: "cred:SIM_A1N", secretName: "FIXTURE_A1_NEXT", envClass: "fixture" }, { reason: "test" });
  await verifyCredential(rt.env, auth, "cred:SIM_A1N", { probe: async () => ({ ok: true, networkId: NET }), reason: "test" });
  let h = hold({ op: "call", key: "c1" }), p = rt.ha("X", "read", { key: "c1" });
  await h.reached;
  await activateCredential(rt.env, auth, "cred:SIM_A1N", { reason: "test" });
  h.release();
  let r = await p;
  check("rotated during a read: the old credential is still valid, and the reply is stored", r.stored && seen("c1")[0].credential === SECRETS.FIXTURE_A1, r);
  h = hold({ op: "call", key: "c2" }); p = rt.ha("X", "read", { key: "c2" });
  await h.reached;
  check("the next read uses the new credential", seen("c2")[0].credential === SECRETS.FIXTURE_A1_NEXT, seen("c2"));
  await retireCredential(rt.env, auth, "cred:SIM_A1", { reason: "test" });
  h.release();
  r = await p;
  check("a session opened with a credential that is now retired gives no more results", !r.ok && (await row(rt, "c2")) === null, r);

  const t = await rt.ha("X", "tick");
  check("the next tick moves the route away from it, with no revoke call", t.route.serving === "a2" && t.events.includes("promoted"), t.route);

  // Revoked after the gate has answered, before the read goes out.
  const rotated = desired((d) => { d.credential_refs[0].state = "retired"; d.credential_refs.push({ ref: "cred:SIM_A1N", state: "active" }); });
  h = hold({ op: "after-gate" }); p = ask("c3", rotated);
  await h.reached;
  await revokeCredential(rt.env, auth, "cred:SIM_A2", { reason: "test" });
  h.release();
  r = await p;
  check("revoked between the gate and the read: the node is never asked", !r.ok && seen("c3").length === 0 && (await row(rt, "c3")) === null, { r, seen: seen("c3") });
  const many = await Promise.all(Array.from({ length: 5 }, (_, i) => ask("c4-" + i, rotated)));
  check("after that the gate stays shut for every parallel request", many.every((x) => x.reason === "gate_closed" && x.gate.reasons.includes("credential_not_active:cred:SIM_A2")) && !calls.some((c) => c.key.startsWith("c4")), many[0]);

  await rt.ha("X", "tick");
  h = hold({ op: "call", key: "c5" }); p = rt.ha("X", "read", { key: "c5" });
  await h.reached;
  await revokeCredential(rt.env, auth, "cred:SIM_B1", { reason: "test" });
  h.release();
  r = await p;
  check("revoked while the node answers: the reply is thrown away", !r.ok && seen("c5").length === 1 && (await row(rt, "c5")) === null, r);

  // A new controller reads the current references; a1 has a live one again.
  h = hold({ op: "identify" }); p = rt.ha("Y", "connect", { id: "a1" });
  await h.reached;
  const other = rt.ha("Y", "connect", { id: "a2" });
  h.release();
  const [ok, no] = await Promise.all([p, other]);
  check("a new controller serves with the rotated credential and refuses the revoked one", ok.ok && no.reason === "credential_revoked" && (await rt.ha("Y", "read", { key: "c6" })).stored && seen("c6")[0].credential === SECRETS.FIXTURE_A1_NEXT, { ok, no });
});

await run("connect-revoked", async (rt) => {
  const h = hold({ op: "identify", node: "node-b" }), p = rt.ha("X", "connect", { id: "b1" });
  await h.reached;
  await revokeCredential(rt.env, auth, "cred:SIM_B1", { reason: "test" });
  const other = await rt.ha("X", "connect", { id: "a1" }); // reads the store again
  h.release();
  const r = await p;
  check("revoked while a connector is being identified: no session is opened", other.ok && !r.ok && r.reason === "credential_revoked", r);
});

// ---- the gate and the manifests ----
await run("gate", async (rt) => {
  await connectAll(rt, "X");
  const seen = await rt.post("observe", { desired: desired() });
  const rec = reconcile(desired(), structuredClone(seen.manifest));
  check("the manifest seen from a real Worker matches the reviewed one", rec.status === "ready", { rec, seen });
  const n = calls.length;
  const revokedTwice = (first, second) => desired((d) => { d.credential_refs = [{ ref: "cred:SIM_A1", state: first }, { ref: "cred:SIM_A1", state: second }, ...d.credential_refs.slice(1)]; });
  const cases = {
    "one credential listed as revoked and as active": [revokedTwice("revoked", "active"), "duplicate_entry:credential_refs"],
    "the same two entries, the other way round": [revokedTwice("active", "revoked"), "duplicate_entry:credential_refs"],
    "one target listed with two transports": [desired((d) => { d.network_targets.push({ ...d.network_targets[0], via: "https_relay" }); }), "duplicate_entry:network_targets"],
    "one binding listed twice": [desired((d) => { d.bindings.push({ ...d.bindings[2], ref: "svc:staging/other" }); }), "duplicate_entry:bindings"],
    "a credential the review revoked": [desired((d) => { d.credential_refs[0].state = "revoked"; }), "revoked_credential_active:cred:SIM_A1"],
    "a target the review does not name": [desired((d) => { d.network_targets.pop(); }), "network_targets_differ"],
    "another activation": [desired((d) => { d.activation = "live"; }), "activation_not_dispatching"],
  };
  const answers = await Promise.all(Object.values(cases).map(([d], i) => rt.post("dispatch", { holder: "X", key: "g" + i, desired: d })));
  Object.entries(cases).forEach(([what, [, reason]], i) => check(`no dispatch with ${what}`, answers[i].reason === "gate_closed" && answers[i].gate.reasons.includes(reason), answers[i]));
  check("none of them reached a node", calls.length === n, calls.slice(n));
  const dup = structuredClone(seen.manifest);
  dup.credential_refs.push({ ref: "cred:SIM_A1", state: "revoked" });
  check("an observation with one credential twice is blocked", reconcile(desired(), dup).status === "blocked");
});

// ---- operator notices ----
await run("notices", async (rt) => {
  const quarantine = async (id) => { await endpoint(rt.db, id); await guard(rt.env, id, "unhealthy", {}); };
  const notice = (id) => rt.db.prepare("SELECT n.*, e.delivered_at AS event_at FROM endpoint_events e LEFT JOIN endpoint_notices n ON n.event_id = e.id WHERE e.endpoint_id = ? AND e.kind = 'guard_quarantine'").bind(id).first();
  const to = (id) => sent.filter((m) => m.content.subject.includes(` ${id} `));
  const relay = (o) => rt.post("relay", o);

  const ids = ["n1", "n2", "n3", "n4", "n5"];
  for (const id of ids) await quarantine(id);
  channel = async () => { await new Promise((r) => setTimeout(r, 15)); return 200; };
  const runs = await Promise.all(Array.from({ length: 6 }, () => relay({})));
  check("six runs at once send five notices once each", ids.every((id) => to(id).length === 1) && runs.reduce((n, r) => n + (r.outcomes.sent || 0), 0) === 5, { runs, sent: sent.length });
  check("…and every notice is recorded as sent", (await Promise.all(ids.map(notice))).every((n) => n.status === "sent" && n.event_at === n.delivered_at));

  // The lease runs out while the first sender is still waiting for an answer.
  await quarantine("slow");
  let answer, asked; const waiting = new Promise((r) => { asked = r; });
  channel = () => { asked(); return new Promise((r) => { answer = r; }); };
  const first = relay({});
  await waiting;
  const inside = await relay({ skew: LEASE / 2 });
  check("a second sender leaves a claimed notice alone inside the lease", inside.abandoned === 0 && to("slow").length === 1, inside);
  const second = await Promise.all([relay({ skew: LEASE + 1000 }), relay({ skew: LEASE + 1000 })]);
  check("when the lease has ended it is written off once, not sent again", second[0].abandoned + second[1].abandoned === 1 && to("slow").length === 1 && (await notice("slow")).reason === "outcome_unknown", second);
  answer(200);
  const f = await first;
  check("the first sender's late answer does not rewrite that", f.outcomes.sent_unrecorded === 1 && (await notice("slow")).status === "failed", f);

  // A definite refusal: four attempts, whatever the number of runs.
  await quarantine("refused");
  channel = async () => 403;
  let skew = 0; const attempts = [];
  for (let i = 0; i < 7; i++) {
    await Promise.all([relay({ skew }), relay({ skew }), relay({ skew })]);
    attempts.push((await notice("refused")).attempt);
    skew += 2 * DEFAULT_POLICY.backoff_cap_ms;
  }
  const n = await notice("refused");
  check("a refused notice is tried four times in all, then given up for good", attempts.join() === "1,2,3,4,4,4,4" && to("refused").length === 4 && n.status === "failed" && n.reason === "max_attempts", { attempts, n, sent: to("refused").length });

  // Failing senders of each kind, with a good notice behind them.
  for (const id of ["broken", "silent", "good"]) await quarantine(id);
  channel = async (m) => (m.content.subject.includes(" broken ") ? Promise.reject(new Error("fixture: connection lost")) : m.content.subject.includes(" silent ") ? new Promise(() => {}) : 200);
  const mixed = await relay({ timeout: 300 });
  const st = Object.fromEntries(await Promise.all(["broken", "silent", "good"].map(async (id) => [id, await notice(id)])));
  check("a sender that never answers ends as outcome unknown, and the run goes on", st.silent.reason === "outcome_unknown" && st.good.status === "sent", { mixed, st });
  check("a sender that breaks off ends as outcome unknown too, never as sent", st.broken.reason === "outcome_unknown" && st.broken.event_at === null && to("broken").length === 1, st.broken);
  const list = await rt.post("unresolved");
  check("what was given up is listed for a person", ["slow", "refused", "silent", "broken"].every((id) => list.some((x) => x.endpoint_id === id && x.status === "failed")), list);

  // The process dies after the channel took the message, before that is recorded.
  await quarantine("crash");
  let took; const accepted = new Promise((r) => { took = r; });
  channel = () => { took(); return new Promise(() => {}); };
  relay({}).catch(() => {});
  await accepted;
  await rt.restart();
  channel = async () => 200;
  const soon = await relay({});
  check("after a crash the claimed notice waits for its lease", soon.abandoned === 0 && (await notice("crash")).status === "sending" && to("crash").length === 1, soon);
  const later = await relay({ skew: LEASE + 1000 });
  check("…and is then listed as unknown, not sent twice", later.abandoned === 1 && to("crash").length === 1 && (await notice("crash")).reason === "outcome_unknown", later);
});

// ---- a restart between every step of a maintenance ----
await run("restart-steps", async (rt) => {
  await connectAll(rt, "X");
  await rt.ha("X", "drain", { id: "a1", reason: "os-update" });
  await rt.restart();
  let s = await connectAll(rt, "X");
  check("a drain is still in force after a restart: the preferred instance is not served", s.route.serving === "a2" && (await drains(rt)).a1 === "draining", s);
  await rt.ha("X", "cancel", { id: "a1" });
  await rt.restart();
  check("a cancelled drain stays cancelled, and the instance serves again only with evidence", (await drains(rt)).a1 === "cancelled" && (await connectAll(rt, "X")).route.serving === "a1" && (await drains(rt)).a1 === "returned");
  await rt.ha("X", "drain", { id: "a1", reason: "disk" });
  await rt.ha("X", "complete", { id: "a1" });
  await rt.restart();
  // Owner decision of 2026-12-26: docs/decisions/replica-failback-259.md, option 3.
  broken.block = (q) => json({ ok: true, value: { number: q.block, hash: "another", parentHash: "x", timestamp: 5 } });
  s = await rt.ha("X", "connect", { id: "a1" });
  const out = await rt.db.prepare("SELECT state, refused FROM ha_drains WHERE instance_id = 'a1'").first();
  check("an instance whose drain is complete and whose block is another one does not serve, and the refusal is stored",
    s.route.serving === null && s.events.includes("return_refused") && out.state === "complete" && out.refused === "parity_mismatch", { s, out });
  delete broken.block;
  s = await rt.ha("X", "tick");
  const now = await rt.db.prepare("SELECT d.state, d.refused, d.checkpoint_number n, d.checkpoint_hash h, c.number cn, c.hash ch FROM ha_drains d, chain_checkpoints c WHERE d.instance_id = 'a1'").first();
  check("…once its block is the canonical one, the next tick lets it serve and stores the evidence",
    s.route.serving === "a1" && now.state === "returned" && now.refused === null && now.n === now.cn && now.h === now.ch, { s, now });
  check("the maintenance history survived every restart", (await history(rt)).map((e) => e.state).join() === "draining,cancelled,returned,draining,complete,complete,returned", await history(rt));
});

// ---- the host: what it reads from the registry, and what it refuses ----
await run("host-config", async (rt) => {
  const why = async (holder, o = {}) => (await rt.ha(holder, "connect", { id: "a1", ...o })).reason;
  const sql = (q) => rt.db.prepare(q).run();
  check("an unknown chain has no topology, and the object stays with the chain it was first asked for", await why("P", { chain: "other" }) === "topology_missing" && await why("P") === "wrong_chain" && await why("R", { chain: "constructor" }) === "topology_missing");
  await sql("DELETE FROM chain_checkpoints");
  check("no finalized checkpoint: the host does not open", await why("X") === "no_checkpoint");
  await sql("INSERT INTO chain_checkpoints (chain_id, number, hash, version, commit_id, updated_at) VALUES ('fixture-evm', 5, 'a5', 1, 'test', 0)");
  check("…and opens once there is one: a failed start is not kept", (await rt.ha("X", "connect", { id: "a1" })).ok);
  const odd = await Promise.all(["constructor", "__proto__", "restore", undefined].map((op) => rt.ha("X", op)));
  check("an operation it does not know is refused", odd.every((r) => r.reason === "unknown_operation"), odd);
  check("an instance outside the topology is refused", (await why("X", { id: "zz" })) === "unknown_instance" && (await rt.ha("X", "heartbeat", { id: "constructor" })).reason === "unknown_instance");

  await rt.ha("X", "connect", { id: "a2" });
  await guard(rt.env, "a1", "unhealthy", {});
  const q = await rt.ha("X", "read", { key: "q1" }), moved = await rt.ha("X", "tick");
  check("a quarantined endpoint gives no more results, and the next tick moves the route", !q.ok && (await row(rt, "q1")) === null && moved.route.serving === "a2", { q, moved });
  await sql("UPDATE chains SET status = 'paused'");
  const paused = await rt.ha("X", "read", { key: "q2" });
  check("a paused chain answers no read", !paused.ok && !calls.some((c) => c.key === "q2"), paused);
  await sql("UPDATE chains SET status = 'active', expected_genesis_hash = '0x" + "22".repeat(32) + "'");
  const other = await rt.ha("X", "read", { key: "q3" }), again = await why("X", { id: "a2" });
  check("the registry names another network: the host stops, and the nodes no longer match", other.reason === "network_changed" && again === "wrong_network", { other, again });
});

await run("host-topology", async (rt) => {
  const chain = TOPOLOGY["fixture-evm"], [i] = chain.instances;
  const bad = {
    "an instance on a machine that is not listed": { ...chain, instances: [{ ...i, node: "node-z" }] },
    "one instance twice": { ...chain, instances: [i, i] },
    "a machine without a site": { ...chain, nodes: [{ id: "node-a" }, chain.nodes[1]] },
    "no connector version": { ...chain, instances: [{ id: "a1", node: "node-a" }] },
    "a lease that is not a number of seconds": { ...chain, lease_seconds: "600" },
    "an unknown level of independence": { ...chain, drain_requires: "none" },
  };
  const answers = await Promise.all(Object.values(bad).map((t, n) => rt.post("dispatch", { holder: "X", key: "t" + n, desired: desired(), env: { NODE_TOPOLOGY: JSON.stringify({ "fixture-evm": t }) } })));
  Object.keys(bad).forEach((what, n) => check(`topology with ${what}: the gate is closed`, answers[n].gate?.reasons.join() === "topology_invalid", answers[n]));
  const ask = (o) => rt.post("dispatch", { holder: "X", key: "none", desired: desired(), ...o });
  const [none, junk, unbound, unreviewed] = await Promise.all([ask({ env: { NODE_TOPOLOGY: "" } }), ask({ env: { NODE_TOPOLOGY: "{" } }), ask({ unbound: true }), ask({ env: { CP_DESIRED: "" } })]);
  check("no topology, no controller or no reviewed manifest: no read", none.gate.reasons.join() === "topology_missing" && junk.gate.reasons.join() === "topology_missing" && unbound.reason === "controller_not_bound" && unreviewed.reason === "no_reviewed_manifest", { none, junk, unbound, unreviewed });
  await rt.db.prepare("UPDATE provider_endpoints SET hosting = NULL WHERE id = 'b1'").run();
  const unrecorded = await ask({});
  check("an endpoint whose hosting is not recorded closes the gate", unrecorded.gate?.reasons.includes("network_targets_differ"), unrecorded);
  check("none of these reached a node", !calls.some((c) => c.key === "none" || /^t\d$/.test(c.key)));
});

await run("host-results", async (rt) => {
  await connectAll(rt, "X");
  await rt.ha("X", "break-store");
  const lost = await rt.ha("X", "read", { key: "r1" }), retry = await rt.ha("X", "read", { key: "r1" });
  check("a result that could not be stored is not reported, and the same read works afterwards", !lost.ok && retry.stored && (await row(rt, "r1")) !== null, { lost, retry });

  await rt.ha("X", "break-commit");
  const failed = await rt.ha("X", "failback", { id: "b1" }), before = (await routeRow(rt)).epoch;
  const r = await rt.ha("X", "read", { key: "r2" }), after = await routeRow(rt);
  check("the route change could not be saved: it is saved before the next result is stored", !failed.ok && r.stored && r.epoch > before && after.epoch === r.epoch && after.serving === "b1", { failed, r, before, after });

  await rt.db.prepare("UPDATE chain_checkpoints SET number = 6, hash = 'a6'").run();
  const next = await rt.ha("X", "read", { key: "r1" }), kept = await rt.ha("X", "sizes");
  check("after the checkpoint moves the same key is read again there, and old results leave memory", next.stored && next.checkpoint === 6 && kept.observations === 1 && kept.counts === 1, { next, kept });
  await rt.db.prepare("UPDATE chain_checkpoints SET number = 7, hash = 'other'").run();
  const fork = await rt.ha("X", "read", { key: "r3" });
  check("a node on another fork than the checkpoint gives no result", !fork.ok && (await row(rt, "r3")) === null, fork);
  await rt.db.prepare("UPDATE chain_checkpoints SET number = 8, hash = 'a8'").run();

  const replies = {
    "no block": () => json({ ok: true, value: "7" }), "a number as value": () => json({ ok: true, value: 7, block: { number: 8, hash: "a8" } }), "text": () => new Response("<html>"),
    "status 500": () => new Response(JSON.stringify({ ok: true, value: "7", block: { number: 8, hash: "a8" } }), { status: 500 }),
    "too much": () => json({ ok: true, value: "7".repeat(300_000), block: { number: 8, hash: "a8" } }), "a broken connection": () => { throw new Error("fixture: reset"); },
    "its own error text": () => json({ ok: false, error: { code: "secret-host.example refused" } }),
  };
  const out = {};
  for (const [what, f] of Object.entries(replies)) { broken.call = f; out[what] = await rt.ha("X", "read", { key: "bad" }); }
  delete broken.call;
  broken.identify = replies["its own error text"];
  out.connect = await rt.ha("X", "connect", { id: "a2" });
  delete broken.identify;
  check("a reply that is malformed, too large, failed or not JSON is never a result", Object.values(out).every((x) => !x.ok) && (await row(rt, "bad")) === null, out);
  check("…and the node's own error text is not passed on", out.connect.reason === "unavailable" && !JSON.stringify(out).includes("secret-host"));
  const well = await rt.ha("X", "read", { key: "bad" });
  check("…and a good reply after them is stored", well.stored, well);
  await rt.ha("Z", "no-store");
  await rt.ha("Z", "connect", { id: "b1" });
  const nowhere = await rt.ha("Z", "read", { key: "z1" });
  check("a host with nowhere to store results asks no node", nowhere.reason === "no_result_store" && !calls.some((c) => c.key === "z1"), nowhere);
});

await run("host-rotation", async (rt) => {
  await connectAll(rt, "X");
  await addCredential(rt.env, auth, { endpointId: "a1", ref: "cred:SIM_A1N", secretName: "FIXTURE_A1_NEXT", envClass: "fixture" }, { reason: "test" });
  await verifyCredential(rt.env, auth, "cred:SIM_A1N", { probe: async () => ({ ok: true, networkId: NET }), reason: "test" });
  await activateCredential(rt.env, auth, "cred:SIM_A1N", { reason: "test" });
  await retireCredential(rt.env, auth, "cred:SIM_A1", { reason: "test" });
  const off = await rt.ha("X", "tick"), on = await rt.ha("X", "connect", { id: "a1" }), back = await rt.ha("X", "failback", { id: "a1" });
  const r = await rt.ha("X", "read", { key: "n1" });
  check("after a rotation the instance serves again on this host with a new session", off.route.serving === "a2" && on.ok && back.ok && r.stored && r.instance === "a1" && calls.at(-1).credential === SECRETS.FIXTURE_A1_NEXT, { off: off.route, on, back, r });
});

await run("host-alarm", async (rt) => {
  await connectAll(rt, "X");
  await endpoint(rt.db, "w1"); await guard(rt.env, "w1", "unhealthy", {});
  const n = async () => (await rt.db.prepare("SELECT n.status FROM endpoint_events e LEFT JOIN endpoint_notices n ON n.event_id = e.id WHERE e.endpoint_id = 'w1' AND e.kind = 'guard_quarantine'").first())?.status ?? null;
  check("without a sender the notices wait in the database", (await rt.post("relay", { unbound: true })).state === "no_sender" && (await n()) === null);
  await revokeCredential(rt.env, auth, "cred:SIM_A1", { reason: "test" });
  channel = async () => 200;
  const t0 = Date.now(), a = await rt.ha("X", "alarm");
  check("one alarm moves the route off a revoked instance, sends the notice and sets the next alarm", (await routeRow(rt)).serving === "a2" && (await n()) === "sent" && a.next >= t0 + 59_000 && a.next <= Date.now() + 61_000, { a, route: await routeRow(rt), n: await n() });
  await rt.ha("X", "stop");
  check("stop ends it, also when an alarm is already running", (await rt.ha("X", "alarm")).next === null);
  await rt.ha("X", "start");
  check("…until it is started again", (await rt.ha("X", "alarm")).next > Date.now());

  // A host that cannot open still sends notices, and tries again at the next alarm.
  await rt.db.prepare("DELETE FROM chain_checkpoints").run();
  await endpoint(rt.db, "w2"); await guard(rt.env, "w2", "unhealthy", {});
  await rt.ha("Y", "start");
  let seen = null;
  for (let i = 0; i < 50 && seen !== "sent"; i++) { await new Promise((r) => setTimeout(r, 100)); seen = (await rt.db.prepare("SELECT n.status FROM endpoint_events e JOIN endpoint_notices n ON n.event_id = e.id WHERE e.endpoint_id = 'w2'").first())?.status; }
  check("start sets a real alarm: a host that cannot open still sends notices", seen === "sent", seen);
});

// ---- the scheduled probe, its window, and routing on health (#209) ----
const down = (node) => (q) => (q.node === node ? json({ ok: false, error: { code: "unavailable" } }) : null);
const otherHash = (nodes) => (q) => (nodes.includes(q.node) ? json({ ok: true, value: { number: q.block, hash: "z" + q.block, parentHash: "z", timestamp: 1 } }) : null);
const healthOf = (round) => Object.fromEntries(round.rows.map((r) => [r.endpoint_id, r.health]));
const states = async (rt) => Object.fromEntries((await rt.db.prepare("SELECT id, enrollment_state s FROM provider_endpoints WHERE chain_id = 'fixture-evm'").all()).results.map((r) => [r.id, r.s]));

await run("probe", async (rt) => {
  const one = await rt.ha("X", "probe"), view = await storedHealthView(rt.db, {});
  const shown = view.rows.filter((r) => ["a1", "a2", "b1"].includes(r.endpoint_id));
  check("a round measures every node and stores it where the admin routes read it", Object.values(healthOf(one)).join() === "healthy,healthy,healthy" && one.stored.written === 3 && shown.length === 3 && shown.every((r) => r.health === "healthy" && r.metrics.last_verified.number === 5), { one: one.stored, shown });
  const requests = (r) => r.rows.map((x) => x.metrics.errors.requests).join();
  await rt.restart();
  const two = await rt.ha("X", "probe");
  check("after a restart the window goes on: requests and samples of both rounds count", requests(one) === "4,4,4" && requests(two) === "8,8,8" && two.rows[0].metrics.latency.head.samples === 6, { one: requests(one), two: requests(two) });
  await rt.restart();
  await rt.ha("X", "scribble", { id: "a1" });
  const three = await rt.ha("X", "probe");
  check("a saved window that cannot be read starts again, and the others are kept", requests(three) === "4,12,12", requests(three));
  await rt.ha("X", "skew", { seconds: 16 * 60 });
  const later = await rt.ha("X", "probe");
  check("measurements older than the window no longer count", requests(later) === "4,4,4", requests(later));

  broken.head = (q) => (q.tag === "latest" ? down("node-b")(q) : null);
  const sick = await rt.ha("X", "probe");
  await rt.ha("X", "connect", { id: "b1" });
  check("a node that fails its probe is unhealthy; routing ignores that unless it is switched on", healthOf(sick).b1 === "unhealthy" && healthOf(sick).a1 === "healthy" && (await rt.ha("X", "state")).route.serving === "b1", healthOf(sick));
  delete broken.head;

  broken.block = otherHash(["node-a", "node-b"]);
  const all = await rt.ha("X", "probe");
  check("no node has the checkpoint's block: all are unhealthy, and none is quarantined", all.checkpoint_unconfirmed && Object.values(healthOf(all)).every((h) => h === "unhealthy") && !all.guarded.length && Object.values(await states(rt)).every((s) => s === "serving"), { all: healthOf(all), g: all.guarded });
  await rt.restart();
  broken.block = (q) => down(q.node)(q);
  const silent = await rt.ha("X", "probe");
  check("the disagreement stays open over a restart while the block cannot be read again", silent.rows.every((r) => r.health === "unhealthy" && r.reasons.includes("divergence")), silent.rows.map((r) => r.reasons));
  await rt.ha("X", "connect", { id: "b1" });
  broken.block = otherHash(["node-b"]);
  const fork = await rt.ha("X", "probe"), again = await rt.ha("X", "probe");
  const events = (await rt.db.prepare("SELECT endpoint_id id, signal FROM endpoint_events WHERE kind = 'guard_quarantine'").all()).results;
  check("one node on another fork is quarantined once, with an event for the operator notice", fork.guarded.length === 1 && !again.guarded.length && events.length === 1 && events[0].id === "b1" && events[0].signal === "finalized_divergence" && (await states(rt)).b1 === "quarantined", { fork: fork.guarded, again: again.guarded, events });
  check("…and its health says so", again.rows.find((r) => r.endpoint_id === "b1").reasons.join() === "quarantined", again.rows);
  delete broken.block;
  const over = await rt.ha("X", "tick");
  check("…and the route leaves it", over.route.serving !== "b1", over.route);

  broken.identify = (q) => (q.instance === "a2" ? json({ ok: true, value: { networkId: "eip155:1", genesisHash: G } }) : null);
  const wrong = await rt.ha("X", "probe");
  check("a node of another network is quarantined", wrong.guarded.length === 1 && wrong.guarded[0].signal === "wrong_network" && (await states(rt)).a2 === "quarantined", wrong.guarded);
  delete broken.identify;

  await rt.db.prepare("UPDATE provider_endpoints SET enrollment_state = 'retired', traffic_bps = 0, locator_ref = NULL WHERE id = 'b1'").run();
  await rt.ha("X", "probe");
  const keys = (await rt.ha("X", "stored")).keys;
  check("a retired endpoint leaves the window", keys.includes("health:a1") && !keys.includes("health:b1"), keys);
  await rt.db.prepare("DROP TABLE endpoint_health_daily").run();
  const bare = await rt.ha("X", "probe");
  check("without migration 0089 the probe still measures, and says that nothing was stored", bare.stored.error === "table_missing" && healthOf(bare).a1 === "healthy", bare.stored);
});

await run("route-on-health", async (rt) => {
  await connectAll(rt, "X");
  check("before the first probe an unmeasured node is used, when that is the setting", (await rt.ha("X", "state")).route.serving === "a1");
  broken.head = down("node-a");
  await rt.ha("X", "alarm");
  const moved = await rt.ha("X", "state");
  check("the alarm moves the route to a healthy node", moved.route.serving === "b1" && (await rt.ha("X", "read", { key: "h1" })).instance === "b1", moved.route);
  const no = await rt.ha("X", "failback", { id: "a1" });
  check("an unhealthy node cannot be failed back to", !no.ok && no.reason === "not_eligible", no);
  broken.head = (q) => down(q.node)(q);
  await rt.ha("X", "alarm");
  const none = await rt.ha("X", "read", { key: "h2" }), epoch = (await routeRow(rt)).epoch;
  await rt.ha("X", "alarm");
  check("every node is unhealthy: nothing is read, and the route is not rewritten each minute", none.reason === "no_eligible_instance" && (await routeRow(rt)).epoch === epoch, { none });
  delete broken.head;
  await rt.ha("X", "alarm");
  check("once a node is healthy it serves again, without a new session", (await rt.ha("X", "read", { key: "h2" })).stored);
}, { NODE_HEALTH_ROUTING: "allow_unknown" });

await run("route-on-measured-health", async (rt) => {
  await connectAll(rt, "X");
  const before = await rt.ha("X", "read", { key: "m1" });
  await rt.ha("X", "alarm");
  const after = await rt.ha("X", "read", { key: "m1" });
  check("with refuse_unknown nothing serves before a probe, and a healthy node does after it", before.reason === "no_eligible_instance" && after.stored, { before, after });
  await rt.ha("X", "skew", { seconds: 151 });
  const old = await rt.ha("X", "tick");
  check("a measurement that is too old is unknown again", old.route.serving === null, old.route);
}, { NODE_HEALTH_ROUTING: "refuse_unknown" });

await run("route-on-health-typo", async (rt) => {
  const r = await rt.ha("X", "connect", { id: "a1" });
  check("a setting that is not known refuses", !r.ok && r.reason === "health_routing_invalid", r);
}, { NODE_HEALTH_ROUTING: "on" });

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nworkerd-node-controller: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
