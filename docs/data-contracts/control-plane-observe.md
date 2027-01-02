# Control-plane observation and dispatch gate (#257, runtime slice)

`worker/lib/chain/control-plane.js` runs inside the Worker. It produces the
**effective** side of Session 13's manifest check (#337,
`scripts/node-manifest-check.mjs`, format `node-control-plane-manifest/1`). The
comparison itself (`preflight`, `reconcile`, `canDispatchRealWork`,
`rehearseRestore`) is #337's, used unchanged.

## `observeEffective(env, { desired, deployment, credentialStates, targets, migrationsBinding })`

It returns `{ manifest, provenance, identity_unverified }`.

| Field | Source | Kind |
|---|---|---|
| `bindings[].name/type` | duck typing of each `env` value. D1: `prepare`+`batch`; queue: `send`+`sendBatch`; R2: `head`+`createMultipartUpload`; Analytics Engine: `writeDataPoint`; KV: `get`+`put`+`list`; service: `fetch`. Strings (vars, secrets) are never bindings. | observed |
| `bindings[].ref` | an identity marker stored **in the resource**: KV key `cp:identity`, D1 table `cp_identity`, R2 object `cp-identity`. A binding pointed at another environment's resource reports that environment's ref, and #337 then blocks it as `cross_environment_reference`. Without a marker, the desired ref is used and the name is listed in `identity_unverified`. | observed (marker), else declared |
| `bindings[].scope` | the reviewed desired manifest; binding permissions cannot be introspected at runtime | declared |
| unexpected bindings | any other binding-shaped `env` value is reported, so #337 shows it as `unexpected` | observed |
| `migrations.latest` | the latest file in D1's `d1_migrations` | observed |
| `credential_refs` | the credential store (#210), injected | observed |
| `network_targets` | the registry (#204), injected | observed |
| `environment`, `activation`, `service_identity`, `consumers`, `triggers` | the deployment descriptor (`CP_DEPLOYMENT`, references only), stamped at deploy | declared |

Observation is **read-only**: it calls only `get`, `first`, `all` and `head`,
and never `put`, `send`, `exec`, `run`, `batch`, `fetch` or `writeDataPoint`
(asserted with spies). No `env` value is copied into the result: no secret,
URL or plain variable (asserted with a fake secret generated at runtime).

## `dispatchGate(observation, desired)`

This is a fail-closed runtime backstop, never looser than #337's
`canDispatchRealWork` (asserted across variants). Real work is dispatched only
if all of the following hold:
- the environment is staging or production, and the same as desired;
- activation is `shadow` or `live`, and the same as desired;
- a dispatch binding is present that matches the reviewed name, type and ref;
- no binding points at another environment;
- every data binding (D1, KV, R2) carries a verified identity marker;
- every required binding is present;
- the active credentials are exactly those the reviewed manifest calls active:
  no retired, revoked or unlisted one, and none missing;
- no binding, credential or target is listed twice, in the observation or in the reviewed manifest;
- the service identity, consumers, triggers and targets are the reviewed ones;
- at least one target is not the simulator;
- migrations are at the desired level.

Queues, services and Analytics Engine cannot carry markers. Their refs come from
the reviewed configuration.

## Tests

`node test/control-plane-observe.mjs`: 27 checks, offline, with fixture `env`
objects built on `test/d1.mjs`. The fixtures are #337's
`test/fixtures/node-manifests/*`. The checks cover:
- a bound staging environment is `ready`;
- cross-environment binding → `blocked`;
- missing binding → `awaiting_binding`;
- a binding of the wrong type, and an unexpected binding;
- a data binding without a marker;
- migrations behind;
- a retired credential that is active;
- the restore rehearsal over an observed manifest;
- an unbound preview can never dispatch;
- the gate is never looser than #337;
- read-only and no-leak assertions.

## Who may change an environment (S08-070)

This code observes the effective configuration and refuses dispatch when the configuration is wrong. It never changes an environment. Each change listed below belongs to its owner and goes through that owner's existing controls:

| Change | Made by | This code's part |
|---|---|---|
| Bind, rebind or remove a D1, KV, queue, service or analytics binding | Deployment owner, through the release lane (#78/#80/#134) | Reports missing, wrong-type, cross-environment or unexpected bindings, and refuses dispatch |
| Set or change `CP_DEPLOYMENT` (environment, activation, service identity, consumers, triggers) | Deployment owner | An unknown, absent or unreadable environment reads as `unknown` and refuses dispatch (`environment_mismatch`, S08-062) |
| Apply migrations | Migration owner (Session 03 ledger on #200), then the deployment owner | Reports a level behind as `drifted`, which refuses dispatch |
| Activate, rotate, revoke or retire a credential reference | Credential owner, through #360 with step-up | Reports a retired or revoked reference found active, and blocks |
| Re-enable routing after a restore | An authorized operator, after fresh revalidation (#424, #432) | Routing stays off until then |
| Production secrets, accounts, Cloudflare resources | Production owners only | Never read. No secret or URL value reaches an observation; diagnostics name a path, never a value |

Two rules follow from this split:
- An observation or a test result is never an approval to change an environment.
- A drift report is never applied automatically.

**Evidence for S08-061 to S08-069:**
- `test/control-plane-observe.mjs` (this PR), 30 checks.
- `test/node-manifest.mjs` on #337 (67 checks) and #424 (95 checks).
- `test/node-restore-credentials.mjs` on #432, composed with #360 credentials (`084312f`): 27/27, nothing skipped.

## Not in this slice (gated)

- **A migration creating `cp_identity`** (for the D1 marker) needs a #200 slot.
  Until then, D1 identity is reported as unverified, which blocks dispatch.
- **The deploy step** that writes the markers and stamps `CP_DEPLOYMENT`
  (release lane, #78/#80/#134). This means `wrangler.jsonc` vars in
  non-production first.
- **A read-only admin status route and a scheduled reconciliation** that store
  the redacted status. These need `worker/index.js` wiring through #200.
- **The authorized apply path.** Detecting drift never applies anything.
