// INT-012 (#1080): historical CI backfill with checkpoints.
//
// Walks one workflow's runs in fixed `created` windows, oldest first. For
// each run it reads every attempt and its jobs, lists the run's artifacts and
// collects the expected ones through INT-011's collectArtifact. Everything
// goes into a content-keyed store, so a replay adds nothing twice. The cursor
// is written after every run (onCheckpoint), so an interrupted backfill
// resumes at the run it was on. Rate limits are waited out up to max_wait_s,
// then the backfill pauses with resume_after. A read or download that fails for a
// reason that may pass (blocking_causes) stops the backfill as failed with the
// cursor still on that run (CI24-06). Evidence that is gone or refused for good
// is written down as a ci.evidence-gap record, never skipped silently.
//
// Contract: tools/intel/contracts/backfill-checkpoint.v1.json. Docs:
// docs/intel/backfill.md. Nothing here runs on its own: fetchImpl, the clock,
// sleep, the store and onCheckpoint are all injected.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyHttp, isoTimeMs } from "./http.mjs";
import { ciRunId, ciAttemptId } from "./ci-join.mjs";
import { collectArtifact, buildIngestBatches, canonicalJson, CONTRACT as COLLECTOR } from "./collector.mjs";
import { redact } from "./failures.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT = JSON.parse(fs.readFileSync(path.join(here, "../contracts/backfill-checkpoint.v1.json"), "utf8"));
export const SCHEMA_VERSION = `${CONTRACT.schema}/${CONTRACT.version}`;
const HOUR = 3600e3;
/** In an expected artifact name: the attempt number, for workflows that name artifacts per attempt. */
export const PER_ATTEMPT = "{attempt}";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const clone = (v) => JSON.parse(JSON.stringify(v));

class Stop extends Error {
  constructor(kind, detail, extra = {}) { super(`${kind}: ${detail}`); this.kind = kind; this.detail = detail; Object.assign(this, extra); }
}

// ── checkpoint ──────────────────────────────────────────────────────────────
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WF_RE = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const zeroStats = () => Object.fromEntries(CONTRACT.checkpoint.stats_fields.map((f) => [f, 0]));

/** A new checkpoint, or problems. `to` must be settle_hours before now. */
export function newCheckpoint({ repo, workflow_path, expected_artifacts, from, to, now, limits = CONTRACT.limits }) {
  const problems = [];
  if (!REPO_RE.test(repo ?? "")) problems.push("repo is not owner/name");
  if (!WF_RE.test(workflow_path ?? "")) problems.push("workflow_path is not .github/workflows/<file>.yml");
  if (!Array.isArray(expected_artifacts) || !expected_artifacts.length || !expected_artifacts.every((n) => typeof n === "string" && n)) problems.push("expected_artifacts must name at least one artifact");
  const f = isoTimeMs(from), t = isoTimeMs(to), n = isoTimeMs(now);
  if (f == null || t == null || n == null) problems.push("from, to and now must be ISO times");
  else {
    if (f >= t) problems.push("from must be before to");
    if (t > n - limits.settle_hours * HOUR) problems.push(`to must be at least ${limits.settle_hours} h before now, so every run in range has finished`);
  }
  if (problems.length) return { problems };
  return {
    problems,
    checkpoint: {
      schema_version: SCHEMA_VERSION,
      repo, workflow_path,
      expected_artifacts: [...expected_artifacts].sort(),
      range: { from: iso(f), to: iso(t) },
      window_hours: limits.window_hours,
      min_window_hours: limits.min_window_hours,
      cursor: { window_start: iso(f), window_hours: limits.window_hours, page: 1, index: 0 },
      state: "running", resume_after: null, last_error: null,
      stats: zeroStats(),
      updated_at: iso(n),
    },
  };
}

