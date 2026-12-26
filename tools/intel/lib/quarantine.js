/* Quarantine storage and artifact provenance (INT-016, DeFiScoring/website#1084).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Position: GitHub Actions -> trusted collector -> authenticated Worker ->
 * QUARANTINE (this module) -> D1/Queues -> independent admission -> signed
 * releases -> local synchronisation.
 *
 * What it guarantees:
 *   - Objects are content addressed: key = "quarantine/sha256/<64 lowercase hex>".
 *   - Immutable by policy: an existing key is never overwritten. Writes are
 *     create-only (conditional put); a re-put of identical bytes is a no-op and
 *     different bytes can never land under an existing digest.
 *   - Every stored object carries provenance rows: repository, commit, workflow,
 *     run id, run attempt, artifact name and collector. A row is appended once per
 *     (digest, repository, commit, run_id, run_attempt, artifact) tuple.
 *   - Reads re-hash the stored bytes and check the object metadata; tampered
 *     objects are refused (bytes never returned) and recorded as incidents.
 *   - Default deny: no authorize function means nothing is allowed. Local clients
 *     (identity "sync") are refused by a hard rule even when an injected policy
 *     would allow them.
 *   - Callers present an identity object { role, id }; a write's provenance.collector
 *     must equal id. The injected authorize must bind role and id to the authenticated
 *     principal (see docs/intel/quarantine.md, Access).
 *   - Caller input (identity, provenance, expect) is snapshotted once from own data
 *     properties; bytes are copied once. Validation, hashing and storage use only
 *     the snapshot/copy, so getters, Proxies and later mutation cannot change them.
 *   - put and read never throw: every outcome is { ok: true, ... } or
 *     { ok: false, reason[, detail] } with a REASONS value. Adapter error text is
 *     never returned (store_error detail is fixed; raw errors go to `log`).
 *
 * Worker compatible: no node: imports, no network. Uses globalThis.crypto.subtle
 * and TextEncoder only. The contract is tools/intel/contracts/quarantine.v1.json;
 * test/intel-quarantine.mjs fails when the two drift.
 */

export const QUARANTINE_CONTRACT_VERSION = "1";
export const QUARANTINE_PREFIX = "quarantine/sha256/";
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB
/* createQuarantine refuses a maxBytes above this (constructor misconfiguration). */
export const MAX_BYTES_HARD_CAP = 512 * 1024 * 1024; // 512 MiB

export const REASONS = Object.freeze({
  DENIED: "denied",
  LOCAL_CLIENT_DENIED: "local_client_denied",
  INVALID_IDENTITY: "invalid_identity",
  INVALID_PROVENANCE: "invalid_provenance",
  INVALID_BYTES: "invalid_bytes",
  INVALID_DIGEST: "invalid_digest",
  INVALID_EXPECT: "invalid_expect",
  TOO_LARGE: "too_large",
  DIGEST_MISMATCH: "digest_mismatch",
  COLLECTOR_MISMATCH: "collector_mismatch",
  IMMUTABLE_CONFLICT: "immutable_conflict",
  PROVENANCE_CONFLICT: "provenance_conflict",
  NOT_FOUND: "not_found",
  MISSING: "missing",
  UNREGISTERED: "unregistered",
  TAMPERED: "tampered",
  METADATA_MISMATCH: "metadata_mismatch",
  PROVENANCE_MISMATCH: "provenance_mismatch",
  STORE_ERROR: "store_error",
});

/* Fixed store_error details. Adapter error text is never returned to the caller;
 * pass `log` to createQuarantine to see the raw error. */
export const STORE_ERROR_DETAILS = Object.freeze({ ADAPTER: "adapter_error", CLOCK: "clock_error", CREATE_REFUSED: "create_refused", INTERNAL: "internal_error" });

/* Reasons that write a quarantine_incidents row (no bytes are ever recorded). */
export const INCIDENT_REASONS = Object.freeze([
  "digest_mismatch", "collector_mismatch", "immutable_conflict", "missing", "unregistered", "tampered", "metadata_mismatch",
]);

