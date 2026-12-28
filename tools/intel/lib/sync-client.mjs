/* Authenticated local synchronization client (INT-028, DeFiScoring/website#1096).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Position: ... independent admission -> signed release manifests (INT-027)
 * -> THIS CLIENT on an engineer's machine (identity "sync", grants
 * release.read and revocation.read only).
 *
 * What it guarantees (contract: tools/intel/contracts/sync-client.v1.json):
 *   - Read-only. It fetches the latest signed manifest, then each object it
 *     lists. It never writes to the release channel.
 *   - Verify before use. The envelope signature (Ed25519, identity "release",
 *     key active or retiring and inside its window) is checked first, then the
 *     manifest's shape, channel, expiry and generation, then the size and
 *     SHA-256 of every object, then each object's record shape. Unknown
 *     fields are refused, not ignored.
 *   - No rollback, no equivocation. The high-water mark is the highest
 *     generation whose signed manifest has been verified (raised before its
 *     objects are fetched, so a blocked download cannot be followed by an
 *     older release). A lower generation is refused; the same generation with
 *     a different manifest digest is refused; a manifest whose `previous`
 *     names the high-water generation must name its digest too.
 *   - One sync at a time. An exclusive lock file guards each run (a lock whose
 *     process is gone is taken over), and state.json is re-read and compared
 *     right before the pointer is replaced.
 *   - A missing state.json next to stored generations is refused
 *     (state-missing), never treated as a fresh client; recoverState()
 *     rebuilds the floor from the stored signed manifests.
 *   - Atomic activation. A generation is staged in its own directory, renamed
 *     into generations/, and only then is state.json replaced by one atomic
 *     rename. A crash at any step leaves the previous generation active; the
 *     next run removes the leftover staging directory.
 *   - Offline last-known-good. When the channel cannot be reached, the active
 *     generation keeps serving until its manifest expires; after that the
 *     client fails closed (no retrieval).
 *   - Re-verified on open. Opening the active generation re-checks the
 *     signature, the expiry and every object digest, and rebuilds the index;
 *     a local change to any file makes the store "tampered" (no retrieval).
 *   - Time only moves forward. The latest time seen is kept in clock.json; a
 *     clock further behind it than clock_skew_s is refused (clock-behind), or
 *     setting it back would revive an expired release or notice.
 *   - The bearer token is passed in at run time (from INTEL_SYNC_TOKEN) and is
 *     never written to disk, logged or returned in an error.
 *   - sync() never throws (except a simulated crash in tests); it returns
 *     { ok, outcome, reason?, generation? }.
 *
 * Revocation (INT-029, #1097) is applied by tools/intel/lib/revocation.mjs
 * through the `revocation` option (revocationHooks): the signed notice is
 * fetched, verified and applied before any manifest; retrieval filters
 * revoked records and their dependents; a stale or revoked client fails closed.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { verifyEnvelope, sha256Hex, canonicalJson, REASONS as ENVELOPE_REASONS } from "./signed-envelope.mjs";

export const SYNC_CONTRACT_VERSION = 1;
export const MANIFEST_SCHEMA = "intel.release-manifest";
export const MANIFEST_VERSION = 1;
export const MANIFEST_PAYLOAD_TYPE = "intel.release-manifest.v1";
export const RECORD_SCHEMA = "intel.knowledge-record";
export const RECORD_VERSION = 1;
export const RECORD_CLASS = "admitted-knowledge";
export const STATE_SCHEMA = "intel.sync-state";

export const PATHS = Object.freeze({
  manifest: "manifests/latest",
  object: (hex) => `objects/sha256/${hex}`,
  revocation: "revocations/latest",
});

export const MANIFEST_FIELDS = Object.freeze(["channel", "created_at", "expires_at", "generation", "objects", "previous", "record_schema", "release_id", "schema", "version"]);
export const OBJECT_FIELDS = Object.freeze(["admission", "class", "digest", "record_id", "size"]);
export const ADMISSION_FIELDS = Object.freeze(["candidate_id", "decision_id"]);
export const RECORD_FIELDS = Object.freeze(["class", "data", "depends_on", "evidence", "kind", "provenance", "record_id", "schema", "title", "version"]);

export const POLICY_DEFAULTS = Object.freeze({
  max_manifest_bytes: 1024 * 1024,
  max_object_bytes: 256 * 1024,
  max_objects: 5000,
  max_total_bytes: 64 * 1024 * 1024,
  max_validity_s: 30 * 86400,
  clock_skew_s: 300,
  retain_generations: 3,
});
export const POLICY_CAPS = Object.freeze({
  max_manifest_bytes: 4 * 1024 * 1024,
  max_object_bytes: 4 * 1024 * 1024,
  max_objects: 50000,
  max_total_bytes: 512 * 1024 * 1024,
  max_validity_s: 90 * 86400,
  clock_skew_s: 900,
  retain_generations: 10,
});

export const REASONS = Object.freeze({
  ...ENVELOPE_REASONS,
  TRANSPORT_UNAVAILABLE: "transport-unavailable",
  UNAUTHORIZED: "unauthorized",
  NOT_FOUND: "not-found",
  HTTP_ERROR: "http-error",
  REDIRECT_REFUSED: "redirect-refused",
  RESPONSE_OVERSIZED: "response-oversized",
  MANIFEST_MALFORMED: "manifest-malformed",
  MANIFEST_WRONG_CHANNEL: "manifest-wrong-channel",
  MANIFEST_EXPIRED: "manifest-expired",
  MANIFEST_NOT_YET_VALID: "manifest-not-yet-valid",
  MANIFEST_VALIDITY_TOO_LONG: "manifest-validity-too-long",
  MANIFEST_LIMITS: "manifest-over-limits",
  ROLLBACK: "rollback-refused",
  EQUIVOCATION: "equivocation",
  CHAIN_MISMATCH: "chain-mismatch",
  OBJECT_SIZE: "object-size-mismatch",
  OBJECT_DIGEST: "object-digest-mismatch",
  RECORD_MALFORMED: "record-malformed",
  RECORD_MISMATCH: "record-manifest-mismatch",
  STATE_CORRUPT: "state-corrupt",
  STATE_MISSING: "state-missing",
  CLOCK_BEHIND: "clock-behind",
  SYNC_IN_PROGRESS: "sync-in-progress",
  CONCURRENT_UPDATE: "concurrent-update",
  STORE_ERROR: "store-error",
  TAMPERED: "local-tampered",
  NO_GENERATION: "no-generation",
  REVOKED: "revoked",
  STALE: "stale",
});

export const OUTCOMES = Object.freeze({ ACTIVATED: "activated", UNCHANGED: "unchanged", OFFLINE: "offline", REFUSED: "refused" });

/** Steps of one sync, in order. Tests inject a crash before each one. */
export const STEPS = Object.freeze(["fetch-revocation", "apply-revocation", "fetch-manifest", "verify-manifest", "fetch-objects", "write-staging", "promote-generation", "write-pointer", "cleanup"]);

