// INT-011 (#1079): trusted artifact collector.
//
// One call, collectArtifact(), takes a workflow run and one of its artifacts
// and returns either an accepted receipt with an upload envelope, or a
// refusal with a reason from tools/intel/contracts/collector-upload.v1.json.
// In order:
//
//   1. The run's workflow file must be on the trusted list, the run must be
//      completed and in the expected repository. Otherwise nothing is
//      downloaded (NT-T01-b).
//   2. Provenance and trust come from the GitHub API, never from the
//      artifact. A run from a pull request, a fork, another branch or another
//      event is `untrusted` (NT-T01-a).
//   3. The artifact listing must bind to the run: same run id, commit,
//      repository and name, created during the attempt asked for, not
//      expired, not older than max_age_days, with a stated digest and a size
//      under the limit.
//   4. The download asks the API with the token and redirect: "manual". A
//      redirect must go to https on a listed storage host, and is followed
//      once, without the token and with redirect: "error". The body is read
//      in chunks and abandoned once it passes max_zip_bytes.
//   5. The SHA-256 of the bytes must equal the API's digest (NT-T02-b).
//   6. The zip is inspected before anything is inflated: entry count, names
//      (traversal, absolute, drive, backslash, control characters, length,
//      depth, duplicates), symlinks, encryption, methods, declared sizes and
//      ratios, overlapping, out-of-range or unaccounted data, local/central
//      agreement.
//      Each entry is then inflated with an output cap and its size and CRC
//      are checked.
//   7. An embedded intel-provenance.json is compared with the API's
//      provenance. It never replaces it: any disagreement makes the
//      artifact untrusted.
//   8. The envelope lists the entries with their SHA-256, the API provenance
//      and the trust label. It is the collector's receipt.
//   9. buildIngestBatch() turns a trusted receipt into the INT-013 request
//      body: an INT-014 batch header from the API provenance, then the
//      INT-007 records of the artifact's .jsonl entries, each validated,
//      bound to the same run, attempt and commit, and put in the INT-014
//      envelope (ci-envelope.js). buildIngestBatches() does the same for an
//      artifact larger than one batch. signIngestRequest() signs a body
//      with INT-018 (Ed25519, identity "collector", audience "intel-ingest").
//      Nothing is sent from here.
//
// Content is held in memory as Buffers. It is never written to disk, never
// parsed as code and never executed. The token and the signing key are
// parameters; neither is put into a receipt, an envelope or a refusal.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { classifyHttp, isoTimeMs } from "./http.mjs";
import { signRequest } from "./signature.js";
import { redact } from "./failures.mjs";
import { LIMITS as BATCH_LIMITS } from "./validate.js";
import { validateArtifact, parseStrict } from "../ci/schema.mjs";
import { toEnvelope } from "./ci-envelope.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT = JSON.parse(fs.readFileSync(path.join(here, "../contracts/collector-upload.v1.json"), "utf8"));
export const SCHEMA_VERSION = `${CONTRACT.schema}/${CONTRACT.version}`;
const DAY = 86400000;

class Refusal extends Error {
  constructor(reason, detail, extra = {}) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; this.extra = extra; }
}
const refuse = (reason, detail, extra) => { throw new Refusal(reason, detail, extra); };

// ── the collector's own context ─────────────────────────────────────────────
/**
 * Problems with the environment the collector itself runs in. env is
 * process.env or a copy: GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_WORKFLOW_REF
 * ("<owner>/<repo>/<path>@<ref>"), GITHUB_REPOSITORY.
 */
export function collectorContextProblems(env, { repo, policy = CONTRACT.collector_context } = {}) {
  const out = [];
  if (!policy.events.includes(env.GITHUB_EVENT_NAME)) out.push(`event ${JSON.stringify(env.GITHUB_EVENT_NAME ?? null)} is not ${policy.events.join(" or ")}`);
  if (!policy.refs.includes(env.GITHUB_REF)) out.push(`ref ${JSON.stringify(env.GITHUB_REF ?? null)} is not ${policy.refs.join(" or ")}`);
  if (repo && env.GITHUB_REPOSITORY !== repo) out.push(`repository ${JSON.stringify(env.GITHUB_REPOSITORY ?? null)} is not ${repo}`);
  const wf = String(env.GITHUB_WORKFLOW_REF ?? "");
  const m = wf.match(/^([^/]+\/[^/]+)\/(.+)@(.+)$/);
  if (!m) out.push("GITHUB_WORKFLOW_REF is missing or malformed");
  else {
    if (repo && m[1] !== repo) out.push(`workflow belongs to ${m[1]}, not ${repo}`);
    if (!policy.workflow_files.map((f) => `${policy.workflow_dir}/${f}`).includes(m[2])) out.push(`workflow ${m[2]} is not a trusted collector workflow`);
    if (!policy.refs.includes(m[3])) out.push(`workflow ref ${m[3]} is not ${policy.refs.join(" or ")}`);
  }
  return out;
}