export const IDENTITIES = Object.freeze(["collector", "processor", "reviewer", "release", "sync"]);
export const LOCAL_CLIENT_IDENTITIES = Object.freeze(["sync"]);
export const ACTIONS = Object.freeze({ WRITE: "quarantine.write", READ: "quarantine.read" });

/* Built-in least-privilege map. release and sync get nothing. */
export const POLICY = Object.freeze({
  collector: Object.freeze(["quarantine.write"]),
  processor: Object.freeze(["quarantine.read"]),
  reviewer: Object.freeze(["quarantine.read"]),
  release: Object.freeze([]),
  sync: Object.freeze([]),
});

/* Identity shape, for both put and read: a plain object { role, id, ...extra } whose
 * properties are own, enumerable data properties. role is one of IDENTITIES, id
 * matches PATTERNS.identity_id. Extra keys (e.g. a credential reference for the
 * authorizer) are allowed and passed through in the frozen snapshot. */
export const IDENTITY_REQUIRED = Object.freeze(["role", "id"]);

export function defaultQuarantinePolicy(identity, action) {
  const role = identity && typeof identity === "object" && typeof identity.role === "string" ? identity.role : null;
  if (!role || !Object.prototype.hasOwnProperty.call(POLICY, role)) return false;
  return POLICY[role].includes(action);
}

/* Provenance contract. Field order is the canonical order. */
export const PROVENANCE_FIELDS = Object.freeze(["repository", "commit", "workflow", "run_id", "run_attempt", "artifact", "collector", "declared_digest"]);
export const PROVENANCE_REQUIRED = Object.freeze(["repository", "commit", "workflow", "run_id", "run_attempt", "artifact", "collector"]);
/* The tuple that makes one provenance row distinct. */
export const PROVENANCE_TUPLE = Object.freeze(["repository", "commit", "run_id", "run_attempt", "artifact"]);
/* Fields a reader may put in `expect`. */
export const EXPECT_FIELDS = Object.freeze(["repository", "commit", "workflow", "run_id", "run_attempt", "artifact", "collector"]);

export const PATTERNS = Object.freeze({
  repository: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9_.-]{1,100}$",
  commit: "^[0-9a-f]{40}$",
  workflow: "^[A-Za-z0-9 _./()-]{1,200}$",
  run_id: "^[1-9][0-9]{0,19}$",
  artifact: "^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$",
  collector: "^[a-z0-9][a-z0-9_.-]{0,63}$",
  identity_id: "^[a-z0-9][a-z0-9_.-]{0,63}$",
  digest: "^sha256:[0-9a-f]{64}$",
  key: "^quarantine/sha256/[0-9a-f]{64}$",
});
const RX = Object.fromEntries(Object.entries(PATTERNS).map(([k, v]) => [k, new RegExp(v)]));
const MAX_RUN_ATTEMPT = 1000;
// C0 controls, DEL and C1 controls. No provenance or identity string may contain one.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason, detail) => (detail === undefined ? { ok: false, reason } : { ok: false, reason, detail });

/* Reads every own property of `value` exactly once and returns a frozen,
 * null-prototype copy, or null. Refuses anything that is not a plain object
 * (arrays, class instances, typed arrays), symbol keys, non-enumerable keys and
 * accessor (getter/setter) properties. Inherited properties are never read, so a
 * polluted Object.prototype cannot supply a field. Proxy traps that throw yield
 * null. Callers validate only the returned snapshot. */
export function snapshotPlain(value) {
  try {
    if (value === null || typeof value !== "object") return null;
    if (Array.isArray(value)) return null;
    const proto = Reflect.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const out = Object.create(null);
    for (const k of Reflect.ownKeys(value)) {
      if (typeof k !== "string") return null;
      const d = Reflect.getOwnPropertyDescriptor(value, k);
      if (!d || !d.enumerable || !Object.prototype.hasOwnProperty.call(d, "value")) return null;
      out[k] = d.value;
    }
    return Object.freeze(out);
  } catch {
    return null;
  }
}