export class SimulatedCrash extends Error {
  constructor(step) { super(`simulated crash before ${step}`); this.step = step; }
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;
const RECORD_ID_RE = /^[a-z][a-z0-9_.:-]{2,127}$/;
const CANDIDATE_RE = /^cnd_[A-Za-z0-9_-]{4,60}$/;
const RELEASE_RE = /^rel_[A-Za-z0-9_-]{4,60}$/;
const CHANNEL_RE = /^[a-z][a-z0-9-]{1,63}$/;
const KIND_RE = /^[a-z][a-z0-9-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const dec = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();

function keysExactly(o, fields) {
  const k = Object.keys(o).sort();
  return k.length === fields.length && k.every((x, i) => x === fields[i]);
}
const posInt = (n) => Number.isSafeInteger(n) && n >= 1;
const isoS = (s) => (typeof s === "string" && ISO_RE.test(s) && Number.isFinite(Date.parse(s)) ? Math.floor(Date.parse(s) / 1000) : NaN);

export function resolvePolicy(p = {}) {
  if (!isObj(p)) throw new TypeError("policy must be an object");
  const out = { ...POLICY_DEFAULTS };
  for (const [k, v] of Object.entries(p)) {
    if (!(k in POLICY_DEFAULTS)) throw new TypeError(`unknown policy field ${k}`);
    if (!Number.isSafeInteger(v) || v < 1 || v > POLICY_CAPS[k]) throw new RangeError(`policy ${k} must be an integer in 1..${POLICY_CAPS[k]}`);
    out[k] = v;
  }
  return Object.freeze(out);
}

/** Check a verified manifest payload. Returns { ok } or { ok: false, reason, detail }. */
export function validateManifest(m, { channel, nowS, policy = POLICY_DEFAULTS }) {
  const bad = (detail, reason = REASONS.MANIFEST_MALFORMED) => ({ ok: false, reason, detail });
  if (!isObj(m) || !keysExactly(m, MANIFEST_FIELDS)) return bad("fields");
  if (m.schema !== MANIFEST_SCHEMA || m.version !== MANIFEST_VERSION) return bad("schema");
  if (typeof m.channel !== "string" || !CHANNEL_RE.test(m.channel)) return bad("channel");
  if (m.channel !== channel) return bad("channel", REASONS.MANIFEST_WRONG_CHANNEL);
  if (!posInt(m.generation)) return bad("generation");
  if (typeof m.release_id !== "string" || !RELEASE_RE.test(m.release_id)) return bad("release_id");
  if (!isObj(m.record_schema) || !keysExactly(m.record_schema, ["schema", "version"]) || m.record_schema.schema !== RECORD_SCHEMA || m.record_schema.version !== RECORD_VERSION) return bad("record_schema");
  if (m.previous !== null) {
    if (!isObj(m.previous) || !keysExactly(m.previous, ["generation", "manifest_sha256"]) || !posInt(m.previous.generation) || !/^[0-9a-f]{64}$/.test(m.previous.manifest_sha256)) return bad("previous");
    if (m.previous.generation >= m.generation) return bad("previous-not-older");
  }
  const c = isoS(m.created_at), e = isoS(m.expires_at);
  if (!Number.isFinite(c) || !Number.isFinite(e) || e <= c) return bad("dates");
  if (e - c > policy.max_validity_s) return bad("validity", REASONS.MANIFEST_VALIDITY_TOO_LONG);
  if (c > nowS + policy.clock_skew_s) return bad("created_at", REASONS.MANIFEST_NOT_YET_VALID);
  if (nowS >= e) return bad("expires_at", REASONS.MANIFEST_EXPIRED);
  if (!Array.isArray(m.objects)) return bad("objects");
  if (m.objects.length > policy.max_objects) return bad("objects", REASONS.MANIFEST_LIMITS);
  let total = 0, prev = "";
  const ids = new Set();
  for (const o of m.objects) {
    if (!isObj(o) || !keysExactly(o, OBJECT_FIELDS)) return bad("object-fields");
    if (typeof o.digest !== "string" || !DIGEST_RE.test(o.digest)) return bad("object-digest");
    if (o.digest <= prev) return bad("objects-not-sorted-unique");
    prev = o.digest;
    if (!Number.isSafeInteger(o.size) || o.size < 2 || o.size > policy.max_object_bytes) return bad("object-size", REASONS.MANIFEST_LIMITS);
    total += o.size;
    if (typeof o.record_id !== "string" || !RECORD_ID_RE.test(o.record_id) || ids.has(o.record_id)) return bad("record_id");
    ids.add(o.record_id);
    if (o.class !== RECORD_CLASS) return bad("class");
    if (!isObj(o.admission) || !keysExactly(o.admission, ADMISSION_FIELDS) || typeof o.admission.candidate_id !== "string" || !CANDIDATE_RE.test(o.admission.candidate_id) || !posInt(o.admission.decision_id)) return bad("admission");
  }
  if (total > policy.max_total_bytes) return bad("total", REASONS.MANIFEST_LIMITS);
  return { ok: true };
}

const MAX_TITLE = 200, MAX_DATA_KEYS = 64, MAX_STRING = 4000, MAX_EVIDENCE = 32, MAX_QUOTE = 2000, MAX_DEPENDS = 64;

/** Check one parsed knowledge record against the manifest entry that lists it. */
export function validateRecord(r, entry) {
  const bad = (detail, reason = REASONS.RECORD_MALFORMED) => ({ ok: false, reason, detail });
  if (!isObj(r) || !keysExactly(r, RECORD_FIELDS)) return bad("fields");
  if (r.schema !== RECORD_SCHEMA || r.version !== RECORD_VERSION) return bad("schema");
  if (r.class !== RECORD_CLASS) return bad("class");
  if (typeof r.record_id !== "string" || !RECORD_ID_RE.test(r.record_id)) return bad("record_id");
  if (typeof r.kind !== "string" || !KIND_RE.test(r.kind)) return bad("kind");
  if (typeof r.title !== "string" || !r.title || r.title.length > MAX_TITLE) return bad("title");
  if (!isObj(r.data) || Object.keys(r.data).length > MAX_DATA_KEYS) return bad("data");
  for (const [k, v] of Object.entries(r.data)) {
    if (!KIND_RE.test(k.replace(/_/g, "-"))) return bad("data-key");
    const ok = typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= MAX_STRING);
    if (!ok) return bad("data-value");
  }
  if (!Array.isArray(r.evidence) || r.evidence.length > MAX_EVIDENCE) return bad("evidence");
  for (const ev of r.evidence) {
    if (!isObj(ev) || !keysExactly(ev, ["digest", "quote"]) || typeof ev.digest !== "string" || !DIGEST_RE.test(ev.digest) || typeof ev.quote !== "string" || ev.quote.length > MAX_QUOTE) return bad("evidence-item");
  }
  if (!Array.isArray(r.depends_on) || r.depends_on.length > MAX_DEPENDS || r.depends_on.some((d) => typeof d !== "string" || !RECORD_ID_RE.test(d) || d === r.record_id)) return bad("depends_on");
  if (!isObj(r.provenance) || !keysExactly(r.provenance, ADMISSION_FIELDS)) return bad("provenance");
  if (entry) {
    if (r.record_id !== entry.record_id) return bad("record_id", REASONS.RECORD_MISMATCH);
    if (r.provenance.candidate_id !== entry.admission.candidate_id || r.provenance.decision_id !== entry.admission.decision_id) return bad("provenance", REASONS.RECORD_MISMATCH);
  }
  return { ok: true };
}

/** The derived local index, as canonical bytes. Pure function of the records. */
export function buildIndex(generation, manifestSha256, records) {
  const items = records
    .map(({ record, digest }) => ({ record_id: record.record_id, digest, kind: record.kind, title: record.title, depends_on: [...record.depends_on].sort() }))
    .sort((a, b) => (a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0));
  return enc.encode(canonicalJson({ schema: "intel.sync-index", version: 1, generation, manifest_sha256: manifestSha256, items }));
}

// ---------------------------------------------------------------- transport

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const TOKEN_RE = /^[\x21-\x7e]{16,512}$/;

/**
 * HTTPS transport with a bearer token. Plain http is accepted only on a
 * loopback host (local emulation). Redirects are refused, never followed:
 * the token cannot reach another host. Bodies are read with a byte cap.
 */
export function httpTransport({ baseUrl, token, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  let base;
  try { base = new URL(baseUrl); } catch { throw new TypeError("base url is not a URL"); }
  const loop = LOOPBACK_HOSTS.has(base.hostname);
  if (!(base.protocol === "https:" || (base.protocol === "http:" && loop))) throw new TypeError("base url must be https (plain http only on loopback)");
  if (base.username || base.password || base.search || base.hash) throw new TypeError("base url must not carry credentials, a query or a fragment");
  if (typeof token !== "string" || !TOKEN_RE.test(token)) throw new TypeError("sync token missing or malformed");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const auth = `Bearer ${token}`;
  return Object.freeze({
    async get(rel, { maxBytes }) {
      let url;
      try { url = new URL(rel, base); } catch { return { ok: false, reason: REASONS.HTTP_ERROR }; }
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return { ok: false, reason: REASONS.HTTP_ERROR };
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        let res;
        try { res = await fetchImpl(url, { method: "GET", headers: { authorization: auth, accept: "application/json, application/octet-stream" }, redirect: "manual", signal: ac.signal }); } catch { return { ok: false, reason: REASONS.TRANSPORT_UNAVAILABLE }; }
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return { ok: false, reason: REASONS.REDIRECT_REFUSED };
        if (res.status === 401 || res.status === 403) return { ok: false, reason: REASONS.UNAUTHORIZED };
        if (res.status === 404) return { ok: false, reason: REASONS.NOT_FOUND };
        if (res.status !== 200) return { ok: false, reason: REASONS.HTTP_ERROR };
        const cl = Number(res.headers.get("content-length"));
        if (Number.isFinite(cl) && cl > maxBytes) return { ok: false, reason: REASONS.RESPONSE_OVERSIZED };
        if (!res.body) return { ok: true, bytes: new Uint8Array(0) };
        const reader = res.body.getReader();
        const chunks = [];
        let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.length;
          if (n > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, reason: REASONS.RESPONSE_OVERSIZED }; }
          chunks.push(value);
        }
        const out = new Uint8Array(n);
        let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return { ok: true, bytes: out };
      } catch {
        return { ok: false, reason: REASONS.TRANSPORT_UNAVAILABLE };
      } finally { clearTimeout(t); }
    },
  });
}

