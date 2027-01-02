// The Chain History Worker's design (#1875): isolated environments, a Worker
// that refuses until everything is its own, and the host agent through
// reconnects, a stale lease, another network, a key rotation and a lost host.
// Offline: simulated nodes, keys made here, Wrangler only as a dry run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check as problemsOf, blockers, load, table } from "../scripts/history-infra-check.mjs";
import { identityOf } from "../tools/history/lib/manifest.js";
import { createPools } from "../tools/history/lib/pools.js";
import { createHostAgent, configProblems, BACKOFF, HANDSHAKE_MS } from "../tools/history/agent/agent.mjs";
import worker, { refusals, HistoryPayer, HistoryChain } from "../tools/history/worker/index.js";
import * as iface from "../worker/lib/chain/interface.js";
import { createPlatformSession, createNonceStore } from "../worker/lib/chain/connector/protocol.js";
import { createConnectorAdapter } from "../worker/lib/chain/adapters/connector.js";
import { createHaController } from "../worker/lib/chain/ha-controller.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- configuration ---------- */
const all = load();
check("the config says what the manifest says, and shares nothing with the site", problemsOf(all).length === 0, problemsOf(all));
check("the design document shows the wiring table of the config", fs.readFileSync(path.join(root, "docs/architecture/chain-history-platform.md"), "utf8").includes(table(all)));
const blocked = blockers(all);
check("provisioning is blocked by every open decision, the hold and the missing databases",
  ["region", "connector_hostname", "monthly_ceiling_usd", "backfill_daily_read_budget"].every((d) => blocked.includes("not_decided: " + d)) && blocked.some((b) => b.startsWith("infrastructure_hold")) && blocked.filter((b) => b.startsWith("not_provisioned")).length === 3, blocked);

const wrong = (name, change, pattern) => {
  const d = structuredClone(all); change(d.config, d.manifest, d.site);
  const found = problemsOf(d);
  check("refused: " + name, found.some((p) => pattern.test(p)), found);
};
const P = (c) => c.env.production, St = (c) => c.env.staging;
wrong("staging bound to production's database", (c) => { St(c).d1_databases[0].database_name = "chain-history-meta-production"; }, /^resource_shared_by_two_environments: staging and production/);
wrong("staging bound to production's bucket", (c) => { St(c).r2_buckets[0].bucket_name = "chain-history-segments-production"; }, /^resource_shared_by_two_environments/);
wrong("staging reading production's queue", (c) => { St(c).queues.consumers[0].queue = "chain-history-ingest-production"; }, /^resource_shared_by_two_environments/);
wrong("one database id in two environments", (c) => { St(c).d1_databases[0].database_id = P(c).d1_databases[0].database_id = "00000000-0000-4000-8000-000000000001"; }, /^database_shared_by_two_environments/);
wrong("the database of the site, by id", (c, m, s) => { P(c).d1_databases[0].database_id = s.d1_databases[0].database_id; }, /^resource_of_the_site: production/);
wrong("the database of the site, by name in both files", (c, m, s) => { m.bindings[0].resource = s.d1_databases[0].database_name; }, /^resource_name: HISTORY_META/);
wrong("the environment name of another environment", (c) => { St(c).vars.HISTORY_ENVIRONMENT = "production"; }, /^differs_from_manifest: staging\.vars/);
wrong("a missing binding", (c) => { P(c).r2_buckets.pop(); }, /^differs_from_manifest: production\.r2_buckets/);
wrong("a missing Durable Object", (c) => { P(c).durable_objects.bindings.pop(); }, /^differs_from_manifest: production\.durable_objects/);
wrong("a Durable Object of another Worker", (c) => { St(c).durable_objects.bindings[0].script_name = "chain-history-production"; }, /^differs_from_manifest: staging\.durable_objects/);
wrong("a queue without a dead-letter queue", (c) => { delete P(c).queues.consumers[1].dead_letter_queue; }, /^differs_from_manifest: production\.queues/);
wrong("a public route", (c) => { P(c).routes = [{ pattern: "history.example.com/*" }]; }, /^differs_from_manifest: production\.routes/);
wrong("a workers.dev address", (c) => { P(c).workers_dev = true; }, /^differs_from_manifest: production\.workers_dev/);
wrong("a schedule", (c) => { P(c).triggers.crons = ["* * * * *"]; }, /^differs_from_manifest: production\.triggers/);
wrong("a binding nobody reviewed", (c) => { P(c).kv_namespaces = [{ binding: "X", id: "x" }]; }, /^differs_from_manifest: production\.kv_namespaces/);
wrong("a binding at the top level", (c) => { c.r2_buckets = P(c).r2_buckets; }, /^top_level_must_bind_nothing: r2_buckets/);
wrong("dispatch on in the config", (c) => { P(c).vars.HISTORY_DISPATCH = "on"; }, /^differs_from_manifest: production\.vars/);
wrong("dispatch on in both files", (c, m) => { m.vars.HISTORY_DISPATCH = "on"; for (const e of Object.values(c.env)) e.vars.HISTORY_DISPATCH = "on"; }, /^does_not_start_switched_off/);
wrong("staging asking the production site, in both files", (c, m) => { m.shared_services.staging = { HISTORY_AUTHORITY: "defiscoring" }; St(c).services[0].service = "defiscoring"; }, /^shared_service_not_allowed/);
wrong("the hold released on a design", (c, m) => { m.hold = false; }, /^hold_released_on_a_design/);
wrong("an account id", (c, m, s) => { P(c).account_id = s.account_id; }, /^account_id_in_config/);
wrong("a fourth environment", (c) => { c.env.preview = structuredClone(St(c)); }, /^environments: config\.env/);
wrong("pools larger than a session", (c, m) => { m.pools.scoring = 5; }, /^pools_do_not_fit_a_session/);
wrong("more slots for customers than for scoring", (c, m) => { m.pools = { scoring: 2, user_reads: 5, backfill: 1 }; }, /^scoring_is_not_the_largest_pool/);