export function keyFor(hex) {
  return QUARANTINE_PREFIX + hex;
}

export function parseDigest(digest) {
  if (typeof digest !== "string" || !RX.digest.test(digest)) return null;
  return digest.slice(7);
}

export async function sha256Hex(bytes) {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  let out = "";
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, "0");
  return out;
}

/* Intrinsics captured at load, so a caller-supplied object cannot redirect them.
 * Copies are made with a fresh Uint8Array and %TypedArray%.prototype.set, which
 * never consult Symbol.species (ArrayBuffer.prototype.slice does). */
const TA_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const taTag = Object.getOwnPropertyDescriptor(TA_PROTO, Symbol.toStringTag).get;
const taBuffer = Object.getOwnPropertyDescriptor(TA_PROTO, "buffer").get;
const taLength = Object.getOwnPropertyDescriptor(TA_PROTO, "length").get;
const taSet = TA_PROTO.set;
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const sabByteLength = typeof SharedArrayBuffer === "function"
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength").get : null;

function isShared(buf) {
  if (!sabByteLength) return false;
  try { sabByteLength.call(buf); return true; } catch { return false; }
}

/* Returns a fresh Uint8Array copy (own, non-shared ArrayBuffer) of a Uint8Array
 * or ArrayBuffer, or null. The input is read exactly once; later mutation of the
 * caller's buffer cannot affect the copy. SharedArrayBuffer-backed input, other
 * typed arrays, detached buffers, look-alike objects and Proxies are refused. */
export function copyBytes(value) {
  try {
    let src;
    if (taTag.call(value) === "Uint8Array") {
      if (isShared(taBuffer.call(value))) return null;
      src = value;
    } else {
      abByteLength.call(value); // throws unless a real, non-shared ArrayBuffer
      src = new Uint8Array(value);
    }
    const out = new Uint8Array(taLength.call(src));
    taSet.call(out, src);
    return out;
  } catch {
    return null;
  }
}

function cleanString(v) {
  return typeof v === "string" && !CONTROL.test(v);
}

/* Strict provenance validation over a one-time snapshot of the input. Returns
 * { ok, value } with run_id as a string and run_attempt as an integer, or
 * { ok: false, reason: invalid_provenance, detail }. */
export function validateProvenance(input) {
  const p = snapshotPlain(input);
  if (!p) return fail(REASONS.INVALID_PROVENANCE, "not a plain object with own data properties");
  for (const k of Object.keys(p)) if (!PROVENANCE_FIELDS.includes(k)) return fail(REASONS.INVALID_PROVENANCE, "unknown field");
  for (const k of PROVENANCE_REQUIRED) if (p[k] === undefined || p[k] === null) return fail(REASONS.INVALID_PROVENANCE, `missing ${k}`);
  const v = Object.create(null);
  for (const k of ["repository", "commit", "workflow", "artifact", "collector"]) {
    if (!cleanString(p[k]) || !RX[k].test(p[k])) return fail(REASONS.INVALID_PROVENANCE, `bad ${k}`);
    v[k] = p[k];
  }
  const repoName = v.repository.split("/")[1];
  if (repoName === "." || repoName === ".." || v.repository.includes("..")) return fail(REASONS.INVALID_PROVENANCE, "bad repository");
  if (v.artifact.includes("..")) return fail(REASONS.INVALID_PROVENANCE, "bad artifact");
  if (v.workflow !== v.workflow.trim()) return fail(REASONS.INVALID_PROVENANCE, "bad workflow");
  let runId = null;
  if (typeof p.run_id === "number") runId = Number.isSafeInteger(p.run_id) && p.run_id > 0 ? String(p.run_id) : null;
  else if (cleanString(p.run_id)) runId = RX.run_id.test(p.run_id) ? p.run_id : null;
  if (!runId) return fail(REASONS.INVALID_PROVENANCE, "bad run_id");
  v.run_id = runId;
  if (!Number.isInteger(p.run_attempt) || p.run_attempt < 1 || p.run_attempt > MAX_RUN_ATTEMPT) return fail(REASONS.INVALID_PROVENANCE, "bad run_attempt");
  v.run_attempt = p.run_attempt;
  if (p.declared_digest !== undefined) {
    if (parseDigest(p.declared_digest) === null) return fail(REASONS.INVALID_PROVENANCE, "bad declared_digest");
    v.declared_digest = p.declared_digest;
  }
  return { ok: true, value: Object.freeze(v) };
}

