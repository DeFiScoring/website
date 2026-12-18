// Replay harness for recorded and synthetic datasets (#199).
//
// A dataset is a directory with a manifest.json and request-to-response
// files. The manifest lists every file with its sha256. Before a test reads
// anything, loadDataset() checks those hashes, so an edited file fails
// before any test runs.
//
// createReplay() returns a fetch replacement that:
//   - matches a request by its identity: safeLocator() from
//     worker/lib/evidence.js, plus a digest of the body for POST bodies
//     (JSON-RPC ids stripped), so credentials never take part in matching;
//   - fails closed: an unmatched request throws ReplayUnmatchedError, which
//     names the identity, and is recorded, so a suite fails even when the
//     worker code catches the error;
//   - counts subrequests, as Workers would;
//   - serves an entry's responses in order; an entry with repeat:false
//     reports "exhausted" once its last response is spent.
//
// R2Bucket and Queue are in-memory shims for the bindings the evidence
// plane adds (#196, #197). They sit beside the D1 and KV shims in
// test/d1.mjs.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeLocator } from "../../worker/lib/evidence.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DATASETS_DIR = path.resolve(here, "..", "datasets");

export const DATASET_FORMAT_VERSION = 1;
export const DATASET_STATES = Object.freeze(["draft", "frozen", "superseded"]);
export const PROVENANCE = Object.freeze(["synthetic", "recorded"]);
// Licence classes under which committed data is allowed. "recorded" data
// needs one of the classes in the second list, which the source register
// (#195) will grant per source. Until the register exists, nothing
// recorded can be committed.
export const LICENCE_CLASSES = Object.freeze(["synthetic", "redistributable", "owner-cleared", "restricted"]);
export const COMMITTABLE_RECORDED = Object.freeze(["redistributable", "owner-cleared"]);
export const SYNTHETIC_DISCLAIMER =
  "Synthetic data. It does not describe a customer wallet or a verified production incident.";
export const FAULTS = Object.freeze(["timeout", "reset", "malformed"]);
// What a licence class lets a reader do with a recorded capture (#199). A
// recorded manifest states this in `permitted_use`, next to its `source` and
// `captured_at`, so the three provenance facts travel with the files.
export const PERMITTED_USE = Object.freeze({
  redistributable: "May be committed and redistributed with this repository.",
  "owner-cleared": "May be committed for tests in this repository; the source owner cleared it. Not for redistribution outside it.",
  restricted: "Local investigation only. Not to be committed or shared.",
});
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

// ---------------------------------------------------------------- helpers

/** JSON with sorted keys and a trailing newline: equal input gives equal bytes. */
export function canonicalJson(v) {
  return JSON.stringify(sortKeys(v), null, 2) + "\n";
}
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}
export const sha256 = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");

function stripRpcIds(v) {
  if (Array.isArray(v)) return v.map(stripRpcIds);
  if (v && typeof v === "object" && "jsonrpc" in v) {
    const { id, ...rest } = v; // eslint-disable-line no-unused-vars
    return rest;
  }
  return v;
}

/** The body part of a request identity: a digest, never the body itself. */
export function bodyDigest(body) {
  if (body == null || body === "") return "";
  let canon;
  try { canon = JSON.stringify(sortKeys(stripRpcIds(JSON.parse(String(body))))); } catch { canon = String(body); }
  return createHash("sha256").update(canon).digest("hex").slice(0, 16);
}

/** Normalised request identity, without credentials. */
export function requestIdentity(method, url, body) {
  const d = bodyDigest(body);
  return safeLocator(method, url) + (d ? ` body:${d}` : "");
}

// --------------------------------------------------------------- datasets

export class DatasetError extends Error {
  constructor(code, detail) {
    super(`dataset: ${code}${detail ? `: ${detail}` : ""}`);
    this.name = "DatasetError";
    this.code = code;
  }
}

/**
 * Check a manifest and the files beside it. Returns a list of problems as
 * stable codes. An empty list means the dataset is usable.
 */
