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
 *   - Policy failures return { ok: false, reason } with a REASONS value; they never
 *     throw.
 *
 * Worker compatible: no node: imports, no network. Uses globalThis.crypto.subtle
 * and TextEncoder only. The contract is tools/intel/contracts/quarantine.v1.json;
 * test/intel-quarantine.mjs fails when the two drift.
 */

export const QUARANTINE_CONTRACT_VERSION = "1";
export const QUARANTINE_PREFIX = "quarantine/sha256/";
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB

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

export function defaultQuarantinePolicy(identity, action) {
  const role = roleOf(identity);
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
  digest: "^sha256:[0-9a-f]{64}$",
  key: "^quarantine/sha256/[0-9a-f]{64}$",
});
const RX = Object.fromEntries(Object.entries(PATTERNS).map(([k, v]) => [k, new RegExp(v)]));
const MAX_RUN_ATTEMPT = 1000;

const fail = (reason, detail) => (detail === undefined ? { ok: false, reason } : { ok: false, reason, detail });

function roleOf(identity) {
  if (typeof identity === "string") return identity;
  if (identity && typeof identity === "object" && typeof identity.role === "string") return identity.role;
  return null;
}
function idOf(identity) {
  return identity && typeof identity === "object" && typeof identity.id === "string" ? identity.id : null;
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

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/* Strict provenance validation. Returns { ok, value } with run_id as a string and
 * run_attempt as an integer, or { ok: false, reason: invalid_provenance, detail }. */
export function validateProvenance(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return fail(REASONS.INVALID_PROVENANCE, "not an object");
  for (const k of Object.keys(p)) if (!PROVENANCE_FIELDS.includes(k)) return fail(REASONS.INVALID_PROVENANCE, `unknown field ${k}`);
  for (const k of PROVENANCE_REQUIRED) if (p[k] === undefined || p[k] === null) return fail(REASONS.INVALID_PROVENANCE, `missing ${k}`);
  const v = {};
  for (const k of ["repository", "commit", "workflow", "artifact", "collector"]) {
    if (typeof p[k] !== "string" || !RX[k].test(p[k])) return fail(REASONS.INVALID_PROVENANCE, `bad ${k}`);
    v[k] = p[k];
  }
  const repoName = v.repository.split("/")[1];
  if (repoName === "." || repoName === ".." || v.repository.includes("..")) return fail(REASONS.INVALID_PROVENANCE, "bad repository");
  if (v.artifact.includes("..")) return fail(REASONS.INVALID_PROVENANCE, "bad artifact");
  if (v.workflow !== v.workflow.trim()) return fail(REASONS.INVALID_PROVENANCE, "bad workflow");
  let runId;
  if (typeof p.run_id === "number") runId = Number.isSafeInteger(p.run_id) && p.run_id > 0 ? String(p.run_id) : null;
  else if (typeof p.run_id === "string") runId = RX.run_id.test(p.run_id) ? p.run_id : null;
  if (!runId) return fail(REASONS.INVALID_PROVENANCE, "bad run_id");
  v.run_id = runId;
  if (!Number.isInteger(p.run_attempt) || p.run_attempt < 1 || p.run_attempt > MAX_RUN_ATTEMPT) return fail(REASONS.INVALID_PROVENANCE, "bad run_attempt");
  v.run_attempt = p.run_attempt;
  if (p.declared_digest !== undefined) {
    if (parseDigest(p.declared_digest) === null) return fail(REASONS.INVALID_PROVENANCE, "bad declared_digest");
    v.declared_digest = p.declared_digest;
  }
  return { ok: true, value: v };
}

/* `expect` is an optional subset of a provenance row; validated with the same rules. */
function validateExpect(e) {
  if (e === undefined || e === null) return { ok: true, value: null };
  if (typeof e !== "object" || Array.isArray(e)) return fail(REASONS.INVALID_EXPECT, "not an object");
  const keys = Object.keys(e);
  if (keys.length === 0) return fail(REASONS.INVALID_EXPECT, "empty");
  const v = {};
  for (const k of keys) {
    if (!EXPECT_FIELDS.includes(k)) return fail(REASONS.INVALID_EXPECT, `unknown field ${k}`);
    if (k === "run_attempt") {
      if (!Number.isInteger(e[k]) || e[k] < 1) return fail(REASONS.INVALID_EXPECT, "bad run_attempt");
      v[k] = e[k];
    } else if (k === "run_id") {
      const s = typeof e[k] === "number" && Number.isSafeInteger(e[k]) ? String(e[k]) : e[k];
      if (typeof s !== "string" || !RX.run_id.test(s)) return fail(REASONS.INVALID_EXPECT, "bad run_id");
      v[k] = s;
    } else {
      if (typeof e[k] !== "string" || !RX[k].test(e[k])) return fail(REASONS.INVALID_EXPECT, `bad ${k}`);
      v[k] = e[k];
    }
  }
  return { ok: true, value: v };
}

export async function provenanceId(hex, prov) {
  const tuple = [hex, ...PROVENANCE_TUPLE.map((k) => String(prov[k]))].join("\n");
  return "prov_" + (await sha256Hex(new TextEncoder().encode(tuple))).slice(0, 32);
}

/**
 * createQuarantine({ objects, manifest, authorize, now, maxBytes })
 *   objects  : { put(key, bytes, { onlyIf, sha256, customMetadata }) -> {..}|null (null = precondition failed),
 *                get(key) -> { bytes: Uint8Array, customMetadata } | null, head(key) -> { size, customMetadata } | null }
 *   manifest : { getObjectRow(digest), putObjectRow(row), listProvenance(digest), insertProvenance(row), recordIncident(row) }
 *   authorize: (identity, action) => true to allow; anything else denies. Absent = deny everything.
 *   now      : () => ISO timestamp string.
 */
export function createQuarantine({ objects, manifest, authorize, now = () => new Date().toISOString(), maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!objects || !manifest) throw new TypeError("createQuarantine requires objects and manifest adapters");

  function gate(identity, action) {
    const role = roleOf(identity);
    if (!role || !IDENTITIES.includes(role)) return fail(REASONS.DENIED, "unknown identity");
    if (identity && typeof identity === "object" && identity.id !== undefined && (typeof identity.id !== "string" || !RX.collector.test(identity.id))) {
      return fail(REASONS.INVALID_IDENTITY);
    }
    // Hard rule, independent of the injected policy: local clients never touch quarantine.
    if (LOCAL_CLIENT_IDENTITIES.includes(role)) return fail(REASONS.LOCAL_CLIENT_DENIED);
    if (typeof authorize !== "function") return fail(REASONS.DENIED, "no authorizer");
    let allowed = false;
    try { allowed = authorize(identity, action) === true; } catch { allowed = false; }
    if (!allowed) return fail(REASONS.DENIED);
    // Second hard rule: only the collector role writes, only processor/reviewer read,
    // whatever the injected policy says.
    if (!POLICY[role].includes(action)) return fail(REASONS.DENIED, "role ceiling");
    return null;
  }

  async function incident(kind, hex, detail) {
    try { await manifest.recordIncident({ kind, digest: "sha256:" + hex, key: keyFor(hex), detail, recorded_at: now() }); } catch { /* reported via result */ }
  }

  async function put({ identity, bytes, provenance } = {}) {
    const g = gate(identity, ACTIONS.WRITE);
    if (g) return g;
    const body = toBytes(bytes);
    if (!body) return fail(REASONS.INVALID_BYTES);
    if (body.byteLength > maxBytes) return fail(REASONS.TOO_LARGE, { size: body.byteLength, max: maxBytes });
    const pv = validateProvenance(provenance);
    if (!pv.ok) return pv;
    const prov = pv.value;
    const callerId = idOf(identity);
    if (callerId !== null && callerId !== prov.collector) return fail(REASONS.COLLECTOR_MISMATCH);

    const hex = await sha256Hex(body);
    const digest = "sha256:" + hex;
    if (prov.declared_digest && prov.declared_digest !== digest) return fail(REASONS.DIGEST_MISMATCH, { declared: prov.declared_digest, actual: digest });
    const key = keyFor(hex);
    const at = now();

    let created = false;
    try {
      const existing = await objects.get(key);
      if (existing) {
        const v = await verifyStored(hex, existing);
        if (v) { await incident(v.reason, hex, "existing object failed verification on put"); return v; }
      } else {
        const res = await objects.put(key, body, {
          onlyIf: { etagDoesNotMatch: "*" },
          sha256: hex,
          customMetadata: { digest, contract: QUARANTINE_CONTRACT_VERSION },
        });
        if (res === null || res === undefined) {
          // Lost a race or the store refused the create: verify whatever is there now.
          const now2 = await objects.get(key);
          if (!now2) return fail(REASONS.STORE_ERROR, "create-only put refused and no object present");
          const v = await verifyStored(hex, now2);
          if (v) { await incident(REASONS.IMMUTABLE_CONFLICT, hex, "conflicting bytes under digest key"); return fail(REASONS.IMMUTABLE_CONFLICT); }
        } else {
          created = true;
          // Read back: an adapter that ignored the condition and overwrote would show here.
          const back = await objects.get(key);
          const v = back ? await verifyStored(hex, back) : fail(REASONS.MISSING);
          if (v) { await incident(REASONS.IMMUTABLE_CONFLICT, hex, "read-back after put failed"); return fail(REASONS.IMMUTABLE_CONFLICT); }
        }
      }

      const row = await manifest.getObjectRow(digest);
      if (!row) {
        await manifest.putObjectRow({ digest, key, size: body.byteLength, contract_version: QUARANTINE_CONTRACT_VERSION, created_at: at });
      } else if (row.key !== key || row.size !== body.byteLength) {
        await incident(REASONS.TAMPERED, hex, "manifest object row disagrees with bytes");
        return fail(REASONS.TAMPERED, "manifest row");
      }

      const pid = await provenanceId(hex, prov);
      const rows = await manifest.listProvenance(digest);
      const same = rows.find((r) => r.provenance_id === pid);
      if (same) {
        const differs = ["workflow", "collector"].some((k) => same[k] !== prov[k]);
        if (differs) return fail(REASONS.PROVENANCE_CONFLICT, { provenance_id: pid });
        return { ok: true, digest, key, size: body.byteLength, created, provenance_id: pid, provenance_created: false };
      }
      await manifest.insertProvenance({
        provenance_id: pid, digest,
        repository: prov.repository, commit: prov.commit, workflow: prov.workflow,
        run_id: prov.run_id, run_attempt: prov.run_attempt, artifact: prov.artifact,
        collector: prov.collector, declared_digest: prov.declared_digest ?? null,
        contract_version: QUARANTINE_CONTRACT_VERSION, recorded_at: at,
      });
      return { ok: true, digest, key, size: body.byteLength, created, provenance_id: pid, provenance_created: true };
    } catch (e) {
      return fail(REASONS.STORE_ERROR, String(e && e.message || e));
    }
  }

  /* Returns null when stored bytes and metadata match `hex`, otherwise a failure. */
  async function verifyStored(hex, stored) {
    const meta = stored.customMetadata || {};
    const b = toBytes(stored.bytes);
    if (!b) return fail(REASONS.TAMPERED, "unreadable body");
    if ((await sha256Hex(b)) !== hex) return fail(REASONS.TAMPERED);
    if (meta.digest !== "sha256:" + hex) return fail(REASONS.METADATA_MISMATCH);
    return null;
  }

  async function read({ identity, digest, expect } = {}) {
    const g = gate(identity, ACTIONS.READ);
    if (g) return g;
    const hex = parseDigest(digest);
    if (hex === null) return fail(REASONS.INVALID_DIGEST);
    const ex = validateExpect(expect);
    if (!ex.ok) return ex;
    const key = keyFor(hex);
    try {
      const row = await manifest.getObjectRow(digest);
      const stored = await objects.get(key);
      if (!stored) return fail(row ? REASONS.MISSING : REASONS.NOT_FOUND);
      if (!row) return fail(REASONS.UNREGISTERED);
      const v = await verifyStored(hex, stored);
      if (v) { await incident(v.reason, hex, "verify-on-read failed"); return v; }
      const b = toBytes(stored.bytes);
      if (row.key !== key || row.size !== b.byteLength) {
        await incident(REASONS.TAMPERED, hex, "manifest row disagrees with stored object");
        return fail(REASONS.TAMPERED, "manifest row");
      }
      const prov = await manifest.listProvenance(digest);
      if (!prov.length) return fail(REASONS.PROVENANCE_MISMATCH, "no provenance recorded");
      if (ex.value) {
        const hit = prov.some((r) => Object.entries(ex.value).every(([k, val]) => r[k] === val));
        if (!hit) return fail(REASONS.PROVENANCE_MISMATCH);
      }
      return { ok: true, digest, key, size: b.byteLength, bytes: b.slice(), provenance: prov.map((r) => ({ ...r })) };
    } catch (e) {
      return fail(REASONS.STORE_ERROR, String(e && e.message || e));
    }
  }

  return Object.freeze({ put, read });
}

/* ---------------- adapters ---------------- */

/* Wraps a Cloudflare R2 bucket binding as the objects adapter. Create-only is
 * requested with onlyIf etagDoesNotMatch "*" and R2 verifies the body against
 * `sha256`; createQuarantine also reads back and re-hashes after every create,
 * so an adapter that ignored the condition is still caught. */
export function r2Objects(bucket) {
  return {
    async put(key, bytes, opts) { return bucket.put(key, bytes, opts); },
    async get(key) {
      const o = await bucket.get(key);
      if (!o) return null;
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
      const b = toBytes(bytes);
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
    forcePut(key, bytes, meta = {}) { store.set(key, { bytes: toBytes(bytes).slice(), customMetadata: { ...meta } }); },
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