/* `expect` is an optional subset of a provenance row; snapshotted and validated
 * with the same rules. */
function validateExpect(e) {
  if (e === undefined || e === null) return { ok: true, value: null };
  const s = snapshotPlain(e);
  if (!s) return fail(REASONS.INVALID_EXPECT, "not a plain object with own data properties");
  const keys = Object.keys(s);
  if (keys.length === 0) return fail(REASONS.INVALID_EXPECT, "empty");
  const v = Object.create(null);
  for (const k of keys) {
    if (!EXPECT_FIELDS.includes(k)) return fail(REASONS.INVALID_EXPECT, "unknown field");
    if (k === "run_attempt") {
      if (!Number.isInteger(s[k]) || s[k] < 1) return fail(REASONS.INVALID_EXPECT, "bad run_attempt");
      v[k] = s[k];
    } else if (k === "run_id") {
      const r = typeof s[k] === "number" && Number.isSafeInteger(s[k]) ? String(s[k]) : s[k];
      if (!cleanString(r) || !RX.run_id.test(r)) return fail(REASONS.INVALID_EXPECT, "bad run_id");
      v[k] = r;
    } else {
      if (!cleanString(s[k]) || !RX[k].test(s[k])) return fail(REASONS.INVALID_EXPECT, `bad ${k}`);
      v[k] = s[k];
    }
  }
  return { ok: true, value: Object.freeze(v) };
}

/* prov_ + first 32 hex of sha256(JSON.stringify([hex, repository, commit, run_id,
 * run_attempt, artifact])). JSON array encoding is unambiguous whatever the field
 * contents; validated fields also cannot contain control characters. */
export async function provenanceId(hex, prov) {
  const tuple = JSON.stringify([hex, ...PROVENANCE_TUPLE.map((k) => prov[k])]);
  return "prov_" + (await sha256Hex(new TextEncoder().encode(tuple))).slice(0, 32);
}

class ClockError extends Error {}

/**
 * createQuarantine({ objects, manifest, authorize, now, maxBytes, log })
 *   objects  : { put(key, bytes, { onlyIf, sha256, customMetadata }) -> {..}|null (null = precondition failed),
 *                get(key) -> { bytes: Uint8Array, customMetadata } | null, head(key) -> { size, customMetadata } | null }
 *   manifest : { getObjectRow(digest), putObjectRow(row), listProvenance(digest), insertProvenance(row), recordIncident(row) }
 *   authorize: (identitySnapshot, action) => true to allow; anything else denies. Absent = deny everything.
 *              It receives a frozen snapshot of the identity and MUST check that the declared
 *              role (and id) belong to the authenticated principal: the role ceiling and the
 *              sync hard rule are applied to the declared role.
 *   now      : () => ISO timestamp string.
 *   maxBytes : safe integer, 1 .. MAX_BYTES_HARD_CAP (default DEFAULT_MAX_BYTES).
 *   log      : optional ({ event, op, error }) => void; receives raw adapter errors. Its own
 *              failures are ignored.
 * Throws (TypeError/RangeError) only for constructor misconfiguration. put and read never
 * throw and never reject: every outcome is { ok: true, ... } or { ok: false, reason[, detail] }.
 */
