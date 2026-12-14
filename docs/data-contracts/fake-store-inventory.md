# Fake stores used by tests, and where they differ from workerd

Owner of this inventory: Session 07 (S07-N40, #196). Check: `node test/fake-store-conformance.mjs` (offline: local Miniflare, no network). Add `--json` for each step's answers.

Offline suites stand in for Cloudflare bindings with in-memory fakes. The conformance suite runs one fixed script of operations against each fake and against workerd's own binding (the reference), and pins every divergence. If a fake starts or stops diverging, the suite fails, so this page stays accurate. The suite changes no fake: each fake belongs to the suite that uses it, and that owner decides.

| Fake | Used by | Stands in for | Diverges from workerd on | Matters today? |
|---|---|---|---|---|
| `createFakeR2()` in `test/lib/fake-r2.mjs` | `evidence-store` | R2 | **create-only in both forms**: `onlyIf` is ignored and every put overwrites | No. `evidence-store` proves create-only by counting puts per key, not through R2 conditions. The adapter's real behaviour is tested in `workerd-evidence`. |
| `R2Bucket` in `test/lib/replay.mjs` | `replay` | R2 | **create-only in the `Headers` form**: `If-None-Match: *` overwrites. The object form `etagDoesNotMatch: "*"` works. | Not yet: no suite pairs it with `createR2EvidenceBucket`, which has sent the `Headers` form since #610. A suite that does would see silent overwrites. |
| Private `R2Bucket` in `test/evidence-runtime.mjs` | `evidence-runtime` | R2 | Not in the conformance run (not exported). It accepts both create-only forms. | No |
| `KV` in `test/d1.mjs` | 43 suites | KV | `list({ prefix })` ignores the prefix; `expirationTtl` below 60 is accepted (KV refuses it); no `getWithMetadata` | No Worker code calls KV `list` or `getWithMetadata` today. The TTL floor is checked statically by `workerd-runtime` (puts with a literal TTL below 60 fail it). |
| `D1` in `test/d1.mjs` (node:sqlite) | 90 suites | D1 | Compared with workerd D1 elsewhere: migrations (`workerd-runtime` group A), the `d1_statements` metering contract (group M, #485), and `batch([])`, which throws in workerd and is allowed either way by the contract. | Known deviations are listed in `docs/workerd-runtime.md`. |
| `createFakeEvidenceManifest()` in `test/lib/fake-evidence-manifest.mjs` | `evidence-store` | D1 manifest | Not compared here. `evidence-runtime` and `workerd-evidence` test the real D1 manifest. | No |

Same in every fake and in workerd: plain put, get, head, `customMetadata`, overwrite, exact bytes (including 0x00 and 0xff), missing keys returning `null`, delete, and deleting a missing key.

## What would close the gaps

These are the owners' calls; nothing here changes a fake.
- **`replay` `R2Bucket`:** also honour `onlyIf` given as `Headers` with `If-None-Match: *`, as `test/evidence-runtime.mjs`'s shim already does.
- **`fake-r2`:** honour both create-only forms, or say in its header comment that it does not.
- **KV shim:** filter `list` by prefix, and refuse `expirationTtl` below 60, before any Worker code relies on either.

When a fake is fixed, update `KNOWN` / `KNOWN_KV` in the conformance suite in the same change.