/* ---------- dry run ---------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "history-infra-"));
const dryRun = (env) => new Promise((resolve) => {
  const out = path.join(tmp, env || "top");
  const p = spawn(process.execPath, [path.join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy", "-c", path.join(root, "tools/history/infra/wrangler.jsonc"), "--env=" + env, "--dry-run", "--outdir", out],
    { cwd: tmp, env: { PATH: process.env.PATH, HOME: tmp, XDG_CONFIG_HOME: tmp, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: path.join(tmp, "log-" + env) } });
  let text = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { text += d; });
  p.on("close", (code) => resolve({ code, text, bundled: fs.existsSync(path.join(out, "index.js")) }));
});
const [top, ...runs] = await Promise.all(["", "dev", "staging", "production"].map(dryRun));
all.manifest.environments.forEach((env, i) => {
  const r = runs[i], others = all.manifest.environments.filter((e) => e !== env);
  check(`dry run of ${env}: it bundles without a credential, with its own resources only`, r.code === 0 && r.bundled && /--dry-run: exiting now/.test(r.text)
    && all.manifest.bindings.every((b) => r.text.includes("env." + b.name)) && !others.some((o) => new RegExp(`chain-history-[a-z-]+-${o}\\b`).test(r.text)), r.text);
});
check("dry run without an environment: the Worker has no binding at all", top.code === 0 && /No bindings found/.test(top.text), top.text);
fs.rmSync(tmp, { recursive: true, force: true });

/* ---------- the Worker refuses ---------- */
const bound = (env, over = {}) => {
  const b = { HISTORY_ENVIRONMENT: env, HISTORY_DISPATCH: "on" };
  for (const x of all.manifest.bindings) {
    const ref = identityOf(x, env);
    if (x.type === "d1") b[x.name] = { prepare: (sql) => ({ first: async () => (/cp_identity/.test(sql) ? ref : null) }), batch: async () => [] };
    if (x.type === "r2") b[x.name] = { head: async () => null, createMultipartUpload() {}, get: async (k) => (k === "cp-identity" ? { text: async () => ref } : null) };
    if (x.type === "queue") b[x.name] = { send: async () => {}, sendBatch: async () => {} };
    if (x.type === "service") b[x.name] = { fetch: async () => new Response() };
    if (x.type === "durable_object") b[x.name] = { idFromName: () => ({}), get: () => ({}) };
  }
  return { ...b, ...over };
};
const open = { ...all.manifest, hold: false }, staging = bound("staging"), production = bound("production");
check("everything in place and the hold released: no reason to refuse", same(await refusals(staging, open), []), await refusals(staging, open));
check("as committed, a complete environment is still on hold", same(await refusals(staging), ["infrastructure_hold"]), await refusals(staging));
check("without the switch it is off, and any other value is off too", (await Promise.all([undefined, "", "ON", "1", true].map((v) => refusals({ ...staging, HISTORY_DISPATCH: v }, open)))).every((r) => same(r, ["dispatch_off"])));
check("no environment name: refused", same(await refusals({}, open), ["environment_unknown"]) && same(await refusals(bound("staging", { HISTORY_ENVIRONMENT: "prod" }), open), ["environment_unknown"]));
check("each missing binding is named", (await Promise.all(all.manifest.bindings.map(async (b) => same(await refusals({ ...staging, [b.name]: undefined }, open), ["missing_binding:" + b.name])))).every(Boolean));
check("staging with production's database, or production's bucket, is refused", same(await refusals({ ...staging, HISTORY_META: production.HISTORY_META }, open), ["other_environment:HISTORY_META"])
  && same(await refusals({ ...staging, HISTORY_SEGMENTS: production.HISTORY_SEGMENTS }, open), ["other_environment:HISTORY_SEGMENTS"]));