/** Problems with a checkpoint, and with resuming it for `expect` (repo, workflow, artifacts, range). */
export function checkpointProblems(cp, expect = {}) {
  if (!cp || typeof cp !== "object" || Array.isArray(cp)) return ["checkpoint is not an object"];
  const out = [];
  if (cp.schema_version !== SCHEMA_VERSION) out.push(`checkpoint version ${JSON.stringify(cp.schema_version)} is not ${SCHEMA_VERSION}`);
  for (const f of CONTRACT.checkpoint.fields) if (!(f in cp)) out.push(`missing ${f}`);
  for (const f of Object.keys(cp)) if (!CONTRACT.checkpoint.fields.includes(f)) out.push(`unknown field ${f}`);
  if (out.length) return out;
  if (expect.repo && cp.repo !== expect.repo) out.push(`checkpoint is for ${cp.repo}, not ${expect.repo}`);
  if (expect.workflow_path && cp.workflow_path !== expect.workflow_path) out.push(`checkpoint is for ${cp.workflow_path}, not ${expect.workflow_path}`);
  if (expect.expected_artifacts && [...expect.expected_artifacts].sort().join("\n") !== [...cp.expected_artifacts].sort().join("\n")) out.push("checkpoint expects other artifacts");
  if (expect.range && (iso(isoTimeMs(expect.range.from)) !== cp.range.from || iso(isoTimeMs(expect.range.to)) !== cp.range.to)) out.push("checkpoint covers another range");
  if (!REPO_RE.test(cp.repo)) out.push("repo is not owner/name");
  if (!WF_RE.test(cp.workflow_path)) out.push("workflow_path is not a workflow file");
  if (!CONTRACT.checkpoint.states.includes(cp.state)) out.push(`state ${JSON.stringify(cp.state)}`);
  const f = isoTimeMs(cp.range?.from), t = isoTimeMs(cp.range?.to);
  if (f == null || t == null || f >= t) out.push("range is not a time range");
  const c = cp.cursor;
  if (![cp.window_hours, cp.min_window_hours, c?.window_hours].every((h) => Number.isFinite(h) && h > 0)) out.push("window sizes are not positive numbers");
  if (cp.state === "done" && c?.window_start !== cp.range?.to) out.push("state is done but the cursor is not at the end of the range");
  if (!c || typeof c !== "object") out.push("cursor missing");
  else {
    for (const k of CONTRACT.checkpoint.cursor_fields) if (!(k in c)) out.push(`cursor.${k} missing`);
    const ws = isoTimeMs(c.window_start);
    if (ws == null || (f != null && ws < f) || (t != null && ws > t)) out.push("cursor.window_start is outside the range");
    if (f != null && ws != null && ((ws - f) % 60000) !== 0) out.push("cursor.window_start is not on a minute boundary from range.from");
    if (!Number.isInteger(c.page) || c.page < 1) out.push("cursor.page must be an integer ≥ 1");
    if (!Number.isInteger(c.index) || c.index < 0) out.push("cursor.index must be an integer ≥ 0");
    if (!(c.window_hours >= cp.min_window_hours && c.window_hours <= cp.window_hours)) out.push("cursor.window_hours is outside the configured sizes");
  }
  if (cp.resume_after != null && isoTimeMs(cp.resume_after) == null) out.push("resume_after is not a time");
  if (!cp.stats || CONTRACT.checkpoint.stats_fields.some((k) => !Number.isInteger(cp.stats[k]) || cp.stats[k] < 0)) out.push("stats are not counts");
  return out;
}

// ── store ───────────────────────────────────────────────────────────────────
function stripVolatile(record) {
  const r = clone(record);
  for (const p of CONTRACT.volatile_fields) {
    const parts = p.split(".");
    let o = r;
    for (const k of parts.slice(0, -1)) o = o?.[k];
    if (o && typeof o === "object") delete o[parts.at(-1)];
  }
  return r;
}
export function contentHash(record) {
  return crypto.createHash("sha256").update(canonicalJson(stripVolatile(record))).digest("hex");
}

/**
 * In-memory content-keyed store with the interface the backfill needs:
 * put(record) → "added" | "duplicate" | "conflict", has(id), get(id), records(),
 * conflicts, toJSON(). A conflict keeps the first record and is recorded.
 * INT-013/014 provide the real store; this one is for tests and dry runs.
 */
