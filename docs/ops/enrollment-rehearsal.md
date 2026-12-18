# Endpoint enrollment rehearsal (#214)

This rehearsal walks a node through the enrollment workflow end to end on the local simulator, before any real node
is enrolled. Contract: `docs/data-contracts/endpoint-enrollment.md`. Code: `worker/lib/chain/enrollment.js`.

It uses no real node, network, credential or database:

- an in-memory D1 built from `migrations/` (`test/d1.mjs`);
- a simulated EVM chain (`test/sim/chain.mjs`);
- candidate nodes served as JSON-RPC on 127.0.0.1 (`test/sim/rpc-shim.mjs`), read through the #212 HTTPS adapter;
- a simulated reference endpoint (`test/sim/adapter-205.mjs`);
- operator and approver principals with test keys generated from fixed bytes.

Step-up is enforced for the routing class (`STEP_UP_ENFORCE=routing`), so every widening step carries a signed grant.
The run happens under `test/lib/net-guard.mjs`, which refuses anything beyond loopback.

## What it rehearses

| # | Endpoint | Step | Expected |
|---|---|---|---|
| 1 | `cand-a` | register, start verification | `registered`, then `verifying`, at 0 bps |
| 2 | `cand-a` | verification probes over JSON-RPC | identity and three capabilities verified, `shadow`, 0 bps |
| 3 | `cand-a` | shadow run against the reference, 25 finalized samples | passes, 0 mismatches, still 0 bps |
| 4 | `cand-a` | 200 user reads through the policy router while in shadow, with a revision that wrongly gives it 10% | every read served by the reference (`routing.servedEndpointId`), none by the candidate |
| 5 | `cand-a` | approver grants canary, then two increases (step-up each) | 100, then 1000, then 5000 bps |
| 6 | `cand-a` | operator rolls back, quarantines, retires | 1000 bps, then quarantined at 0, then retired. Retire revokes its credential reference and returns the secret deletion (#210, decision 2a). |
| 7 | `cand-wrong` | verification against a node on another genesis | `verification_failed`, with the identity verdict recorded; canary refused |
| 8 | `cand-div` | canary, then the node diverges below the finalized block and a shadow run finds it | automatic `system:guard` quarantine, exactly one guard event, 0 bps |
| 9 | all | audit | every transition has an audit row; the hash chain verifies; `versionAt` recovers the configuration at canary |

## How to run

From the repository root, after `npm ci`:

```sh
awk '/^<!-- rehearsal-script:start -->/{f=1;next} /^<!-- rehearsal-script:end -->/{f=0} f' docs/ops/enrollment-rehearsal.md \
  | sed '1d;$d' | node --no-warnings --import ./test/lib/net-guard.mjs --input-type=module
```

The script prints one JSON record. Compare it with the record below. A different `ran_at`, `commit` and Node version
are expected. Any other difference is a finding.

<!-- rehearsal-script:start -->
```js
// Enrollment rehearsal on the local simulator (#214). Run from the repository root
// (see "How to run" in docs/ops/enrollment-rehearsal.md).
// In-memory D1 on the real migrations, a simulated chain (test/sim/chain.mjs), candidate
// endpoints served as JSON-RPC on 127.0.0.1 (test/sim/rpc-shim.mjs) and read through the
// #212 HTTPS adapter, test keys generated from fixed bytes. Nothing leaves loopback.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { execFileSync } from "node:child_process";
import { D1 } from "./test/d1.mjs";
import { createChain } from "./test/sim/chain.mjs";
import { createEndpoint } from "./test/sim/endpoints.mjs";
import { serve } from "./test/sim/rpc-shim.mjs";
import { createSimulator205Adapter } from "./test/sim/adapter-205.mjs";
import * as iface from "./worker/lib/chain/interface.js";
import { createHttpsRpcAdapter, TransportError } from "./worker/lib/chain/adapters/https-rpc.js";
import { eip191Digest } from "./worker/lib/auth.js";
import { verifyAuditChain } from "./worker/lib/audit.js";
import { issueChallenge, verifyChallenge } from "./worker/lib/step-up.js";
import { loadRegistry, versionAt } from "./worker/lib/provider-registry.js";
import { createPolicyRouter } from "./worker/lib/chain/routing-policy.js";
import {
  register, startVerification, recordVerification, runShadow, approveCanary, increase, rollBack, quarantine, retire, history, workflowState,
} from "./worker/lib/chain/enrollment.js";

const t0 = Date.now();
const record = [];
const log = async (step, endpoint, r, extra = {}) => {
  const row = await db.prepare("SELECT traffic_bps FROM provider_endpoints WHERE id = ?").bind(endpoint).first();
  record.push({ step, endpoint, ...r, bps: row ? row.traffic_bps : null, ...extra });
};

// ---- database, chain, endpoints -----------------------------------------------------------
const env = { HEALTH_DB: new D1("./migrations"), AUDIT_ENV: "rehearsal", AUTHZ_MODE: "roles", STEP_UP_ENFORCE: "routing" };
const db = env.HEALTH_DB;
const chain = createChain({ profile: "evm", seed: "enrollment-rehearsal", confirmations: 4 });
const addrs = Array.from({ length: 25 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "c"));
for (const [i, a] of addrs.entries()) chain.fund(a, BigInt(1000 + i));
chain.advance(1);
for (let i = 0; i < 40; i++) { chain.pay(addrs[i % 25], addrs[(i + 7) % 25], 1n); chain.advance(1); }
chain.finalize(chain.head.number - 4);
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
await run(`INSERT INTO chains (id, family, expected_network_id, expected_genesis_hash, native_unit, created_at, updated_at) VALUES ('sim-evm','evm',?,?,'SIM',0,0)`, expected.networkId, expected.genesisHash);
for (const p of ["sim-ref", "sim-a", "sim-wrong", "sim-div"]) await run(`INSERT INTO providers (id, name, kind, owner_class, created_at, updated_at) VALUES (?, ?, 'https_rpc', 'designated_owner', 0, 0)`, p, p);
// The reference is an existing serving endpoint (fixture seed, identity recorded).
await run(`INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, enrollment_state, traffic_bps, observed_network_id, observed_genesis_hash, last_verification, created_at, updated_at)
           VALUES ('REF', 'sim-ref', 'sim-evm', 1, 'serving', 10000, ?, ?, 'pass', 0, 0)`, expected.networkId, expected.genesisHash);
await run(`INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) VALUES ('REF', 'state_at_block', 'verified')`);
const reference = createSimulator205Adapter(iface, createEndpoint(chain, { id: "ref" }), { expected });

const servers = [];
async function httpsCandidate(id, opts = {}) {
  const ep = createEndpoint(chain, { id, ...opts });
  const srv = await serve(ep); servers.push(srv);
  const transport = { async send(body) {
    const res = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    if (!res) throw new TransportError("unavailable", "upstream_unreachable");
    return res.json();
  } };
  return { ep, adapter: createHttpsRpcAdapter({ endpointId: id, expected, transport, readClass: "interactive" }).adapter };
}

// ---- principals (generated test keys) -----------------------------------------------------
const keyFor = (n) => new Uint8Array(32).fill(n);
const addrFor = (n) => "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(keyFor(n), false).slice(1))).toString("hex").slice(-40);
const sign = (msg, n) => { const s = secp256k1.sign(eip191Digest(msg), keyFor(n)); return "0x" + Buffer.from(s.toCompactRawBytes()).toString("hex") + (27 + s.recovery).toString(16).padStart(2, "0"); };
const who = (n, id) => ({ n, user: { id, primary_wallet: addrFor(n) }, principal: { id, is_admin: 0, assignments: [{ role_id: "infra_operator", status: "active", expires_at: null, scope_json: null }] }, mode: "roles" });
const O = who(0xa1, "u_rehearsal_operator"), P = who(0xa2, "u_rehearsal_approver");
// Step-up is enforced for the routing class, so every widening step carries a grant
// bound to its action, endpoint and payload (#242).
async function grant(p, endpointId, payload, action = "traffic.allocate") {
  const c = await issueChallenge(env, { principal: p.user, action, resource: { endpoint_id: endpointId }, payload });
  return (await verifyChallenge(env, { principal: p.user, challengeId: c.challengeId, signature: sign(c.statement, p.n) })).grantId;
}
const bps = async (id) => (await db.prepare("SELECT traffic_bps FROM provider_endpoints WHERE id = ?").bind(id).first()).traffic_bps;
const caps = [{ capability: "latest_block" }, { capability: "finalized_block" }, { capability: "state_at_block" }];
const spec = (id, prov) => ({ id, providerId: prov, chainId: "sim-evm", capabilities: caps, locatorRef: "bind:SIM_" + id.replace(/-/g, "_").toUpperCase() });
const fin = chain.finalizedNumber;
const samples = addrs.map((a, i) => ({ address: a, block: fin - (i % 10) }));
const REG = "registry.endpoint.update";
const su = (p, id, payload) => grant(p, id, payload, REG);
const reg = (p, id, prov, why) => register(env, p, spec(id, prov), { reason: why, stepUpGrant: null }).catch(async (e) => {
  if (e.code !== "step_up_required") throw e;
  return register(env, p, spec(id, prov), { reason: why, stepUpGrant: await su(p, id, { register: true, provider_id: prov, chain_id: "sim-evm" }) });
});
const startV = async (p, id, why) => startVerification(env, p, id, { reason: why, stepUpGrant: await su(p, id, { kind: "start_verification" }) });
const recordV = async (p, id, adapter, why) => recordVerification(env, p, id, adapter, { reason: why, stepUpGrant: await su(p, id, { kind: "record_verification" }) });
const short = (r) => ({ state: r.state });

// ---- A. healthy candidate: the full ladder ------------------------------------------------
const A = "cand-a";
const a = await httpsCandidate(A);
await log("register", A, short(await reg(O, A, "sim-a", "rehearsal: new owner-operated node")), { actor: O.user.id });
await log("start_verification", A, short(await startV(O, A, "rehearsal: begin checks")), { actor: O.user.id });
let r = await recordV(O, A, a.adapter, "rehearsal: probes over JSON-RPC");
await log("record_verification", A, { state: r.state, passed: r.passed, identity_ok: r.results.identity.ok, capabilities: Object.fromEntries(Object.entries(r.results.capabilities).map(([k, v]) => [k, v.ok])) }, { actor: O.user.id });
let rep = await runShadow(env, O, A, { candidate: a.adapter, reference, referenceEndpointId: "REF", samples });
await log("shadow_run", A, { passed: rep.passed, samples: rep.samples, mismatches: rep.mismatches, errors: rep.errors }, { actor: O.user.id });
{
  const reg = await loadRegistry(db);
  const ver = (id) => reg.endpoints.find((e) => e.id === id).version;
  const revision = { id: "rev-rehearsal", env: "rehearsal", chain_id: "sim-evm", capability: "state_at_block", workload: "default", content_hash: "rehearsal",
    content: { allocations: [{ endpoint_id: "REF", endpoint_version: ver("REF"), traffic_bps: 9000 }, { endpoint_id: A, endpoint_version: ver(A), traffic_bps: 1000 }] } };
  const router = createPolicyRouter({ registry: reg, adapters: { REF: reference, [A]: a.adapter }, revision, revocation: { asOf: Date.now() }, profile: "rehearsal" });
  const served = { REF: 0, [A]: 0, none: 0 };
  for (let k = 0; k < 200; k++) {
    const x = await router.read("getBalanceAt", { address: addrs[k % 25], block: fin }, { routingKey: "user-" + k });
    served[x.routing.servedEndpointId || "none"]++;
  }
  await log("lineage_during_shadow", A, { reads: 200, served_by_ref: served.REF, served_by_candidate: served[A], unserved: served.none });
}
await log("approve_canary", A, short(await approveCanary(env, P, A, { reason: "rehearsal: shadow report clean", stepUpGrant: await grant(P, A, { kind: "approve_canary", to_bps: 100, report: rep.id }) })), { actor: P.user.id, step_up: true });
await log("increase", A, { bps_before: 100, ...short(await increase(env, P, A, { reason: "rehearsal: canary healthy", stepUpGrant: await grant(P, A, { kind: "increase", from_bps: 100, to_bps: 1000 }) })) }, { actor: P.user.id, step_up: true });
await log("increase", A, { bps_before: 1000, ...short(await increase(env, P, A, { reason: "rehearsal: still healthy", stepUpGrant: await grant(P, A, { kind: "increase", from_bps: 1000, to_bps: 5000 }) })) }, { actor: P.user.id, step_up: true });
await log("roll_back", A, short(await rollBack(env, O, A, { reason: "rehearsal: latency regression drill" })), { actor: O.user.id });
await log("quarantine", A, short(await quarantine(env, O, A, { reason: "rehearsal: operator investigation drill" })), { actor: O.user.id });
await // A credential reference on the endpoint (fixture row, as in test/endpoint-enrollment.mjs) shows
// retire revoking it and returning the out-of-band secret deletion (#210, decision 2a).
await run(`INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, activated_at)
           VALUES ('cred:rehearsal-a', ?, 'FIXTURE_REHEARSAL_A', 'fixture', 'fp:0123abcd', 'active', 'u_rehearsal_operator', 1, 1, 1)`, A);
const retired = await retire(env, O, A, { reason: "rehearsal: decommission drill", stepUpGrant: await su(O, A, { kind: "retire" }) });
const credAfter = (await db.prepare("SELECT state FROM chain_credentials WHERE ref = 'cred:rehearsal-a'").first()).state;
log("retire", A, { ...short(retired), credential_after: credAfter, secret_delete: retired.secret_delete }, { actor: O.user.id });

// ---- B. wrong genesis: never leaves verification ------------------------------------------
const B = "cand-wrong";
const b = await httpsCandidate(B, { wrongNetwork: true });
await reg(O, B, "sim-wrong", "rehearsal: wrong-genesis node");
await startV(O, B, "rehearsal: begin checks");
r = await recordV(O, B, b.adapter, "rehearsal: probes");
const idB = await b.adapter.identifyNetwork({});
await log("record_verification", B, { state: r.state, passed: r.passed, identity_problems: r.results.identity.problems, adapter_said: idB.ok ? "ok" : idB.error.code + "/" + idB.error.detail }, { actor: O.user.id });
let refused = null;
try { await approveCanary(env, P, B, { reason: "rehearsal: must be refused" }); } catch (e) { refused = e.code; }
await log("approve_canary_refused", B, { refused });

// ---- C. divergence during canary: automatic guard -----------------------------------------
const C = "cand-div";
const c = await httpsCandidate(C);
await reg(O, C, "sim-div", "rehearsal: node that later diverges");
await startV(O, C, "rehearsal: begin checks");
await recordV(O, C, c.adapter, "rehearsal: probes");
rep = await runShadow(env, O, C, { candidate: c.adapter, reference, referenceEndpointId: "REF", samples });
await approveCanary(env, P, C, { reason: "rehearsal: shadow clean", stepUpGrant: await grant(P, C, { kind: "approve_canary", to_bps: 100, report: rep.id }) });
await log("approve_canary", C, { state: "canary" }, { actor: P.user.id, step_up: true });
c.ep.configure({ divergeFrom: fin - 5 });
rep = await runShadow(env, O, C, { candidate: c.adapter, reference, referenceEndpointId: "REF", samples });
const cRow = await db.prepare("SELECT * FROM provider_endpoints WHERE id = ?").bind(C).first();
const guardEvents = (await db.prepare("SELECT COUNT(*) n FROM endpoint_events WHERE endpoint_id = ? AND kind = 'guard_quarantine'").bind(C).first()).n;
await log("shadow_on_live_endpoint", C, { passed: rep.passed, mismatches: rep.mismatches, state_after: workflowState(cRow), bps: cRow.traffic_bps, guard_events: guardEvents });

// ---- evidence -----------------------------------------------------------------------------
const auditRows = (await db.prepare("SELECT * FROM admin_audit_log WHERE chain_seq IS NOT NULL ORDER BY chain_seq").all()).results;
const chainCheck = verifyAuditChain(auditRows);
const transitions = {};
for (const id of [A, B, C]) transitions[id] = (await history(db, id)).map((t) => `${t.from_state ?? "-"}→${t.to_state} ${t.from_bps ?? 0}→${t.to_bps} by ${t.actor_id}`);
const hA = await history(db, A);
const vAtCanary = await versionAt(db, "endpoint", A, hA.find((t) => t.kind === "approve_canary").created_at);
for (const s of servers) await s.close();
let commit = "unknown"; try { commit = execFileSync("git", ["rev-parse", "--short=8", "HEAD"]).toString().trim(); } catch {}
console.log(JSON.stringify({
  ran_at: new Date(t0).toISOString(), commit, node: process.version, chain: { networkId: expected.networkId, head: chain.head.number, finalized: fin },
  steps: record, transitions,
  version_at_canary: vAtCanary ? { version: vAtCanary.version, state: JSON.parse(vAtCanary.snapshot_json || "{}").enrollment_state ?? null } : null,
  audit: { rows: auditRows.length, node_transition_rows: auditRows.filter((x) => x.action === "node.transition").length, chain_ok: chainCheck.ok, problems: chainCheck.problems },
}, null, 2));
```
<!-- rehearsal-script:end -->