check("the two buckets of one environment swapped: refused", same(await refusals({ ...staging, HISTORY_SEGMENTS: staging.HISTORY_EXPORTS }, open), ["other_environment:HISTORY_SEGMENTS"]));
check("a database without an identity is refused", same(await refusals({ ...staging, HISTORY_META: { prepare: () => ({ first: async () => { throw new Error("no such table"); } }), batch() {} } }, open), ["identity_unverified:HISTORY_META"]));
check("a binding of another type is refused", same(await refusals({ ...staging, HISTORY_INGEST: staging.HISTORY_SEGMENTS }, open), ["wrong_binding_type:HISTORY_INGEST"]));
const answer = await worker.fetch(new Request("https://history.invalid/v1/chains"), { ...staging, HISTORY_DISPATCH: "off" });
const body = await answer.json();
check("a request is answered 503 with its reasons, and is not cached", answer.status === 503 && body.ok === false && body.error.reasons.includes("dispatch_off") && answer.headers.get("cache-control") === "no-store", body);
let acknowledged = 0, retried = 0;
await worker.queue({ messages: [{}], retryAll: () => { retried++; }, ackAll: () => { acknowledged++; } }, staging);
check("a queued reference is never taken as done", retried === 1 && acknowledged === 0);
check("the payer and chain objects refuse", (await Promise.all([new HistoryPayer().fetch(), new HistoryChain().fetch()])).every((r) => r.status === 503));

/* ---------- pools ---------- */
const pools = createPools(all.manifest.pools, 8);
const backfill = [pools.take("backfill"), pools.take("backfill")], users = [1, 2, 3, 4].map(() => pools.take("user_reads"));
check("backfill and customers at their limit leave every scoring slot free", backfill[0] && backfill[1] === null && users[2] && users[3] === null && [1, 2, 3, 4].every(() => pools.take("scoring")) && pools.take("scoring") === null, pools.inUse());
users[0](); users[0]();
check("a slot given back twice counts once, and an unknown pool gets none", pools.inUse().user_reads === 2 && pools.take("batch") === null && pools.take("toString") === null, pools.inUse());

/* ---------- host agent ---------- */
const config = { platformUrl: "wss://connector.example.com/v1/session", nodeUrl: "http://10.0.0.5:8545/", endpointId: "ep-a" };
const chain = createChain({ profile: "evm", seed: "history", networkId: "eip155:31337", confirmations: 4 });
chain.advance(20); chain.finalize(chain.head.number - 4);
config.expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const simNode = (id) => createSimulator205Adapter(iface, createEndpoint(chain, { id }), { expected: config.expected });
const refusedConfig = (over, code) => same(configProblems({ ...config, ...over }), [code]);
check("a good host configuration is accepted, a cluster address included", same(configProblems(config), []) && ["http://127.0.0.1:1/", "http://[::1]:1/", "http://[fd00::1]:1/", "https://192.168.1.2/", "http://172.20.0.3/"].every((nodeUrl) => same(configProblems({ ...config, nodeUrl }), [])));
check("the platform must be reached over TLS, with nothing else in the address", refusedConfig({ platformUrl: "ws://connector.example.com/" }, "platform_url_not_wss") && refusedConfig({ platformUrl: "wss://a:b@connector.example.com/" }, "platform_url_has_extras") && refusedConfig({ platformUrl: "wss://connector.example.com/?key=1" }, "platform_url_has_extras"));
check("a node with a public address is refused", ["http://203.0.113.9:8545/", "https://node.example.com/", "http://172.32.0.1/", "http://10.example.com/", "http://127.0.0.1.example.com/", "http://[2001:db8::1]/"].every((nodeUrl) => refusedConfig({ nodeUrl }, "node_url_not_private")));
check("the network has to be written down", refusedConfig({ expected: { networkId: chain.networkId } }, "expected_genesis_missing") && refusedConfig({ expected: { genesisHash: chain.genesisHash } }, "expected_network_missing"));