// The lint of the collector's workflow file (NT-T04-a) is collector-lint.mjs.

// ── provenance and trust, from the API ──────────────────────────────────────
export function apiProvenance(run, repo) {
  return {
    source: "github-actions-api",
    repo,
    run_id: run.id,
    run_attempt: run.run_attempt ?? 1,
    workflow_path: run.path ?? null,
    event: run.event ?? null,
    head_sha: run.head_sha ?? null,
    head_branch: run.head_branch ?? null,
    head_repo: run.head_repository?.full_name ?? null,
    run_started_at: run.run_started_at ?? null,
  };
}

export function trustOf(run, repo, policy = CONTRACT.trusted_source) {
  const reasons = [];
  if (!policy.events.includes(run.event)) reasons.push(`event ${run.event} is not trusted`);
  if (!policy.branches.includes(run.head_branch)) reasons.push(`branch ${run.head_branch} is not trusted`);
  if ((run.head_repository?.full_name ?? null) !== repo) reasons.push(`head repository ${run.head_repository?.full_name ?? "unknown"} is not ${repo}`);
  if (run.pull_requests && run.pull_requests.length) reasons.push("the run is attached to a pull request");
  return { trust: reasons.length ? "untrusted" : "trusted", reasons };
}

// ── bounded download ────────────────────────────────────────────────────────
function headersOf(res) {
  const h = {};
  res.headers?.forEach?.((v, k) => { h[k.toLowerCase()] = v; });
  return h;
}

function redirectAllowed(location, hosts = CONTRACT.redirect_hosts) {
  let u;
  try { u = new URL(location); } catch { return false; }
  if (u.protocol !== hosts.scheme || u.username || u.password) return false;
  return hosts.suffixes.some((s) => u.hostname.endsWith(s) && u.hostname.length > s.length);
}

async function readBounded(res, max) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > max) refuse("oversized", `content-length ${declared} > ${max}`);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    let part;
    try { part = await reader.read(); } catch (e) { refuse("fetch-failed", `the body stopped after ${total} bytes: ${e.message}`); }
    const { done, value } = part;
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); refuse("oversized", `body passed ${max} bytes`); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function httpRefusal(res, where) {
  const headers = headersOf(res), kind = classifyHttp({ status: res.status, headers });
  // The caller decides how long to wait, from the server's own numbers.
  const rate_limit = Object.fromEntries(["retry-after", "x-ratelimit-reset"].filter((k) => k in headers).map((k) => [k, headers[k]]));
  refuse(kind === "ok" ? "fetch-failed" : kind, `${where} answered ${res.status}`, kind === "rate-limited" ? { rate_limit } : {});
}

/**
 * GET the artifact zip. fetchImpl(url, init) is fetch or a fake. The token is
 * sent only to apiBase; a redirect is followed once, to a listed host, with
 * no credentials.
 */