/** In-memory transport for tests: map of path -> Uint8Array | { status } | function. */
export function memoryTransport(map) {
  return Object.freeze({
    async get(rel, { maxBytes }) {
      const v = typeof map.get === "function" ? map.get(rel) : map[rel];
      const r = typeof v === "function" ? await v(rel) : v;
      if (r === undefined) return { ok: false, reason: REASONS.NOT_FOUND };
      if (r instanceof Uint8Array) return r.length > maxBytes ? { ok: false, reason: REASONS.RESPONSE_OVERSIZED } : { ok: true, bytes: new Uint8Array(r) };
      if (isObj(r) && typeof r.reason === "string") return { ok: false, reason: r.reason };
      return { ok: false, reason: REASONS.HTTP_ERROR };
    },
  });
}

// ---------------------------------------------------------------- local files

function writeFileAtomic(file, bytes) {
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}
function fsyncDir(dir) {
  try { const fd = fs.openSync(dir, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* not supported on every platform */ }
}
function writeNew(file, bytes) {
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// The latest time seen is written at most once per this many seconds.
const CLOCK_STEP_S = 60;
const GEN_DIR_RE = /^g([1-9][0-9]{0,15})-([0-9a-f]{64})$/;
const genDirName = (generation, sha) => `g${generation}-${sha}`;

const STATE_FIELDS = ["active", "channel", "high_water", "last_success_at", "retained", "revocation", "schema", "version"];

function emptyState(channel) {
  return { schema: STATE_SCHEMA, version: 1, channel, active: null, high_water: null, retained: [], revocation: null, last_success_at: null };
}

function validRef(r) {
  return isObj(r) && keysExactly(r, ["generation", "manifest_sha256"]) && posInt(r.generation) && /^[0-9a-f]{64}$/.test(r.manifest_sha256);
}

function validState(s, channel) {
  if (!isObj(s) || !keysExactly(s, STATE_FIELDS) || s.schema !== STATE_SCHEMA || s.version !== 1 || s.channel !== channel) return false;
  if (s.active !== null && !validRef(s.active)) return false;
  if (s.high_water !== null && !validRef(s.high_water)) return false;
  if (!Array.isArray(s.retained) || !s.retained.every(validRef)) return false;
  if (s.active && (!s.high_water || s.active.generation > s.high_water.generation)) return false;
  if (s.last_success_at !== null && !Number.isSafeInteger(s.last_success_at)) return false;
  if (s.revocation !== null && !isObj(s.revocation)) return false;
  return true;
}

// ---------------------------------------------------------------- client

// Without a start time to compare (no /proc, or a lock of an older version), a lock this old is a leftover.
const LOCK_MAX_MS = 86400_000;
// A lock from another container: its process numbers mean nothing here, so only its age counts.
const FOREIGN_LOCK_MAX_MS = 3600_000;
/** The space in which process numbers are unique (Linux), else null. */
function processSpace() { try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return null; } }
/** Tells two processes with one number apart: the boot and the start time (Linux), else null. */
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; // field 22; the name before it may hold spaces
    return /^\d+$/.test(started) ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${started}` : null;
  } catch { return null; }
}

/**
 * createSyncClient({ root, keyring, channel, transport, policy?, now?, faults?, revocation? })
 *   root       local directory owned by this client (created 0700)
 *   keyring    INT-018 format; only identity "release" keys are used
 *   channel    release channel name, e.g. "intel-knowledge"
 *   transport  httpTransport(...) or memoryTransport(...)
 *   now        () => epoch milliseconds
 *   faults     (step) => void; tests throw SimulatedCrash to model a crash
 *   revocation INT-029 hooks from revocationHooks(): { fetchAndApply, admitManifest, filter, check, validState }
 */
export function createSyncClient({ root, keyring, channel, transport, policy, now = () => Date.now(), faults = null, revocation = null }) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new TypeError("root must be an absolute path");
  if (typeof channel !== "string" || !CHANNEL_RE.test(channel)) throw new TypeError("channel is malformed");
  if (!isObj(keyring)) throw new TypeError("keyring must be an object");
  if (!transport || typeof transport.get !== "function") throw new TypeError("transport.get is required");
  const pol = resolvePolicy(policy || {});
  const nowS = () => Math.floor(now() / 1000);
  const dirs = { root, gens: path.join(root, "generations"), staging: path.join(root, "staging"), state: path.join(root, "state.json"), clock: path.join(root, "clock.json") };
  let opened = null; // { dir, generation, manifest, records: Map, objects }

  function ensureDirs() {
    for (const d of [dirs.root, dirs.gens, dirs.staging]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  function step(name) { if (faults) faults(name); }

  function loadState() {
    if (!fs.existsSync(dirs.state)) {
      let stored = [];
      try { stored = fs.readdirSync(dirs.gens).filter((n) => GEN_DIR_RE.test(n)); } catch { /* no generations yet */ }
      return stored.length ? { ok: false, reason: REASONS.STATE_MISSING } : { ok: true, state: emptyState(channel) };
    }
    try {
      const s = JSON.parse(fs.readFileSync(dirs.state, "utf8"));
      if (!validState(s, channel)) return { ok: false, reason: REASONS.STATE_CORRUPT };
      if (revocation && revocation.validState && !revocation.validState(s.revocation)) return { ok: false, reason: REASONS.STATE_CORRUPT };
      return { ok: true, state: s };
    } catch { return { ok: false, reason: REASONS.STATE_CORRUPT }; }
  }
  function saveState(s) { writeFileAtomic(dirs.state, enc.encode(JSON.stringify(s, null, 1))); }

  /** Refuses a clock behind the latest time seen, and records a later one. */
  function checkClock(s) {
    const t = nowS();
    let seen = s.last_success_at ?? 0;
    if (fs.existsSync(dirs.clock)) {
      let c = null;
      try { c = JSON.parse(fs.readFileSync(dirs.clock, "utf8")); } catch { /* refused below */ }
      if (!isObj(c) || !keysExactly(c, ["latest_seen_at"]) || !Number.isSafeInteger(c.latest_seen_at)) return { ok: false, reason: REASONS.STATE_CORRUPT };
      seen = Math.max(seen, c.latest_seen_at);
    }
    if (!(t + pol.clock_skew_s >= seen)) return { ok: false, reason: REASONS.CLOCK_BEHIND };
    // A disk that cannot take the note must not stop retrieval of what still verifies.
    if (t >= seen + CLOCK_STEP_S) { try { saveClock(t); } catch { /* recorded at the next call */ } }
    return { ok: true };
  }
  function saveClock(t) { writeFileAtomic(dirs.clock, enc.encode(JSON.stringify({ latest_seen_at: t }))); }

  /** Verify one generation directory from scratch. */
  async function openGeneration(ref, { checkExpiry = true } = {}) {
    const dir = path.join(dirs.gens, genDirName(ref.generation, ref.manifest_sha256));
    let envBytes;
    try { envBytes = new Uint8Array(fs.readFileSync(path.join(dir, "manifest.envelope.json"))); } catch { return { ok: false, reason: REASONS.NO_GENERATION }; }
    const v = await verifyEnvelope(envBytes, { keyring, expectType: MANIFEST_PAYLOAD_TYPE, nowS: nowS(), maxBytes: pol.max_manifest_bytes });
    if (!v.ok) return { ok: false, reason: v.reason === ENVELOPE_REASONS.BAD_SIGNATURE || v.reason === ENVELOPE_REASONS.MALFORMED || v.reason === ENVELOPE_REASONS.NON_CANONICAL ? REASONS.TAMPERED : v.reason };
    if (v.payload_sha256 !== ref.manifest_sha256 || v.payload.generation !== ref.generation) return { ok: false, reason: REASONS.TAMPERED };
    const mv = validateManifest(v.payload, { channel, nowS: checkExpiry ? nowS() : 0, policy: pol });
    if (!mv.ok && !(mv.reason === REASONS.MANIFEST_NOT_YET_VALID && !checkExpiry)) {
      if (mv.reason === REASONS.MANIFEST_EXPIRED) return { ok: false, reason: REASONS.MANIFEST_EXPIRED };
      return { ok: false, reason: REASONS.TAMPERED };
    }
    const records = new Map();
    const list = [];
    for (const o of v.payload.objects) {
      const hex = DIGEST_RE.exec(o.digest)[1];
      let b;
      try { b = new Uint8Array(fs.readFileSync(path.join(dir, "objects", hex))); } catch { return { ok: false, reason: REASONS.TAMPERED }; }
      if (b.length !== o.size || (await sha256Hex(b)) !== hex) return { ok: false, reason: REASONS.TAMPERED };
      let rec;
      try { rec = JSON.parse(dec.decode(b)); } catch { return { ok: false, reason: REASONS.TAMPERED }; }
      if (!validateRecord(rec, o).ok) return { ok: false, reason: REASONS.TAMPERED };
      records.set(rec.record_id, { record: rec, digest: o.digest });
      list.push({ record: rec, digest: o.digest });
    }
    let idx;
    try { idx = fs.readFileSync(path.join(dir, "index.json")); } catch { return { ok: false, reason: REASONS.TAMPERED }; }
    if (!Buffer.from(buildIndex(ref.generation, ref.manifest_sha256, list)).equals(idx)) return { ok: false, reason: REASONS.TAMPERED };
    return { ok: true, dir, generation: ref.generation, manifest_sha256: ref.manifest_sha256, manifest: v.payload, records };
  }

  async function current() {
    const ls = loadState();
    if (!ls.ok) return { ok: false, reason: ls.reason };
    const s = ls.state;
    const ck = checkClock(s);
    if (!ck.ok) return ck;
    let view = null;
    if (revocation && revocation.check) {
      const rc = await revocation.check(s, nowS());
      if (!rc.ok) return rc;
      view = rc.view;
    }
    if (!s.active) return { ok: false, reason: s.revocation && s.revocation.failed_closed ? REASONS.REVOKED : REASONS.NO_GENERATION };
    // Re-verified on every call: expiry and key state move with the clock, and a
    // local file can change between calls.
    const o = await openGeneration(s.active);
    if (!o.ok) { opened = null; return o; }
    opened = o;
    if (revocation && revocation.activeAllowed && !revocation.activeAllowed(s.active, view)) return { ok: false, reason: REASONS.REVOKED };
    return { ok: true, state: s, gen: opened, view };
  }

  function liveRecords(gen, view) {
    const all = [...gen.records.values()];
    return revocation && revocation.filter ? revocation.filter(all, view) : all;
  }

  async function status() {
    const c = await current();
    if (!c.ok) return { state: c.reason === REASONS.NO_GENERATION ? "none" : "unavailable", reason: c.reason };
    return { state: "ready", generation: c.gen.generation, manifest_sha256: c.gen.manifest_sha256, records: liveRecords(c.gen, c.view).length, expires_at: c.gen.manifest.expires_at };
  }

  /** Keyword retrieval over the active generation. Free text is returned as quoted, untrusted evidence only. */
  async function search(query, { limit = 10 } = {}) {
    const c = await current();
    if (!c.ok) return { ok: false, reason: c.reason };
    const terms = [...new Set(String(query).toLowerCase().match(/[a-z0-9]+/g) || [])];
    if (!terms.length) return { ok: true, generation: c.gen.generation, hits: [] };
    const hits = [];
    for (const { record, digest } of liveRecords(c.gen, c.view)) {
      const hay = [record.kind, record.title, ...Object.values(record.data).map(String), ...record.evidence.map((e) => e.quote)].join(" ").toLowerCase();
      const words = new Set(hay.match(/[a-z0-9]+/g) || []);
      const score = terms.filter((t) => words.has(t)).length;
      if (score) hits.push({ score, hit: toHit(record, digest, c.gen.generation) });
    }
    hits.sort((a, b) => b.score - a.score || (a.hit.record_id < b.hit.record_id ? -1 : 1));
    return { ok: true, generation: c.gen.generation, hits: hits.slice(0, Math.max(1, Math.min(100, limit))).map((h) => h.hit) };
  }

  async function get(recordId) {
    const c = await current();
    if (!c.ok) return { ok: false, reason: c.reason };
    const live = liveRecords(c.gen, c.view).find((x) => x.record.record_id === recordId);
    if (!live) return { ok: false, reason: REASONS.NOT_FOUND };
    return { ok: true, generation: c.gen.generation, hit: toHit(live.record, live.digest, c.gen.generation) };
  }

  /**
   * The live records as the `generation` that assembleContext() (INT-052) takes. `verified` is set
   * here and only after current() has checked signature, expiry, digests and revocations just now, so
   * ask again for each assembly. Without revocation hooks nothing shows what is revoked: refused.
   * A record names the passage it holds in its signed data: text, path, commit, line_start, line_end.
   * One without a passage has no source to cite; it is passed on without provenance, which
   * assembleContext() excludes, so that records depending on it still find it.
   */
  async function contextGeneration() {
    if (!revocation || !revocation.check || !revocation.filter) return { ok: false, reason: REASONS.STALE };
    const c = await current();
    if (!c.ok) return { ok: false, reason: c.reason };
    const records = [];
    for (const { record, digest } of liveRecords(c.gen, c.view)) {
      const { text, path: file, commit, line_start, line_end, eval_holdout } = record.data;
      const passage = typeof text === "string" && typeof file === "string";
      const shown = passage ? text : canonicalJson(record);
      records.push({
        record_id: record.record_id, text: shown, digest: `sha256:${await sha256Hex(enc.encode(shown))}`, ref: digest,
        state: "admitted", class: record.class, depends_on: [...record.depends_on], ...(eval_holdout === undefined ? {} : { eval_holdout }),
        provenance: passage ? { path: file, commit, line_start, line_end } : null,
      });
    }
    return {
      ok: true,
      generation: {
        generation_id: `g${c.gen.generation}`, manifest_sha256: `sha256:${c.gen.manifest_sha256}`, verified: true, revoked: false,
        revocations: [...c.view.ids, ...c.view.digests].sort(), records,
      },
    };
  }

  function cleanupStaging() {
    try { for (const n of fs.readdirSync(dirs.staging)) fs.rmSync(path.join(dirs.staging, n), { recursive: true, force: true }); } catch { /* nothing to clean */ }
    try { for (const n of fs.readdirSync(dirs.root)) if (/^(?:state\.json|clock\.json|sync\.lock)\.tmp-/.test(n)) fs.rmSync(path.join(dirs.root, n), { force: true }); } catch { /* nothing */ }
  }
  function pruneGenerations(s) {
    const keep = new Set([s.active, ...s.retained].filter(Boolean).map((r) => genDirName(r.generation, r.manifest_sha256)));
    for (const n of fs.readdirSync(dirs.gens)) if (!keep.has(n)) fs.rmSync(path.join(dirs.gens, n), { recursive: true, force: true });
  }

  const lockFile = path.join(root, "sync.lock");
  /** Creates the lock complete: a crash half way must not leave an empty one, which nobody could judge. */
  function createLock(text) {
    const tmp = path.join(root, `sync.lock.tmp-${randomBytes(6).toString("hex")}`);
    try {
      fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      try { fs.linkSync(tmp, lockFile); } catch (e) {
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(e.code)) throw e;
        fs.writeFileSync(lockFile, text, { flag: "wx", mode: 0o600 }); // a file system without hard links
      }
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  function acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        createLock(JSON.stringify({ pid: process.pid, start: processStart(process.pid), space: processSpace(), at: Date.now() }));
        return true;
      } catch (e) {
        if (e.code !== "EEXIST") return false;
        let text = null;
        try { text = fs.readFileSync(lockFile, "utf8"); } catch { continue; } // released meanwhile
        if (lockHeld(text)) return false;
        // Move it aside before removing it: another client may have taken it over since it was read.
        const aside = path.join(root, `sync.lock.stale-${randomBytes(6).toString("hex")}`);
        try { fs.renameSync(lockFile, aside); } catch { continue; }
        try {
          if (fs.readFileSync(aside, "utf8") !== text) { try { fs.linkSync(aside, lockFile); } catch { /* a third one holds it now */ } return false; }
        } catch { return false; } finally { fs.rmSync(aside, { force: true }); }
      }
    }
    return false;
  }
  function lockHeld(text) {
    let h = null;
    try { h = JSON.parse(text); } catch { /* torn or empty lock */ }
    if (!h || !Number.isSafeInteger(h.pid)) {
      // A lock with no readable owner: stale only once it is old.
      try { return Date.now() - fs.statSync(lockFile).mtimeMs < 60000; } catch { return false; }
    }
    const younger = (ms) => Number.isFinite(h.at) && Math.abs(Date.now() - h.at) < ms;
    if ((h.space ?? null) !== null && h.space !== processSpace()) return younger(FOREIGN_LOCK_MAX_MS);
    try { process.kill(h.pid, 0); } catch (k) { if (k.code !== "EPERM") return false; }
    // The number is in use, but after a restart it may be another program's, or this client's own.
    const start = processStart(h.pid);
    if (h.start && start) return h.start === start;
    return younger(LOCK_MAX_MS);
  }
  function releaseLock() { try { fs.rmSync(lockFile, { force: true }); } catch { /* already gone */ } }

  /**
   * Rebuild the high-water mark from the stored signed manifests (operator recovery after state-missing,
   * state-corrupt or clock-behind). The present clock is taken as right; nothing is served until the next sync.
   */
  async function recoverState() {
    ensureDirs();
    if (!acquireLock()) return { ok: false, reason: REASONS.SYNC_IN_PROGRESS };
    try {
      let best = null;
      for (const n of fs.readdirSync(dirs.gens)) {
        const mm = GEN_DIR_RE.exec(n);
        if (!mm) continue;
        let bytes;
        try { bytes = new Uint8Array(fs.readFileSync(path.join(dirs.gens, n, "manifest.envelope.json"))); } catch { continue; }
        const v = await verifyEnvelope(bytes, { keyring, expectType: MANIFEST_PAYLOAD_TYPE, nowS: nowS(), maxBytes: pol.max_manifest_bytes });
        if (!v.ok || v.payload_sha256 !== mm[2] || v.payload.generation !== Number(mm[1]) || v.payload.channel !== channel) continue;
        if (!best || v.payload.generation > best.generation) best = { generation: v.payload.generation, manifest_sha256: v.payload_sha256 };
      }
      const s = { ...emptyState(channel), high_water: best };
      if (revocation && revocation.recover) s.revocation = await revocation.recover(nowS());
      saveState(s);
      saveClock(nowS());
      opened = null;
      return { ok: true, high_water: best };
    } finally { releaseLock(); }
  }

  async function sync() {
    ensureDirs();
    if (!acquireLock()) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.SYNC_IN_PROGRESS };
    try { return await syncLocked(); } finally { releaseLock(); }
  }

  /** An object that a kept generation already holds, if its bytes still have the digest. Otherwise it is downloaded. */
  async function heldObject(s, hex, size) {
    for (const ref of [s.active, ...s.retained]) {
      if (!ref) continue;
      try {
        const file = path.join(dirs.gens, genDirName(ref.generation, ref.manifest_sha256), "objects", hex), st = fs.lstatSync(file);
        if (!st.isFile() || st.size !== size) continue;
        const bytes = new Uint8Array(fs.readFileSync(file));
        if (bytes.length === size && (await sha256Hex(bytes)) === hex) return { ok: true, bytes };
      } catch { /* not there */ }
    }
    return null;
  }

  async function syncLocked() {
    try {
      cleanupStaging();
      const ls = loadState();
      if (!ls.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: ls.reason };
      let s = ls.state;
      const ck = checkClock(s);
      if (!ck.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: ck.reason };

      step("fetch-revocation");
      if (revocation && revocation.fetchAndApply) {
        const r = await revocation.fetchAndApply({ state: s, transport, nowS: nowS(), step, openGeneration, dirs });
        if (r.state) { s = r.state; saveState(s); opened = null; pruneGenerations(s); if (revocation.pruneNotices) revocation.pruneNotices(dirs, s); }
        if (!r.ok) return { ok: false, outcome: r.outcome || OUTCOMES.REFUSED, reason: r.reason };
      } else step("apply-revocation");

      step("fetch-manifest");
      const mr = await transport.get(PATHS.manifest, { maxBytes: pol.max_manifest_bytes });
      if (!mr.ok) {
        const offline = mr.reason === REASONS.TRANSPORT_UNAVAILABLE;
        return { ok: false, outcome: offline ? OUTCOMES.OFFLINE : OUTCOMES.REFUSED, reason: mr.reason, serving: await status() };
      }

      step("verify-manifest");
      const v = await verifyEnvelope(mr.bytes, { keyring, expectType: MANIFEST_PAYLOAD_TYPE, nowS: nowS(), maxBytes: pol.max_manifest_bytes });
      if (!v.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: v.reason };
      const m = v.payload;
      const mv = validateManifest(m, { channel, nowS: nowS(), policy: pol });
      if (!mv.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: mv.reason, detail: mv.detail };
      const hw = s.high_water;
      if (hw) {
        if (m.generation < hw.generation) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.ROLLBACK };
        if (m.generation === hw.generation && v.payload_sha256 !== hw.manifest_sha256) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.EQUIVOCATION };
        if (m.previous && m.previous.generation === hw.generation && m.previous.manifest_sha256 !== hw.manifest_sha256) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.CHAIN_MISMATCH };
      }
      if (s.active && s.active.generation === m.generation && s.active.manifest_sha256 === v.payload_sha256) {
        // Only report unchanged when the active generation still verifies; otherwise re-stage it.
        // (Revoked records inside it are filtered at retrieval, so it needs no new admission.)
        if ((await openGeneration(s.active)).ok) return { ok: true, outcome: OUTCOMES.UNCHANGED, generation: m.generation };
      }
      if (revocation && revocation.admitManifest) {
        // A manifest that is not already active must not be revoked or list revoked content,
        // so revoked bytes never reach a client that does not hold them.
        const a = await revocation.admitManifest(m, v.payload_sha256, s, nowS());
        if (!a.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: a.reason };
      }
      if (!hw || m.generation > hw.generation) {
        // Raise the floor as soon as the signed manifest verifies, before any object is fetched.
        s = { ...s, high_water: { generation: m.generation, manifest_sha256: v.payload_sha256 } };
        saveState(s);
      }

      step("fetch-objects");
      const fetched = [];
      for (const o of m.objects) {
        const hex = DIGEST_RE.exec(o.digest)[1];
        const r = (await heldObject(s, hex, o.size)) ?? await transport.get(PATHS.object(hex), { maxBytes: o.size });
        if (!r.ok) {
          const offline = r.reason === REASONS.TRANSPORT_UNAVAILABLE;
          return { ok: false, outcome: offline ? OUTCOMES.OFFLINE : OUTCOMES.REFUSED, reason: r.reason === REASONS.RESPONSE_OVERSIZED ? REASONS.OBJECT_SIZE : r.reason };
        }
        if (r.bytes.length !== o.size) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.OBJECT_SIZE };
        if ((await sha256Hex(r.bytes)) !== hex) return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.OBJECT_DIGEST };
        let rec;
        try { rec = JSON.parse(dec.decode(r.bytes)); } catch { return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.RECORD_MALFORMED }; }
        const rv = validateRecord(rec, o);
        if (!rv.ok) return { ok: false, outcome: OUTCOMES.REFUSED, reason: rv.reason, detail: rv.detail };
        fetched.push({ hex, bytes: r.bytes, record: rec, digest: o.digest });
      }

      step("write-staging");
      const stage = path.join(dirs.staging, randomBytes(8).toString("hex"));
      fs.mkdirSync(path.join(stage, "objects"), { recursive: true, mode: 0o700 });
      writeNew(path.join(stage, "manifest.envelope.json"), mr.bytes);
      for (const f of fetched) writeNew(path.join(stage, "objects", f.hex), f.bytes);
      writeNew(path.join(stage, "index.json"), buildIndex(m.generation, v.payload_sha256, fetched));
      fsyncDir(stage);

      step("promote-generation");
      const ref = { generation: m.generation, manifest_sha256: v.payload_sha256 };
      const target = path.join(dirs.gens, genDirName(ref.generation, ref.manifest_sha256));
      if (fs.existsSync(target)) {
        // A previous copy of this generation that failed verification (or a crash leftover):
        // move it aside first so the target is never half-replaced.
        const aside = path.join(dirs.staging, "replaced-" + randomBytes(6).toString("hex"));
        fs.renameSync(target, aside);
        fs.renameSync(stage, target);
        fs.rmSync(aside, { recursive: true, force: true });
      } else fs.renameSync(stage, target);
      fsyncDir(dirs.gens);
      const check = await openGeneration(ref);
      if (!check.ok) { fs.rmSync(target, { recursive: true, force: true }); return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.STORE_ERROR }; }

      step("write-pointer");
      const recheck = loadState();
      if (!recheck.ok || JSON.stringify(recheck.state.high_water) !== JSON.stringify(s.high_water) || JSON.stringify(recheck.state.active) !== JSON.stringify(s.active)) {
        return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.CONCURRENT_UPDATE };
      }
      const retained = [s.active, ...s.retained].filter((r) => r && !(r.generation === ref.generation && r.manifest_sha256 === ref.manifest_sha256)).slice(0, pol.retain_generations - 1);
      const next = { ...s, active: ref, high_water: s.high_water && s.high_water.generation > ref.generation ? s.high_water : ref, retained, last_success_at: nowS() };
      if (next.revocation && next.revocation.failed_closed) next.revocation = { ...next.revocation, failed_closed: false };
      saveState(next);
      opened = check;

      step("cleanup");
      pruneGenerations(next);
      return { ok: true, outcome: OUTCOMES.ACTIVATED, generation: ref.generation, manifest_sha256: ref.manifest_sha256 };
    } catch (e) {
      if (e instanceof SimulatedCrash) throw e;
      try { cleanupStaging(); } catch { /* best effort */ }
      return { ok: false, outcome: OUTCOMES.REFUSED, reason: REASONS.STORE_ERROR };
    }
  }

  return Object.freeze({ sync, status, search, get, contextGeneration, loadState, openGeneration, recoverState, dirs, policy: pol });
}

function toHit(record, digest, generation) {
  return {
    record_id: record.record_id,
    kind: record.kind,
    title: record.title,
    data: { ...record.data },
    evidence: record.evidence.map((e) => ({ digest: e.digest, quote: e.quote, trust: "untrusted-quoted-evidence" })),
    provenance: { ...record.provenance, generation, object_digest: digest },
  };
}