## Record of the run on 2026-12-15

The script above ran from the repository root at commit `7c4cd0bf`, on branch `claude/nice-lamport-y3bjdl-s09-a`
(PR #359's head merged with main, plus S09's commits), Node v22.23.5, at 2026-12-15T20:09:04Z. It exited 0. The
record holds no host, port or credential value. `FIXTURE_REHEARSAL_A` is a binding name in a fixture row, and no
secret by that name exists.

| # | Result |
|---|---|
| 1 | `cand-a` registered, then verifying, at 0 bps. Both steps were by the operator, each with a step-up grant. |
| 2 | Identity passed. `latest_block`, `finalized_block` and `state_at_block` verified over JSON-RPC. `shadow` at 0 bps. |
| 3 | The shadow report passed: 25 samples, 0 mismatches, 0 errors. Still 0 bps. |
| 4 | Of 200 routed reads, 200 were served by `REF`, 0 by `cand-a`, and 0 went unserved. |
| 5 | Canary at 100, then 1000 (`serving`), then 5000 bps. All three steps were by the approver, each with a step-up grant. |
| 6 | Roll back to 1000. Quarantined at 0. Retired at 0. `cred:rehearsal-a` is revoked, and `secret_delete` is `delete_required` for `FIXTURE_REHEARSAL_A`, shared with no other reference. |
| 7 | `cand-wrong` reached `verification_failed` with identity problem `wrong_genesis`. A later direct read was refused by the adapter (`wrong_network/quarantined`), and canary was refused (`invalid_transition`). It stayed at 0 bps. |
| 8 | `cand-div`: the shadow run on the live canary found 17 mismatches. `system:guard` quarantined it (canary 100 → quarantined 0), with exactly 1 guard event. |
| 9 | 17 `node.transition` audit rows, one per transition, and the hash chain verifies with no problems. `versionAt` at the canary approval returns version 4, state `canary`. |

### Findings

- **Wrong identity verdict through the HTTPS adapter (fixed).** The first run was on `6f117cd3`, before the fix, with an earlier draft of the script that did not print `adapter_said`.
  Step 7 recorded `identity_unavailable`, not `wrong_genesis`, because the #212 adapter refuses a wrong network
  itself rather than reporting the observed genesis. The endpoint still failed verification, but the reason shown
  to operators was wrong. `7c4cd0bf` maps the adapter's refusal to `wrong_genesis` / `wrong_network`, and
  `test/endpoint-enrollment.mjs` checks it. Every other step gave the same result in both runs.
- **The shadow criteria are provisional** (`provisional = 1`). A pass here shows that the workflow works, not that
  the thresholds are right. The real values come from the baseline under #209.

### Not rehearsed here

- **Real nodes, real traffic and the shadow period on live reads.** These are #202's activation gate, an owner step.
- **The admin routes.** `worker/handlers/admin/nodes.js` and `credentials.js` are not routed yet; that is #200,
  session 03. The console stays read-only (#244).
- **Deleting a real secret.** Decision 2a's out-of-band `wrangler secret delete` is an owner action in production.
  The runbook is in `docs/data-contracts/chain-credentials.md`.

### Full record

```json
{
  "ran_at": "2026-12-15T20:09:04.647Z",
  "commit": "7c4cd0bf",
  "node": "v22.23.5",
  "chain": {
    "networkId": "eip155:31337",
    "head": 41,
    "finalized": 37
  },
  "steps": [
    {
      "step": "register",
      "endpoint": "cand-a",
      "state": "registered",
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "start_verification",
      "endpoint": "cand-a",
      "state": "verifying",
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "record_verification",
      "endpoint": "cand-a",
      "state": "shadow",
      "passed": true,
      "identity_ok": true,
      "capabilities": {
        "finalized_block": true,
        "latest_block": true,
        "state_at_block": true
      },
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "shadow_run",
      "endpoint": "cand-a",
      "passed": true,
      "samples": 25,
      "mismatches": 0,
      "errors": 0,
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "lineage_during_shadow",
      "endpoint": "cand-a",
      "reads": 200,
      "served_by_ref": 200,
      "served_by_candidate": 0,
      "unserved": 0,
      "bps": 0
    },
    {
      "step": "approve_canary",
      "endpoint": "cand-a",
      "state": "canary",
      "bps": 100,
      "actor": "u_rehearsal_approver",
      "step_up": true
    },
    {
      "step": "increase",
      "endpoint": "cand-a",
      "bps_before": 100,
      "state": "serving",
      "bps": 1000,
      "actor": "u_rehearsal_approver",
      "step_up": true
    },
    {
      "step": "increase",
      "endpoint": "cand-a",
      "bps_before": 1000,
      "state": "serving",
      "bps": 5000,
      "actor": "u_rehearsal_approver",
      "step_up": true
    },
    {
      "step": "roll_back",
      "endpoint": "cand-a",
      "state": "serving",
      "bps": 1000,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "quarantine",
      "endpoint": "cand-a",
      "state": "quarantined",
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "retire",
      "endpoint": "cand-a",
      "state": "retired",
      "credential_after": "revoked",
      "secret_delete": [
        {
          "ref": "cred:rehearsal-a",
          "secret_name": "FIXTURE_REHEARSAL_A",
          "action": "delete_required",
          "shared_with": []
        }
      ],
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "record_verification",
      "endpoint": "cand-wrong",
      "state": "verification_failed",
      "passed": false,
      "identity_problems": [
        "wrong_genesis"
      ],
      "adapter_said": "wrong_network/quarantined",
      "bps": 0,
      "actor": "u_rehearsal_operator"
    },
    {
      "step": "approve_canary_refused",
      "endpoint": "cand-wrong",
      "refused": "invalid_transition",
      "bps": 0
    },
    {
      "step": "approve_canary",
      "endpoint": "cand-div",
      "state": "canary",
      "bps": 100,
      "actor": "u_rehearsal_approver",
      "step_up": true
    },
    {
      "step": "shadow_on_live_endpoint",
      "endpoint": "cand-div",
      "passed": false,
      "mismatches": 17,
      "state_after": "quarantined",
      "bps": 0,
      "guard_events": 1
    }
  ],
  "transitions": {
    "cand-a": [
      "-→registered 0→0 by u_rehearsal_operator",
      "registered→verifying 0→0 by u_rehearsal_operator",
      "verifying→shadow 0→0 by u_rehearsal_operator",
      "shadow→canary 0→100 by u_rehearsal_approver",
      "canary→serving 100→1000 by u_rehearsal_approver",
      "serving→serving 1000→5000 by u_rehearsal_approver",
      "serving→serving 5000→1000 by u_rehearsal_operator",
      "serving→quarantined 1000→0 by u_rehearsal_operator",
      "quarantined→retired 0→0 by u_rehearsal_operator"
    ],
    "cand-wrong": [
      "-→registered 0→0 by u_rehearsal_operator",
      "registered→verifying 0→0 by u_rehearsal_operator",
      "verifying→verification_failed 0→0 by u_rehearsal_operator"
    ],
    "cand-div": [
      "-→registered 0→0 by u_rehearsal_operator",
      "registered→verifying 0→0 by u_rehearsal_operator",
      "verifying→shadow 0→0 by u_rehearsal_operator",
      "shadow→canary 0→100 by u_rehearsal_approver",
      "canary→quarantined 100→0 by system:guard"
    ]
  },
  "version_at_canary": {
    "version": 4,
    "state": "canary"
  },
  "audit": {
    "rows": 17,
    "node_transition_rows": 17,
    "chain_ok": true,
    "problems": []
  }
}
```

## Fixture walk through the operator action table (recorded on main, 2026-12-16)

Recorded 2026-12-16 (Europe/Istanbul) from the offline suites on this tree.
No real node, credential, hostname or network call is used.

The walk is the enrollment path the operator fixture names
(`test/fixtures/node-ops/operator-actions.json`, checked by
`test/node-ops-fixtures.mjs`) run through the real registry and routing
modules in `test/node-journey.mjs`.

| Step | State change | What the suite asserts |
|---|---|---|
| Register | endpoint row starts `registered`, 0 bps | A registered endpoint is not routable. |
| Wrong genesis | verification fails | `probeEndpoint` and the checkpointer reject a different genesis even when the adapter trusts the node's own identity. Nothing is stored. |
| Verify | `registered` → `shadow` after identity and both heads match | A verified endpoint in `shadow` is still not routable (`state_shadow`). |
| Shadow | compared, never a scoring source | Shadow traffic is not served. The operator fixture requires `scoring_source === "shadow"` and ineligible routing. |
| Same checkpoint | candidate and incumbent | Finalized number and hash match; canonical rows are byte-identical. |
| Canary | `shadow` → `canary` at 500 bps | The proposer cannot approve their own revision. Answers equal the chain at the checkpoint. |
| Increase / disconnect | serving share, then OWN unhealthy | The checkpointer fails over to the incumbent. A key routed to OWN falls back as `unavailable`. Health names `failed_over_from`. |
| Failback | only after three eligible rounds | A candidate that returns on a divergent hash is refused (`checkpoint_hash_mismatch`). |
| Quarantine | emergency removal | The operator action table refuses step-up on quarantine so removal is not delayed. |
| Retire | `retired` is terminal | No action starts from `retired`. |

Invalid transitions in the operator fixture are refused by the action table.
Traffic-increasing actions (`approve_canary`, `increase_allocation`,
`failback`, `publish_routing_revision`) require step-up.

Audit rows for each real-module step are the journey gate ledger
(`NODE_JOURNEY_OUT`). Actor and reason on a registry update go through
`updateEndpoint` in `worker/lib/provider-registry.js`.

This record does not approve a real node. Activation after the rehearsal is
the #202 path: simulator, then shadow, then canary, then primary, and the
designated owner makes the final decision.