export async function downloadArtifact({ fetchImpl, apiBase = "https://api.github.com", repo, artifactId, token, limits = CONTRACT.limits }) {
  const url = `${apiBase}/repos/${repo}/actions/artifacts/${artifactId}/zip`;
  const call = async (u, init) => {
    try { return await fetchImpl(u, { ...init, signal: AbortSignal.timeout(limits.timeout_ms) }); }
    catch (e) { refuse("fetch-failed", `${new URL(u).hostname}: ${e.message}`); }
  };
  const first = await call(url, {
    method: "GET",
    redirect: "manual",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (first.status >= 200 && first.status < 300) return readBounded(first, limits.max_zip_bytes);
  if (![301, 302, 303, 307, 308].includes(first.status)) httpRefusal(first, "artifact download");
  const location = first.headers.get("location");
  if (!location || !redirectAllowed(location)) {
    let host = "none";
    try { host = location ? new URL(location).host : "none"; } catch { host = "unparseable"; }
    refuse("redirect-untrusted", `redirect to ${host}`);
  }
  const second = await call(location, { method: "GET", redirect: "error", credentials: "omit", headers: {} });
  if (second.status === 410) refuse("expired", "storage answered 410");
  if (second.status < 200 || second.status >= 300) httpRefusal(second, "artifact storage");
  return readBounded(second, limits.max_zip_bytes);
}

// ── zip inspection ──────────────────────────────────────────────────────────
const S_IFMT = 0o170000, S_IFLNK = 0o120000;

export function nameProblem(name, limits = CONTRACT.limits) {
  if (!name) return "empty name";
  if (Buffer.byteLength(name) > limits.max_name_bytes) return "name too long";
  if (/[\x00-\x1f\x7f]/.test(name)) return "control character in name";
  if (name.includes("\\")) return "backslash in name";
  if (name.startsWith("/")) return "absolute name";
  if (/^[A-Za-z]:/.test(name)) return "drive letter in name";
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((p) => p === ".." || p === ".")) return "dot segment in name";
  if (parts.some((p) => p === "")) return "empty segment in name";
  if (parts.length > limits.max_depth) return "name too deep";
  return null;
}

/**
 * Read the central directory and check every entry before any data is
 * inflated. Returns [{ name, method, csize, size, crc, dataStart }] or throws
 * a Refusal.
 */
export function inspectZip(buf, limits = CONTRACT.limits) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) refuse("not-zip", "too short");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) refuse("not-zip", "no end-of-central-directory record");
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) refuse("unsupported-zip", "zip64");
  const disk = buf.readUInt16LE(eocd + 4), cdDisk = buf.readUInt16LE(eocd + 6);
  const countDisk = buf.readUInt16LE(eocd + 8), count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12), cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || countDisk !== count) refuse("unsupported-zip", "multi-disk archive");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) refuse("unsupported-zip", "zip64");
  if (count > limits.max_entries) refuse("too-many-entries", `${count} > ${limits.max_entries}`);
  if (cdOffset + cdSize > eocd) refuse("overlap", "central directory outside the archive");
  if (buf.readUInt16LE(eocd + 20) !== 0 || eocd + 22 !== buf.length) refuse("unaccounted-data", "bytes after the end of the archive");

  const entries = [];
  const seen = new Set();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) refuse("not-zip", "corrupt central directory");
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const attrs = buf.readUInt32LE(p + 38), local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    p += 46 + nlen + elen + clen;

    const bad = nameProblem(name, limits);
    if (bad) refuse("traversal", `${JSON.stringify(name)}: ${bad}`);
    const key = name.toLowerCase();
    if (seen.has(key)) refuse("duplicate-entry", JSON.stringify(name));
    seen.add(key);
    // The Unix mode is there whatever system the archive says it was made on.
    if (((attrs >>> 16) & S_IFMT) === S_IFLNK) refuse("symlink", JSON.stringify(name));
    if (flags & 0x1) refuse("encrypted", JSON.stringify(name));
    if (method !== 0 && method !== 8) refuse("unsupported-method", `${JSON.stringify(name)} uses method ${method}`);
    if (csize === 0xffffffff || size === 0xffffffff || local === 0xffffffff) refuse("unsupported-zip", "zip64 entry");
    if (size > limits.max_entry_bytes) refuse("oversized", `${JSON.stringify(name)} declares ${size} bytes`);
    total += size;
    if (total > limits.max_total_bytes) refuse("oversized", `entries declare more than ${limits.max_total_bytes} bytes`);
    if (size > 0 && (csize === 0 || size / csize > limits.max_ratio)) refuse("ratio-exceeded", `${JSON.stringify(name)} declares ${size} from ${csize}`);
    if (method === 0 && csize !== size) refuse("size-mismatch", `${JSON.stringify(name)} is stored with different sizes`);

    if (local + 30 > cdOffset || buf.readUInt32LE(local) !== 0x04034b50) refuse("header-mismatch", `${JSON.stringify(name)} has no local header`);
    const lnlen = buf.readUInt16LE(local + 26), lelen = buf.readUInt16LE(local + 28);
    const lname = buf.subarray(local + 30, local + 30 + lnlen).toString("utf8");
    if (lname !== name) refuse("header-mismatch", `local name ${JSON.stringify(lname)} differs from ${JSON.stringify(name)}`);
    if (buf.readUInt16LE(local + 8) !== method) refuse("header-mismatch", `${JSON.stringify(name)} method differs`);
    const lflags = buf.readUInt16LE(local + 6), described = (flags & 0x8) !== 0;
    if ((lflags ^ flags) & 0x9) refuse("header-mismatch", `${JSON.stringify(name)} flags differ`);
    // With a data descriptor the local header may leave these three at zero.
    for (const [at, want] of [[14, crc], [18, csize], [22, size]]) {
      const v = buf.readUInt32LE(local + at);
      if (v !== want && !(described && v === 0)) refuse("header-mismatch", `${JSON.stringify(name)} size or CRC differs`);
    }
    const dataStart = local + 30 + lnlen + lelen;
    if (dataStart + csize > cdOffset) refuse("overlap", `${JSON.stringify(name)} data lies outside the archive`);
    entries.push({ name, method, csize, size, crc, start: local, dataStart, end: dataStart + csize, described });
  }
  if (p !== cdOffset + cdSize || p !== eocd) refuse("unaccounted-data", "the central directory holds more than the entries it counts");
  const sorted = [...entries].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) refuse("overlap", `${JSON.stringify(sorted[i - 1].name)} and ${JSON.stringify(sorted[i].name)} overlap`);
  }
  // Every byte before the central directory belongs to an entry.
  if ((sorted[0]?.start ?? cdOffset) !== 0) refuse("unaccounted-data", "bytes before the first entry");
  for (const [i, e] of sorted.entries()) {
    const gap = buf.subarray(e.end, sorted[i + 1]?.start ?? cdOffset);
    if (!gap.length && !e.described) continue;
    const d = gap.length === 16 && gap.readUInt32LE(0) === 0x08074b50 ? gap.subarray(4) : gap;
    if (!e.described || d.length !== 12 || d.readUInt32LE(0) !== e.crc || d.readUInt32LE(4) !== e.csize || d.readUInt32LE(8) !== e.size) refuse("unaccounted-data", `bytes after ${JSON.stringify(e.name)}`);
  }
  return entries;
}