export function verifyDataset(dir) {
  const problems = [];
  const mp = path.join(dir, "manifest.json");
  if (!existsSync(mp)) return ["missing_manifest"];
  let m;
  try { m = JSON.parse(readFileSync(mp, "utf8")); } catch { return ["manifest_not_json"]; }
  for (const k of ["id", "version", "status", "description", "provenance", "licence_class", "disclaimer", "files"]) {
    if (m[k] == null || m[k] === "") problems.push(`manifest_missing_${k}`);
  }
  if (m.format !== DATASET_FORMAT_VERSION) problems.push("unknown_format");
  if (m.status && !DATASET_STATES.includes(m.status)) problems.push("unknown_status");
  if (m.provenance && !PROVENANCE.includes(m.provenance)) problems.push("unknown_provenance");
  if (m.licence_class && !LICENCE_CLASSES.includes(m.licence_class)) problems.push("unknown_licence_class");
  if (m.provenance === "recorded" && !COMMITTABLE_RECORDED.includes(m.licence_class)) problems.push("recorded_without_permitting_licence");
  if (m.provenance === "synthetic" && m.licence_class !== "synthetic") problems.push("synthetic_with_vendor_licence");
  if (m.provenance === "synthetic" && m.disclaimer !== SYNTHETIC_DISCLAIMER) problems.push("synthetic_without_disclaimer");
  if (m.provenance === "synthetic" && !(m.generator && m.generator.script && Number.isInteger(m.generator.seed))) problems.push("synthetic_without_generator_seed");
  if (m.provenance === "recorded") {
    if (!Array.isArray(m.source) || !m.source.length || !m.source.every((h) => typeof h === "string" && /^[a-z0-9.-]+$/.test(h))) problems.push("recorded_without_source");
    if (typeof m.captured_at !== "string" || !ISO_UTC.test(m.captured_at) || Number.isNaN(Date.parse(m.captured_at))) problems.push("recorded_without_capture_date");
    if (!m.licence_class || m.permitted_use !== PERMITTED_USE[m.licence_class]) problems.push("recorded_without_permitted_use");
  }
  if (m.id && path.basename(dir) !== m.id) problems.push("id_does_not_match_directory");
  const files = m.files && typeof m.files === "object" ? m.files : {};
  for (const [name, want] of Object.entries(files)) {
    const fp = path.join(dir, name);
    if (!existsSync(fp)) { problems.push(`missing_file:${name}`); continue; }
    if (sha256(readFileSync(fp)) !== want) problems.push(`hash_mismatch:${name}`);
  }
  for (const f of readdirSync(dir)) {
    if (f === "manifest.json" || statSync(path.join(dir, f)).isDirectory()) continue;
    if (!(f in files)) problems.push(`unlisted_file:${f}`);
  }
  return problems;
}

/** Load a dataset by id (under test/datasets/) or by directory path. Throws on any problem. */
export function loadDataset(idOrDir) {
  const dir = idOrDir.includes(path.sep) || idOrDir.includes("/") ? path.resolve(idOrDir) : path.join(DATASETS_DIR, idOrDir);
  const problems = verifyDataset(dir);
  if (problems.length) throw new DatasetError(problems[0], `${path.basename(dir)}: ${problems.join(", ")}`);
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.status === "superseded") throw new DatasetError("superseded", `${manifest.id} is superseded by ${manifest.superseded_by || "?"}`);
  const responses = JSON.parse(readFileSync(path.join(dir, "responses.json"), "utf8"));
  return { dir, manifest, entries: responses.entries || [] };
}

/** Every dataset directory under test/datasets/. */
export function listDatasets(root = DATASETS_DIR) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((d) => statSync(path.join(root, d)).isDirectory()).sort();
}

// ----------------------------------------------------------------- replay

export class ReplayUnmatchedError extends Error {
  constructor(identity) {
    super(`replay: no dataset entry for ${identity}`);
    this.name = "ReplayUnmatchedError";
    this.code = "E_REPLAY_UNMATCHED";
    this.identity = identity;
  }
}
export class ReplayExhaustedError extends Error {
  constructor(identity) {
    super(`replay: responses exhausted for ${identity}`);
    this.name = "ReplayExhaustedError";
    this.code = "E_REPLAY_EXHAUSTED";
    this.identity = identity;
  }
}

const openReplays = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", (code) => {
    const bad = [];
    for (const r of openReplays) if (r.failOnUnmatched) bad.push(...r.stats.unmatched, ...r.stats.exhausted);
    if (!bad.length) return;
    process.stderr.write(`\nreplay: ${bad.length} request(s) had no dataset response; this suite fails:\n` +
      [...new Set(bad)].map((i) => `  - ${i}`).join("\n") + "\n");
    if (!code) process.exitCode = 1;
  });
}

