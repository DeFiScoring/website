# Data contract: deployment-level control and audit evidence for protocols

Version: 1.1.0
Status: proposed (issue #506, parent #110). Not independently reviewed; security review is still due (owner role in #506).
Library: `worker/lib/deployment-evidence.js` (`DEPLOYMENT_EVIDENCE_VERSION`)
Storage: `migrations/0051_deployment_evidence.sql` and `worker/lib/deployment-evidence-d1.js` (section 8)
Tests: `test/deployment-evidence.mjs`

This contract extends the #151 control facets (`registry_control_facets`) and the #184 evidence items. It does not replace or alter either. It holds facts, not scores: an audit is dated evidence about a stated scope, and a control fact is a sourced observation, not a badge.

## 1. Rules

1. **Unknown is a value.** Every field below names its unknown value. A missing fact is `unknown`, never `false`, `0`, an empty string or a missing key. `none` (verified absent, with a source) and `unknown` (not assessed) are stored as different states and never merge.
2. **Not a proxy is a finding.** `proxy_pattern = not_a_proxy` needs a source like any other value. A contract nobody has checked is `unknown`, and its deployment state is `proxy-unresolved`.
3. **Audit count is never safety evidence.** The number of audits never improves a rating and is never an input to any score, band or factor. The library exposes no count, total or score over audits (`AUDIT_COUNT_RULE`). `test/deployment-evidence.mjs` fails if an output of this library, a draft class parameter document or a class evaluator reads an audit count.
4. **`matches` needs a basis.** An audit corresponds to the deployed code only when a recorded basis says so: the deployed implementation's commit (or code hash), the as-of date and the source. Without that basis the state is `not-assessed`.
5. **Signer independence is reviewed, never computed.** It is a statement with reviewer, review date and source. Nothing derives it from signer count, threshold or addresses.
6. **Dated and sourced.** Every observation has `observed_at` (when the source says it was true), `recorded_at` (when we wrote it) and `source_ref`. Queries are as of a date and see only what was recorded by then.
7. **Unset limits stay unset.** The staleness limit per facet is not set until baseline measurement. While it is unset, freshness is `unknown`; it is never defaulted.
8. **Sources under #195.** Bounty platforms, hack databases and subgraph or vendor APIs named in the #505/#506/#507 primary-source evidence have no publication right found (Immunefi, DeFiLlama, Rekt, SlowMist, The Graph, the Aave API). A record may not rest on them (`NOT_ADMITTED_HOSTS`, `sourceAdmission`). They may only point a reviewer to primary evidence: the protocol's own documentation, the audit report, chain state.

## 2. Records

Source classes are the #194 evidence types (`worker/lib/evidence.js`). `derived` marks fields this contract computes or bookkeeping fields.

- **ProtocolDeployment**: one contract of one protocol (`prt_`) on one chain. A protocol contract is not a registry asset: `deployment_id` (`dep_`) is set only when the same contract is also an asset deployment in `registry_deployments` (#150). It is keyed by `(protocol_id, chain_id, address)`.
- **ControlObservation**: one dated observation of one control facet on one deployment, with `value_state` `value` / `none` / `unknown` as in #151.
- **SignerIndependence**: a reviewed statement attached to a multisig holder.
- **AuditRecord**: a typed #184 evidence item. It records what the report says, and the correspondence of the audited version to the current deployment.
- **BugBounty**: a dated fact that a bounty programme exists (`value`), was verified absent (`none`) or was not assessed (`unknown`), with its scope as stated.

### Field specification

Machine-readable as `FIELD_SPECS`. The test checks that every field below appears in the library and the reverse.

#### ProtocolDeployment

| Field | Type | Unit | Source class | Unknown value |
|---|---|---|---|---|
| `protocol_id` | prt_ id | none | `curated_research` | required; record rejected |
| `chain_id` | CAIP-2 string | none | `curated_research` | required; record rejected |
| `address` | address (lower-case 0x for eip155) | none | `curated_research` | required; record rejected |
| `deployment_id` | dep_ id or null | none | `curated_research` | null = the contract is not a registry asset deployment |
| `role_label` | string | none | `issuer_disclosure` | 'unknown' |
| `proxy_pattern` | enum PROXY_PATTERNS | none | `chain_state` | 'unknown' (distinct from 'not_a_proxy') |
| `implementation_address` | address | none | `chain_state` | 'unknown'; 'not_applicable' when proxy_pattern = not_a_proxy |
| `implementation_code_hash` | hex string | keccak-256 of runtime code | `chain_state` | 'unknown' |
| `implementation_commit` | git commit (7-40 hex) | none | `issuer_disclosure` | 'unknown' |
| `implementation_changed_at` | ISO-8601 date-time | UTC | `chain_state` | 'unknown' |
| `source_verification` | { state: enum SOURCE_VERIFICATION_STATES, named_source } | none | `chain_index` | state 'unknown' |
| `state` | enum DEPLOYMENT_STATES | none | `derived` | 'proxy-unresolved' when a proxy's implementation is unknown |
| `as_of` | ISO-8601 date-time | UTC | `derived` | required; record rejected |
| `source_ref` | string (register entry or locator) | none | `derived` | required; record rejected |

#### ControlObservation

| Field | Type | Unit | Source class | Unknown value |
|---|---|---|---|---|
| `protocol_id` | prt_ id | none | `curated_research` | required; record rejected |
| `chain_id` | CAIP-2 string | none | `curated_research` | required; record rejected |
| `address` | address | none | `curated_research` | required; record rejected |
| `facet` | enum CONTROL_FACET_NAMES | none | `curated_research` | required; record rejected |
| `value_state` | enum 'value' \| 'none' \| 'unknown' | none | `derived` | 'unknown' |
| `value` | per facet (CONTROL_FACETS) | per facet (seconds, signatures, signers, holder reference) | `chain_state` | null only when value_state is 'none' or 'unknown' |
| `holder_type` | enum HOLDER_TYPES | none | `chain_state` | 'unknown' |
| `observed_at` | ISO-8601 date-time | UTC | `derived` | required; record rejected |
| `recorded_at` | ISO-8601 date-time | UTC | `derived` | required; record rejected |
| `source_class` | enum #194 evidence type | none | `derived` | required; record rejected |
| `source_ref` | string | none | `derived` | required; record rejected |
| `closes_prior` | boolean | none | `derived` | false (absent = false): the observation does not close earlier ones |

#### SignerIndependence

| Field | Type | Unit | Source class | Unknown value |
|---|---|---|---|---|
| `statement` | string | none | `curated_research` | no statement = 'unknown' |
| `reviewer` | string | none | `curated_research` | required; statement rejected |
| `reviewed_at` | ISO-8601 date-time | UTC | `curated_research` | required; statement rejected |
| `source_ref` | string | none | `curated_research` | required; statement rejected |

#### AuditRecord

| Field | Type | Unit | Source class | Unknown value |
|---|---|---|---|---|
| `protocol_id` | prt_ id | none | `curated_research` | required; record rejected |
| `auditor` | string | none | `issuer_disclosure` | required; record rejected |
| `report_ref` | string (locator) | none | `issuer_disclosure` | required; record rejected |
| `report_sha256` | 64 hex or unknown | SHA-256 of the report file | `issuer_disclosure` | 'unknown' |
| `report_date` | ISO-8601 date | UTC date | `issuer_disclosure` | required; record rejected |
| `scope_as_stated` | string | none | `issuer_disclosure` | 'unknown' |
| `not_reviewed_as_stated` | string | none | `issuer_disclosure` | 'unknown' |
| `audited_commit` | git commit (7-40 hex) \| not-stated \| unknown | none | `issuer_disclosure` | 'unknown' (report not read); 'not-stated' (report read, names none) |
| `unresolved_findings` | integer or unknown | findings | `issuer_disclosure` | 'unknown' |
| `remediation_status` | enum REMEDIATION_STATES | none | `issuer_disclosure` | 'unknown' |
| `correspondence` | enum CORRESPONDENCE_STATES | none | `derived` | 'not-assessed' |
| `correspondence_basis` | { deployment, implementation_commit \| implementation_code_hash, as_of, source_ref } or null | none | `chain_state` | null (then correspondence cannot be matches) |
| `verified_at` | ISO-8601 date-time | UTC | `curated_research` | 'unknown' |
| `source_ref` | string | none | `derived` | required; record rejected |

#### BugBounty

| Field | Type | Unit | Source class | Unknown value |
|---|---|---|---|---|
| `protocol_id` | prt_ id | none | `curated_research` | required; record rejected |
| `state` | enum 'value' \| 'none' \| 'unknown' | none | `issuer_disclosure` | 'unknown' |
| `programme_ref` | string | none | `issuer_disclosure` | 'unknown' |
| `scope_as_stated` | string | none | `issuer_disclosure` | 'unknown' |
| `max_award_as_stated` | { amount: decimal string, currency } or unknown | currency stated by the programme | `issuer_disclosure` | 'unknown' |
| `observed_at` | ISO-8601 date-time | UTC | `derived` | required; record rejected |
| `source_ref` | string | none | `derived` | required; record rejected |

## 3. Enumerations

| Name | Values |
|---|---|
| `PROXY_PATTERNS` | `not_a_proxy`, `eip1967`, `transparent`, `uups`, `beacon`, `diamond`, `custom`, `unknown` |
| `DEPLOYMENT_STATES` | `resolved`, `proxy-unresolved`, `tombstoned` |
| `SOURCE_VERIFICATION_STATES` | `verified_exact`, `verified_partial`, `not_verified`, `unknown` (as reported by `named_source`) |
| `CONTROL_FACET_NAMES` | `upgrade_authority`, `admin_role`, `multisig_threshold` (signatures), `signer_count` (signers), `timelock_delay` (seconds), `pause_power`, `emergency_power` |
| `HOLDER_TYPES` | `eoa`, `multisig`, `governance`, `timelock`, `contract`, `unknown` |
| `CORRESPONDENCE_STATES` | `matches`, `changed-since`, `not-stated`, `not-assessed` |
| `REMEDIATION_STATES` | `all_resolved_per_report`, `partially_resolved_per_report`, `unresolved_per_report`, `unknown` |
| `FACT_STATES` | `value`, `none`, `unknown`, `stale`, `conflicting` |

## 4. States

**Per fact** (`controlState(observations, { as_of, max_age_ms })`):

- Only observations recorded and observed at or before `as_of` are visible.
- Each source's latest visible observation is its current view.
- `unknown`: no visible observation (`not_assessed`), or every source reports `unknown`. A source reporting `unknown` never turns another source's `none` into a value or the reverse.
- `conflicting`: two sources' current views differ (`none` against a value, or two different values). Both sources are listed. One source that gives two different readings with the same times is also conflicting (`source_disagrees_with_itself`).
- An observation with `closes_prior: true` (a #508 control event, section 5a) closes every visible observation of that fact observed before it, from any source. The earlier views are kept; as of a date before the event they still stand.
- `stale`: the newest informative observation is older than `max_age_ms`. The last state is kept beside it. With `max_age_ms` unset (`null`, the only value until baseline measurement), freshness is `unknown` and the state is never `stale`.
- `none` or `value` otherwise.

**Per deployment** (`deploymentState`): `tombstoned` when the record carries `tombstoned_at`; `proxy-unresolved` when the proxy pattern is `unknown`, or the contract is a proxy whose implementation is `unknown`; `resolved` otherwise.

**Per audit** (`correspondence(audit, deployment)`):

| State | When | Basis |
|---|---|---|
| `not-stated` | The report was read and names no commit or version (`audited_commit = not-stated`) | none |
| `not-assessed` | The report was not read for a commit (`audited_commit = unknown`), or the deployment is not `resolved`, or the deployed commit is `unknown` | none |
| `changed-since` | The implementation changed after the report date, or the deployed commit differs from the audited commit | deployment, changed-at or deployed commit, as-of, source |
| `matches` | The deployed commit equals the audited commit | deployment, deployed commit (and code hash where known), as-of, source |

A record that says `matches` without a complete basis is rejected (`matches_without_basis`), and `serializeFact` renders it as `not-assessed`.

## 5. Limitation statement

Every audit or scanner-derived item, and every control fact, is rendered through `serializeFact(kind, fact, { as_of })`. The output always carries `as_of`, `source_ref` and `limitation`; audit items also carry the scope as stated, what was not reviewed as stated, and the verification date (`unknown` until someone verifies). The fixed copy is `LIMITATION_STATEMENT`:

> An audit or tool result covers the stated scope at the stated version only. It does not show that a protocol is safe, that the deployed code matches what was reviewed, or that parts outside the scope were reviewed.

An undated or unsourced audit fact is never rendered: `serializeFact` throws.

## 5a. Control events (#508)

The #508 collector (`worker/lib/control-events.js`, contract `docs/data-contracts/control-events.md`) records published control changes as observed events. `controlFactChangesFromEvent(event, { protocol_id, recorded_at, deployment })` turns one stored event into the #506 changes it implies (`EVENT_FACT_MAP`):

| Event family | Effect | Change |
|---|---|---|
| `implementation_change` | deployment | Closes the open ProtocolDeployment (`valid_to` = block time) and reopens it with the implementation from `Upgraded`, `implementation_commit` and `implementation_code_hash` `unknown`, `implementation_changed_at` = block time. `BeaconUpgraded` names a beacon, so the implementation is `unknown` and the record is `proxy-unresolved`. |
| `admin_change` | facet `upgrade_authority` | Reopened with the new admin read from `AdminChanged` (holder type `unknown`) |
| `ownership_transfer` | facet `admin_role` | Reopened with the new owner; a transfer to the zero address is `none` (renounced, verified absent), never `unknown` |
| `role_change` | facet `admin_role` | Reopened as `unknown`: which role is the admin role is for a reviewer, and an event never sets a value it cannot read |
| `pause`, `timelock_operation`, `oracle_configuration` | none | No #506 fact changes (a pause is a state; a scheduled call is not a delay change; oracle dependence is a #505 factor) |

- Every reopened observation has `closes_prior: true`, `source_class: chain_state`, `source_ref: control-event:<event key>`, the block time as `observed_at` and the caller's `recorded_at`.
- After an upgrade, an audit of the earlier commit reads `changed-since` (the implementation changed after the report date) and can never read `matches` until a reviewer records the new commit.
- A superseded (reorged) event, an event not classed `observed_event`, an implementation change with no deployment record or for another contract change nothing.
- The collector's numeric chain id (`1`) is written as CAIP-2 (`eip155:1`).
- `applyControlEvent` in the D1 store applies one stored event (section 8). No job calls it: the collector's schedule is an S03 integration item.

## 6. Existing audit pages

The six pages in `_audits/` carry auditor, date, free-text scope, severity counts, status and report URL. None states the audited commit as a field, a report hash, unresolved findings or a correspondence. `auditRecordFromPage` maps each to an AuditRecord with those fields `unknown` and correspondence `not-assessed`. The page `status` is kept as `status_as_stated_by_page` and is not promoted to a remediation state. A scope text that mentions a commit is not parsed into `audited_commit`: that is done by a reviewer who reads the report.

The test validates every page and asserts none reaches `matches`. Since 1.1.0 every rendered audit page (`_layouts/audit.html`) carries an evidence-limitation block: the as-of date (the report date as stated by the page), the source (the report link), the correspondence to the deployed code (`not-assessed` unless the page records a state; shown to readers as "Not checked by DeFi Scoring"), the scope as stated, what was not reviewed (`unknown` unless the page states it; shown as "Not recorded here; see the report") and the fixed `LIMITATION_STATEMENT`. Any other recorded value is printed as it is. The "Audits for tracked protocols" table on `/dashboard/audits/` carries the same statement. `test/deployment-evidence.mjs` checks both. Adding the commit, report hash and unresolved-findings fields to the pages themselves needs a reviewer who reads each report; that is curation, not page work.

## 7. Security-sensitive findings

A finding about a live third-party deployment that comes up while collecting control or audit evidence (for example an unprotected admin function or a key that appears compromised) is **not** written into a public issue, commit, fixture or page. It goes to the affected project's own disclosure channel, and to the owner through the private route in `SECURITY.md` (#127). The record here keeps only what the public source already states. Fixtures in this repository are synthetic and name no real protocol's weakness.

## 8. Storage

Migration `0051_deployment_evidence.sql` creates three additive tables: `protocol_deployments`, `protocol_control_observations` and `protocol_audit_records`. They follow the 0018 provenance columns (`source_ref`, `observed_at`, `recorded_at`, `recorded_by`, `evidence_locator`, `evidence_hash`) and mirror the enumerations above in `CHECK` constraints. They do not alter `registry_control_facets` or `registry_deployments`.

- **Close and reopen.** A deployment or audit row is closed (`valid_to`, `closed_at`, `closed_by`) and a new one opened. No other column can be edited, and nothing is deleted or replaced. One row per deployment, and per protocol and report, is open at a time.
- **Late evidence never reopens the past.** A new row starts at or after the end of every closed one. Evidence dated up to a retirement is refused (`older_than_tombstone`), so a retired deployment cannot read as live again. Later evidence can open a new row.
- **Two times.** `valid_from` and `valid_to` say when the fact held. `recorded_at` and `closed_at` say when this ledger knew it. A read as of a date uses both, so it returns what was known then.
- **Observations are append-only.** A correction is a new row.
- **`matches` and `changed-since` need their basis**: the deployment, a source, a date and the commit or code hash compared.

`worker/lib/deployment-evidence-d1.js` (`d1DeploymentEvidenceStore`) validates each record with this contract before writing and refuses a field the tables cannot hold (`not_storable`). The same record or control event sent twice changes nothing. A record older than the open one is refused (`older_than_open_record`), and the loser of a race is told (`raced`) with nothing written. Control states come from `controlState` (section 3), so an unrecorded facet reads `unknown`.

Signer-independence statements and bug-bounty records have no table yet. No route, job or page calls the store, and no source is wired.

## 9. Not here

Scoring (#113 tracks, protocol track #505), evidence stance and overrides (#184), labelling of language-model audit output (#181), collection schedule (#182), running code-analysis tools (owner decision #510), change-event collection (#508), first-party chain reads (#115), and the legacy composite frozen by #180 (it still scores audits; it is outside the gate and is not changed here).

## History

- 2026-12-23 (storage, records unchanged): migration 0051 and `worker/lib/deployment-evidence-d1.js`. The migration differs from the proposed schema: no column of an open row can be edited, a closed row names what closed it, one row per deployment and per report is open at a time, and the correspondence basis keeps the commit, the code hash and the change date apart.
- 1.1.0 (2026-12-15): `closes_prior` on ControlObservation (additive; absent = false); #508 control events close and reopen facts and deployment records (section 5a); audit pages render the limitation block (section 6). Proposed schema gains `closes_prior`.
- 1.0.0 (2026-12-14): first version (#506). Records, field specification, states, limitation statement, audit count rule, #195 source rule, proposed schema.
