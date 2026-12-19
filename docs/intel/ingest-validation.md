# Intelligence ingestion: strict validation and payload limits (INT-014, #1082)

Contract: `intel-ingest-validation/1`, pinned by `tools/intel/contracts/payload-validation.v1.json` (`intel.payload-validator` in the INT-001 interface contract). Code: `tools/intel/lib/validate.js`. Tests: `test/intel-validate.mjs`, fixtures in `test/fixtures/intel/validate/`.

**Scope.** This covers the isolated internal engineering-intelligence ingestion path. It is not customer-facing, and the production Worker (`worker/`) does not import it.

Every uploaded batch is validated **before** any other step (classification, storage, queueing). One bad line rejects the whole batch, and nothing from a rejected batch is stored or processed.

## Batch format

- **Encoding:** UTF-8 JSON Lines, one JSON object per line, separated by LF. One trailing LF is allowed.
- **Refused framing:** a byte-order mark, a CR, a NUL byte, a blank line, and invalid UTF-8 (strict decoding).
- **Line 1 is the batch header.** It is `record_type: "batch"`, `schema_version: 1`, with these fields:

| Field | Type |
|---|---|
| `batch_id`, `producer` | id (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`) |
| `created_at` | UTC timestamp, `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`, a real date |
| `record_count` | integer ≥ 0, equal to the number of records that follow |
| `source_repository` | `owner/name` |
| `source_commit` | 40-hex commit id |
| `source_run_id`, `source_run_attempt` | optional positive integers (attempt at most 1000) |
| `source_workflow`, `source_artifact` | optional; the workflow name and artifact name, using INT-016's provenance patterns |

The ingestion Worker (INT-013) needs the run id, attempt, workflow and artifact to record quarantine provenance (INT-016), so it refuses a header without them. The validator keeps them optional so that other producers, such as local fixtures, do not have to invent them.

- **Every later line is a record.** It is routed on `record_type` and `schema_version` to a registered schema. `record_id` is unique within the batch.

## Limits

These are checked in this order, so a large payload is refused before it is decoded or parsed:

| Limit | Default | Hard ceiling |
|---|---|---|
| batch bytes | 1 MiB | 25 MiB (INT-006 collector `max_object_bytes`) |
| record count (excluding the header) | 2,000 | 20,000 |
| line bytes | 64 KiB | 256 KiB |
| nesting depth | 8 | 16 |
| keys per object | 64 | 256 |
| items per array | 512 | 4,096 |
| string bytes (after unescaping, UTF-8) | 8 KiB | 64 KiB |

`resolveLimits()` lets an endpoint set a limit anywhere from 1 to its hard ceiling. It refuses any value above the hard ceiling, zero, fractional values and unknown keys.

## JSON rules (stricter than `JSON.parse`)

- **Parser.** RFC 8259 grammar, using its own parser. Depth, key count, array length and string length are enforced while parsing, so a deeply nested payload cannot exhaust the stack (tested with 100,000 brackets).
- **Duplicate keys are refused.** `JSON.parse` would keep the last one, which lets two readers see different values.
- **Forbidden keys:** `__proto__`, `constructor` and `prototype` are refused. Objects are built without a prototype.
- **Numbers:** they must be finite, and integers must be within ±2^53−1.
- **Strings:** a lone surrogate (`\ud800`) is refused.
- **null:** never a value. An optional field that is unknown is left out.

## Schemas and versions

- **Descriptors.** A schema is a plain descriptor: object (closed: unknown fields are refused), array (items, maxItems), string (maxBytes, enum, pattern, format `id`/`sha256`/`sha1`/`datetime`), integer (min/max), number (finite, min/max) or boolean.
- **Registry.** `createRegistry().register(type, version, schema)` adds a record schema. The schema must declare the envelope exactly:
  - `record_type` with a single-value enum equal to the type;
  - `schema_version` with min = max = version;
  - `record_id` in `id` format.
- **Frozen registry.** A frozen registry refuses additions. Registering the same type and version twice is refused.
- **Unregistered schemas fail closed.** A type or version that is not registered is `unsupported_schema`, and so is a header with `schema_version` other than 1.
- **Provisional.** The record schemas (run, attempt, job, test, assertion, coverage, failure, provenance) belong to **INT-007 (#1075)**, which is not yet implemented. Until it lands, the registry ships empty apart from the header. The tests use a synthetic `synthetic_case/1` schema.

## Result

```js
validateBatch(bytes, { registry, limits })
// → { ok: true, header, records, bytes, contract }
// → { ok: false, error: { code, line, path }, contract }
```

- **Error fields:** `line` is 1-based; 0 means the whole batch.
- **No payload values in errors.** `path` names schema fields only. A key that came from the payload and is not a declared field name is shown as `<key>`, because it may itself be a leaked secret. No value from the payload appears in a result; the tests check every rejecting fixture for this.

### Error codes

| Code | Meaning |
|---|---|
| `not_bytes` | Input is not bytes |
| `empty_batch` | No bytes |
| `batch_too_large` / `line_too_large` / `too_many_records` | Size limits |
| `bom_not_allowed` / `cr_not_allowed` / `nul_not_allowed` / `invalid_utf8` / `blank_line` | Framing and encoding |
| `json_syntax` / `number_invalid` / `invalid_unicode` | Syntax |
| `too_deep` / `too_many_keys` / `array_too_long` / `string_too_long` | Structure limits |
| `duplicate_key` / `forbidden_key` | Key rules |
| `not_object` | A line is not a JSON object |
| `header_missing` / `second_header` / `record_count_mismatch` | Header rules |
| `unsupported_schema` | Unregistered type or version |
| `unknown_field` / `missing_field` / `wrong_type` / `value_not_allowed` / `format_mismatch` / `pattern_mismatch` / `out_of_range` | Schema violations |
| `duplicate_record_id` | Record id repeated in the batch |

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-validate.mjs
```

- **What it covers:**
  - 29 fixture files, each with its expected outcome or code, line and path;
  - the generated size cases;
  - the registry contract;
  - a no-echo check on every rejection;
  - 3,000 mutation-fuzz cases (no throw, only documented codes);
  - a check that the module imports nothing.
- **Contract drift:** the contract file's limits, hard limits, header fields and error codes must equal the module's.
- **Mutation check:** removing the duplicate-key, forbidden-key, depth, unknown-field or record-count check makes the suite fail.

## Limitations

- **Record schemas (INT-007, #1075)** are not defined here.
- **Classification and redaction (INT-015, #1083)** and **authentication (INT-013, #1081)** are separate contracts.
- **Validation does not authenticate.** The ingestion Worker (INT-013) checks the signed-request headers (INT-018) before reading the body, compares `content-length` with `maxBatchBytes` before buffering, and caps the read. The architecture (#1069) also has the processor (INT-017) validate again before redaction, so the same module and registry run on both sides.
- **Per-identity quotas** (requests and bytes per hour) are INT-006's `admitRequest`, not this module.
- **No streaming.** The batch is validated in memory, bounded by the 25 MiB hard ceiling.