export function createQuarantine({ objects, manifest, authorize, now = () => new Date().toISOString(), maxBytes = DEFAULT_MAX_BYTES, log } = {}) {
  if (!objects || !manifest) throw new TypeError("createQuarantine requires objects and manifest adapters");
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_BYTES_HARD_CAP) {
    throw new RangeError(`createQuarantine maxBytes must be an integer from 1 to ${MAX_BYTES_HARD_CAP}`);
  }
  if (typeof now !== "function") throw new TypeError("createQuarantine now must be a function");
  if (log !== undefined && typeof log !== "function") throw new TypeError("createQuarantine log must be a function");

  function report(op, error) {
    if (!log) return;
    try { log({ event: "store_error", op, error }); } catch { /* logging never affects the result */ }
  }

  function stamp() {
    let t;
    try { t = now(); } catch (e) { throw new ClockError("clock", { cause: e }); }
    if (typeof t !== "string" || t.length === 0) throw new ClockError("clock");
    return t;
  }

  function storeError(op, e) {
    report(op, e instanceof ClockError ? e.cause ?? e : e);
    return fail(REASONS.STORE_ERROR, e instanceof ClockError ? STORE_ERROR_DETAILS.CLOCK : STORE_ERROR_DETAILS.ADAPTER);
  }

  /* Returns { id: frozen snapshot } or a failure. */
  function gate(identity, action) {
    const snap = snapshotPlain(identity);
    if (!snap) return fail(REASONS.INVALID_IDENTITY, "identity must be a plain object { role, id }");
    const role = snap.role;
    if (typeof role !== "string" || !IDENTITIES.includes(role)) return fail(REASONS.DENIED, "unknown identity");
    // Hard rule, independent of the injected policy: local clients never touch quarantine.
    if (LOCAL_CLIENT_IDENTITIES.includes(role)) return fail(REASONS.LOCAL_CLIENT_DENIED);
    if (!cleanString(snap.id) || !RX.identity_id.test(snap.id)) return fail(REASONS.INVALID_IDENTITY, "bad id");
    if (typeof authorize !== "function") return fail(REASONS.DENIED, "no authorizer");
    let allowed = false;
    try { allowed = authorize(snap, action) === true; } catch { allowed = false; }
    if (!allowed) return fail(REASONS.DENIED);
    // Second hard rule: only the collector role writes, only processor/reviewer read,
    // whatever the injected policy says.
    if (!POLICY[role].includes(action)) return fail(REASONS.DENIED, "role ceiling");
    return { id: snap };
  }

  async function incident(kind, hex, detail) {
    try {
      await manifest.recordIncident({ kind, digest: "sha256:" + hex, key: keyFor(hex), detail, recorded_at: stamp() });
    } catch (e) { report("recordIncident", e); }
  }

  /* Reads `stored` once. Returns { bytes } (a private copy) when the copy hashes
   * to `hex` and the metadata digest matches, otherwise { fail }. */
  async function verifyStored(hex, stored) {
    let raw, metaDigest;
    try {
      raw = stored.bytes;
      const meta = stored.customMetadata;
      metaDigest = meta && typeof meta === "object" ? meta.digest : undefined;
    } catch { return { fail: fail(REASONS.TAMPERED, "unreadable object") }; }
    const b = copyBytes(raw);
    if (!b) return { fail: fail(REASONS.TAMPERED, "unreadable body") };
    if ((await sha256Hex(b)) !== hex) return { fail: fail(REASONS.TAMPERED) };
    if (metaDigest !== "sha256:" + hex) return { fail: fail(REASONS.METADATA_MISMATCH) };
    return { bytes: b };
  }

  /* Provenance row insert with UNIQUE-race handling: a concurrent insert of the
   * same tuple (D1 "UNIQUE constraint failed") is resolved by re-reading. */
  async function recordProvenance(digest, pid, prov, at) {
    const decide = (same) => {
      if (["workflow", "collector"].some((k) => same[k] !== prov[k])) return fail(REASONS.PROVENANCE_CONFLICT, { provenance_id: pid });
      return { created: false };
    };
    const rows = await manifest.listProvenance(digest);
    const same = rows.find((r) => r.provenance_id === pid);
    if (same) return decide(same);
    try {
      await manifest.insertProvenance({
        provenance_id: pid, digest,
        repository: prov.repository, commit: prov.commit, workflow: prov.workflow,
        run_id: prov.run_id, run_attempt: prov.run_attempt, artifact: prov.artifact,
        collector: prov.collector, declared_digest: prov.declared_digest ?? null,
        contract_version: QUARANTINE_CONTRACT_VERSION, recorded_at: at,
      });
      return { created: true };
    } catch (e) {
      const again = (await manifest.listProvenance(digest)).find((r) => r.provenance_id === pid);
      if (again) return decide(again);
      throw e;
    }
  }

  async function ensureObjectRow(hex, digest, key, size, at) {
    const check = (row) => (row.key !== key || row.size !== size ? "mismatch" : null);
    const row = await manifest.getObjectRow(digest);
    if (row) return check(row);
    try {
      await manifest.putObjectRow({ digest, key, size, contract_version: QUARANTINE_CONTRACT_VERSION, created_at: at });
      return null;
    } catch (e) {
      const again = await manifest.getObjectRow(digest);
      if (again) return check(again);
      throw e;
    }
  }

  async function putInner(args) {
    const { identity, bytes, provenance } = args ?? {};
    const g = gate(identity, ACTIONS.WRITE);
    if (!g.id) return g;
    const callerId = g.id.id;
    // Copy the caller's buffer once; everything below uses only this copy.
    const body = copyBytes(bytes);
    if (!body) return fail(REASONS.INVALID_BYTES);
    if (body.byteLength > maxBytes) return fail(REASONS.TOO_LARGE, { size: body.byteLength, max: maxBytes });
    const pv = validateProvenance(provenance);
    if (!pv.ok) return pv;
    const prov = pv.value;

    const hex = await sha256Hex(body);
    const digest = "sha256:" + hex;
    if (callerId !== prov.collector) {
      await incident(REASONS.COLLECTOR_MISMATCH, hex, "provenance.collector differs from the caller identity id");
      return fail(REASONS.COLLECTOR_MISMATCH);
    }
    if (prov.declared_digest && prov.declared_digest !== digest) {
      await incident(REASONS.DIGEST_MISMATCH, hex, "declared digest differs from computed digest");
      return fail(REASONS.DIGEST_MISMATCH, { declared: prov.declared_digest, actual: digest });
    }
    const key = keyFor(hex);

    try {
      const at = stamp();
      let created = false;
      const existing = await objects.get(key);
      if (existing) {
        const v = await verifyStored(hex, existing);
        if (v.fail) { await incident(v.fail.reason, hex, "existing object failed verification on put"); return v.fail; }
      } else {
        const res = await objects.put(key, body, {
          onlyIf: { etagDoesNotMatch: "*" },
          sha256: hex,
          customMetadata: { digest, contract: QUARANTINE_CONTRACT_VERSION },
        });
        if (res === null || res === undefined) {
          // Lost a race or the store refused the create: verify whatever is there now.
          const now2 = await objects.get(key);
          if (!now2) return fail(REASONS.STORE_ERROR, STORE_ERROR_DETAILS.CREATE_REFUSED);
          const v = await verifyStored(hex, now2);
          if (v.fail) { await incident(REASONS.IMMUTABLE_CONFLICT, hex, "conflicting bytes under digest key"); return fail(REASONS.IMMUTABLE_CONFLICT); }
        } else {
          created = true;
          // Read back: an adapter that ignored the condition and overwrote would show here.
          const back = await objects.get(key);
          const v = back ? await verifyStored(hex, back) : { fail: fail(REASONS.MISSING) };
          if (v.fail) { await incident(REASONS.IMMUTABLE_CONFLICT, hex, "read-back after put failed"); return fail(REASONS.IMMUTABLE_CONFLICT); }
        }
      }

      if (await ensureObjectRow(hex, digest, key, body.byteLength, at)) {
        await incident(REASONS.TAMPERED, hex, "manifest object row disagrees with bytes");
        return fail(REASONS.TAMPERED, "manifest row");
      }

      const pid = await provenanceId(hex, prov);
      const pr = await recordProvenance(digest, pid, prov, at);
      if (pr.ok === false) return pr;
      return { ok: true, digest, key, size: body.byteLength, created, provenance_id: pid, provenance_created: pr.created };
    } catch (e) {
      return storeError("put", e);
    }
  }

  async function readInner(args) {
    const { identity, digest, expect } = args ?? {};
    const g = gate(identity, ACTIONS.READ);
    if (!g.id) return g;
    const hex = parseDigest(digest);
    if (hex === null) return fail(REASONS.INVALID_DIGEST);
    const ex = validateExpect(expect);
    if (!ex.ok) return ex;
    const key = keyFor(hex);
    try {
      const row = await manifest.getObjectRow(digest);
      const stored = await objects.get(key);
      if (!stored) {
        if (!row) return fail(REASONS.NOT_FOUND);
        await incident(REASONS.MISSING, hex, "manifest row present, object absent");
        return fail(REASONS.MISSING);
      }
      if (!row) {
        await incident(REASONS.UNREGISTERED, hex, "object present without a manifest row");
        return fail(REASONS.UNREGISTERED);
      }
      // One copy of the stored bytes: hashed, checked and returned. Never re-read.
      const v = await verifyStored(hex, stored);
      if (v.fail) { await incident(v.fail.reason, hex, "verify-on-read failed"); return v.fail; }
      const b = v.bytes;
      if (row.key !== key || row.size !== b.byteLength) {
        await incident(REASONS.TAMPERED, hex, "manifest row disagrees with stored object");
        return fail(REASONS.TAMPERED, "manifest row");
      }
      const prov = await manifest.listProvenance(digest);
      if (!prov.length) return fail(REASONS.PROVENANCE_MISMATCH, "no provenance recorded");
      if (ex.value) {
        const want = Object.entries(ex.value);
        const hit = prov.some((r) => want.every(([k, val]) => r[k] === val));
        if (!hit) return fail(REASONS.PROVENANCE_MISMATCH);
      }
      return { ok: true, digest, key, size: b.byteLength, bytes: b, provenance: prov.map((r) => ({ ...r })) };
    } catch (e) {
      return storeError("read", e);
    }
  }

  /* Outer guards: whatever happens inside (hostile arguments, crypto failure),
   * the caller gets a result object, never an exception or rejection. */
  async function put(args) {
    try { return await putInner(args); } catch (e) { report("put", e); return fail(REASONS.STORE_ERROR, STORE_ERROR_DETAILS.INTERNAL); }
  }
  async function read(args) {
    try { return await readInner(args); } catch (e) { report("read", e); return fail(REASONS.STORE_ERROR, STORE_ERROR_DETAILS.INTERNAL); }
  }

  return Object.freeze({ put, read });
}

