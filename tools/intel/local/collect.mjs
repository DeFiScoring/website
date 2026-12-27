// tools/intel/local/collect.mjs: the trusted CI collector command (INT-011, #1079).
//
//   node --no-warnings tools/intel/local/collect.mjs --repo owner/name --run ID \
//     --artifact 'ci-intel-{attempt}' [--attempt N] <one destination>
//
//   --out DIR                    a dry run: receipts and unsigned batches as files in a new directory
//   --workspace DIR              through the local pipeline to staged evidence
//   --ingest-url URL             hosted: signed requests to the ingest Worker, only from the
//                                collector workflow; also needs --key-id
//
// --artifact may be repeated or hold a comma-separated list. "tests.yml=NAME"
// expects NAME only from runs of that workflow file. Without --attempt every
// attempt of the run is read.
//
// GH_TOKEN reads the GitHub API. The signing key is read from the environment
// variable that identities.v1.json names, and only for --ingest-url. Neither is
// printed or written. Exit code: 0 everything expected arrived, 1 refused or
// failed, 2 wrong usage. Docs: docs/intel/collector.md.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import IDENTITIES from "../contracts/identities.v1.json" with { type: "json" };
import { CONTRACT as BACKFILL, PER_ATTEMPT, bindArtifacts, githubRead } from "../lib/backfill.mjs";
import { CI_ALLOW } from "../lib/ci-envelope.js";
import { REGISTRY } from "../lib/ci-registry.mjs";
import { CONTRACT, buildIngestBatches, collectArtifact, collectorContextProblems, signIngestRequest } from "../lib/collector.mjs";
import { redact } from "../lib/failures.mjs";
import { PATTERNS } from "../lib/quarantine.js";
import { classifyRecord } from "../lib/redaction.js";
import { validateBatch } from "../lib/validate.js";
import { openPipeline, PipelineError } from "./pipeline.mjs";
import { openWorkspace, outsideGit, WorkspaceError } from "./workspace.mjs";

export const SIGNING_KEY_ENV = IDENTITIES.identities[CONTRACT.ingest.identity].credentials[0].name;
/** One batch is sent at most this often, and a run waits for the endpoint at most this long in all. */
export const MAX_SENDS = 4, MAX_WAIT_S = 60, MAX_TOTAL_WAIT_S = 240;
const BACKOFF_S = [2, 8, 30];
const MAX_ANSWER_BYTES = 64 * 1024, MAX_ATTEMPTS = 100;
const SEND_TIMEOUT_MS = CONTRACT.limits.timeout_ms;
const ARRIVED = new Set(["written", "staged", "delivered"]);

/** Ends the command. code 2 is wrong usage. The detail is printed, so it never holds a token, a key or an answer's text. */
export class Stop extends Error {
  constructor(reason, detail, { code = 1, ...more } = {}) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; this.code = code; this.more = more; }
}
/** What an unexpected error is called. Its message can quote what was being read. */
export const errorCode = (e) => String(e?.code ?? e?.name ?? "unknown");
export const usage = (detail) => { throw new Stop("usage", detail, { code: 2 }); };

/** ["a", "tests.yml=b,c"] → [{ workflow: null, name: "a" }, { workflow: "tests.yml", name: "b" }, { workflow: null, name: "c" }]. */
export function expectedNames(values) {
  return values.flatMap((v) => v.split(",")).map((v) => {
    const m = /^(?:([A-Za-z0-9_.-]+\.ya?ml)=)?(.*)$/s.exec(v);
    if (!new RegExp(PATTERNS.artifact).test(m[2].replaceAll(PER_ATTEMPT, "1"))) usage("--artifact is not an artifact name");
    return { workflow: m[1] ?? null, name: m[2] };
  });
}

