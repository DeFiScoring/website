# 13. Protocol evidence, chain sources and dependency graph: verification (#204–#215, #505–#521)

**Prepared:** 2026-12-16 from branch `claude/gifted-keller-ye8t5b` at `7301e34f`, with `main` merged in.
**Method:** I read the libraries, migrations and contracts, and ran 31 suites offline:
- **Protocol evidence:** `deployment-evidence`, `loss-events`, `control-events`, `control-events-d1`, `protocol-track`.
- **Dependency graph and scenarios:** `dependency-graph`, `dependency-profiles`, `scenarios`, `stress-propagation`.
- **Chain sources and connectors:** `chain-conformance`, `connector`, `connector-portability`, `endpoint-health`, `finality-checkpoint`, `checkpoint-store-d1`, `https-rpc-adapter`.
- **Node operations:** `node-acceptance`, `node-journey`, `node-restore-credentials`, `node-ops-fixtures`, `node-ops-payloads`, `failover-rehearsal`, `admin-nodes-view`, `input-trace`, `prerequisites`.
- **Registry and control plane:** `provider-registry`, `registry`, `routing-revisions`, `source-monitor`, `ha-controller`, `control-plane-observe`.

All 31 pass. Several record steps as "not applicable yet" or "not run": `node-restore-credentials` 6, `node-ops-fixtures` 1, `node-ops-payloads` 3, `failover-rehearsal` 4.

**Live source access stays disabled.**
- No source, endpoint, finality policy, credential or registry row was changed, and no network read was made.
- The suites that check egress report that nothing left loopback.
- The seeded registry has no genesis hash recorded, so nothing seeded can route (`provider-registry`: "seed: no genesis is recorded, so nothing seeded is routable").

Verdicts: **Met**, **Partial** (the gap is named), **Not met**, **Owner** (only the owner can supply it).

## Summary

| # | Check | Verdict |
|---|---|---|
| 1 | Protocol identity distinct from deployment identity | Met |
| 2 | One protocol, several deployments with different controls | Partial: the schema supports it; no fixture asserts it |
| 3 | Deployment addresses are chain-scoped | Met |
| 4 | Upgrade-authority evidence names the deployed version | Partial |
| 5 | Timelock evidence has delay and effective scope | Partial: delay only |
| 6 | Multisig evidence records threshold and signer source | Partial |
| 7 | Pause powers name who can use them | Met |
| 8 | Audit scope compared with the deployed version | Met (every current audit page reads `not-assessed`) |
| 9 | Audit evidence not presented as a safety guarantee | Met |
| 10 | Deployment-control changes are dated observations | Met |
| 11 | Control events separate upgrade, role change, pause and oracle change | Met |
| 12 | Missing event-source coverage shows as unknown | Met |
| 13 | Exploit events use the versioned taxonomy | Met |
| 14 | Confirmed losses distinguished from estimates | Met (through source confidence) |
| 15 | Corrections keep the original report and decision history | Partial: no reason recorded per revision |
| 16 | Class applicability explains why a protocol model applies | Partial |
| 17 | Lending, DEX and liquid staking evaluated separately | Met |
| 18 | A token rating never stands in for deployment risk | Met |
| 19 | #204 binds provider capability to a chain identity | Met |
| 20 | Chain identity includes the configured network id | Met |
| 21 | Genesis mismatch stops a connector serving reads | Met |
| 22 | Finality rules are chain-specific and versioned | Partial: the version is not stamped on checkpoints |
| 23 | A checkpoint cannot advance past an unpersisted observation | Met (relies on D1 batch atomicity, an owner confirmation) |
| 24 | Routine backfills never rewrite finalized checkpoints | Met |
| 25 | Capability claims are tested against adapter behaviour | Met |
| 26 | Historical-read limits enforced before the query runs | Met |
| 27 | Request budgets apply across retries | Partial: per adapter instance only |
| 28 | Endpoint health separates degraded from revoked | Met |
| 29 | Credential references never appear in logs or manifests | Met |
| 30 | Revocation closes existing connector sessions | Met |
| 31 | Egress controls cover redirects and alternate endpoints | Met |
| 32 | Node enrollment cannot skip its shadow stage | **Fixed 2026-12-17** (library and migration 0054; not applied to a deployed database) |
| 33 | Canary increase needs the issue-defined evidence | Partial: permission gates only |
| 34 | Quarantine stops routing and keeps audit history | Met |
| 35 | Retirement revokes credential references | Partial: detected, not performed |
| 36 | Simulator covers wrong-network and disconnect | Met |
| 37 | Connector tells apart two endpoints on one host | Met |
| 38 | Connector replies bound to the active session | Met |
| 39 | Replayed connector messages rejected | Met |
| 40 | Oversized frames fail safely without unbounded parsing | Met (bounded parse; whole frame received first) |
| 41 | #506 control evidence has a dated source and a reviewer | Partial: no reviewer on control observations |
| 42 | #508 records effective time apart from observation time | Partial |
| 43 | #517 typed edges reject unsupported subject and relationship kinds | Met |
| 44 | #518 graph queries enforce depth and path limits | **Not met** (#518 not built) |
| 45 | Shared-dependency results keep the graph snapshot version | **Not met** for #518 (the graph view itself is versioned) |
| 46 | #519 composite shocks keep each constituent's assumptions | Met |
| 47 | #520 propagation is deterministic for a fixed graph revision | Met (research prototype) |
| 48 | #521 feed age and divergence reported separately | Met |
| 49 | Bridge profiles describe failure paths without unsupported probabilities | Met |
| 50 | Source, control and external-review gates that still need an owner | Listed in §50 |