const gen = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const [platformKeys, oldKey, newKey, strangerKeys] = await Promise.all([gen(), gen(), gen(), gen()]);
const settle = async (until) => { for (let i = 0; i < 400 && !until(); i++) await new Promise((r) => setTimeout(r, 2)); return until(); };

const logLines = [];   // of every agent below
/**
 * A platform and a host. `enrolled` is the version the platform accepts and
 * `revoked` the versions it refuses. Time moves only by `advance`.
 */
function rig({ adapter = simNode("node"), identity = { ...config.expected }, keys = [{ version: "v1", privateKey: oldKey.privateKey }], signer = platformKeys.privateKey, limits = {} } = {}) {
  const r = { now: 1_800_000_000_000, enrolled: "v1", revoked: new Set(), keys, identity, signer, sessions: [], frames: [], timers: [], dials: 0, logs: [], events: [], refuseDial: false, mute: false };
  const nonces = createNonceStore({ clock: () => r.now }), publicKeys = { v1: oldKey.publicKey, v2: newKey.publicKey };
  r.agent = createHostAgent({
    config, keys: () => r.keys, platformPublicKey: platformKeys.publicKey, limits, clock: () => r.now, random: () => 1, log: (l) => { r.logs.push(l); logLines.push(l); },
    local: { adapter, identity: async () => { if (!r.identity) throw new Error("connect ECONNREFUSED 10.0.0.5"); return r.identity; } },
    schedule: (fn, ms) => { const t = { fn, ms }; r.timers.push(t); return () => { r.timers = r.timers.filter((x) => x !== t); }; },
    dial: (_url, { onMessage, onClose }) => {
      r.dials++;
      if (r.refuseDial) throw new Error("dial");
      const version = r.enrolled;
      let up = true;
      const shut = (code) => { if (!up) return; up = false; session.closed(); setImmediate(() => onClose(code)); };
      const session = createPlatformSession({
        endpoint: { id: "ep-a", chainId: "history", expected: config.expected, publicKey: publicKeys[version] }, platformKey: r.signer, nonces, clock: () => r.now,
        credentialState: () => (r.revoked.has(version) ? "revoked" : "active"), onEvent: (e) => r.events.push(e),
        send: (t) => { r.frames.push(["p", t]); setImmediate(() => { if (up) onMessage(t); }); }, close: shut,
      });
      r.sessions.push(session);
      return { send: (t) => { r.frames.push(["c", t]); setImmediate(() => { if (up && !r.mute) session.receive(t); }); }, close: () => shut(1006) };
    },
  });
  r.session = () => r.sessions.at(-1);
  r.advance = async () => { const t = r.timers.shift(); r.now += t.ms; await t.fn(); return t.ms; };
  r.serving = () => settle(() => r.agent.state === "serving" && r.session().state === "serving");
  r.cut = async () => { const n = r.timers.length; r.session().drain("cut"); return settle(() => r.timers.length > n || r.agent.state === "stopped"); };
  return r;
}