/** Inflate each inspected entry with an output cap; check size and CRC. */
export function extractEntries(buf, entries) {
  return entries.map((e) => {
    const raw = buf.subarray(e.dataStart, e.end);
    let data, used = raw.length;
    if (e.method === 0) data = Buffer.from(raw);
    else {
      try { const r = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size), info: true }); data = r.buffer; used = r.engine.bytesWritten; }
      catch (err) {
        if (err.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|larger than/i.test(err.message)) refuse("size-mismatch", `${JSON.stringify(e.name)} inflates past its declared ${e.size} bytes`);
        refuse("not-zip", `${JSON.stringify(e.name)} does not inflate: ${err.message}`);
      }
    }
    if (data.length !== e.size) refuse("size-mismatch", `${JSON.stringify(e.name)} inflates to ${data.length}, declares ${e.size}`);
    if (used !== raw.length) refuse("unaccounted-data", `bytes after the compressed data of ${JSON.stringify(e.name)}`);
    if ((zlib.crc32(data) >>> 0) !== (e.crc >>> 0)) refuse("crc-mismatch", JSON.stringify(e.name));
    return { name: e.name, size: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex"), data };
  });
}

// ── the collection ──────────────────────────────────────────────────────────
function bindingProblems({ run, artifact, repo, expect }) {
  const out = [];
  const wr = artifact.workflow_run ?? {};
  if (String(wr.id ?? "") !== String(run.id)) out.push(`artifact run ${wr.id ?? "none"} is not run ${run.id}`);
  if (wr.head_sha != null && String(wr.head_sha).toLowerCase() !== String(run.head_sha).toLowerCase()) out.push("artifact commit differs from the run's");
  if (wr.head_sha == null) out.push("artifact listing states no commit");
  if (expect.head_sha && String(expect.head_sha).toLowerCase() !== String(run.head_sha).toLowerCase()) out.push(`run commit ${run.head_sha} is not the expected ${expect.head_sha}`);
  if (expect.name && artifact.name !== expect.name) out.push(`artifact ${artifact.name} is not ${expect.name}`);
  if (expect.attempt != null) {
    if (Number(run.run_attempt ?? 1) !== Number(expect.attempt)) out.push(`run is on attempt ${run.run_attempt}, not ${expect.attempt}`);
    const created = isoTimeMs(artifact.created_at), started = isoTimeMs(run.run_started_at);
    if (created == null || started == null) out.push("cannot place the artifact in an attempt (created_at or run_started_at missing)");
    else if (created < started) out.push(`artifact was created before attempt ${run.run_attempt} started`);
    const next = expect.next_attempt_started_at;
    if (next != null && !(created < isoTimeMs(next))) out.push(`artifact was created after attempt ${Number(expect.attempt) + 1} started`);
  }
  if (run.repository?.full_name && run.repository.full_name !== repo) out.push(`run belongs to ${run.repository.full_name}`);
  return out;
}