export function createMemoryStore(snapshot = null) {
  const map = new Map((snapshot?.records ?? []).map((r) => [r.id, { hash: contentHash(r), record: clone(r) }]));
  const conflicts = [...(snapshot?.conflicts ?? [])];
  return {
    put(record) {
      if (!record?.id) throw new Error("record without id");
      const hash = contentHash(record);
      const have = map.get(record.id);
      if (!have) { map.set(record.id, { hash, record: clone(record) }); return "added"; }
      if (have.hash === hash) return "duplicate";
      conflicts.push({ id: record.id, kept: have.hash, offered: hash });
      return "conflict";
    },
    has: (id) => map.has(id),
    get: (id) => (map.has(id) ? clone(map.get(id).record) : null),
    records: () => [...map.values()].map((v) => v.record).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    hashes: () => Object.fromEntries([...map.entries()].map(([k, v]) => [k, v.hash]).sort()),
    conflicts,
    toJSON() { return { records: this.records(), conflicts: clone(conflicts) }; },
  };
}

// ── GitHub reads ────────────────────────────────────────────────────────────
function headersOf(res) {
  const h = {};
  res?.headers?.forEach?.((v, k) => { h[k.toLowerCase()] = v; });
  return h;
}

function rateLimitWaitMs(headers, nowMs, limits) {
  // No server can ask for a longer pause than max_pause_s.
  const bounded = (ms) => Math.min(Math.max(0, ms), limits.max_pause_s * 1000);
  const ra = Number(headers["retry-after"]);
  if (headers["retry-after"] != null && Number.isFinite(ra)) return bounded(ra * 1000);
  const reset = Number(headers["x-ratelimit-reset"]);
  if (headers["x-ratelimit-reset"] != null && Number.isFinite(reset)) return bounded(reset * 1000 - nowMs);
  return limits.default_rate_limit_wait_s * 1000;
}