// Reconnect and replay
let r = rig();
await r.agent.start();
check("the agent dials out and serves", await r.serving(), r.logs);
const reads = [];
const reader = createConnectorAdapter({ endpointId: "ep-a", session: () => r.session(), onObservation: (o) => reads.push(o) });
const first = await reader.getBlock({ block: 5 });
const captured = r.frames.filter(([who]) => who === "c").map(([, t]) => t);
await r.cut();
const gap = await reader.getBlock({ block: 6 });
await r.advance();
const again = await r.serving() && await reader.getBlock({ block: 6 });
check("after a cut the agent reconnects; the read in between is unavailable, not empty", first.ok && !gap.ok && gap.error.code === "unavailable" && again.ok && again.value.hash === chain.blockByNumber(6).hash, { first, gap, again });
check("each answer names the session that gave it", reads.length === 2 && reads[0].sessionId !== reads[1].sessionId, reads);
const before = r.session().inflight, hanging = r.session().request("getHead", { tag: "latest" }, { timeoutMs: 500 });
for (const t of captured.filter((x) => JSON.parse(x).t === "response")) await r.session().receive(t);
const real = await hanging;
check("an answer recorded in the old session cannot answer a read of the new one", before === 0 && real.ok && real.value.number === chain.head.number && r.events.some((e) => e.type === "late_or_unknown_response"), real);
await r.cut();
const replay = createPlatformSession({ endpoint: { id: "ep-a", chainId: "history", expected: config.expected, publicKey: oldKey.publicKey }, platformKey: platformKeys.privateKey, nonces: createNonceStore({ clock: () => r.now }), clock: () => r.now, credentialState: () => "active", send() {}, close() {} });
for (const t of captured) await replay.receive(t);
check("a recorded handshake opens no session, even on an object that lost its memory of used nonces", replay.state === "disconnected", replay.state);
r.agent.stop();

// Backoff
r = rig(); r.refuseDial = true;
await r.agent.start();
const waits = []; for (let i = 0; i < 9; i++) waits.push(await r.advance());
check("repeated failures wait longer each time, up to a limit", waits[0] === BACKOFF.firstMs && waits.every((w, i) => i === 0 || w >= waits[i - 1]) && waits.at(-1) === BACKOFF.maxMs, waits);
r.refuseDial = false; await r.advance(); await r.serving(); r.now += BACKOFF.settledMs; await r.cut();
check("a session that held resets the wait", r.timers[0].ms === BACKOFF.firstMs, r.timers.map((t) => t.ms));
r.agent.stop();
check("a stopped agent has no timer left and does not start again", r.timers.length === 0 && (await r.agent.start(), r.agent.state === "stopped") && r.agent.reason === "operator");

// A line that says nothing
r = rig(); r.mute = true; await r.agent.start();
const silent = r.agent.state, deadline = await r.advance();
check("a platform that never answers is given up after the deadline, and tried again", silent === "connecting" && deadline === HANDSHAKE_MS && r.agent.state === "waiting" && r.timers.length === 1, r.logs);
r.mute = false; await r.advance();
check("and the next attempt serves, with no timer left", await r.serving() && r.timers.length === 0, r.logs);
r.agent.stop();

// Another network
r = rig({ identity: { networkId: "eip155:1", genesisHash: chain.genesisHash } });
await r.agent.start();
check("a node on another network: the agent never dials and stops", r.dials === 0 && r.agent.state === "stopped" && r.agent.reason === "wrong_network", r.logs);
r = rig(); await r.agent.start(); await r.serving();
r.identity = { networkId: chain.networkId, genesisHash: "0x" + "99".repeat(32) };   // the node was rebuilt
await r.cut(); await r.advance();
check("a node rebuilt on another genesis is not offered again", r.dials === 1 && r.agent.reason === "wrong_network", { dials: r.dials, logs: r.logs });
r = rig(); r.identity = null; await r.agent.start();
check("a node that does not answer is waited for, not given up", r.agent.state === "waiting" && r.agent.reason === "node_unreachable" && r.dials === 0);
r.identity = { ...config.expected }; await r.advance();
check("and is served when it is back", await r.serving());
r.agent.stop();

// Key rotation
const both = [{ version: "v2", privateKey: newKey.privateKey }, { version: "v1", privateKey: oldKey.privateKey }];
r = rig(); await r.agent.start(); await r.serving();
r.keys = both;                                              // the host has the new key, the platform does not know it yet
await r.cut(); await r.advance();
await settle(() => r.agent.state === "waiting");                    // v2 refused
await r.advance();
check("rotation, host first: the old key keeps the session while the new one is unknown", await r.serving() && r.logs.at(-1) === "serving key=v1", r.logs);
r.enrolled = "v2"; await r.cut(); await r.advance();
check("rotation: once enrolled, the next session uses the new key", await r.serving() && r.logs.at(-1) === "serving key=v2", r.logs);
r.revoked.add("v1"); r.keys = both.slice(0, 1);
const kept = await r.session().request("getHead", { tag: "latest" });
check("rotation: revoking the old key leaves the new session alone", kept.ok === true && r.agent.state === "serving", kept);
r.revoked.add("v2");
const cutOff = await r.session().request("getHead", { tag: "latest" });
check("revoking the last key ends the session at the next read, and the agent stops dialling", cutOff.error?.detail === "revoked" && await settle(() => r.agent.state === "stopped") && r.agent.reason === "credential_revoked" && r.timers.length === 0, { cutOff, logs: r.logs });