function rpcIdsOf(body) {
  try {
    const j = JSON.parse(String(body));
    return Array.isArray(j) ? j.map((x) => x?.id) : j?.id;
  } catch { return undefined; }
}
function withRpcIds(payload, ids) {
  if (ids === undefined || payload == null || typeof payload !== "object") return payload;
  if (Array.isArray(payload) && Array.isArray(ids)) return payload.map((p, i) => (p && typeof p === "object" && "jsonrpc" in p ? { ...p, id: ids[i] } : p));
  if (!Array.isArray(payload) && "jsonrpc" in payload && !Array.isArray(ids)) return { ...payload, id: ids };
  return payload;
}

/**
 * Build a fetch replacement from a dataset (or a raw list of entries).
 * Entry: { request, responses: [{ status?, headers?, json? | text? | fault? }], repeat? }.
 * `repeat` defaults to true: the last response keeps being served.
 */
export function createReplay(dataset, { failOnUnmatched = true, delayMs = 0 } = {}) {
  const entries = Array.isArray(dataset) ? dataset : dataset.entries;
  const table = new Map();
  for (const e of entries) {
    if (table.has(e.request)) throw new DatasetError("duplicate_request", e.request);
    table.set(e.request, { entry: e, served: 0 });
  }
  const stats = { subrequests: 0, matched: 0, unmatched: [], exhausted: [], byIdentity: {} };
  const replay = { stats, failOnUnmatched };
  openReplays.add(replay);
  hookExit();

  replay.fetch = async function replayFetch(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const method = init.method || input?.method || "GET";
    const body = init.body ?? null;
    const id = requestIdentity(method, url, body);
    stats.subrequests++;
    stats.byIdentity[id] = (stats.byIdentity[id] || 0) + 1;
    const slot = table.get(id);
    if (!slot) { stats.unmatched.push(id); throw new ReplayUnmatchedError(id); }
    const rs = slot.entry.responses || [];
    if (slot.served >= rs.length && slot.entry.repeat === false) { stats.exhausted.push(id); throw new ReplayExhaustedError(id); }
    const r = rs[Math.min(slot.served, rs.length - 1)];
    slot.served++;
    stats.matched++;
    if (delayMs) await new Promise((res) => setTimeout(res, delayMs));
    if (r.fault === "timeout") {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }
    if (r.fault === "reset") throw new TypeError("fetch failed");
    const headers = { "content-type": r.text != null || r.fault === "malformed" ? "text/plain" : "application/json", ...(r.headers || {}) };
    const text = r.fault === "malformed" ? (r.text ?? '{"result":"0x1') : r.text != null ? r.text : JSON.stringify(withRpcIds(r.json ?? null, rpcIdsOf(body)));
    return new Response(text, { status: r.status || 200, headers });
  };

  /** Problems with this replay so far, as identities. Empty when clean. */
  replay.problems = () => [...stats.unmatched.map((i) => `unmatched ${i}`), ...stats.exhausted.map((i) => `exhausted ${i}`)];
  /** Identities in the dataset that no request asked for. */
  replay.unused = () => [...table].filter(([, s]) => s.served === 0).map(([k]) => k);
  /** Stop counting this replay toward the exit check. */
  replay.close = () => { openReplays.delete(replay); };
  /** Install as globalThis.fetch; returns a restore function. */
  replay.install = () => {
    const prev = globalThis.fetch;
    globalThis.fetch = replay.fetch;
    return () => { globalThis.fetch = prev; };
  };
  return replay;
}

// --------------------------------------------------------------- R2 shim