export function options(argv) {
  let v;
  try {
    v = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      repo: { type: "string" }, run: { type: "string" }, attempt: { type: "string" }, artifact: { type: "string", multiple: true },
      out: { type: "string" }, workspace: { type: "string" }, "ingest-url": { type: "string" }, "key-id": { type: "string" },
    } }).values;
  } catch { usage("unknown or incomplete option"); }
  if (!new RegExp(PATTERNS.repository).test(v.repo ?? "")) usage("--repo is not owner/name");
  if (!/^[1-9]\d{0,14}$/.test(v.run ?? "")) usage("--run is not a run id");
  if (v.attempt !== undefined && !/^[1-9]\d?$/.test(v.attempt)) usage("--attempt is not an attempt number");
  if (!v.artifact?.length) usage("--artifact names no artifact");
  const modes = ["out", "workspace", "ingest-url"].filter((m) => v[m] !== undefined);
  if (modes.length !== 1) usage("name exactly one of --out, --workspace and --ingest-url");
  if (!v[modes[0]]) usage(`--${modes[0]} is empty`);
  if (modes[0] === "ingest-url") {
    let host = null;
    try { host = new URL(v["ingest-url"]).host; } catch { /* below */ }
    // The text itself must be the exact endpoint: nothing is normalised away, so what is sent is what was signed.
    if (!host || v["ingest-url"] !== `https://${host}${CONTRACT.ingest.path}`) usage(`--ingest-url is not https://<host>${CONTRACT.ingest.path}`);
    if (!new RegExp(PATTERNS.collector).test(v["key-id"] ?? "")) usage("--key-id is not a key id");
  } else if (v["key-id"] !== undefined) usage("--key-id belongs to --ingest-url");
  return { repo: v.repo, run_id: Number(v.run), attempt: v.attempt === undefined ? null : Number(v.attempt), expected: expectedNames(v.artifact),
    mode: modes[0], target: v[modes[0]], key_id: v["key-id"] };
}

// ── destinations ────────────────────────────────────────────────────────────
// Each is { receipt?(id, receipt), deliver(batches) → { state, ... }, close?() }.

/** The real path of --out: outside a git checkout, and new or empty. */
export function newDirectory(dir) {
  const real = outsideGit(dir, "--out");
  if (fs.existsSync(real) && (!fs.statSync(real).isDirectory() || fs.readdirSync(real).length)) throw new Stop("not-empty", "--out names something other than a new or empty directory");
  return real;
}

function toFiles(dir) {
  const real = newDirectory(dir);
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  const write = (name, data) => fs.writeFileSync(path.join(real, name), data, { flag: "wx", mode: 0o600 });
  return {
    receipt: (id, r) => write(`artifact-${id}.receipt.json`, JSON.stringify(r.envelope ?? r, null, 2) + "\n"),
    async deliver(batches) {
      // Ingest removes a credential before it stores a batch. Nothing would do that for a plain file.
      for (const b of batches) {
        const v = validateBatch(b.body, { registry: REGISTRY });
        if (!v.ok) return { state: "refused", reason: v.error.code };
        if ([v.header, ...v.records].some((r) => ["quarantine", "refuse"].includes(classifyRecord(r, { allow: CI_ALLOW }).disposition))) return { state: "refused", reason: "restricted-content" };
      }
      for (const b of batches) write(`${b.header.batch_id}.ndjson`, b.body);
      return { state: "written" };
    },
  };
}

function toWorkspace(o, deps) {
  const ws = (deps.openWorkspace ?? openWorkspace)(o.target);
  let pipe;
  try { pipe = (deps.openPipeline ?? openPipeline)(ws, { sleep: deps.sleep }); } catch (e) { ws.close(); throw e; }
  return {
    async deliver(batches) {
      try { return await pipe.deliver(batches); } catch (e) {
        if (!(e instanceof PipelineError)) throw e;
        if (e.final) return { state: "refused", reason: e.code };
        throw new Stop("pipeline", e.code, e.retry_after_s ? { retry_after_s: e.retry_after_s } : {});
      }
    },
    close() { pipe.close(); ws.close(); },
  };
}

