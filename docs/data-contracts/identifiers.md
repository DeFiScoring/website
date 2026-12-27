# Data contract: canonical identifiers

Version: 1.0.1
Status: proposed (issue #149, parent #110)
Library: `worker/lib/ids.js` (`IDS_CONTRACT_VERSION` must equal the version above; `test/ids.mjs` checks it)
Consumers: registry schema (#150), lifecycle and as-of resolution (#152), provider crosswalk (#154), score subjects (#156), public read API (#157), capitalization and rank snapshots (#111).

## Change control

- A **patch** release clarifies wording or adds examples. It never changes what an existing identifier or key means.
- A **minor** release adds something: a subject kind, a chain namespace or an asset namespace. Existing IDs and keys stay valid and unchanged.
- A **major** release would change how an existing key normalizes or what a prefix means. Its migration must map every stored key one to one, and it must be listed in the data contract index (#200) before it merges.
- Every change bumps `IDS_CONTRACT_VERSION` in the same pull request, adds a line to the history at the end of this file, and needs approval from a data engineer and a risk researcher.

## 1. Two kinds of identifier

| | Canonical ID | Deployment natural key |
|---|---|---|
| Purpose | the registry's own name for a subject | where a deployment lives on-chain |
| Derived from | 128 random bits | chain namespace, chain reference, asset namespace, asset reference |
| Deterministic | no: minted once | yes: the same deployment always gives the same key |
| Changes when | never | never (a migration is a new deployment) |
| Used in | URLs, API paths, foreign keys, snapshots | uniqueness constraint and lookup; never a URL |

**Ticker, name and provider identifier are never keys.** They are attributes with history (#152) or provider mappings (#154). No canonical ID contains a ticker, name, chain or provider id, so none of them can leak meaning into an ID or force it to change.

## 2. Canonical IDs

Format: `<prefix>_<body>`. The body is 26 characters of lower-case Crockford base32 (`0-9 a-h j k m n p-t v-z`; no `i l o u`), encoding 128 random bits. The first body character is `0`–`7`, so each value has exactly one spelling. Parsers accept upper case and return the lower-case form. Producers emit lower case only.

| Subject | Prefix | Worked example |
|---|---|---|
| Economic asset (the thing that has a price and a capitalization) | `ast_` | `ast_26ej70mqerb18wbzefnzafs2yt` |
| Chain deployment (one asset on one chain at one address) | `dep_` | `dep_7pbbnge59e3t7rdkswfqcw756s` |
| NFT collection | `col_` | `col_6vgrkb74pep7phz3ttzjxsx2dg` |
| Issuer or other legal/operational entity | `ent_` | `ent_36k08v4a41zggt3bkq2hw6ttsz` |
| Protocol | `prt_` | `prt_61bgek7k14m4t9wqvjb3tg42yr` |

(The examples are freshly minted values that describe nothing. They are not reserved.)

Parse results: `valid`, `malformed`, `unknown-prefix`, `unsupported-chain-namespace` (the last applies to natural keys). Resolution states (`resolved`, `tombstoned`, `ambiguous`, `excluded`, `not-found`) belong to #152 and #157.

### 2.1 Public paths

Pages and API routes carry the canonical ID:

- `/assets/ast_26ej70mqerb18wbzefnzafs2yt`
- `/api/v1/assets/ast_26ej70mqerb18wbzefnzafs2yt`

The other kinds use `/deployments/`, `/collections/`, `/entities/` and `/protocols/`. A human-readable slug (for example `/assets/some-name`) is only an alias that redirects (308) to the canonical path, and a slug can be reassigned. `canonicalPath()` builds these paths and refuses anything that is not a valid ID.

## 3. Rules

1. **Minted once, never reused or reassigned.** The registry keeps every ID it has issued, tombstoned ones included. `mintId(kind, { isTaken })` throws `ID_REUSE` if the candidate was ever issued.
2. **Never edited in place.** A merge, split, migration or redenomination creates new IDs or successor links (section 5), never a rewrite of an existing row's identity.
3. **Attributes have history.** Ticker, name, decimals and logo are attributes valid over a time range (#152). A rename appends history and leaves every ID unchanged.
4. **Provider identifiers are mappings** (#154): time-bounded rows from a provider's id to a canonical ID, created by an exact contract match or a steward decision, and never by matching a ticker or name (see #155).
5. **One deployment, one natural key.** The registry schema (#150) puts a unique constraint on the normalized natural key, so the same deployment cannot be minted twice.

## 4. Deployment natural keys

Shape (after CAIP-2 for the chain and CAIP-19 for the asset):

```
<chain namespace>:<chain reference>/<asset namespace>:<asset reference>
```

**Decision:** we adopt the CAIP-2/CAIP-19 shape and namespace names. We do not claim full CAIP-19 conformance, because we normalize EVM addresses to lower case and restrict the namespaces to the table below. The registry can still emit a strictly conformant CAIP-19 string as a derived attribute later without changing the key.

| Chain namespace | Chain reference | Asset namespaces | Normalization |
|---|---|---|---|
| `eip155` (EVM) | decimal EIP-155 chain id, no leading zeros | `erc20`, `erc721`, `erc1155`, `slip44` | Addresses are stored lower case. All-lower and all-upper input is accepted. Mixed case is an EIP-55 checksum and must verify, so a mistyped address is rejected rather than minted as a new deployment. |
| `bip122` (Bitcoin family) | first 32 hex chars of the genesis block hash, lower case | `slip44` | Hex is lower-cased. |
| `solana` | first 32 base58 chars of the genesis hash | `token` (mint address), `slip44` | Base58 is case-sensitive and never case-folded. |

Namespace and asset-namespace names are lower-cased. Surrounding whitespace is trimmed. Any other chain namespace parses as `unsupported-chain-namespace` and is never guessed at. Supporting a new namespace is a minor version.

**Native assets** (no contract) use asset namespace `slip44` with the SLIP-44 coin type as the reference. No placeholder address such as `0x0` or `0xeeee…` stands for "native", because those values are real addresses on some chains. This is how one of the first 25 assets by capitalization can be a non-EVM chain's native coin without a chain adapter: its deployment needs only a natural key, not an RPC reader. A chain has one native asset, so it has one open `slip44` deployment. The registry refuses a second one under another coin type; `migrate-contract` corrects a wrong one. A key alone cannot show which coin type is right, so the parser accepts either.

Examples (synthetic chain references):

- An ERC-20 on an EVM chain: `eip155:990001/erc20:0xabababababababababababababababababababab`. The checksummed spelling `0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB` normalizes to the same key.
- The same address on a second EVM chain is a different deployment: `eip155:990002/erc20:0xabababababababababababababababababababab`.
- A UTXO chain's native coin: `bip122:00000000000000000000000000000149/slip44:0`.

A deployment row (#150) then links its natural key to one `dep_` ID and one `ast_` (or `col_`) ID. For example, deployment `dep_4kmtpywhxjer2k2q9bbdevcjxy` has natural key `eip155:990001/erc20:0xabababababababababababababababababababab` and belongs to asset `ast_3yss4hkjrsg5eh14k1ver2pjsh`.

## 5. Identifier events: new ID or successor link

| Event | Asset (`ast_`) | Deployment (`dep_`) | Notes |
|---|---|---|---|
| Ticker collision (two assets share a ticker) | each keeps its own ID | each keeps its own ID | Nothing changes: tickers are attributes. The directory shows both, and the price path never joins on the ticker (#155). |
| Contract migration (token moves to a new contract, e.g. v1 to v2) | same `ast_` if it is economically one asset with a 1:1 swap; otherwise a new `ast_` with a successor link | new `dep_` (new natural key); the old one gets an end time and a `migrated_to` successor link | The old deployment is never re-pointed. Historic observations stay on the old `dep_`. |
| Redenomination (supply re-based by a fixed ratio, e.g. 1:1000) | new `ast_` with a `redenominated_to` successor link and the ratio | new `dep_` if the contract changes; otherwise the same `dep_` with a dated attribute change | Prices and supplies on each side of the event are never compared without the ratio. Rank history stays on the old `ast_`. |
| Delisting (provider stops covering it, or excluded by policy #153) | same ID, status `excluded` or `tombstoned` from a date | same ID, with an end time | The ID is never freed for reuse, and as-of queries before the date still resolve (#152). |
| Multichain issuance (one asset deployed natively on several chains, or bridged) | one `ast_` | one `dep_` per chain | Each deployment's role (canonical, bridged, wrapped) is a relationship in #150 and decides what counts toward supply (#164). |
| Reorganization (a chain reorg undoes a deployment, or a chain is re-genesised) | unchanged | a deployment seen only on an orphaned branch is tombstoned, not deleted; a re-genesised chain is a new chain reference, so it gets new natural keys and new `dep_`s | A key is never edited to "follow" a chain. |
| Merge (two registry rows found to be one asset) | the surviving `ast_` is chosen; the other gets a tombstone with `merged_into` | deployments move by a new link, not a key edit | Both IDs keep resolving; the tombstoned one resolves to its successor. |
| Split (one row found to be two assets) | two new `ast_`s; the old one is tombstoned with `split_into` | as for a merge | |

Successor links and tombstones are defined in #152. This contract only says which events create a new ID and which create a link.

## 6. In-repo keys this replaces

The current keys stay in use until #159 maps them to canonical IDs. They are listed here so nothing new is built on them:

1. Protocols are keyed by a third-party slug: `_data/protocols.yml`, mirrored in `worker/lib/protocols-data.js`. These become `prt_` IDs, with the slug kept as a provider mapping.
2. Chains are keyed by an internal string plus six provider-specific columns in `worker/lib/chains.js`. These become chain namespace and reference (section 4); provider chain names become mappings.
3. Tokens are keyed by lowercased contract within a chain, or by ticker when the contract lookup missed, in `worker/lib/prices.js`. They become `dep_` IDs with natural keys. The ticker path was removed by #155.
4. Watchlist items are keyed in one free-text column by "a DeFiLlama protocol slug … or a chain-prefixed token contract", in `migrations/0002_watchlists.sql`. These become a canonical ID.
5. Native coins are keyed by a price-provider id shared across chains (`nativeCoingeckoId` in `worker/lib/chains.js`, where seven chains share `ethereum`). These become one `slip44` deployment per chain, linked to the economic asset each one represents.

## 7. Library

`worker/lib/ids.js` is pure: no I/O, storage or network.

| Function | Purpose |
|---|---|
| `mintId(kind, { random, isTaken })` | new canonical ID; rejects reuse |
| `formatId(kind, body)` / `parseId(s)` / `isCanonicalId(s, kind?)` | format and parse; `parseId` never throws |
| `canonicalPath(id, { api })` | public path for an ID |
| `normalizeDeployment(parts)` / `parseDeploymentKey(s)` / `formatDeploymentKey(parts)` | natural keys; normalization is idempotent |
| `isNativeDeployment(key)`, `toChecksumAddress(lower)` | helpers |

`test/ids.mjs` checks the fixtures from #149, plus a property test over 5,000 generated deployments in all three chain families, compared with the deployment each was made from, and over deployments that differ in one part only: keys are injective, normalization is idempotent, and every accepted spelling of a deployment gives its one key. The test also checks this document against the library: its version, examples and listed keys.

## History

- 1.0.1: one native asset per chain is stated, and the registry enforces it (#149). No key changes. The approval that change control asks for is not recorded yet.
- 1.0.0: first version (#149).