/* ---------------- adapters ---------------- */

/* Wraps a Cloudflare R2 bucket binding as the objects adapter. Create-only is
 * requested with onlyIf etagDoesNotMatch "*" and R2 verifies the body against
 * `sha256`; createQuarantine also reads back and re-hashes after every create,
 * so an adapter that ignored the condition is still caught. */
export function r2Objects(bucket, { maxBytes = Infinity } = {}) {
  return {
    async put(key, bytes, opts) { return bucket.put(key, bytes, opts); },
    async get(key) {
      const o = await bucket.get(key);
      if (!o) return null;
      // Never read into memory what cannot be a stored batch.
      if (o.size > maxBytes) throw new Error("object too large");
      return { bytes: new Uint8Array(await o.arrayBuffer()), customMetadata: o.customMetadata || {} };
    },
    async head(key) { const h = await bucket.head(key); return h ? { size: h.size, customMetadata: h.customMetadata || {} } : null; },
  };
}

/* In-memory objects adapter for tests and local emulation. Honours the create-only
 * condition like R2 (returns null when the key exists). Test hooks: tamper(key, fn),
 * setMetadata(key, meta), remove(key), forcePut(key, bytes, meta) (simulates an
 * out-of-band overwrite), ignoreConditions(bool) (simulates a broken adapter). */