/**
 * input = {
 *   repo, run (GET …/runs/{id}), artifact (from …/runs/{id}/artifacts),
 *   expect: { name, attempt?, head_sha?, next_attempt_started_at? },
 *     (an earlier attempt: run is GET …/runs/{id}/attempts/{n}, and
 *     next_attempt_started_at is when the attempt after it started)
 *   fetchImpl, apiBase?, token?, now (ISO), limits?, trusted?
 * }
 * Returns a receipt: { state: "accepted", envelope, entries } or
 * { state: "refused", reason, detail, provenance, rate_limit? }.
 * Branch and entry names are free text that anyone who opens a pull request
 * can choose, so a receipt carries them redacted.
 */
export async function collectArtifact(input) {
  const { repo, run, artifact, expect = {}, fetchImpl, apiBase, token, now, limits = CONTRACT.limits, trusted = CONTRACT.trusted_source } = input;
  const provenance = apiProvenance(run, repo), clean = (s) => redact(s).text;
  const base = { schema_version: SCHEMA_VERSION, collected_at: now, provenance: { ...provenance, head_branch: clean(provenance.head_branch) } };
  try {
    if (!trusted.workflow_paths.includes(run.path)) refuse("untrusted-workflow", `${run.path} is not on the trusted list`);
    if (run.repository?.full_name && run.repository.full_name !== repo) refuse("repo-mismatch", `run belongs to ${run.repository.full_name}`);
    if (run.status !== "completed") refuse("run-not-completed", `status ${run.status}`);
    const binding = bindingProblems({ run, artifact, repo, expect });
    if (binding.length) refuse("mismatched", binding.join("; "));
    if (artifact.expired === true) refuse("expired", "listed expired");
    const created = isoTimeMs(artifact.created_at), nowMs = isoTimeMs(now);
    if (created == null || nowMs == null) refuse("stale", "created_at or now is not a time");
    if (nowMs - created > limits.max_age_days * DAY) refuse("stale", `created ${artifact.created_at}, more than ${limits.max_age_days} days before ${now}`);
    if (!/^sha256:[0-9a-f]{64}$/.test(artifact.digest ?? "")) refuse("digest-missing", "no sha256 digest in the listing");
    if (!(Number(artifact.size_in_bytes) <= limits.max_zip_bytes)) refuse("oversized", `listed ${artifact.size_in_bytes} bytes`);

    const bytes = await downloadArtifact({ fetchImpl, apiBase, repo, artifactId: artifact.id, token, limits });
    const digest = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== artifact.digest) refuse("tampered", "downloaded bytes do not match the listed digest");
    const entries = extractEntries(bytes, inspectZip(bytes, limits));

    const t = trustOf(run, repo, trusted);
    const reasons = [...t.reasons];
    let embedded = null;
    const ep = entries.find((e) => e.name === CONTRACT.embedded_provenance_file);
    if (ep) {
      let claim = null;
      try { claim = JSON.parse(ep.data.toString("utf8")); } catch { reasons.push("embedded provenance is not JSON"); }
      if (claim && typeof claim === "object") {
        const differs = ["run_id", "run_attempt", "head_sha", "head_branch", "event", "workflow_path", "repo"]
          .filter((k) => k in claim && String(claim[k]) !== String(provenance[k] ?? ""));
        embedded = { present: true, used: false, differs };
        if (differs.length) reasons.push(`embedded provenance disagrees with the API on ${differs.join(", ")}`);
      }
    }
    const trust = reasons.length ? "untrusted" : "trusted";
    const envelope = {
      ...base,
      trust,
      trust_reasons: reasons.map(clean),
      artifact: { id: artifact.id, name: artifact.name, digest: artifact.digest, size_in_bytes: bytes.length, created_at: artifact.created_at },
      entries: entries.map(({ name, size, sha256 }) => ({ name: clean(name), size, sha256 })),
      embedded_provenance: embedded,
    };
    return { state: "accepted", envelope, entries };
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return { state: "refused", reason: e.reason, detail: clean(e.detail), ...e.extra, ...base };
  }
}