async function ghGet(ctx, pathAndQuery) {
  const { limits } = ctx;
  let rl = 0, tr = 0;
  for (;;) {
    if (ctx.requestsThisCall >= ctx.maxRequests) throw new Stop("budget", `request budget of ${ctx.maxRequests} used`);
    ctx.requestsThisCall++;
    ctx.cp.stats.requests++;
    let res = null;
    try {
      res = await ctx.fetchImpl(`${ctx.apiBase}${pathAndQuery}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(limits.request_timeout_ms),
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(ctx.token ? { authorization: `Bearer ${ctx.token}` } : {}) },
      });
    } catch { res = null; }
    if (res && res.status >= 200 && res.status < 300) {
      let json = null;
      try { json = await res.json(); } catch { /* not JSON, or the body stopped */ }
      return json && typeof json === "object" ? { ok: true, json } : { ok: false, kind: "fetch-failed", status: res.status };
    }
    const headers = headersOf(res);
    const kind = classifyHttp(res ? { status: res.status, headers } : { error: true });
    if (kind === "rate-limited") {
      const wait = rateLimitWaitMs(headers, ctx.clock(), limits);
      if (wait <= limits.max_wait_s * 1000 && rl < limits.max_rate_limit_retries) {
        rl++; ctx.cp.stats.rate_limit_waits++;
        await ctx.sleep(wait);
        continue;
      }
      throw new Stop("rate-limit", `rate limited on ${pathAndQuery.split("?")[0]}`, { resume_after: iso(ctx.clock() + wait) });
    }
    if (kind === "fetch-failed" && tr < limits.transient_retries) {
      await ctx.sleep((limits.transient_backoff_s[tr] ?? 1) * 1000);
      tr++;
      continue;
    }
    return { ok: false, kind, status: res?.status ?? null };
  }
}

/**
 * One GitHub API read outside a backfill, with the same bounds: rate limits
 * and transient failures are waited out as above. Returns { ok: true, json } or
 * { ok: false, kind, status, resume_after? }; it never throws for an answer.
 */
export async function githubRead({ fetchImpl, token = null, apiBase = "https://api.github.com", clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), limits = CONTRACT.limits }, pathAndQuery) {
  const ctx = { fetchImpl, token, apiBase, clock, sleep, limits, cp: { stats: zeroStats() }, maxRequests: Infinity, requestsThisCall: 0 };
  try { return await ghGet(ctx, pathAndQuery); } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return { ok: false, kind: "rate-limited", status: null, resume_after: e.resume_after };
  }
}

// ── records ─────────────────────────────────────────────────────────────────
function put(ctx, record) {
  const r = ctx.store.put(record);
  ctx.cp.stats[r === "added" ? "added" : r === "duplicate" ? "duplicates" : "conflicts"]++;
  return r;
}

function gap(ctx, scope, reason, cause = null, detail = "") {
  const r = put(ctx, {
    kind: "ci.evidence-gap", schema_version: SCHEMA_VERSION,
    id: `gap:${ctx.cp.repo}:${scope}:${reason}`,
    repo: ctx.cp.repo, scope, reason, cause, detail: redact(detail).text, observed_at: iso(ctx.clock()),
  });
  if (r === "added") ctx.cp.stats.gaps++;
}

const provenance = (ctx) => ({ source: "github-actions-api", repo: ctx.cp.repo, fetched_at: iso(ctx.clock()) });
// Job and branch names are free text, so they are stored redacted.
const pickJob = (j) => ({ id: j.id, name: redact(j.name).text, status: j.status ?? null, conclusion: j.conclusion ?? null, started_at: j.started_at ?? null, completed_at: j.completed_at ?? null });
// A listing without a total ends at its first short page. One that ends before
// its own total is not complete, and the caller records that.
const hasTotal = (json) => Number.isInteger(json.total_count);
const lastPage = (page, read, json, per_page) => page.length < per_page || (hasTotal(json) && read >= json.total_count);
const isShort = (read, json) => hasTotal(json) && read < json.total_count;
const ARTIFACT_GAPS = new Set(["expired", "not-found"]);
const BLOCKING = new Set(CONTRACT.blocking_causes);
// CI24-06: the cursor never passes an item whose retrieval may still succeed.
function blockIfRetryable(kind, what) {
  if (BLOCKING.has(kind)) throw new Stop("item-failed", `${kind}: ${what}`);
}

/** Hand a trusted artifact's records to ctx.ingest, when there is one. */
async function deliver(ctx, receipt, scope, batch_id) {
  if (!ctx.ingest || receipt.envelope.trust !== "trusted") return;
  const b = buildIngestBatches(receipt, { batch_id, created_at: receipt.envelope.artifact.created_at });
  if (!b.ok) { gap(ctx, scope, `not-ingested:${b.reason}`, null, b.detail); return; }
  try { await ctx.ingest(b.batches, receipt.envelope); } catch (e) { throw new Stop("item-failed", redact(`ingest: ${scope} (${e.message})`).text); }
}

/**
 * Which listed artifacts are the expected ones, and of which attempt. starts
 * holds when each attempt started, or null. The API does not say which attempt
 * uploaded an artifact: it is the last one that had started when the artifact
 * was created. Returns [{ name, attempt, matches: [{ artifact, attempt, next }] }],
 * where attempt is null for a name without {attempt}, no match means absent, and
 * next is when the attempt after it started.
 */
export function bindArtifacts({ expected, starts, artifacts }) {
  const attemptAt = (created) => { let n = null; starts.forEach((s, i) => { if (isoTimeMs(s) != null && isoTimeMs(s) <= isoTimeMs(created)) n = i + 1; }); return n; };
  const wanted = expected.flatMap((name) => name.includes(PER_ATTEMPT)
    ? starts.map((_, i) => ({ name: name.replaceAll(PER_ATTEMPT, String(i + 1)), attempt: i + 1 })) : [{ name, attempt: null }]);
  return wanted.map(({ name, attempt: named }) => ({
    name, attempt: named,
    matches: artifacts.filter((x) => x.name === name).sort((x, y) => x.id - y.id).map((artifact) => {
      const attempt = named ?? attemptAt(artifact.created_at) ?? starts.length;
      return { artifact, attempt, next: starts.slice(attempt).find((s) => isoTimeMs(s) != null) ?? null };
    }),
  }));
}

async function processRun(ctx, run) {
  const { cp } = ctx;
  const repo = cp.repo;
  ctx.cp.stats.runs++;
  if (run.path !== cp.workflow_path) { gap(ctx, `run:${run.id}`, "run-wrong-workflow", null, String(run.path)); return; }
  put(ctx, {
    kind: "ci.backfill-run", schema_version: SCHEMA_VERSION,
    id: `run:${repo}:${run.id}:${run.run_attempt ?? 1}`, ci_run: ciRunId(repo, run.id),
    repo, run_id: run.id, run_attempt: run.run_attempt ?? 1, workflow_path: run.path,
    event: run.event ?? null, status: run.status ?? null, conclusion: run.conclusion ?? null,
    head_sha: run.head_sha ?? null, head_branch: redact(run.head_branch).text, head_repo: run.head_repository?.full_name ?? null,
    created_at: run.created_at ?? null, run_started_at: run.run_started_at ?? null,
    provenance: provenance(ctx),
  });
  if (run.status !== "completed") { gap(ctx, `run:${run.id}`, "run-not-completed", null, `status ${run.status}`); return; }

  for (let n = 1; n <= (run.run_attempt ?? 1); n++) {
    if (ctx.store.has(`attempt:${repo}:${run.id}:${n}`)) { ctx.cp.stats.duplicates++; continue; }
    const a = await ghGet(ctx, `/repos/${repo}/actions/runs/${run.id}/attempts/${n}`);
    if (!a.ok) blockIfRetryable(a.kind, `run ${run.id} attempt ${n} (HTTP ${a.status})`);
    if (!a.ok) { gap(ctx, `run:${run.id}:attempt:${n}`, "attempt-unreadable", a.kind, `HTTP ${a.status}`); continue; }
    const jobs = [];
    let complete = true;
    for (let p = 1; ; p++) {
      if (p > ctx.limits.max_jobs_pages) { gap(ctx, `run:${run.id}:attempt:${n}`, "jobs-truncated", null, `${jobs.length} jobs read`); complete = false; break; }
      const j = await ghGet(ctx, `/repos/${repo}/actions/runs/${run.id}/attempts/${n}/jobs?per_page=${ctx.limits.per_page}&page=${p}`);
      if (!j.ok) blockIfRetryable(j.kind, `run ${run.id} attempt ${n} jobs page ${p} (HTTP ${j.status})`);
      if (!j.ok) { gap(ctx, `run:${run.id}:attempt:${n}`, "jobs-unreadable", j.kind, `HTTP ${j.status}`); complete = false; break; }
      const page = j.json.jobs ?? [];
      jobs.push(...page);
      if (!lastPage(page, jobs.length, j.json, ctx.limits.per_page)) continue;
      if (isShort(jobs.length, j.json)) { gap(ctx, `run:${run.id}:attempt:${n}`, "jobs-incomplete", null, `${jobs.length} of ${j.json.total_count} jobs listed`); complete = false; }
      break;
    }
    ctx.cp.stats.attempts++;
    put(ctx, {
      kind: "ci.backfill-attempt", schema_version: SCHEMA_VERSION,
      id: `attempt:${repo}:${run.id}:${n}`, ci_attempt: ciAttemptId(repo, run.id, n),
      repo, run_id: run.id, attempt: n,
      status: a.json.status ?? null, conclusion: a.json.conclusion ?? null, run_started_at: a.json.run_started_at ?? null,
      jobs: [...new Map(jobs.map((x) => [x.id, pickJob(x)])).values()].sort((x, y) => x.id - y.id),
      jobs_complete: complete,
      provenance: provenance(ctx),
    });
  }

  const artifacts = [];
  for (let p = 1; ; p++) {
    if (p > ctx.limits.max_artifact_pages) { gap(ctx, `run:${run.id}`, "artifacts-truncated", null, `${artifacts.length} artifacts read`); break; }
    const l = await ghGet(ctx, `/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=${ctx.limits.per_page}&page=${p}`);
    if (!l.ok) blockIfRetryable(l.kind, `run ${run.id} artifact list page ${p} (HTTP ${l.status})`);
    if (!l.ok) { gap(ctx, `run:${run.id}`, "artifacts-unreadable", l.kind, `HTTP ${l.status}`); return; }
    const page = l.json.artifacts ?? [];
    artifacts.push(...page);
    if (!lastPage(page, artifacts.length, l.json, ctx.limits.per_page)) continue;
    if (isShort(artifacts.length, l.json)) gap(ctx, `run:${run.id}`, "artifacts-incomplete", null, `${artifacts.length} of ${l.json.total_count} artifacts listed`);
    break;
  }

  // When each attempt started.
  const latest = run.run_attempt ?? 1;
  const starts = Array.from({ length: latest }, (_, i) => i + 1 === latest ? run.run_started_at ?? null
    : ctx.store.get(`attempt:${repo}:${run.id}:${i + 1}`)?.run_started_at ?? null);

  for (const { name, matches } of bindArtifacts({ expected: cp.expected_artifacts, starts, artifacts })) {
    if (!matches.length) { gap(ctx, `run:${run.id}:artifact:${name}`, "absent"); continue; }
    for (const { artifact: art, attempt, next } of matches) {
      const id = `artifact:${repo}:${art.id}`;
      if (ctx.store.has(id)) { ctx.cp.stats.duplicates++; continue; }
      if (ctx.requestsThisCall + 2 > ctx.maxRequests) throw new Stop("budget", `request budget of ${ctx.maxRequests} used`);
      // CI24-03: a cap on artifact bytes per call. One artifact always fits, so
      // a call makes progress whatever the limit.
      const listed = Number(art.size_in_bytes) || 0;
      if (ctx.bytesThisCall > 0 && ctx.bytesThisCall + listed > ctx.limits.max_bytes_per_call) throw new Stop("budget", `artifact byte budget of ${ctx.limits.max_bytes_per_call} used`);
      const counting = async (u, init) => { ctx.requestsThisCall++; ctx.cp.stats.requests++; return ctx.fetchImpl(u, init); };
      const r = await ctx.collect({
        repo, run: { ...run, run_attempt: attempt, run_started_at: starts[attempt - 1] }, artifact: art,
        expect: { name, attempt, head_sha: run.head_sha, next_attempt_started_at: next },
        fetchImpl: counting, apiBase: ctx.apiBase, token: ctx.token, now: iso(ctx.clock()),
        limits: { ...COLLECTOR.limits, max_age_days: ctx.limits.max_artifact_age_days },
      });
      // A refused download may have read up to the collector's own cap.
      ctx.bytesThisCall += r.state === "accepted" ? r.envelope.artifact.size_in_bytes
        : ["tampered", "oversized"].includes(r.reason) ? COLLECTOR.limits.max_zip_bytes : listed;
      if (r.state === "accepted") {
        // Before the receipt: a crash in between sends the same bytes under the
        // same batch ids again, and never leaves a receipt for records not sent.
        await deliver(ctx, r, `artifact:${art.id}`, `backfill-${run.id}-${attempt}-${art.id}`);
        ctx.cp.stats.receipts++;
        put(ctx, {
          kind: "ci.artifact-receipt", schema_version: SCHEMA_VERSION, id,
          repo, run_id: run.id, attempt, artifact_id: art.id, name,
          trust: r.envelope.trust, envelope: r.envelope,
        });
      } else if (r.reason === "rate-limited") {
        throw new Stop("rate-limit", "rate limited on an artifact download", { resume_after: iso(ctx.clock() + rateLimitWaitMs(r.rate_limit ?? {}, ctx.clock(), ctx.limits)) });
      } else {
        blockIfRetryable(r.reason, `artifact ${art.id} of run ${run.id} (${r.detail ?? ""})`);
        gap(ctx, `artifact:${art.id}`, ARTIFACT_GAPS.has(r.reason) ? r.reason : `rejected:${r.reason}`, r.reason, r.detail ?? "");
      }
    }
  }
}

async function persist(ctx) {
  ctx.cp.updated_at = iso(ctx.clock());
  await ctx.onCheckpoint(clone(ctx.cp));
}

/** Process the cursor's window from its page and index to the end; advance the cursor. */
async function processWindow(ctx) {
  const { cp, limits } = ctx;
  const c = cp.cursor;
  const startMs = isoTimeMs(c.window_start), endMs = Math.min(startMs + c.window_hours * HOUR, isoTimeMs(cp.range.to));
  const created = `${iso(startMs)}..${iso(endMs - 1000)}`;
  const wf = path.posix.basename(cp.workflow_path);
  for (let page = c.page; ; page++) {
    const r = await ghGet(ctx, `/repos/${cp.repo}/actions/workflows/${encodeURIComponent(wf)}/runs?created=${encodeURIComponent(created)}&per_page=${limits.per_page}&page=${page}`);
    if (!r.ok) throw new Stop("list-failed", `${r.kind} (HTTP ${r.status}) listing runs created ${created}, page ${page}`);
    const runs = r.json.workflow_runs ?? [], before = (page - 1) * limits.per_page;
    const total = hasTotal(r.json) ? r.json.total_count : before + runs.length + (runs.length < limits.per_page ? 0 : 1);
    // A cursor past the end of the listing would skip runs, so the window is read
    // again, which adds nothing twice. An empty page before that end is a gap (below).
    if (c.index > runs.length || (page > 1 && hasTotal(r.json) && before >= Math.min(total, limits.list_cap))) { c.page = 1; c.index = 0; await persist(ctx); return; }
    if (page === 1 && c.index === 0 && total > limits.list_cap) {
      if (c.window_hours / 2 >= cp.min_window_hours) {
        c.window_hours /= 2;
        cp.stats.window_splits++;
        await persist(ctx);
        return;
      }
      gap(ctx, `window:${iso(startMs)}..${iso(endMs)}`, "window-truncated", null, `${total} runs listed, ${limits.list_cap} readable`);
    }
    for (let i = c.index; i < runs.length; i++) {
      await processRun(ctx, runs[i]);
      c.index = i + 1;
      await persist(ctx);
    }
    const readable = Math.min(total, limits.list_cap);
    if (runs.length < limits.per_page || page * limits.per_page >= readable) {
      if (before + runs.length < readable) gap(ctx, `window:${iso(startMs)}..${iso(endMs)}`, "window-incomplete", null, `${before + runs.length} of ${readable} runs listed`);
      break;
    }
    c.page = page + 1;
    c.index = 0;
    await persist(ctx);
  }
  cp.cursor = { window_start: iso(endMs), window_hours: cp.window_hours, page: 1, index: 0 };
  await persist(ctx);
}

/**
 * Run (or resume) a backfill.
 * input = { checkpoint, store, fetchImpl, token?, apiBase?, clock (ms), sleep(ms),
 *           maxRequests?, onCheckpoint?(cp), limits?, collect?, expect?,
 *           ingest?(batches, envelope) }
 * ingest gets the INT-013 request bodies of each trusted artifact once it is
 * collected. It must store by batch id: after a crash the same batch comes
 * again. If it throws, the backfill stops as failed on that artifact.
 * Returns { state, checkpoint, problems?, detail? }. state is done, running
 * (budget used: call again), paused (resume_after), failed (a listing, read
 * or download failed; the cursor is unmoved: call again) or refused (bad checkpoint; nothing was requested).
 */
export async function runBackfill(input) {
  const {
    checkpoint, store, fetchImpl, token = null, apiBase = "https://api.github.com",
    clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    maxRequests = Infinity, onCheckpoint = async () => {}, limits = CONTRACT.limits,
    collect = collectArtifact, expect = {}, ingest = null,
  } = input;
  const problems = checkpointProblems(checkpoint, expect);
  if (problems.length) return { state: "refused", problems, checkpoint };
  const cp = clone(checkpoint);
  if (cp.state === "done") return { state: "done", checkpoint: cp, detail: "already done" };
  if (cp.resume_after && clock() < isoTimeMs(cp.resume_after)) return { state: "paused", checkpoint: cp, detail: `resume_after ${cp.resume_after} not reached` };
  cp.state = "running"; cp.resume_after = null; cp.last_error = null;
  const ctx = { cp, store, fetchImpl, token, apiBase, clock, sleep, maxRequests, onCheckpoint, limits, collect, ingest, requestsThisCall: 0, bytesThisCall: 0 };
  let detail = null;
  try {
    while (isoTimeMs(cp.cursor.window_start) < isoTimeMs(cp.range.to)) await processWindow(ctx);
    cp.state = "done";
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    detail = e.detail;
    if (e.kind === "rate-limit") { cp.state = "paused"; cp.resume_after = e.resume_after; }
    else if (e.kind === "list-failed" || e.kind === "item-failed") { cp.state = "failed"; cp.last_error = e.detail; }
    else cp.state = "running";
  }
  await persist(ctx);
  return { state: cp.state, checkpoint: clone(cp), ...(detail ? { detail } : {}) };
}