export function memoryObjects() {
  const store = new Map();
  let ignore = false;
  const puts = [];
  return {
    async put(key, bytes, opts = {}) {
      const b = copyBytes(bytes);
      if (!b) throw new TypeError("memoryObjects.put: bytes must be a Uint8Array or ArrayBuffer");
      puts.push(key);
      const createOnly = opts.onlyIf && opts.onlyIf.etagDoesNotMatch === "*";
      if (createOnly && store.has(key) && !ignore) return null;
      if (opts.sha256 && (await sha256Hex(b)) !== opts.sha256) throw new Error("sha256 precondition failed");
      store.set(key, { bytes: b.slice(), customMetadata: { ...(opts.customMetadata || {}) } });
      return { key, size: b.byteLength };
    },
    async get(key) {
      const o = store.get(key);
      return o ? { bytes: o.bytes.slice(), customMetadata: { ...o.customMetadata } } : null;
    },
    async head(key) {
      const o = store.get(key);
      return o ? { size: o.bytes.byteLength, customMetadata: { ...o.customMetadata } } : null;
    },
    tamper(key, fn) { const o = store.get(key); if (o) o.bytes = fn(o.bytes.slice()); },
    setMetadata(key, meta) { const o = store.get(key); if (o) o.customMetadata = { ...meta }; },
    remove(key) { store.delete(key); },
    forcePut(key, bytes, meta = {}) { store.set(key, { bytes: copyBytes(bytes), customMetadata: { ...meta } }); },
    ignoreConditions(v = true) { ignore = v; },
    keys() { return [...store.keys()].sort(); },
    puts,
  };
}