const enc = new TextEncoder();
function toBytes(v) {
  if (v == null) return new Uint8Array();
  if (typeof v === "string") return enc.encode(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError("R2 shim: put() takes a string, ArrayBuffer or typed array");
}

/**
 * In-memory R2 bucket: put/get/head/delete/list, etags, metadata, and
 * conditional put (onlyIf.etagDoesNotMatch "*" means "create only"). A
 * failed condition returns null, as R2 does.
 */
export class R2Bucket {
  constructor() { this.objects = new Map(); this.ops = { put: 0, get: 0, head: 0, delete: 0, list: 0 }; }
  #obj(key, rec, withBody) {
    const o = {
      key, size: rec.bytes.byteLength, etag: rec.etag, httpEtag: `"${rec.etag}"`, uploaded: rec.uploaded,
      version: rec.etag, customMetadata: { ...rec.customMetadata }, httpMetadata: { ...rec.httpMetadata },
    };
    if (withBody) {
      const bytes = rec.bytes;
      o.arrayBuffer = async () => bytes.slice().buffer;
      o.text = async () => new TextDecoder().decode(bytes);
      o.json = async () => JSON.parse(new TextDecoder().decode(bytes));
    }
    return o;
  }
  async put(key, value, opts = {}) {
    this.ops.put++;
    const cur = this.objects.get(key);
    const c = opts.onlyIf || {};
    if (c.etagDoesNotMatch === "*" && cur) return null;
    if (c.etagDoesNotMatch && c.etagDoesNotMatch !== "*" && cur && cur.etag === c.etagDoesNotMatch) return null;
    if (c.etagMatches && (!cur || cur.etag !== c.etagMatches)) return null;
    const bytes = toBytes(value).slice();
    const etag = createHash("md5").update(bytes).digest("hex");
    const rec = { bytes, etag, uploaded: new Date(), customMetadata: opts.customMetadata || {}, httpMetadata: opts.httpMetadata || {} };
    this.objects.set(key, rec);
    return this.#obj(key, rec, false);
  }
  async get(key) { this.ops.get++; const r = this.objects.get(key); return r ? this.#obj(key, r, true) : null; }
  async head(key) { this.ops.head++; const r = this.objects.get(key); return r ? this.#obj(key, r, false) : null; }
  async delete(keys) { this.ops.delete++; for (const k of [].concat(keys)) this.objects.delete(k); }
  async list({ prefix = "", limit = 1000, cursor } = {}) {
    this.ops.list++;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((k) => this.#obj(k, this.objects.get(k), false)), truncated, cursor: truncated ? String(start + limit) : undefined, delimitedPrefixes: [] };
  }
}

// ------------------------------------------------------------ Queue shim

/**
 * In-memory queue producer plus a drain() that plays the consumer side:
 * batches, explicit ack/retry, an implicit ack when the handler returns,
 * a whole-batch retry when it throws, delays, and a dead-letter list once
 * maxRetries is spent.
 */
export class Queue {
  constructor(name = "queue", { maxRetries = 3 } = {}) {
    this.name = name;
    this.maxRetries = maxRetries;
    this.pending = [];
    this.deadLetter = [];
    this.acked = [];
    this.seq = 0;
  }
  async send(body, { delaySeconds = 0 } = {}) {
    this.pending.push({ id: `m${++this.seq}`, body: structuredClone(body), attempts: 0, notBefore: delaySeconds * 1000, timestamp: new Date() });
  }
  async sendBatch(messages) { for (const m of messages) await this.send(m.body, m); }
  get size() { return this.pending.length; }

  /**
   * Deliver due messages to handler(batch). `clockMs` is a virtual clock,
   * from 0, that each delay counts against. Returns { delivered, acked,
   * retried, dead }.
   */
  async drain(handler, { batchSize = 10, clockMs = Infinity, maxBatches = 1000 } = {}) {
    const out = { delivered: 0, acked: 0, retried: 0, dead: 0, batches: 0 };
    while (out.batches < maxBatches) {
      const due = this.pending.filter((m) => m.notBefore <= clockMs).slice(0, batchSize);
      if (!due.length) break;
      out.batches++;
      this.pending = this.pending.filter((m) => !due.includes(m));
      const decided = new Map();
      const messages = due.map((m) => {
        m.attempts++;
        return {
          id: m.id, timestamp: m.timestamp, body: structuredClone(m.body), attempts: m.attempts,
          ack: () => { if (!decided.has(m)) decided.set(m, { ack: true }); },
          retry: (o = {}) => { if (!decided.has(m)) decided.set(m, { ack: false, delaySeconds: o.delaySeconds || 0 }); },
        };
      });
      const batch = {
        queue: this.name, messages,
        ackAll: () => messages.forEach((x) => x.ack()),
        retryAll: (o) => messages.forEach((x) => x.retry(o)),
      };
      let threw = false;
      try { await handler(batch); } catch { threw = true; }
      out.delivered += due.length;
      for (const m of due) {
        const d = decided.get(m) ?? (threw ? { ack: false, delaySeconds: 0 } : { ack: true });
        if (d.ack) { this.acked.push(m); out.acked++; continue; }
        if (m.attempts > this.maxRetries) { this.deadLetter.push(m); out.dead++; continue; }
        m.notBefore = (Number.isFinite(clockMs) ? clockMs : 0) + d.delaySeconds * 1000;
        this.pending.push(m);
        out.retried++;
      }
    }
    return out;
  }
}