## Protocol subjects and deployment evidence (#505, #506)

**1. Met.** Deployment records need a `prt_` protocol id; `ast_` and `dep_` are refused, and `deployment_id` must be a `dep_` id (`test/deployment-evidence.mjs`, first three checks). `protocol-track` refuses a token id or a position as a protocol subject (`subject_model_mismatch`).

**2. Partial.**
- **Schema supports it.** Control observations are keyed by `protocol_id`, `chain_id`, `address` and `facet` (`worker/lib/deployment-evidence.js` `FIELD_SPECS.ControlObservation`), so each deployment carries its own controls.
- **Nearest test is about events.** `control-events` has "one event on two deployments of one protocol: found from each deployment and from the protocol".
- **Gap.** No fixture records two deployments of one protocol with different control values (for example a timelock on one chain and an EOA admin on another) and asserts they stay separate. Maintainer: add that fixture.

**3. Met.** `chain_id` is a required CAIP-2 string on deployments and observations. Addresses are lower-case `0x` for `eip155`. The registry resolves by chain plus contract (`registry`: "resolve by chain + contract uses an index").

**4. Partial.**
- **Version is on the deployment, not the authority.** `upgrade_authority` is a holder observation (holder and `holder_type`). The deployed version (`implementation_address`, `implementation_code_hash`, `implementation_commit`, `implementation_changed_at`) is on the `ProtocolDeployment` record.
- **Gap.** A control observation does not name the implementation it was observed against. Linking an authority to a version needs a time join with `implementation_changed_at`.
- **Maintainer:** add `implementation_code_hash` (or `unknown`) to upgrade-authority and admin observations.

**5. Partial.**
- **Delay: recorded.** `timelock_delay` is an integer in seconds, `none` stays separate from `unknown`, and an unknown timelock makes control evidence insufficient (`protocol-track`).
- **Gap: effective scope.** Nothing records which roles, functions or contracts the timelock governs. The facet sits on one deployment address and covers nothing more specific.
- **Maintainer:** a `scope` field (functions or roles behind the delay, or `unknown`).

**6. Partial.**
- **Recorded:** `multisig_threshold` and `signer_count` are integer facets, each observation carries `source_class` and `source_ref`, and signer independence is a reviewed statement with a reviewer and date, never computed.
- **Gap:** the signer set itself (addresses, or where the list came from separately from the count) is not recorded.

**7. Met.** `pause_power` and `emergency_power` are holder facets with `holder_type` (`eoa`, `multisig`, `governance`, `timelock`, `contract`, `unknown`).

**8. Met.**
- **States.** Audit correspondence is `matches` (needs a recorded basis: deployed commit, as-of and source), `changed-since`, `not-stated` or `not-assessed`.
- **Today's audits.** All 6 audit pages read `not-assessed`, because no page records an audited commit (`deployment-evidence`).

