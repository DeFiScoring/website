# Data contract: chain and provider registry (#204)

Owner: #204 · Parent: #115 · Index: #200 · Migration: `0017_provider_registry.sql`
Code: `worker/lib/provider-registry.js` · Admin read: `worker/handlers/admin/provider-registry.js`
Test: `test/provider-registry.mjs`
Version: 1.2.0 (see History)

The registry records which chains the platform reads, which sources can
answer for them, and what each source has been **verified** to do. In the
request path only the [chain reader](chain-reader.md) routes from it, and that
is off by default; `worker/lib/chains.js` stays the source of display fields
until its consumers move.

## Tables

| Table | One row per | Key fields |
|---|---|---|
| `chains` | chain/network | `id`, `family` (free text: `evm`, `utxo`, …), `expected_network_id` (CAIP-2, unique), `expected_genesis_hash`, `native_unit`, `finality_policy_ref` (#208), `status` active/paused/retired |
| `providers` | data source | `kind` managed / https_rpc / connector / simulator, `owner_class` third_party / designated_owner, `licence_id` (→ licence register, #195), `credential_ref` (`cred:NAME`), `status` |
| `provider_endpoints` | provider × chain | `locator_ref` (`bind:NAME`), rate budget (`rate_requests`/`rate_interval_s`/`rate_burst`/`rate_concurrency`), `client_version`, `region`, `cost_class`, `unit_cost_micros`, `priority`, `max_head_lag_blocks`, `enrollment_state`, `traffic_bps`, `observed_network_id`, `observed_genesis_hash`, `last_verified_at`, `last_verification`, `hosting` (0038) |
| `provider_endpoint_capabilities` | endpoint × capability | `state` declared / verified / failed_verification / not_offered, `earliest_block` (archive), `max_log_range` (logs), `verified_at` |
| `provider_registry_versions` | entity × version | `snapshot_json`, `actor_id`, `reason` (non-empty), `valid_from`, `valid_to` |

Budget, cost and freshness columns are nullable: they are set after baseline
measurement, never guessed. Endpoint states follow #214: `registered → verifying
→ shadow → canary → serving`, with `quarantined` and `retired`.

**Traffic only through shadow (0054).** `canary` may be entered only from
`shadow` (or from `serving`, stepping back), and `serving` only from `canary`.
`updateEndpoint` refuses other moves with `enrollment_shadow_required` or
`enrollment_canary_required` (`enrollmentTransition`), and migration 0054's
triggers refuse the same updates whoever writes them. Leaving a traffic state is
never restricted, so quarantine stays fast; a quarantined endpoint returns to
traffic only by passing shadow again. Inserts are not restricted, because
restoring a D1 export re-inserts rows that are already in traffic. The shadow
gate's evidence (a recorded shadow report, `prerequisites.json` gate `shadow`)
is not yet checked by code.

### Hosting (0038)

`provider_endpoints.hosting` records where an endpoint runs, for the console (#244) and the connector deployment shapes (#421):

| Value | Meaning |
|---|---|
| `on_prem` | An owner node on the owner's premises, behind an outbound connector |
| `private_vm` | An owner node on a private cloud VM, behind an outbound connector |
| `external_rpc` | A third party's hosted RPC endpoint that the Worker calls out to |
| `NULL` | Not recorded. Every row existing before 0038 is NULL, and the console shows "Hosting not recorded". |

The value is never inferred. It is set or cleared only through `updateEndpoint`, which versions the change and attributes it to an actor with a reason; it appears in the history snapshot. The database refuses any other value. The column has no cross-check against `providers.kind`: it records what an operator states, and routing never reads it.

### Capabilities

Six kinds, eight keys: `latest_block`, `finalized_block`, `archive` (with
`earliest_block`), `logs` (with `max_log_range`), `state_at_block`, and indexer
support as `index_token_discovery`, `index_transfer_history` and
`index_first_tx`. An absent row means not declared.

### Family gaps (#211)

`FAMILY_CAPABILITY_PROFILES` lists the capabilities a chain family cannot offer
by construction, so a non-EVM chain's gaps are stated rather than left as
absent rows. It is data keyed by family; no module branches on the family.

| Family | Unsupported | Why |
|---|---|---|
| `utxo` | `finalized_block` | No native `finalized` head. Finality is a #208 `confirmation_depth` policy over `latest_block`. |
| `utxo` | `logs` | No contract event logs. |

- `familyCapabilities(family)` lists all eight keys as `unsupported` (with the
  reason) or `undetermined`. A family with no profile, such as `evm`, has no
  structural gap: its capabilities are `per_endpoint`.
- `familyNotOfferedRows(family, endpointId)` gives the explicit `not_offered`
  rows an endpoint of that family must carry.
- `routability` refuses a family-unsupported capability with
  `capability_unsupported_for_family:<key>`, even if a row claims `verified`.

The other six keys stay `undetermined` for `utxo`. Deciding them needs the
owner's choice of the first non-EVM network (decision record
`docs/decisions/first-non-evm-adapter.md`, status proposed, via #187) and a
licence review of its read source (#195). Until then nothing network-specific
is registered: no chain row, provider, endpoint, genesis hash or capability
claim for a real non-EVM network.

## Rules

1. **Routable** means: chain and provider `active`; endpoint `canary` or
   `serving` with `traffic_bps > 0`; `last_verification = pass`; observed network
   and genesis equal the chain's expectation (a chain without a recorded
   genesis has no routable endpoint); every capability the read needs is
   `verified`, an archive read is at or after `earliest_block`, and a log range
   is within `max_log_range`. In the production profile, a `simulator` provider
   is never routable. Unknown capabilities are denied.
2. **Traffic** cannot be given to an endpoint that still has a `declared`
   (unverified) capability: verify it or mark it `not_offered` first. The
   library refuses with `not_routable` and reasons. A database trigger also
   refuses any insert or update that puts traffic on an endpoint with a wrong or
   unrecorded network or genesis, whoever writes it.
3. **Ordering** among routable endpoints is deterministic: `priority` ascending,
   then `unit_cost_micros` ascending (unknown after known), then endpoint `id`
   by code-unit order.
4. **Coverage.** If no endpoint is routable for a capability on a chain, a
   dataset that needs it is `unavailable` (`datasetAvailability`). It is never
   served partially from a source that cannot answer.
5. **History.** Every change goes through a versioned writer: `updateChain`,
   `updateProvider` or `updateEndpoint`. Each requires an actor and a reason,
   refuses a stale `baseVersion` (`version_conflict`) and identity columns, and
   writes the row change and its version row in one batch. A compare-and-swap
   guard aborts the whole batch on a lost race, so two concurrent edits on one
   base version produce exactly one new version. There is exactly one open
   version per entity, and `versionAt(ts)` names the configuration in force when
   a read happened. Until durable audit (#236) lands, this table is the audit
   trail for registry changes.

   | Writer | May change | Identity (refused) |
   |---|---|---|
   | `updateChain` | `native_unit`, `expected_genesis_hash`, `finality_policy_ref`, `status` | `id`, `family`, `expected_network_id` |
   | `updateProvider` | `name`, `licence_id`, `credential_ref` (`cred:` only), `status` | `id`, `kind`, `owner_class` |
   | `updateEndpoint` | the columns in `ENDPOINT_MUTABLE_FIELDS` | `id`, `provider_id`, `chain_id` |

   `updateChain` refuses to change or clear `expected_genesis_hash` while any
   endpoint of the chain is `canary` or `serving` or has traffic
   (`endpoints_carry_traffic`, naming them). Drain them first.
6. **No credentials.** Credentials and locations are references only:
   `cred:NAME` and `bind:NAME`, limited to `[A-Za-z0-9_.:-]`. CHECK constraints
   reject URLs and key values, and the schema test fails if any column is named
   like a secret, URL or header. Values are resolved at runtime from Worker
   secrets and bindings (#210).
7. **Free text.** `assertFreeText` guards every free-text value before it is
   written or copied into a snapshot: `chains.family`, `chains.native_unit`,
   `providers.name`, `providers.licence_id`, `provider_endpoints.client_version`,
   `provider_endpoints.region`, the change `reason` and the actor label. It
   refuses control characters, URLs of any scheme, `www.` names, `host:port`,
   IPv4 and IPv6 literals, `localhost`, bearer tokens, `key=`/`token:`-style
   assignments, and long opaque tokens (32+ key characters with a digit and a
   letter, except a `0x` hash or a hyphenated slug of short words). Columns
   also refuse a bare dotted hostname; a reason may name a file. Each field has
   a length limit (`FREE_TEXT_LIMITS`). The error is `free_text_rejected` with
   `{ field, rule }` and never repeats the value.

## Seed

The migration seeds the 11 chains of `worker/lib/chains.js` (`eip155:<chainId>`,
native symbol) and three managed providers: Moralis (priority 20), Etherscan v2
(30) and Alchemy (10, except on Gnosis). No code calls Alchemy any more: the
operator's own nodes take its place. Its ten seeded endpoints get no traffic, and
a later migration retires the rows. Their capabilities are the ones current code uses, marked
`declared`. No genesis hash is seeded, so nothing seeded is routable until an
operator records and #205 verifies identity. The facts test pins the seed to
`chains.js`.

The operator-configured `RPC_URL_<chainId>` / `ETH_RPC_URL` fallback is not
seeded. It becomes an `https_rpc` endpoint with `locator_ref: bind:RPC_URL_<id>`
when #212 registers it.

## Deviations from the issue text

- The versions are one table, `provider_registry_versions`, covering chains,
  providers and endpoints, instead of `provider_endpoint_versions` alone, so that
  changes to chains and providers are versioned too.
- Capabilities are a child table rather than columns, so a new capability or a
  non-EVM chain needs no schema change.
- The read-only route `GET /api/admin/provider-registry` exists as a handler.
  Wiring it in `worker/index.js` waits for #86/#256 to merge (#200).

## History

- 2026-12-26 (#212): the chain reader reads the registry when it is switched on.
  No rule or table changed.
- 1.2.0 (S09, #211): family gaps. The UTXO profile's `finalized_block` and
  `logs` are explicitly unsupported and fail closed in routability; the rest
  stay undetermined until the owner decides the network.
- 1.1.0 (S09, #204): free-text guard on names, versions, regions, units,
  licence ids and reasons (rule 7); versioned, attributed writers for chains and
  providers (`updateChain`, `updateProvider`), so every registry change writes a
  version row, not only endpoint changes (rule 5).
- 1.0.0 (#204, PR #270): tables, seed, routability, ordering, coverage,
  endpoint versions, credential references.