// ── signing ─────────────────────────────────────────────────────────────────
export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}

// ── the ingest request (INT-013, INT-014, INT-018) ─────────────────────────
const INGEST = CONTRACT.ingest;

/**
 * The INT-013 request bodies for an accepted, trusted receipt. Each is an
 * INT-014 batch header (record_type "batch"), then records of the artifact's
 * .jsonl entries, in entry and line order, in the INT-014 envelope. Returns
 * { ok: true, batches: [{ body, header, records }], records } or
 * { ok: false, reason, detail } with a reason from CONTRACT.ingest.refusals.
 *
 * An artifact over INT-014's record or byte limit becomes several batches,
 * split the same way every time, with ids "<batch_id>.<n>of<total>". A record
 * repeated in two entries is sent once; two records with one id and different
 * content refuse the artifact.
 *
 * The records are INT-007 records, checked with INT-007's validateArtifact()
 * and bound to the API provenance: every provenance and run record must name
 * the same repository, commit, run id and attempt (CI24-08). An untrusted
 * receipt is never turned into a batch.
 */
export function buildIngestBatches(result, { batch_id, created_at, producer = INGEST.producer } = {}) {
  const no = (reason, detail) => ({ ok: false, reason, detail });
  if (!result || result.state !== "accepted") return no("not-accepted", `state ${result?.state}`);
  const env = result.envelope;
  if (env?.trust !== "trusted") return no("untrusted", (env?.trust_reasons ?? []).join("; ") || "not trusted");
  const p = env.provenance;
  const files = (result.entries ?? []).filter((e) => e.name.endsWith(".jsonl"));
  if (!files.length) return no("no-records", "the artifact has no .jsonl entry");
  const lines = [], seen = new Map();
  let total = 0;
  for (const f of files) {
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(f.data); } catch { return no("invalid-records", `${f.name}: not UTF-8`); }
    const v = validateArtifact(text, { maxErrors: 5 });
    if (!v.ok) return no("invalid-records", `${f.name}: ${v.errors.map((e) => `line ${e.line} ${e.code}${e.field ? ` ${e.field}` : ""}`).join(", ")}`);
    for (const [i, raw] of text.split("\n").filter((l) => l !== "").entries()) {
      const r = parseStrict(raw);
      const kind = /^ci-intel\/([a-z]+)\//.exec(r.schema)?.[1];
      const want = kind === "provenance" ? { repository: p.repo, commit: p.head_sha, run_id: String(p.run_id), run_attempt: p.run_attempt }
        : kind === "run" ? { repository: p.repo, commit: p.head_sha, run_id: String(p.run_id) } : null;
      if (want) {
        const off = Object.keys(want).filter((k) => r[k] !== want[k]);
        if (off.length) return no("records-mismatch", `${f.name} line ${i + 1}: ${kind} ${off.join(", ")} differ from the API`);
      }
      if (kind === "attempt" && r.attempt !== p.run_attempt) return no("records-mismatch", `${f.name} line ${i + 1}: attempt ${r.attempt}, the API says ${p.run_attempt}`);
      const line = JSON.stringify(toEnvelope(r)), key = canonicalJson(r);
      if (seen.has(r.id)) {
        if (seen.get(r.id) !== key) return no("invalid-records", `${f.name} line ${i + 1}: another record has this id and different content`);
        continue;
      }
      seen.set(r.id, key);
      // The processor joins the batches of one artifact in memory, up to a limit.
      if ((total += Buffer.byteLength(raw) + 1) > INGEST.max_artifact_bytes) return no("too-large", `more than ${INGEST.max_artifact_bytes} bytes of records`);
      lines.push(line);
    }
  }
  const headerFor = (id, n) => ({
    record_type: "batch", schema_version: INGEST.batch_schema_version, batch_id: id, producer, created_at, record_count: n,
    source_repository: p.repo, source_commit: p.head_sha, source_run_id: p.run_id, source_run_attempt: p.run_attempt,
    source_workflow: p.workflow_path, source_artifact: env.artifact.name,
  });
  const size = (s) => Buffer.byteLength(s) + 1;
  // Room for the longest header any part can have, so the split never depends on its own outcome.
  const room = BATCH_LIMITS.maxBatchBytes - size(JSON.stringify(headerFor(`${batch_id}.${lines.length}of${lines.length}`, lines.length)));
  const parts = [[]];
  let used = 0;
  for (const l of lines) {
    const n = size(l);
    if (n > BATCH_LIMITS.maxLineBytes || n > room) return no("too-large", `one record of ${n} bytes`);
    if (parts.at(-1).length === BATCH_LIMITS.maxRecords || used + n > room) { parts.push([]); used = 0; }
    parts.at(-1).push(l);
    used += n;
  }
  const batches = parts.map((part, i) => {
    const header = headerFor(parts.length === 1 ? batch_id : `${batch_id}.${i + 1}of${parts.length}`, part.length);
    return { body: new TextEncoder().encode([JSON.stringify(header), ...part].join("\n") + "\n"), header, records: part.length };
  });
  return { ok: true, batches, records: lines.length };
}