**9. Met.**
- **Limitation statement.** Every rendered audit, scanner, control and bounty fact carries the fixed `LIMITATION_STATEMENT`: an audit "does not show that a protocol is safe".
- **No audit counts.** An audit count is never an input (`AUDIT_COUNT_RULE`; static scans of the libraries and class evaluators).
- **Copy check.** The audit copy in 9 files implies no audited protocol is safe.

**10. Met.** Observations carry `observed_at` and `recorded_at`, and recording before observation is refused. A source's newer observation supersedes its older one, and as-of queries hide later observations. Control changes on chain are dated events (§11).

## Control events (#508)

**11. Met.** `worker/lib/control-events.js` `FAMILIES`:
- `implementation_change` (`Upgraded`, `BeaconUpgraded`)
- `admin_change`
- `ownership_transfer`
- `role_change` (`RoleGranted`, `RoleRevoked`)
- `pause` (`Paused`, `Unpaused`)
- `timelock_operation`
- `oracle_configuration` (`AssetSourceUpdated`, `PriceOracleUpdated`)

Fixtures give exactly one observation per family. Severity is marked provisional (#227).

**12. Met.** Coverage per deployment is `monitored`, `lagging`, `not_monitored` (with a reason) or `source_unavailable`. "Provider failure: the checkpoint stays at the last fully read range, coverage source_unavailable, never 'no events'."

**42. Partial.**
- **Times kept apart.** Each event's `observed_at` is the block timestamp, which is when the change took effect on chain. `ingested_at` is collection time, and the delay from source to observation is recorded per run.
- **Gap: future-dated effects.** For `CallScheduled`, the time the operation becomes executable is in the event data but is not extracted. A scheduled change is recorded at its scheduling block, not its effective time.
- **Naming.** The field called `observed_at` holds the effective time. The contract should say so explicitly.

## Loss events (#507)

**13. Met.** `TAXONOMY_VERSION = '1'`, eight event kinds, additive-only changes checked against `TAXONOMY_CHANGELOG`. An entry with an unknown taxonomy version or kind is rejected.

**14. Met through source confidence.**
- **Required with every figure:** a `method` (`onchain_trace`, `issuer_postmortem` or `third_party_estimate`) and a `source_confidence` (`onchain_reconciled`, `issuer_statement` or `third_party_report`). An on-chain trace must be `onchain_reconciled`.
- **Conflicting sources:** two sources with different figures are both kept and cited.
- **Naming note.** The figure state set (`estimated`, `single_source`, `unknown`) has no "confirmed" value. A reconciled figure is shown as confirmed only through its source confidence, and the public label should make that visible.

**15. Partial.**
- **Original kept.** The ledger is append-only and bitemporal: each revision is a new row, as-of picks the revision recorded by then, and retracted events stay visible and are never counted as found. Every revision carries a reviewer, review date and review-by date.
- **Gap.** No field records *why* a revision was made, or which decision it carries out. Maintainer: add a `revision_reason` (and decision reference).

## Protocol track applicability (#505)

**16. Partial.**
- **Factors explained.** Every factor maps to a #177 dimension or is class-specific with a written justification, and the matrix covers every factor and category with an explicit not-applicable.
- **Gap.** A protocol's category comes from `dossier.category` (from `_data/protocols.yml`) with no recorded basis. Nothing says why that protocol is lending, DEX or liquid staking, or who decided. Unsupported categories give `category-not-supported` (`class_model_not_ready`).

**17. Met.** Three categories with separate fixtures (healthy, dominant collateral, bad debt, single-provider depth, receipt discount, missing control evidence) run per category. Liquid staking keeps solvency and market discount as separate factors.

**18. Met.** Token ids are refused as protocol subjects, and `NEVER_INPUTS` excludes token capitalization, TVL, audit count and the legacy score. Injecting them changes nothing.

## Chain identity, capability and finality (#204, #205, #208, #212)

**19. Met.** Capabilities are rows per endpoint on a chain (`provider_endpoint_capabilities`). Probe results become capability rows marked verified with `verified_at`, and an unverified declared capability carries no traffic.

**20. Met.** Chains store `expected_network_id` (`eip155:<chainId>`). A different chain id is refused as `wrong_network_id`.

**21. Met.**
- **Adapter:** a different genesis is refused before any data read, and the endpoint stays quarantined (`https-rpc-adapter`).
- **Connector:** a wrong genesis at connect leaves the session never serving (`connector` 4).
- **Database:** the triggers `trg_provider_endpoints_identity_gate_*` refuse a canary or serving endpoint whose genesis does not match.

**22. Partial.**
- **Chain-specific: yes.** Another chain's policy is refused (`policy_chain_mismatch`), and each chain's checkpoint follows its own depth.
- **Versioned in part.** Policies carry `version`, `approved_by` and `approved_at`, and a draft policy publishes nothing.
- **Gap.** The checkpoint and observations do not record the policy version they were produced under.
- **Owner.** No chain has an approved policy yet (all 11 `no_policy`), and approving one is an owner action.

**23. Met.**
- **In memory.** `checkpoint.js` `apply()` writes the observations and moves the checkpoint in the same step.
- **In D1.** `checkpoint-store-d1.js` commits checkpoint, blocks, observations and applied keys as one fenced batch. Tests show nothing above the committed checkpoint survives a mid-round crash, and a part-failed batch leaves the previous commit intact.
- **Owner caveat.** Correctness relies on D1 applying a batch all-or-nothing, "as the owner of the deployment confirms it (not asserted here)" (§50).

**24. Met.**
- **Published rows untouched.** A reorganization above the finalized pointer leaves published rows alone, and a deep reorg halts with nothing rewritten.
- **Backfills.** Re-applying the canonical range changes nothing (exactly once). A rebuild from another source is byte-equal, and a divergent rebuild is not promoted.

**25. Met.**
- **Shared kit.** The #205 kit runs the same typed operation set against the HTTPS adapter and the connector adapter.
- **Probes.** Probes verify finalized, state, archive, logs and batch per node. A pruned node fails the archive probe and cannot serve archival reads.

**26. Met.** A log query wider than the verified range is refused `range_too_large` before sending. An archival read on a pruned node is refused with no balance request sent, and a published read above the finalized block is refused `beyond_finalized`.

**27. Partial.**
- **Retries count.** The daily ceiling is counted per JSON-RPC call and never sent past (`https-rpc.js` lines 18–20, 132–136). Each retry attempt is a call and counts ("[outage] with 2 retries … exactly 9 requests").
- **Gap.** `usage` is held in memory on the adapter instance. The ceiling is therefore per instance and per isolate, not shared across isolates or restarts. The egress transport's budget is also per isolate.

**28. Met.** Lag or slow p95 gives `degraded` (`endpoint-health`). Revocation is a separate state: a revoked endpoint is never contacted again, and the adapter cannot re-verify it into service.

## Credentials, egress and connector sessions (#207, #210, #213)

**29. Met.**
- **Logs and results:** no envelope, error or recorded result contains the credential, a URL or a host and port. Connector process logs name only ids and reasons.
- **Manifests:** the #337 preflight finds no secret-shaped values in the observed manifest.
- **Schema:** the registry schema has no credential columns (`CREDENTIAL_COLUMN_PATTERN`; `credential_ref` must match `cred:…`).

**30. Met.**
- **During a session:** revocation fails the in-flight read and closes the session as `revoked`, and a store-only revocation closes it on the next read.
- **Afterwards:** a reconnect with the revoked credential is refused at hello, and a revoked connector process exits.

**31. Met.**
- **Redirects:** `redirect_refused` maps to `unavailable`.
- **Alternate endpoints:** the platform and the reference connector refuse a caller-supplied target, and a non-loopback node address is refused before any connection.
- **Locally confined:** "outbound network: nothing left loopback".

**36. Met.** The simulator drives wrong genesis at connect (`connector` 4), disconnect mid-request with exactly-once storage after reconnect (`connector` 2), reorgs and lag (`finality-checkpoint`).

**37. Met.** Endpoints are identified by endpoint id, never by host. Two connectors on one host share a failure domain, and a sibling replica on the same host takes over (`ha-controller`).

**38. Met.** Request correlation ids are bound to their session; no id is valid on two sessions. A late reply from a replaced session is not accepted for the new session's read (S08-074).

**39. Met.** A replayed hello is refused (`nonce_replay`), a captured auth replayed after a fresh hello is refused (`bad_signature`), and clock skew outside the window is refused. Mid-session, the server accepts no reply it did not ask for (S08-072), which also covers a repeated reply to an answered id.

**40. Met, with a note.** `worker/lib/chain/connector/protocol.js:70` checks `byteLength(text) > maxBytes` before `JSON.parse`, and outbound messages are checked too. An oversized frame ends the session; the pending read fails `unavailable`. The check runs on a frame already received as a string, so the transport's own maximum read size is what bounds memory.

## Enrollment (#214, #215)

**32. Not met.**
- **No transition rules.** The #214 enrollment workflow is not built as code: `provider-registry.js` lists `ENDPOINT_STATES`, but nothing enforces the order of transitions.
- **Database trigger checks identity only.** `migrations/0017_provider_registry.sql` (`trg_provider_endpoints_identity_gate_upd`/`_ins`) blocks `canary` or `serving` only when genesis or network id does not match. An endpoint with verified identity can be updated from `registered` or `verifying` straight to `canary`, skipping `shadow`.
- **Reproduced 2026-12-16** in an in-memory SQLite database with `migrations/0017_provider_registry.sql` applied: a seeded `registered` endpoint, once its observed network id and genesis matched the chain's, accepted `UPDATE … SET enrollment_state='canary'` with no shadow stage. Synthetic values; no deployed database was touched.
- **Where the shadow gate lives.** It is documented as an activation gate (`docs/architecture/prerequisites.json`, gate `shadow`, approver "data steward"), and tests check only that the gate is listed.
- **Fixed 2026-12-17 on this branch.** `enrollmentTransition` in `worker/lib/provider-registry.js` and `migrations/0054_enrollment_transitions.sql` (slot claimed on #200) refuse `canary` except from `shadow` (or stepping back from `serving`), and `serving` except from `canary`. Six new `provider-registry` checks. Inserts stay unrestricted so a D1 restore works. Still open: checking the shadow report itself; applying 0054 is an owner action.

**33. Partial.**
- **In code.** Traffic-increasing actions need step-up, and a proposer cannot approve their own canary (`ha-controller`, `node-ops-payloads`).
- **Gap.** The issue-defined evidence ("canary objectives are met over the agreed window and a rollback was rehearsed", gate `primary`, approver: designated owner) is not checked by code, and the canary objectives are not set.

**34. Met.** The router never serves a quarantined endpoint, and the registry beats the cache. Quarantine needs no step-up (fast removal). History shows the quarantine with actor, evidence and time (#359), and registry changes are versioned in `provider_registry_versions`.

**35. Partial.**
- **Retirement:** "retired is terminal", and revisions using a retired endpoint are ineligible.
- **Credentials are only detected.** The control plane reports `retired_credential_active:<ref>` and blocks when a retired credential is still active (`worker/lib/chain/control-plane.js:155`). Nothing revokes the credential reference when an endpoint or provider is retired.
- **Not built.** The credential store (#210) is injected, not implemented.

## Dependency graph, stress and profiles (#517–#521)

**43. Met.** Unknown kinds are refused. Wrong subject types per kind are refused ("priced_by pointing at an asset", "settles_on starting at an entity"), as are self edges, `depends_on` without a dependency type, and a dependency type on another kind. The proposed SQL refuses the same rows.

**44. Not met.**
- **#518 is not built.** The dependency view (routes, bounded neighbourhood and path queries, table-first view) appears only in `docs/data-contracts/dependencies.md` as "(#518)".
- **What does exist.** Depth and step bounds exist in the #520 research propagation (`max_depth`, `max_steps`, recorded as `depth_bound` and `step_bound`), not in a graph query API.

**45. Not met for shared-dependency results (no #518 query).** The graph view itself is versioned: the version hash ignores row order and changes with content, and propagation results record `view_version` (`scripts/validation/stress-propagation.mjs:163`).

**46. Met.** `runComposite` tags every assumption with its shock index (`assumptions.push(...res.assumptions.map((a) => ({ ...a, shock: i })) …)`). The run lists per-shock legs, and the stated order matters and is recorded. A template that is not available is reported typed while the other shocks still run.

**47. Met (research prototype).** "Same inputs in any edge order → identical result". Results record `view_version`. Scenario runs are byte-identical across all leg orderings. The propagation engine is in `scripts/validation/` and is not a product route.

**48. Met.** Feed age is judged against the feed's own heartbeat (`within_rule`, `stale_beyond_rule`, `unknown`). Divergence is a separate number against a corroborated market price, and is `unknown` without one. CUSUM is alerting support only.

**49. Met.** Each failure path cites an evidence item or is marked not evidenced. Manipulation cost is a feasibility note tagged later-first-party. A probability field is refused, and the cards mention probability only as a negation.

## 50. Gates that still need an owner (none acted on)

| Ref | Gate | Kind | Where | What would clear it |
|---|---|---|---|---|
| R44 | Source admission for The Graph, the Aave API, Compound data, DEX depth sources; hack databases (immunefi, defillama, rekt, slowmist) as evidence | Source | `NOT_ADMITTED_HOSTS` in `worker/lib/deployment-evidence.js`; `protocol-track` `sources_admitted` (#195) | A recorded licence or publication right per source (#195); packet 04 L-rows |
| R45 | Expected genesis hash per chain (none recorded, so nothing routes) | Source / control | `chains` seed; `provider-registry` "no genesis is recorded" | Data steward records each chain's genesis from an approved source |
| R46 | Finality policy approval per chain (all 11 `no_policy`) | Control | `finality-checkpoint` coverage | Owner approves a policy per chain, with `approved_by` and `approved_at` |
| R47 | Confirmation that D1 `batch` is all-or-nothing for the checkpoint store | Control | `worker/lib/chain/checkpoint-store-d1.js` header | Owner confirms from the provider's terms or documentation and records the date |
| R48 | Activation gates: simulator (release/infra owner), shadow (data steward), primary or canary objectives (designated owner) | Control | `docs/architecture/prerequisites.json` | Recorded gate outcomes. Shadow also needs the #214 transition rule (§32) |
| R49 | Credential store, rotation and revocation (#210) | Control | Injected in `control-plane.js`; not implemented | Owner chooses the store; maintainers build revocation on retirement (§35) |
| R50 | Protocol-track thresholds and staleness limits (all null), class gate (#186) and the band rule (#178) | Control | `protocol-track` draft not activated | Baseline measurement, then gate review |
| R51 | Bridge and oracle profile gate outcomes (#186), CUSUM `k` and `h` | Control | `dependency-profiles` | Recorded #186 outcome; parameters set after baseline |
| R52 | Deployment-level code analysis in the product (#510) | External review | #510 decision | Owner decision (packet 10) |
| R53 | Security review of the deployment-evidence contract's #127 section, and of the connector design before any private node | External review | `docs/data-contracts/deployment-evidence.md`; #207 | Private review (packet 05); #543 external-review decision |
| R54 | Signer-independence statements (reviewer and date) | Control | `SignerIndependence` | A named reviewer role, chosen by the owner |

## Maintainer follow-ups (no owner decision needed)

1. **#214:** ~~transition rule and trigger~~ (done, migration 0054); still to do: require a recorded shadow report before `canary` (§32).
2. **#506:**
   - an implementation reference on authority observations (§4);
   - timelock scope (§5);
   - signer-set source (§6);
   - a reviewer on control observations, or a reviewed batch record (§41);
   - a two-deployments-different-controls fixture (§2).
3. **#507:** `revision_reason` and a decision reference on each ledger revision (§15).
4. **#505:** a recorded basis (source and reviewer) for each protocol's category (§16).
5. **#208:** stamp the finality policy version on checkpoints and observations (§22).
6. **#212:** a durable, shared daily ceiling if more than one isolate serves (§27).
7. **#508:** extract timelock `CallScheduled` effective time; document that `observed_at` is block time (§42).
8. **#210 and #214:** retiring an endpoint or provider marks its credential references retired (§35).
9. **#518:** build the query API with depth and path limits and `view_version` on every result (§44, §45).

### §41. #506 control evidence: dated source and reviewer, Partial

Every control observation carries `observed_at`, `recorded_at`, `source_class` and `source_ref`, and a source without a #195 grant is refused as evidence. A reviewer is recorded only on `SignerIndependence` statements, audit records (#184 typed items) and loss-event revisions, not on `ControlObservation`.
