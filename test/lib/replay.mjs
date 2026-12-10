// Replay datasets (#199): manifest verification and a fail-closed fetch that
// serves a dataset. Contract: docs/data-contracts/replay-datasets.md.
//
// A dataset is a directory holding manifest.json plus the files it lists
// (normally responses.json). Every file is hashed in the manifest; a dataset
// whose bytes differ from its manifest is refused before any test runs.
//
// Requests are matched by the credential-free identity of #194
// (worker/lib/request-identity.js): method, host, path, sorted query with
// secret params redacted, canonical JSON body without the JSON-RPC id.
// Headers are never matched, so a test may send a real-looking key and still
// hit the dataset entry recorded without it.
//
// This is NOT the provider fault harness (#268, test/lib/provider-faults.mjs):
// that one synthesizes per-provider answers and scripted faults for the tier
// matrix. This one serves fixed, versioned, hash-verified datasets that
// several suites and clusters share.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { requestIdentity, identityKey } from "../../worker/lib/request-identity.js";
import { COMMITTABLE_LICENCE_CLASSES, LICENCE_CLASSES } from "../../worker/lib/licence-class.js";

export const REPLAY_FORMAT = "replay-dataset/1";
export const DATASET_STATES = Object.freeze(["draft", "frozen", "superseded"]);
export const PROVENANCE = Object.freeze(["synthetic", "recorded"]);
export const SYNTHETIC_DISCLAIMER =
  "Synthetic data: it does not describe any customer wallet, real issuer or asset, or a verified production incident.";

export function sha256File(p) {
  return "sha256:" + createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

export function sha256Text(s) {
  return "sha256:" + createHash("sha256").update(s).digest("hex");
}

/**
 * Verify a dataset directory against its manifest. Pure read; returns
 * { ok, errors: string[], manifest }. Checks: format, required fields,
 * state, provenance/licence rule, disclaimer, every listed file's hash, the
 * dataset hash, and that no unlisted file sits in the directory.
 */
export function verifyDataset(dir) {
  const errors = [];
  const mPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(mPath)) return { ok: false, errors: ["missing_manifest"], manifest: null };
  let m;
  try { m = JSON.parse(fs.readFileSync(mPath, "utf8")); } catch { return { ok: false, errors: ["manifest_not_json"], manifest: null }; }

  if (m.format !== REPLAY_FORMAT) errors.push("unsupported_format");
  for (const f of ["id", "version", "description", "provenance", "licence_class", "licence_id", "state", "files", "dataset_hash", "disclaimer"]) {
    if (m[f] === undefined || m[f] === null || m[f] === "") errors.push(`missing_field:${f}`);
  }
  if (m.id && path.basename(dir) !== m.id) errors.push("id_does_not_match_directory");
  if (m.state && !DATASET_STATES.includes(m.state)) errors.push("bad_state");
  if (m.provenance && !PROVENANCE.includes(m.provenance)) errors.push("bad_provenance");
  if (m.licence_class && !(m.licence_class in LICENCE_CLASSES)) errors.push("unknown_licence_class");
  if (m.licence_class && !COMMITTABLE_LICENCE_CLASSES.includes(m.licence_class)) errors.push("licence_not_committable");
  if (m.provenance === "synthetic" && m.licence_class !== "synthetic") errors.push("synthetic_with_non_synthetic_licence");
  if (m.provenance === "synthetic" && m.disclaimer !== SYNTHETIC_DISCLAIMER) errors.push("missing_disclaimer");
  if (m.provenance === "synthetic" && (m.seed === undefined || !m.generator)) errors.push("synthetic_without_seed_or_generator");

  const listed = new Set(["manifest.json"]);
  for (const f of Array.isArray(m.files) ? m.files : []) {
    listed.add(f.path);
    const fp = path.join(dir, f.path);
    if (!f.path || f.path.includes("..") || path.isAbsolute(f.path)) { errors.push(`bad_path:${f.path}`); continue; }
    if (!fs.existsSync(fp)) { errors.push(`missing_file:${f.path}`); continue; }
    if (sha256File(fp) !== f.sha256) errors.push(`hash_mismatch:${f.path}`);
  }
  if (Array.isArray(m.files) && m.dataset_hash !== datasetHash(m.files)) errors.push("dataset_hash_mismatch");
  for (const name of fs.readdirSync(dir)) {
    if (!listed.has(name)) errors.push(`unlisted_file:${name}`);
  }
  return { ok: errors.length === 0, errors, manifest: m };
}