/** buildIngestBatches() for a caller that sends one request: more than one batch is "too-large". */
export function buildIngestBatch(result, options) {
  const r = buildIngestBatches(result, options);
  if (!r.ok) return r;
  if (r.batches.length > 1) return { ok: false, reason: "too-large", detail: `${r.records} records need ${r.batches.length} batches` };
  return { ok: true, ...r.batches[0] };
}

/**
 * Sign an ingest batch with INT-018 (tools/intel/lib/signature.js). privateKey
 * is the collector's Ed25519 CryptoKey; key_id names it in the verifier's
 * keyring (INTEL_COLLECTOR_VERIFY_KEYS). Returns the request to send.
 */
export async function signIngestRequest({ body, privateKey, key_id, timestamp, nonce }) {
  const headers = await signRequest({
    privateKey, key_id, identity: INGEST.identity, audience: INGEST.audience,
    method: INGEST.method, path: INGEST.path, query: "", body, content_type: INGEST.content_type, timestamp, nonce,
  });
  return { method: INGEST.method, path: INGEST.path, headers: { ...headers, "content-length": String(body.byteLength) }, body };
}

/** Problems with an envelope; empty when it satisfies the contract. */
export function envelopeProblems(env) {
  const out = [];
  if (!env || typeof env !== "object") return ["not an object"];
  if (env.schema_version !== SCHEMA_VERSION) out.push(`unknown schema_version ${JSON.stringify(env.schema_version)}`);
  for (const f of CONTRACT.envelope.fields) if (!(f in env)) out.push(`missing ${f}`);
  for (const f of Object.keys(env)) if (!CONTRACT.envelope.fields.includes(f)) out.push(`unknown field ${f}`);
  if (!CONTRACT.trust_labels.includes(env.trust)) out.push(`trust ${JSON.stringify(env.trust)}`);
  const p = env.provenance;
  if (!p || typeof p !== "object") out.push("missing provenance");
  else {
    for (const f of CONTRACT.envelope.provenance_fields) if (!(f in p)) out.push(`provenance.${f} missing`);
    for (const f of Object.keys(p)) if (!CONTRACT.envelope.provenance_fields.includes(f)) out.push(`unknown field provenance.${f}`);
    if (p.source !== "github-actions-api") out.push("provenance.source is not github-actions-api");
    if (!Number.isInteger(p.run_id) || !Number.isInteger(p.run_attempt)) out.push("provenance run_id and run_attempt must be integers");
    if (!/^[0-9a-f]{40}$/.test(p.head_sha ?? "")) out.push("provenance.head_sha is not a 40-hex commit");
  }
  const a = env.artifact;
  if (!a || typeof a !== "object") out.push("missing artifact");
  else {
    for (const f of CONTRACT.envelope.artifact_fields) if (!(f in a)) out.push(`artifact.${f} missing`);
    if (!/^sha256:[0-9a-f]{64}$/.test(a.digest ?? "")) out.push("artifact.digest is not sha256:<hex>");
  }
  if (!Array.isArray(env.entries)) out.push("entries is not a list");
  else for (const e of env.entries) {
    if (nameProblem(e?.name ?? "")) out.push(`entry name ${JSON.stringify(e?.name)}`);
    if (!/^[0-9a-f]{64}$/.test(e?.sha256 ?? "")) out.push(`entry ${JSON.stringify(e?.name)} sha256`);
    if (!Number.isInteger(e?.size)) out.push(`entry ${JSON.stringify(e?.name)} size`);
  }
  if (isoTimeMs(env.collected_at) == null) out.push("collected_at is not a time");
  return out;
}
