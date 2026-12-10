# Score-input trace (#258, with #208 and #209)

Owner: #258.

| Part | Location |
|---|---|
| Trace library | `worker/lib/chain/input-trace.js` |
| Tests | `test/input-trace.mjs` (offline; #206 simulator through the #205 adapter) |

## Trace record

`traceInput({ inputId, chainId, routed, checkpoint, readClass })` builds the record. It takes the #258 policy-router result and the #208 verified checkpoint.

| Field | Meaning |
|---|---|
| `revision_id`, `content_hash` | The routing revision that selected the source |
| `endpoint_id`, `endpoint_version`, `served_as` | Who served the read, as `primary` or `standby` |
| `fallback_reason`, `attempts[]` | Why the first choice did not serve, and every attempt made |
| `op`, `request`, `block` {number, hash} | The typed read, pinned to a block |
| `checkpoint` {number, hash} | The verified checkpoint. Published inputs must be at or below it; otherwise the record is refused with `beyond_verified_checkpoint`. |
| `value_digest` | `sha256` of the canonical value. The record never holds the raw value. |

The record holds no URL, credential or locator.

## Reconstruction

`reconstruct(record, adapters)` re-reads the input from the **same endpoint** at the recorded block, then compares:
- the block hash;
- the value digest;
- the endpoint's hash at the checkpoint.

It returns `{ reproduced, reasons[] }`. The possible reasons are:
- `value_differs`
- `block_hash_differs`
- `checkpoint_hash_differs`
- `read_failed:<code>`
- `no_adapter_for_endpoint`

## Planning views (#244)

- **`dependentsOf(records, diffContent(active, planned), { chainId })`:** the inputs served by an endpoint that a planned revision removes, or whose traffic or version it changes. Records from other chains are excluded.
- **`ownerAdapterGaps(registry, inUse)`:** for each (chain, capability), the verified endpoints from designated-owner providers and from third parties. `gap: true` means the read has no owner-node adapter yet.

## Not yet covered

- **Persistence** of trace records alongside published scores. That depends on where the score pipeline stores inputs; slot via #200.
- **Wiring** into the read path and the console (shared router and layouts, deferred).