/** Hash over the sorted (path, sha256) list: one id for the whole dataset. */
export function datasetHash(files) {
  const lines = files.map((f) => `${f.path}\t${f.sha256}`).sort().join("\n");
  return sha256Text(lines);
}

/** Load a verified dataset; throws with every error if verification fails. */
export function loadDataset(dir) {
  const v = verifyDataset(dir);
  if (!v.ok) throw new Error(`replay dataset ${dir} failed verification: ${v.errors.join(", ")}`);
  const responses = JSON.parse(fs.readFileSync(path.join(dir, "responses.json"), "utf8"));
  return { dir, manifest: v.manifest, entries: responses.entries };
}

export class UnmatchedRequestError extends Error {
  constructor(key) {
    super(`replay: unmatched request ${key}`);
    this.name = "UnmatchedRequestError";
    this.identity = key;
  }
}

export class ExhaustedEntryError extends Error {
  constructor(key) {
    super(`replay: exhausted ${key}`);
    this.name = "ExhaustedEntryError";
    this.identity = key;
  }
}

async function describe(input, init) {
  if (typeof input === "string" || input instanceof URL) {
    return { url: String(input), method: init?.method || "GET", body: init?.body ?? null };
  }
  // Request object
  const body = init?.body ?? (input.body ? await input.clone().text() : null);
  return { url: input.url, method: init?.method || input.method || "GET", body };
}

function toResponse(r) {
  const headers = new Headers(r.headers || {});
  let body = null;
  if (r.body_text !== undefined) body = r.body_text;
  else if (r.body !== undefined) {
    body = JSON.stringify(r.body);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }
  return new Response(body, { status: r.status ?? 200, headers });
}

/**
 * Build a fetch replacement serving `dataset`. Every call is counted. An
 * unmatched request throws UnmatchedRequestError carrying the identity (and
 * is recorded in stats.unmatched), so a forgotten stub fails the test instead
 * of reaching a live upstream.
 *
 * Entry shapes (responses.json):
 *   { key, response }                  same answer every time
 *   { key, responses: [r1, r2, …] }    served in order; then ExhaustedEntryError
 *   response.fault = "timeout" | "network"  rejects instead of answering
 */
export function createReplayFetch(dataset) {
  const byKey = new Map();
  for (const e of dataset.entries) {
    if (byKey.has(e.key)) throw new Error(`replay: duplicate entry ${e.key}`);
    byKey.set(e.key, { entry: e, served: 0 });
  }
  const stats = { subrequests: 0, matched: 0, unmatched: [], exhausted: [], byHost: {} };

  async function replayFetch(input, init) {
    const req = await describe(input, init);
    const id = requestIdentity(req);
    const key = identityKey(id);
    stats.subrequests++;
    stats.byHost[id.host] = (stats.byHost[id.host] || 0) + 1;
    const slot = byKey.get(key);
    if (!slot) { stats.unmatched.push(key); throw new UnmatchedRequestError(key); }
    const { entry } = slot;
    let r;
    if (Array.isArray(entry.responses)) {
      if (slot.served >= entry.responses.length) { stats.exhausted.push(key); throw new ExhaustedEntryError(key); }
      r = entry.responses[slot.served];
    } else {
      r = entry.response;
    }
    slot.served++;
    stats.matched++;
    if (r.fault === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (r.fault === "network") throw new TypeError("fetch failed");
    return toResponse(r);
  }

  /** Entries never requested: useful to assert a scenario was fully exercised. */
  function unused() {
    return [...byKey.values()].filter((s) => s.served === 0).map((s) => s.entry.key);
  }

  return { fetch: replayFetch, stats, unused };
}

/**
 * Install a replay fetch on globalThis for the duration of `fn`, restoring
 * the previous fetch afterwards (also on throw). Returns { result, stats }.
 */
export async function withReplay(dataset, fn) {
  const rf = createReplayFetch(dataset);
  const prev = globalThis.fetch;
  globalThis.fetch = rf.fetch;
  try {
    const result = await fn(rf);
    return { result, stats: rf.stats, unused: rf.unused() };
  } finally {
    globalThis.fetch = prev;
  }
}