/* In-memory manifest adapter. The D1 implementation (INT-019, #1087) maps to:
 *   quarantine_objects(digest TEXT PRIMARY KEY, key TEXT UNIQUE, size INTEGER,
 *                      contract_version TEXT, created_at TEXT)
 *   quarantine_provenance(provenance_id TEXT PRIMARY KEY, digest TEXT REFERENCES quarantine_objects,
 *                      repository, commit_sha, workflow, run_id TEXT, run_attempt INTEGER,
 *                      artifact, collector, declared_digest, contract_version, recorded_at,
 *                      UNIQUE(digest, repository, commit_sha, run_id, run_attempt, artifact))
 *   quarantine_incidents(id INTEGER PRIMARY KEY, kind, digest, key, detail, recorded_at)
 * All three tables are append-only (no UPDATE/DELETE grants for the Worker). */
export function memoryManifest() {
  const objectsT = new Map();
  const prov = [];
  const incidents = [];
  return {
    async getObjectRow(digest) { const r = objectsT.get(digest); return r ? { ...r } : null; },
    async putObjectRow(row) {
      if (objectsT.has(row.digest)) throw new Error("UNIQUE constraint failed: quarantine_objects.digest");
      objectsT.set(row.digest, { ...row });
    },
    async listProvenance(digest) { return prov.filter((r) => r.digest === digest).map((r) => ({ ...r })); },
    async insertProvenance(row) {
      if (prov.some((r) => r.provenance_id === row.provenance_id)) throw new Error("UNIQUE constraint failed: quarantine_provenance.provenance_id");
      prov.push({ ...row });
    },
    async recordIncident(row) { incidents.push({ ...row }); },
    incidents() { return incidents.map((r) => ({ ...r })); },
    allProvenance() { return prov.map((r) => ({ ...r })); },
    objectRows() { return [...objectsT.values()].map((r) => ({ ...r })); },
    setObjectRow(row) { objectsT.set(row.digest, { ...row }); },
  };
}