// A platform that is not the pinned one
r = rig({ signer: strangerKeys.privateKey }); await r.agent.start();
await settle(() => r.agent.state === "waiting");
check("a platform without the pinned key gets no identity and no data", r.agent.state === "waiting" && !r.frames.some(([who, t]) => who === "c" && JSON.parse(t).t !== "hello"), r.frames);
r.agent.stop();

// Host bound
const gates = []; let most = 0, busy = 0;
const slow = { ...simNode("slow"), getHead: () => { busy++; most = Math.max(most, busy); return new Promise((ok) => gates.push(() => { busy--; ok({ ok: true, value: { number: 1, hash: "0x1" }, block: null }); })); } };
r = rig({ adapter: slow, limits: { maxInflight: 2 } }); await r.agent.start(); await r.serving();
const asked = [1, 2, 3].map(() => r.session().request("getHead", { tag: "latest" }));
const third = await asked[2];
gates.forEach((g) => g()); await Promise.all(asked.slice(0, 2));
check("the host refuses a read above its own limit, whatever the platform sends", third.error?.code === "rate_limited" && most === 2, { third, most });
const held = r.session().request("getHead", { tag: "latest" }), quick = await r.session().request("getBlock", { block: 3 });
check("a slow read does not hold up another one", quick.ok && gates.length === 3, quick);
gates.at(-1)(); await held;
r.agent.stop();

/* ---------- lease and lost host ---------- */
let t = 1000;
const nodes = ["node-a", "node-b"].map((id, i) => ({ id, site: "site-" + i, adapter: simNode(id) }));
const point = chain.blockByNumber(chain.finalizedNumber);
const credentials = new Map([["cred:A", "active"], ["cred:B", "active"]]);
const ha = createHaController({
  nodes, instances: [{ id: "ep-a", node: "node-a", cred: "cred:A", version: 2 }, { id: "ep-b", node: "node-b", cred: "cred:B", version: 2 }], expected: config.expected,
  checkpoint: () => ({ number: point.number, hash: point.hash }), credentialState: (c) => credentials.get(c), clock: () => t, leaseSeconds: 30,
  readValue: async (adapter, _key, block) => { const b = await adapter.getBlock({ block }); return b.ok ? { ok: true, value: b.value.hash, block: { number: b.value.number, hash: b.value.hash } } : b; },
});
await ha.connect("ep-a"); await ha.connect("ep-b");
const late = ha.dispatch("segment:1"), epoch = ha.route.epoch;
t += 20; ha.heartbeat("ep-b"); t += 11; await ha.tick();
const fenced = await ha.deliver(late.id);
check("stale lease: the spare takes over with a new epoch, and the old host's answer is refused", late.instance === "ep-a" && ha.route.serving === "ep-b" && ha.route.epoch > epoch && !fenced.ok && fenced.reason === "fenced_epoch", { fenced, route: ha.route });
const taken = await ha.read("segment:1");
check("the same read from the new host is accepted once", taken.ok && taken.instance === "ep-b" && ha.acceptCount.get(`segment:1@${point.number}`) === 1 && (await ha.read("segment:1")).reason === "duplicate", taken);
await ha.connect("ep-a");
await ha.hostLoss("node-b");
const moved = await ha.read("segment:2");
check("host loss: the other host serves", moved.ok && moved.instance === "ep-a", moved);
await ha.hostLoss("node-a");
check("both hosts lost: a stated refusal, no value", same(await ha.read("segment:3"), { ok: false, reason: "no_eligible_instance" }));

/* ---------- nothing secret in the logs ---------- */
check("no log line has an address, a hash or a key", logLines.length > 40 && !logLines.some((l) => /https?:|wss?:|\d+\.\d+\.\d+|0x[0-9a-f]{16}|ECONN/.test(l)), logLines);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exitCode = 1;