async function signingKey(env) {
  const text = env[SIGNING_KEY_ENV];
  if (!text) throw new Stop("no-signing-key", `${SIGNING_KEY_ENV} is not set`);
  try {
    const der = Buffer.from(text.replace(/-----(?:BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, ""), "base64");
    return await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]);
  } catch { throw new Stop("bad-signing-key", `${SIGNING_KEY_ENV} is not an Ed25519 private key in PKCS #8`); }
}

/** The answer's JSON, or null when it is too large, broken off or not JSON. */
async function answerOf(res) {
  const chunks = [];
  let n = 0;
  try {
    for await (const c of res.body ?? []) { if ((n += c.byteLength) > MAX_ANSWER_BYTES) return null; chunks.push(c); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return null; }
}

function toEndpoint(o, privateKey, { fetchImpl, clock, sleep }) {
  let waited = 0;
  /** One batch until it is stored. The same bytes every time; a new nonce and signature every time. */
  async function send(b) {
    for (let n = 1; ; n++) {
      const r = await signIngestRequest({ body: b.body, privateKey, key_id: o.key_id, timestamp: Math.floor(clock() / 1000) });
      let res = null;
      try { res = await fetchImpl(o.target, { method: r.method, headers: r.headers, body: r.body, redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }); } catch { /* no answer: the batch may be stored or not */ }
      const status = res?.status ?? null;
      if (status !== null && (status < 200 || (status >= 300 && status < 400))) throw new Stop("redirected", "the endpoint answered with a redirect; it is not followed", { status });
      const answer = res ? await answerOf(res) : null;
      if (status === 200 || status === 202) {
        // An answer that cannot be read says nothing, so the batch is sent again, which changes nothing there.
        if (answer) {
          if (answer.batch_id !== b.header.batch_id || typeof answer.exact !== "boolean") throw new Stop("unexpected-answer", "the endpoint's answer is not about this batch", { status });
          return { exact: answer.exact };
        }
      } else if (status !== null && status < 500 && status !== 429) {
        // Final. 429 alone is not: it is the endpoint's "later" (quota or backlog), with a Retry-After.
        const reason = /^[a-z_]{1,40}$/.test(answer?.error?.code ?? "") ? answer.error.code : "refused";
        if ([409, 413, 422].includes(status)) return { refused: reason, status };
        throw new Stop("refused-by-endpoint", reason, { status });
      }
      const asked = Number(res?.headers.get("retry-after") ?? NaN), said = Number.isFinite(asked) && asked > 0;
      const wait = said ? asked : BACKOFF_S[n - 1];
      if (n >= MAX_SENDS || wait > MAX_WAIT_S || waited + wait > MAX_TOTAL_WAIT_S) {
        throw new Stop("endpoint-unavailable", `a batch was not confirmed as stored after ${n} tries`, { status, ...(said ? { retry_after_s: asked } : {}) });
      }
      waited += wait;
      await sleep(wait * 1000);
    }
  }
  return {
    async deliver(batches) {
      let altered = false;
      for (const b of batches) {
        const r = await send(b);
        if (r.refused) return { state: "refused", reason: r.refused, status: r.status };
        altered ||= !r.exact;
      }
      // Ingest removed a credential: the bytes are no longer the signed ones, and the processor will hold them.
      return altered ? { state: "held", reason: "altered" } : { state: "delivered" };
    },
  };
}

// ── the run ─────────────────────────────────────────────────────────────────
const same = (a, b) => ["id", "path", "event", "head_sha", "head_branch"].every((k) => a[k] === b[k]) && a.head_repository?.full_name === b.head_repository?.full_name;

const unread = (what, r) => new Stop(r.kind, `${what} could not be read`, { status: r.status, ...(r.resume_after ? { resume_after: r.resume_after } : {}) });
/** GitHub no longer has it: that is an answer, not a failed read. */
export const isGone = (r) => !r.ok && ["not-found", "expired"].includes(r.kind);

/** Every entry of a paged list, null when it is gone, or a Stop: a list that is not whole is never worked on. */
export async function readList(get, url, key, maxPages) {
  const all = [], { per_page } = BACKFILL.limits;
  for (let p = 1; ; p++) {
    const l = await get(`${url}?per_page=${per_page}&page=${p}`);
    if (isGone(l)) return null;
    if (!l.ok) throw unread(`the list of ${key}`, l);
    const page = l.json[key] ?? [], total = l.json.total_count;
    all.push(...page);
    if (!all.every((a) => Number.isSafeInteger(a?.id) && a.id > 0)) throw new Stop("mismatched", `the list of ${key} holds an entry without an id`);
    if (all.length >= total || page.length < per_page) {
      if (all.length < total) throw new Stop(`${key}-incomplete`, `the list of ${key} ended early`);
      return all;
    }
    if (p >= maxPages) throw new Stop(`${key}-incomplete`, `more ${key} than are read`);
  }
}

/** The run, its attempts, the numbers of those that are gone, and its artifacts, or a Stop. */
export async function readRun(o, get) {
  const base = `/repos/${o.repo}/actions/runs/${o.run_id}`;
  const r = await get(base);
  if (!r.ok) throw unread("the run", r);
  const run = r.json, latest = run.run_attempt ?? 1;
  if (run.id !== o.run_id || !Number.isInteger(latest) || latest < 1 || latest > MAX_ATTEMPTS) throw new Stop("mismatched", "the API answered with another run");
  if (o.attempt !== null && o.attempt > latest) throw new Stop("not-found", `the run has ${latest} attempts`);
  const attempts = [], gone = [];
  for (let n = 1; n <= latest; n++) {
    const a = await get(`${base}/attempts/${n}`);
    // An attempt that is gone has no start time, so no artifact can be bound to it.
    if (isGone(a)) gone.push(n);
    else if (!a.ok) throw unread(`attempt ${n}`, a);
    if (a.ok && (!same(a.json, run) || a.json.run_attempt !== n)) throw new Stop("mismatched", `attempt ${n} is not one of this run`);
    // A pull request named on either makes the attempt untrusted.
    attempts.push(a.ok ? { ...run, ...a.json, pull_requests: [...(run.pull_requests ?? []), ...(a.json.pull_requests ?? [])] } : { ...run, run_attempt: n, run_started_at: null });
  }
  const artifacts = await readList(get, `${base}/artifacts`, "artifacts", BACKFILL.limits.max_artifact_pages);
  if (!artifacts) throw new Stop("not-found", "the list of artifacts could not be read");
  return { run, attempts, gone, artifacts };
}

/** The artifact names expected from this run's workflow, each once. */
export const namesFor = (o, run) => [...new Set(o.expected.filter((e) => e.workflow === null || `${CONTRACT.collector_context.workflow_dir}/${e.workflow}` === run.path).map((e) => e.name))];

/** collectArtifact, tried again when the download broke off. */
async function download(input, sleep) {
  const { transient_retries, transient_backoff_s } = BACKFILL.limits;
  for (let n = 0; ; n++) {
    const r = await collectArtifact(input());
    if (r.reason !== "fetch-failed" || n >= transient_retries) return r;
    await sleep((transient_backoff_s[n] ?? 1) * 1000);
  }
}

/** What every read of GitHub needs: a token and, in GitHub Actions, the collector's own workflow. */
export function mayRead(env, repo) {
  const problems = env.GITHUB_ACTIONS === "true" ? collectorContextProblems(env, { repo }) : [];
  if (problems.length) throw new Stop("wrong-context", redact(problems.join("; ")).text);
  if (!env.GH_TOKEN) throw new Stop("no-token", "GH_TOKEN is not set");
}

async function collect(o, report, { fetchImpl, clock, sleep, env }, destination) {
  const token = env.GH_TOKEN;
  const { run, attempts, artifacts } = await readRun(o, (p) => githubRead({ fetchImpl, token, clock, sleep }, p));
  const names = namesFor(o, run);
  if (!names.length) throw new Stop("nothing-expected", "no --artifact is expected from this run's workflow");
  const wanted = bindArtifacts({ expected: names, starts: attempts.map((a) => a.run_started_at ?? null), artifacts })
    .filter((w) => o.attempt === null || w.attempt === null || w.attempt === o.attempt)
    .map((w) => ({ ...w, matches: w.matches.filter((m) => o.attempt === null || m.attempt === o.attempt) }));
  for (const { name, attempt: named, matches } of wanted) {
    if (!matches.length) report.artifacts.push({ name, attempt: named ?? o.attempt, state: "absent" });
    for (const { artifact, attempt, next } of matches) {
      const line = { name, attempt, artifact_id: artifact.id, state: "failed" };
      report.artifacts.push(line);
      const r = await download(() => ({
        repo: o.repo, run: attempts[attempt - 1], artifact, fetchImpl, token, now: new Date(clock()).toISOString(),
        expect: { name, attempt, head_sha: run.head_sha, next_attempt_started_at: next },
      }), sleep);
      destination.receipt?.(artifact.id, r);
      // Only the code: a detail names branches, entries and fields that whoever made the artifact chose.
      if (r.state !== "accepted") {
        Object.assign(line, { state: "refused", reason: r.reason });
        // GitHub did not hand it over: the other artifacts would fare no better.
        if (["rate-limited", "fetch-failed", "permission-denied"].includes(r.reason)) throw new Stop(r.reason, "an artifact could not be downloaded", r.rate_limit ? { rate_limit: r.rate_limit } : {});
        continue;
      }
      line.trust = r.envelope.trust;
      const b = buildIngestBatches(r, { batch_id: `collect-${o.run_id}-${attempt}-${artifact.id}`, created_at: r.envelope.artifact.created_at });
      if (!b.ok) { Object.assign(line, { state: "refused", reason: b.reason }); continue; }
      Object.assign(line, { records: b.records, batches: b.batches.length });
      Object.assign(line, await destination.deliver(b.batches));
    }
  }
}

/** deps: { fetchImpl, clock (ms), sleep (ms), env }, and for tests openWorkspace and openPipeline. Returns { code, report }. */
export async function main(argv, deps = {}) {
  const d = { fetchImpl: fetch, clock: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), env: process.env, ...deps };
  const report = { command: "collect", state: "failed", artifacts: [] };
  let destination = null;
  try {
    const o = options(argv);
    Object.assign(report, { repo: o.repo, run_id: o.run_id, mode: o.mode });
    const hosted = o.mode === "ingest-url";
    if (hosted && d.env.GITHUB_ACTIONS !== "true") throw new Stop("wrong-context", "--ingest-url is only for the collector workflow");
    mayRead(d.env, o.repo);
    destination = hosted ? toEndpoint(o, await signingKey(d.env), d) : o.mode === "out" ? toFiles(o.target) : toWorkspace(o, d);
    await collect(o, report, d, destination);
    const done = report.artifacts.length > 0 && report.artifacts.every((a) => ARRIVED.has(a.state));
    return { code: done ? 0 : 1, report: { ...report, state: done ? "done" : "incomplete" } };
  } catch (e) {
    const known = e instanceof Stop ? e : e instanceof WorkspaceError ? new Stop(e.code, e.message) : new Stop("internal", errorCode(e));
    return { code: known.code, report: { ...report, state: "failed", reason: known.reason, detail: known.detail, ...known.more } };
  } finally { destination?.close?.(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  // The Workers' log lines go to stderr: stdout holds the report and nothing else.
  console.log = console.error;
  const { code, report } = await main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exitCode = code;
}
