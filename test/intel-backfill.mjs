// INT-012 (#1080): historical CI backfill with checkpoints — pagination over
// fixed windows, attempts and jobs, persisted cursors, expired artifacts, rate
// limits, resumable idempotent replay, explicit evidence gaps.
//
// Offline; node built-ins only. The GitHub API and artifact storage are a fake
// serving a synthetic three-day history of example-org/example-repo, with
// injectable faults. The clock and sleep are fake, so rate-limit waits take no
// time. The token is a made-up string.
import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  CONTRACT, SCHEMA_VERSION, newCheckpoint, checkpointProblems, runBackfill, createMemoryStore, contentHash,
} from "../tools/intel/lib/backfill.mjs";

import { buildRecords } from "../tools/intel/ci/emit.mjs";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail)?.slice(0, 700)}` : ""}`);
}

// ── synthetic history ───────────────────────────────────────────────────────
const REPO = "example-org/example-repo";
const WF = ".github/workflows/ci.yml";
const TOKEN = "fake-backfill-token-0123456789abcdef";
const NOW = Date.parse("2026-12-19T12:00:00Z");
const FROM = "2026-12-01T00:00:00Z", TO = "2026-12-04T00:00:00Z";
const LIMITS = { ...CONTRACT.limits, per_page: 3, list_cap: 6 };
const T = (s) => new Date(Date.parse(s)).toISOString().replace(/\.000Z$/, "Z");

function storedZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), nameB = Buffer.from(name), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameB.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameB, data); centrals.push(ch, nameB);
    offset += 30 + nameB.length + data.length;
  }
  const cd = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function history() {
  const runs = [], attempts = new Map(), jobs = new Map(), artifacts = new Map(), blobs = new Map();
  let artId = 5000;
  const add = (o) => {
    const id = o.id, attemptsN = o.run_attempt ?? 1;
    const started = o.run_started_at ?? o.created_at;
    const run = {
      id, run_attempt: attemptsN, path: o.path ?? WF, event: o.event ?? "push", status: o.status ?? "completed",
      conclusion: o.conclusion ?? "success", head_sha: crypto.createHash("sha1").update(String(id)).digest("hex"),
      head_branch: o.head_branch ?? "main", head_repository: { full_name: o.head_repo ?? REPO }, repository: { full_name: REPO },
      pull_requests: o.pull_requests ?? [], created_at: o.created_at, run_started_at: started,
    };
    runs.push(run);
    for (let n = 1; n <= attemptsN; n++) {
      const aStart = n === attemptsN ? started : T(new Date(Date.parse(o.created_at) + (n - 1) * 60e3).toISOString());
      attempts.set(`${id}/${n}`, { id, run_attempt: n, status: run.status, conclusion: n < attemptsN ? "failure" : run.conclusion, run_started_at: aStart });
      const nj = o.jobs ?? 2;
      jobs.set(`${id}/${n}`, Array.from({ length: nj }, (_, k) => ({ id: id * 100 + n * 10 + k, name: `job ${k}`, status: "completed", conclusion: "success", started_at: aStart, completed_at: aStart })));
    }
    const arts = [];
    for (const a of o.artifacts ?? [{}]) {
      const aid = artId++;
      const bytes = storedZip([["results.jsonl", `{"run":${id},"artifact":${aid}}\n`]]);
      blobs.set(aid, a.tamper ? Buffer.concat([bytes.subarray(0, 40), Buffer.from("X"), bytes.subarray(41)]) : bytes);
      arts.push({
        id: aid, name: a.name ?? "intel-records", size_in_bytes: bytes.length, expired: !!a.expired,
        digest: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`,
        created_at: T(new Date(Date.parse(started) + 5 * 60e3).toISOString()), workflow_run: { id, head_sha: run.head_sha },
      });
    }
    artifacts.set(id, arts);
  };
  // Day 1: four ordinary runs, one retried, one with five jobs (two pages at per_page 3).
  add({ id: 101, created_at: "2026-12-01T01:00:00Z" });
  add({ id: 102, created_at: "2026-12-01T05:00:00Z", run_attempt: 2, run_started_at: "2026-12-01T05:30:00Z" });
  add({ id: 103, created_at: "2026-12-01T09:00:00Z", jobs: 5 });
  add({ id: 104, created_at: "2026-12-01T13:00:00Z", conclusion: "failure" });
  // Day 2: evidence problems.
  add({ id: 201, created_at: "2026-12-02T01:00:00Z", artifacts: [{ expired: true }] });
  add({ id: 202, created_at: "2026-12-02T03:00:00Z", artifacts: [] });
  add({ id: 203, created_at: "2026-12-02T05:00:00Z", artifacts: [{ tamper: true }] });
  add({ id: 204, created_at: "2026-12-02T07:00:00Z", event: "pull_request", head_branch: "feature", head_repo: "forker/example-repo", pull_requests: [{ number: 9 }] });
  add({ id: 205, created_at: "2026-12-02T09:00:00Z", status: "in_progress", conclusion: null });
  add({ id: 206, created_at: "2026-12-02T11:00:00Z", path: ".github/workflows/other.yml" });
  add({ id: 207, created_at: "2026-12-02T13:00:00Z", artifacts: [{ name: "intel-records" }, { name: "unrelated" }] });
  // Day 3: a dense hour (more than list_cap) and a quieter afternoon.
  for (let i = 0; i < 8; i++) add({ id: 301 + i, created_at: T(`2026-12-03T00:${String(5 + i * 5).padStart(2, "0")}:00Z`) });
  add({ id: 320, created_at: "2026-12-03T14:00:00Z" });
  add({ id: 321, created_at: "2026-12-03T20:00:00Z" });
  // Outside the range: must never be read.
  add({ id: 99, created_at: "2026-11-30T23:59:00Z" });
  add({ id: 401, created_at: "2026-12-04T00:00:00Z" });
  return { runs, attempts, jobs, artifacts, blobs };
}

// faults: [{ match: RegExp on path+query, times, status, headers }]; each use consumes one.
function fakeGitHub(h, { faults = [], listCap = LIMITS.list_cap, clockRef } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url, host: u.host, auth: init.headers?.authorization ?? null, redirect: init.redirect ?? null });
    const pq = u.pathname + u.search;
    const f = faults.find((x) => x.times > 0 && x.match.test(pq));
    if (f) {
      f.times--;
      if (f.throws) throw new Error("connect ECONNRESET");
      const headers = typeof f.headers === "function" ? f.headers(clockRef?.()) : (f.headers ?? {});
      return new Response("{}", { status: f.status, headers });
    }
    if (u.host === "store.blob.core.windows.net") {
      const b = h.blobs.get(Number(u.pathname.split("/").pop()));
      return new Response(b, { status: 200, headers: { "content-length": String(b.length) } });
    }
    const per = Number(u.searchParams.get("per_page") ?? 30), page = Number(u.searchParams.get("page") ?? 1);
    const slice = (arr) => arr.slice((page - 1) * per, page * per);
    let m;
    if ((m = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/([^/]+)\/runs$/))) {
      const [a, b] = u.searchParams.get("created").split("..").map((s) => Date.parse(s));
      const all = h.runs.filter((r) => Date.parse(r.created_at) >= a && Date.parse(r.created_at) <= b + 999)
        .sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at));
      return json({ total_count: all.length, workflow_runs: slice(all.slice(0, listCap)) });
    }
    if ((m = u.pathname.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/))) {
      const all = h.jobs.get(`${m[1]}/${m[2]}`);
      return all ? json({ total_count: all.length, jobs: slice(all) }) : json({ message: "Not Found" }, 404);
    }
    if ((m = u.pathname.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)$/))) {
      const a = h.attempts.get(`${m[1]}/${m[2]}`);
      return a ? json(a) : json({ message: "Not Found" }, 404);
    }
    if ((m = u.pathname.match(/\/actions\/runs\/(\d+)\/artifacts$/))) {
      const all = h.artifacts.get(Number(m[1])) ?? [];
      return json({ total_count: all.length, artifacts: slice(all) });
    }
    if ((m = u.pathname.match(/\/actions\/artifacts\/(\d+)\/zip$/))) {
      return new Response(null, { status: 302, headers: { location: `https://store.blob.core.windows.net/zips/${m[1]}` } });
    }
    return json({ message: "Not Found" }, 404);
  };
  return { fetchImpl, calls };
}

function harness(opts = {}) {
  let t = NOW;
  const sleeps = [];
  const h = history();
  const net = fakeGitHub(h, { ...opts, clockRef: () => t });
  return {
    h, net, sleeps,
    clock: () => t,
    advance: (ms) => { t += ms; },
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
  };
}

const fresh = () => newCheckpoint({ repo: REPO, workflow_path: WF, expected_artifacts: ["intel-records"], from: FROM, to: TO, now: T(new Date(NOW).toISOString()), limits: LIMITS }).checkpoint;

async function runToEnd({ hx = harness(), store = createMemoryStore(), maxRequests, maxCalls = 500, faults } = {}) {
  let saved = fresh();
  const states = [];
  let r;
  for (let i = 0; i < maxCalls; i++) {
    r = await runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, maxRequests, limits: LIMITS, onCheckpoint: (cp) => { saved = cp; } });
    states.push(r.state);
    saved = r.checkpoint;
    if (r.state === "done" || r.state === "refused") break;
    if (r.state === "paused") hx.advance(Date.parse(saved.resume_after) - hx.clock());
  }
  return { r, store, hx, states, checkpoint: saved };
}

// ── checkpoint creation ─────────────────────────────────────────────────────
{
  const base = { repo: REPO, workflow_path: WF, expected_artifacts: ["intel-records"], from: FROM, to: TO, now: "2026-12-19T12:00:00Z" };
  check("newCheckpoint: a valid request gives a running checkpoint at the start of the range",
    newCheckpoint(base).checkpoint?.state === "running" && newCheckpoint(base).checkpoint.cursor.window_start === FROM && checkpointProblems(newCheckpoint(base).checkpoint).length === 0);
  const bad = [
    ["a repo that is not owner/name", { repo: "nope" }],
    ["a path outside .github/workflows", { workflow_path: "ci.yml" }],
    ["no expected artifacts", { expected_artifacts: [] }],
    ["from after to", { from: TO, to: FROM }],
    ["a range ending inside the settle period", { to: "2026-12-19T00:00:00Z" }],
    ["times that are not times", { from: "yesterday" }],
  ];
  for (const [label, o] of bad) check(`newCheckpoint refuses ${label}`, newCheckpoint({ ...base, ...o }).problems.length > 0 && !newCheckpoint({ ...base, ...o }).checkpoint);
}

// ── uninterrupted reference run ─────────────────────────────────────────────
const ref = await runToEnd();
const refHashes = ref.store.hashes();
const recs = ref.store.records();
const byId = new Map(recs.map((r) => [r.id, r]));
const gaps = recs.filter((r) => r.kind === "ci.evidence-gap");
const gapSet = new Set(gaps.map((g) => `${g.scope}|${g.reason}`));
{
  check("reference: the backfill finishes", ref.r.state === "done" && ref.checkpoint.state === "done", ref.states);
  check("reference: one call, no conflicts", ref.states.length === 1 && ref.store.conflicts.length === 0);
  const runIds = recs.filter((r) => r.kind === "ci.backfill-run").map((r) => r.run_id).sort((a, b) => a - b);
  check("reference: every run in range is recorded except the two dropped by the list cap",
    JSON.stringify(runIds) === JSON.stringify([101, 102, 103, 104, 201, 202, 203, 204, 205, 207, 303, 304, 305, 306, 307, 308, 320, 321]), runIds);
  check("reference: runs outside the range are never read", !byId.has(`run:${REPO}:99:1`) && !byId.has(`run:${REPO}:401:1`));
  check("reference: both attempts of the retried run are stored", byId.get(`attempt:${REPO}:102:1`)?.conclusion === "failure" && byId.get(`attempt:${REPO}:102:2`)?.conclusion === "success");
  check("reference: jobs are paginated (five jobs over two pages)", byId.get(`attempt:${REPO}:103:1`)?.jobs.length === 5 && byId.get(`attempt:${REPO}:103:1`).jobs_complete === true);
  check("reference: a receipt for each good artifact", ["101", "102", "103", "104", "207", "320"].every((id) => recs.some((r) => r.kind === "ci.artifact-receipt" && String(r.run_id) === id && r.trust === "trusted")));
  check("reference: the fork pull-request artifact is collected as untrusted", recs.some((r) => r.kind === "ci.artifact-receipt" && r.run_id === 204 && r.trust === "untrusted"));
  check("reference: artifacts with other names are not collected", !recs.some((r) => r.kind === "ci.artifact-receipt" && r.name === "unrelated"));
  const expectGaps = [
    ["artifact:5004|expired", "expired artifact"],
    ["run:202:artifact:intel-records|absent", "run without the artifact"],
    ["artifact:5005|rejected:tampered", "tampered artifact"],
    ["run:205|run-not-completed", "run still in progress"],
    ["run:206|run-wrong-workflow", "run of another workflow"],
    ["window:2026-12-03T00:00:00Z..2026-12-03T01:30:00Z|window-truncated", "window over the list cap at the minimum size"],
  ];
  for (const [k, label] of expectGaps) check(`reference: missing evidence is recorded — ${label}`, gapSet.has(k), [...gapSet]);
  check("reference: no other gaps", gaps.length === expectGaps.length, [...gapSet]);
  check("reference: windows over the list cap are split (day 2 once, the day 2–3 window once, the dense hour four times down to the minimum)", ref.checkpoint.stats.window_splits === 6, ref.checkpoint.stats);
  const windows = ref.hx.net.calls.filter((c) => /\/runs\?created=/.test(c.url)).map((c) => new URL(c.url).searchParams.get("created")).filter((v, i, a) => a.indexOf(v) === i);
  const spans = windows.map((w) => w.split("..").map(Date.parse));
  const used = [...new Map(spans.map((s) => [s[0], s])).values()].sort((a, b) => a[0] - b[0]);
  // Windows actually walked: drop the ones abandoned by a split (same start, larger end).
  const walked = used.map(([a]) => [a, Math.min(...spans.filter((s) => s[0] === a).map((s) => s[1]))]);
  const contiguous = walked.every(([a], i) => i === 0 ? a === Date.parse(FROM) : a === walked[i - 1][1] + 1000) && walked.at(-1)[1] + 1000 === Date.parse(TO);
  check("reference: windows cover the range exactly once, without gaps or overlap", contiguous, windows);
  check("reference: the token goes only to the API", ref.hx.net.calls.every((c) => (c.host === "api.github.com") === (c.auth === `Bearer ${TOKEN}`)));
  check("reference: API reads refuse redirects", ref.hx.net.calls.filter((c) => c.host === "api.github.com" && !/\/zip$/.test(c.url)).every((c) => c.redirect === "error"));
  check("reference: the token is in no record or checkpoint", !JSON.stringify(ref.store.toJSON()).includes(TOKEN) && !JSON.stringify(ref.checkpoint).includes(TOKEN));
  const schemaOk = recs.every((r) => JSON.stringify(Object.keys(r).sort()) === JSON.stringify([...CONTRACT.record_kinds[r.kind]].sort()) && r.schema_version === SCHEMA_VERSION);
  check("reference: every record has exactly its contract fields", schemaOk, recs.find((r) => JSON.stringify(Object.keys(r).sort()) !== JSON.stringify([...CONTRACT.record_kinds[r.kind]].sort())));

{
  const { record } = await import("../tools/intel/ci/schema.mjs");
  const runs = recs.filter((r) => r.kind === "ci.backfill-run"), atts = recs.filter((r) => r.kind === "ci.backfill-attempt");
  const run7 = (r) => record("run", { repository: r.repo, run_id: String(r.run_id), workflow: null, commit: "0".repeat(40), event: "push" }).id;
  check("INT-007 join: each backfill run carries the id INT-007 gives that run", runs.length > 0 && runs.every((r) => r.ci_run === run7(r)));
  check("INT-007 join: each backfill attempt carries the id INT-007 gives that attempt", atts.length > 0 && atts.every((a) =>
    a.ci_attempt === record("attempt", { run: run7(a), attempt: a.attempt, started_at: "2026-12-01T00:00:00Z", finished_at: null, conclusion: "success" }).id));
}
  check("reference: a checkpoint left done does nothing", (await runBackfill({ checkpoint: ref.checkpoint, store: ref.store, fetchImpl: async () => { throw new Error("no request expected"); }, clock: () => NOW })).state === "done");
  const again = await runToEnd({ store: ref.store });
  check("replay: running the whole backfill again adds nothing", again.r.state === "done" && again.checkpoint.stats.added === 0 && again.checkpoint.stats.duplicates > 0 && JSON.stringify(ref.store.hashes()) === JSON.stringify(refHashes), again.checkpoint.stats);
}

// ── interrupted by a request budget, resumed from the persisted checkpoint ──
for (const budget of [4, 5, 7, 11, 16]) {
  const out = await runToEnd({ maxRequests: budget, store: createMemoryStore() });
  const same = JSON.stringify(out.store.hashes()) === JSON.stringify(refHashes);
  check(`budget ${budget}: interrupted backfill resumes to the same records, no duplicates, no conflicts`,
    out.r.state === "done" && out.states.length > 1 && same && out.store.conflicts.length === 0, { states: out.states.length, last: out.r.state, same, conflicts: out.store.conflicts.length });
}

// ── crash (process dies mid-run): resume from the last saved checkpoint ─────
for (const crashAt of [1, 9, 23, 40]) {
  const hx = harness();
  const store = createMemoryStore();
  let puts = 0, crashed = false;
  const crashing = { ...store, put: (r) => { if (!crashed && ++puts === crashAt) { crashed = true; throw new Error("simulated crash"); } return store.put(r); }, has: store.has };
  let saved = fresh(), threw = false;
  try {
    await runBackfill({ checkpoint: saved, store: crashing, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, onCheckpoint: (cp) => { saved = cp; } });
  } catch (e) { threw = /simulated crash/.test(e.message); }
  const cut = hx.net.calls.length;
  const durable = createMemoryStore(JSON.parse(JSON.stringify(store.toJSON())));
  const r = await runBackfill({ checkpoint: saved, store: durable, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS });
  check(`crash after ${crashAt} writes: resumes from the saved cursor to the same records`,
    threw && r.state === "done" && JSON.stringify(durable.hashes()) === JSON.stringify(refHashes) && durable.conflicts.length === 0);
  const runsIn = (calls) => new Set(calls.map((c) => c.url.match(/\/runs\/(\d+)\/artifacts\?/)?.[1]).filter(Boolean));
  const before = runsIn(hx.net.calls.slice(0, cut)), after = runsIn(hx.net.calls.slice(cut));
  const reread = [...after].filter((id) => before.has(id));
  check(`crash after ${crashAt} writes: the resume re-reads at most the run that was in progress`, reread.length <= 1, reread);
}

// ── rate limits ─────────────────────────────────────────────────────────────
{
  const hx = harness({ faults: [{ match: /\/attempts\/1$/, times: 2, status: 403, headers: (now) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) + 20) }) }] });
  const out = await runToEnd({ hx });
  check("rate limit within max_wait: waited out and finished", out.r.state === "done" && out.states.length === 1 && hx.sleeps.filter((s) => s >= 19000 && s <= 20000).length === 2, hx.sleeps);
  check("rate limit within max_wait: same records as the reference", JSON.stringify(out.store.hashes()) === JSON.stringify(refHashes));
  const hx2 = harness({ faults: [{ match: /\/artifacts\?/, times: 1, status: 429, headers: { "retry-after": "5" } }] });
  const out2 = await runToEnd({ hx: hx2 });
  check("429 with retry-after: waits retry-after seconds", out2.r.state === "done" && hx2.sleeps.includes(5000), hx2.sleeps);
}
{
  const hx = harness({ faults: [{ match: /\/runs\/103\/attempts\/1$/, times: 1, status: 403, headers: (now) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) + 3600) }) }] });
  let saved = fresh();
  const store = createMemoryStore();
  const go = () => runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, onCheckpoint: (cp) => { saved = cp; } });
  const r1 = await go(); saved = r1.checkpoint;
  check("rate limit beyond max_wait: pauses with resume_after at the reset", r1.state === "paused" && Date.parse(saved.resume_after) === Math.floor(NOW / 1000) * 1000 + 3600e3 && hx.sleeps.length === 0, { state: r1.state, resume_after: saved.resume_after, sleeps: hx.sleeps });
  check("paused: the cursor stays on the run that was interrupted", saved.cursor.window_start === "2026-12-01T00:00:00Z" && saved.cursor.index === 1, saved.cursor);
  const before = hx.net.calls.length;
  const r2 = await go();
  check("paused: calling again before resume_after makes no request", r2.state === "paused" && hx.net.calls.length === before);
  hx.advance(3600e3);
  const r3 = await go();
  check("paused: after resume_after it finishes with the same records", r3.state === "done" && JSON.stringify(store.hashes()) === JSON.stringify(refHashes) && store.conflicts.length === 0);
}
{
  const hx = harness({ faults: [{ match: /\/actions\/artifacts\/5002\/zip$/, times: 1, status: 403, headers: { "x-ratelimit-remaining": "0" } }] });
  const out = await runToEnd({ hx });
  check("rate limit on an artifact download pauses instead of recording a gap", out.states.includes("paused") && out.r.state === "done" && JSON.stringify(out.store.hashes()) === JSON.stringify(refHashes), out.states);
}

// ── transient failures and unreadable evidence ──────────────────────────────
{
  const hx = harness({ faults: [{ match: /\/runs\/101\/artifacts\?/, times: 1, status: 502 }, { match: /\/runs\/104\/attempts\/1$/, times: 1, throws: true }] });
  const out = await runToEnd({ hx });
  check("transient 502 and a reset connection are retried without a gap", out.r.state === "done" && JSON.stringify(out.store.hashes()) === JSON.stringify(refHashes) && hx.sleeps.length === 2, hx.sleeps);
}
{
  const hx = harness({ faults: [{ match: /\/runs\/101\/artifacts\?/, times: 1, status: 404 }, { match: /\/runs\/103\/attempts\/1\/jobs/, times: 1, status: 404 }, { match: /\/runs\/104\/attempts\/1$/, times: 1, status: 404 }] });
  const out = await runToEnd({ hx });
  const g = new Map(out.store.records().filter((r) => r.kind === "ci.evidence-gap").map((r) => [`${r.scope}|${r.reason}`, r]));
  check("404 on an artifact list → artifacts-unreadable gap, cause not-found", g.get("run:101|artifacts-unreadable")?.cause === "not-found", [...g.keys()]);
  check("404 on a jobs page → jobs-unreadable gap, cause not-found; attempt kept as incomplete",
    g.get("run:103:attempt:1|jobs-unreadable")?.cause === "not-found" && out.store.records().find((r) => r.id === `attempt:${REPO}:103:1`)?.jobs_complete === false);
  check("404 on an attempt → attempt-unreadable gap, cause not-found", g.get("run:104:attempt:1|attempt-unreadable")?.cause === "not-found");
  check("the backfill still finishes", out.r.state === "done");
}
{
  const hx = harness({ faults: [{ match: /created=2026-12-02/, times: 3, status: 503 }] });
  let saved = fresh();
  const store = createMemoryStore();
  const go = () => runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, onCheckpoint: (cp) => { saved = cp; } });
  const r1 = await go(); saved = r1.checkpoint;
  check("a run listing that keeps failing stops as failed, keeping its cursor", r1.state === "failed" && saved.cursor.window_start === "2026-12-02T00:00:00Z" && /503/.test(saved.last_error), { state: r1.state, cursor: saved.cursor, err: saved.last_error });
  const r2 = await go();
  check("failed: calling again resumes to the same records", r2.state === "done" && JSON.stringify(store.hashes()) === JSON.stringify(refHashes));
}

// ── CI24-06: a failed item never lets the cursor pass ───────────────────────
{
  const last = history().artifacts.get(321)[0].id;
  const cases = [
    ["503 on the final artifact (the Wave 14 fixture)", new RegExp(`/artifacts/${last}/zip$`), 503, 321],
    ["401 on an artifact download", /\/artifacts\/5002\/zip$/, 401, 103],
    ["500 on an artifact list", /\/runs\/101\/artifacts\?/, 500, 101],
    ["500 on a jobs page", /\/runs\/103\/attempts\/1\/jobs/, 500, 103],
    ["403 without a rate limit on an attempt", /\/runs\/104\/attempts\/1$/, 403, 104],
  ];
  for (const [label, match, status, runId] of cases) {
    const fault = { match, times: Infinity, status };
    const hx = harness({ faults: [fault] });
    const store = createMemoryStore();
    let saved = fresh();
    const persisted = [];
    const go = () => runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, onCheckpoint: (cp) => { persisted.push(cp); saved = cp; } });
    const r1 = await go();
    const before = persisted.at(-2)?.cursor ?? fresh().cursor;
    check(`CI24-06: ${label} → failed, cursor unmoved, run named, no gap for it`,
      r1.state === "failed" && JSON.stringify(saved.cursor) === JSON.stringify(before) && saved.last_error.includes(String(runId))
      && !store.records().some((x) => x.kind === "ci.evidence-gap" && /fetch-failed|permission-denied/.test(`${x.reason} ${x.cause}`)), { state: r1.state, cursor: saved.cursor, before, err: saved.last_error });
    const r2 = await go();
    check(`CI24-06: ${label} → still failing, a second call stays put`, r2.state === "failed" && JSON.stringify(saved.cursor) === JSON.stringify(before));
    fault.times = 0;
    const r3 = await go();
    check(`CI24-06: ${label} → once it recovers, the missing item is collected and the records match the reference`,
      r3.state === "done" && JSON.stringify(store.hashes()) === JSON.stringify(refHashes) && store.conflicts.length === 0);
  }
}

// ── CI24-03: artifact bytes per call ────────────────────────────────────────
{
  check("CI24-03: the default cap is 500 MiB per call", CONTRACT.limits.max_bytes_per_call === 500 * 1024 * 1024);
  const hx = harness(), store = createMemoryStore();
  const limits = { ...LIMITS, max_bytes_per_call: 300 };
  let saved = fresh(), calls = 0, most = 0, state;
  do {
    const from = hx.net.calls.length;
    state = (await runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits, onCheckpoint: (cp) => { saved = cp; } })).state;
    const ids = hx.net.calls.slice(from).filter((c) => c.host === "store.blob.core.windows.net").map((c) => Number(c.url.split("/").pop()));
    most = Math.max(most, ids.reduce((n, id) => n + hx.h.blobs.get(id).length, 0));
  } while (state === "running" && ++calls < 100);
  check("CI24-03: a call stops before the cap and the next resumes to the same records",
    state === "done" && calls > 0 && most <= 300 && JSON.stringify(store.hashes()) === JSON.stringify(refHashes), { state, calls, most });
}

// ── listings that end early, cursors past the end ───────────────────────────
{
  // A fake that answers one listing with a total larger than what it lists.
  const lying = async (match, by = 1) => {
    const hx = harness(), inner = hx.net.fetchImpl;
    hx.net.fetchImpl = async (url, init) => {
      const res = await inner(url, init);
      if (!match.test(url)) return res;
      const j = await res.json();
      return new Response(JSON.stringify({ ...j, total_count: j.total_count + by }), { status: 200 });
    };
    return runToEnd({ hx, maxCalls: 5 });
  };
  const gaps = (out) => out.store.records().filter((r) => r.kind === "ci.evidence-gap").map((r) => `${r.scope}|${r.reason}`);
  const jobs = await lying(/runs\/103\/attempts\/1\/jobs/);
  check("a job listing shorter than its total → jobs-incomplete gap, attempt not complete",
    gaps(jobs).includes("run:103:attempt:1|jobs-incomplete") && jobs.store.get(`attempt:${REPO}:103:1`).jobs_complete === false && jobs.r.state === "done", gaps(jobs));
  const arts = await lying(/runs\/101\/artifacts/);
  check("an artifact listing shorter than its total → artifacts-incomplete gap", gaps(arts).includes("run:101|artifacts-incomplete") && arts.r.state === "done", gaps(arts));
  const runs = await lying(/created=2026-12-01/);
  check("a run listing shorter than its total → window-incomplete gap", gaps(runs).some((g) => /^window:2026-12-01.*window-incomplete$/.test(g)) && runs.r.state === "done", gaps(runs));
  const short = await lying(/created=2026-12-03T01/, 3);
  check("…a short page ends the run listing, without another request", short.r.state === "done" && short.hx.net.calls.filter((c) => /created=2026-12-03T01/.test(c.url)).length === 1 && gaps(short).some((g) => /window-incomplete$/.test(g)));
  const full = await lying(/runs\/103\/attempts\/1\/jobs/, 4);
  check("…and an empty page before the total ends the listing", full.r.state === "done" && full.hx.net.calls.filter((c) => /runs\/103\/attempts\/1\/jobs/.test(c.url)).length === 2);
  const capped = { ...LIMITS, max_jobs_pages: 1 }, hx = harness(), store = createMemoryStore();
  await runBackfill({ checkpoint: fresh(), store, fetchImpl: hx.net.fetchImpl, clock: hx.clock, sleep: hx.sleep, limits: capped });
  check("jobs past the page limit → jobs-truncated gap, attempt not complete",
    gaps({ store }).includes("run:103:attempt:1|jobs-truncated") && store.get(`attempt:${REPO}:103:1`).jobs_complete === false && store.get(`attempt:${REPO}:101:1`).jobs_complete === true);
  // Without a total, a listing ends at its first short page.
  const nt = harness(), inner = nt.net.fetchImpl;
  nt.net.fetchImpl = async (url, init) => { const res = await inner(url, init); if (!/\/runs\?|\/jobs\?|\/artifacts\?/.test(url)) return res; const { total_count, ...j } = await res.json(); return new Response(JSON.stringify(j), { status: 200 }); };
  const bare = await runToEnd({ hx: nt, maxCalls: 5 });
  check("listings without a total are read to their first short page", bare.r.state === "done" && bare.store.has(`run:${REPO}:104:1`) && bare.store.get(`attempt:${REPO}:103:1`).jobs.length === 5 && bare.store.has(`run:${REPO}:321:1`));
  for (const [label, cursor] of [["page", { page: 9 }], ["index", { index: 99 }]]) {
    const cp = fresh();
    Object.assign(cp.cursor, cursor);
    const h2 = harness(), s2 = createMemoryStore();
    const r = await runBackfill({ checkpoint: cp, store: s2, fetchImpl: h2.net.fetchImpl, token: TOKEN, clock: h2.clock, sleep: h2.sleep, limits: LIMITS });
    check(`a cursor ${label} past the end of the listing skips nothing`, r.state === "done" && JSON.stringify(s2.hashes()) === JSON.stringify(refHashes), r.state);
  }
}

// ── attempts, free text, timeouts and waits ─────────────────────────────────
{
  // As tests.yml names them: one artifact per attempt.
  const perAttempt = (h) => {
    const [a] = h.artifacts.get(102), first = { ...a, id: 7001, name: "ci-intel-1", created_at: "2026-12-01T05:20:00Z" };
    h.blobs.set(7001, h.blobs.get(a.id));
    for (const [id, arts] of h.artifacts) h.artifacts.set(id, arts.map((x) => ({ ...x, name: id === 102 ? "ci-intel-2" : "ci-intel-1" })));
    h.artifacts.get(102).unshift(first);
  };
  const checkpoint = () => newCheckpoint({ repo: REPO, workflow_path: WF, expected_artifacts: ["ci-intel-{attempt}"], from: FROM, to: TO, now: "2026-12-19T12:00:00Z", limits: LIMITS }).checkpoint;
  const go = async (change, o = {}) => {
    const hx = harness(), store = createMemoryStore();
    perAttempt(hx.h); change?.(hx.h);
    let saved = checkpoint(), r, n = 0;
    do { r = await runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, ...o }); saved = r.checkpoint; } while (r.state === "running" && ++n < 500);
    return { r, store, hx };
  };
  const receipts = (s) => s.records().filter((r) => r.kind === "ci.artifact-receipt" && r.run_id === 102).map((r) => [r.name, r.attempt, r.envelope.provenance.run_attempt, r.envelope.provenance.run_started_at]);
  const one = await go();
  const want = [["ci-intel-2", 2, 2, "2026-12-01T05:30:00Z"], ["ci-intel-1", 1, 1, "2026-12-01T05:00:00Z"]];
  check("{attempt}: every attempt's artifact is collected and bound to its own attempt", one.r.state === "done" && JSON.stringify(receipts(one.store)) === JSON.stringify(want), receipts(one.store));
  check("{attempt}: the same records when every call has a small budget", JSON.stringify((await go(null, { maxRequests: 9 })).store.hashes()) === JSON.stringify(one.store.hashes()));
  const wrong = await go((h) => { h.artifacts.get(102)[0].created_at = "2026-12-01T05:35:00Z"; });
  check("{attempt}: an artifact created in another attempt than its name says is refused", receipts(wrong.store).length === 1 && wrong.store.records().some((r) => r.id === `gap:${REPO}:artifact:7001:rejected:mismatched`));
  const none = await go((h) => { h.artifacts.get(102).shift(); });
  check("{attempt}: an attempt without its artifact is an absent gap", none.store.records().some((r) => r.reason === "absent" && r.scope === "run:102:artifact:ci-intel-1"));
  const plain = harness();
  plain.h.artifacts.get(102)[0].created_at = "2026-12-01T05:20:00Z";
  const p = await runToEnd({ hx: plain });
  check("a plain name: an artifact of attempt 1 of a retried run is bound to attempt 1", p.store.records().find((r) => r.kind === "ci.artifact-receipt" && r.run_id === 102)?.attempt === 1);

  const again = harness(), store = createMemoryStore();
  await runToEnd({ hx: again, store });
  const zips = () => again.net.calls.filter((c) => /\/zip$/.test(c.url)).length, before = zips();
  await runToEnd({ hx: again, store });
  const kept = store.records().filter((r) => r.kind === "ci.artifact-receipt").length;
  check("a second backfill over the same store downloads no collected artifact again", kept > 0 && zips() - before === before - kept, [before, zips(), kept]);
}
{
  const address = ["person", "example.com"].join("@"), hx = harness();
  hx.h.runs.find((r) => r.id === 101).head_branch = `fix/${address}`;
  hx.h.jobs.get("101/1")[0].name = `job for ${address}`;
  const out = await runToEnd({ hx });
  check("an address in a branch or job name is not stored", out.r.state === "done" && !JSON.stringify(out.store.records()).includes(address));

  const slow = harness(), limits = { ...LIMITS, request_timeout_ms: 20, transient_retries: 0 };
  const hang = (url, init) => new Promise((_, no) => { const t = setTimeout(() => no(new Error("no timeout was set")), 2000); init.signal?.addEventListener("abort", () => { clearTimeout(t); no(init.signal.reason); }); });
  const t0 = performance.now();
  const r = await runBackfill({ checkpoint: fresh(), store: createMemoryStore(), fetchImpl: hang, clock: slow.clock, sleep: slow.sleep, limits });
  check("a request that never answers is abandoned after request_timeout_ms", r.state === "failed" && performance.now() - t0 < 1500, r.detail);

  const pause = async (headers, match = /\/actions\/artifacts\/5002\/zip$/) => {
    const h2 = harness({ faults: [{ match, times: 1, status: 429, headers }] });
    const r2 = await runBackfill({ checkpoint: fresh(), store: createMemoryStore(), fetchImpl: h2.net.fetchImpl, token: TOKEN, clock: h2.clock, sleep: h2.sleep, limits: LIMITS }).catch((e) => ({ threw: e.message }));
    return r2.checkpoint?.resume_after ? (Date.parse(r2.checkpoint.resume_after) - NOW) / 1000 : r2;
  };
  check("a rate-limited download pauses for as long as the server says", await pause({ "retry-after": "1800" }) === 1800 && await pause({ "x-ratelimit-reset": String(NOW / 1000 + 900) }) === 900);
  check("an absurd wait is cut to max_pause_s, on a download and on a listing", await pause({ "retry-after": "1e300" }) === LIMITS.max_pause_s && await pause({ "retry-after": "1e300" }, /\/runs\/101\/artifacts/) === LIMITS.max_pause_s);
}

// ── hand-over to ingestion ──────────────────────────────────────────────────
{
  const h0 = history(), T0 = Date.parse("2026-12-01T01:00:00Z"), run101 = h0.runs.find((r) => r.id === 101);
  const recs = buildRecords({
    results: [{ name: "test/a.mjs", code: 0, signal: null, status: "passed", passed: 1, total: 1, ms: 5, startedAt: T0, assertions: [{ name: "ok one", outcome: "passed" }] }],
    provenance: { repository: REPO, commit: run101.head_sha, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: "101", run_attempt: 1,
      job: "tests", workflow: "CI", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-01T01:01:00Z" },
    startedAt: T0, finishedAt: T0 + 60000, exitCode: 0,
  });
  const bytes = storedZip([["ci-intel.jsonl", recs.map((x) => JSON.stringify(x)).join("\n") + "\n"]]);
  const go = async (o = {}) => {
    const hx = harness(), art = hx.h.artifacts.get(101)[0], store = o.store ?? createMemoryStore(), sent = [];
    hx.h.blobs.set(art.id, bytes);
    art.size_in_bytes = bytes.length; art.digest = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    let saved = o.checkpoint ?? fresh(), r, n = 0;
    do {
      r = await runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS, maxRequests: o.maxRequests,
        ingest: async (batches) => { o.fail?.(); sent.push(...batches.map((b) => [b.header.batch_id, crypto.createHash("sha256").update(b.body).digest("hex")])); } });
      saved = r.checkpoint;
    } while (r.state === "running" && ++n < 500);
    return { r, store, sent, art };
  };
  const a = await go(), gapFor = (s) => s.records().filter((x) => /^not-ingested:/.test(x.reason ?? ""));
  check("ingest: the records of a trusted artifact are handed over once, in batches named after run, attempt and artifact",
    a.r.state === "done" && a.sent.length === 1 && a.sent[0][0].startsWith(`backfill-101-1-${a.art.id}`), [a.r.state, a.sent]);
  check("ingest: an artifact whose records INT-007 refuses is a not-ingested gap, and is not handed over", gapFor(a.store).length > 0 && gapFor(a.store).every((g) => g.reason === "not-ingested:invalid-records"));
  check("ingest: an untrusted artifact is neither handed over nor a gap", !gapFor(a.store).some((g) => g.scope === `artifact:${history().artifacts.get(204)[0].id}`));
  const small = await go({ maxRequests: 7 });
  check("ingest: resuming after every few requests hands over nothing twice", JSON.stringify(small.sent) === JSON.stringify(a.sent) && JSON.stringify(small.store.hashes()) === JSON.stringify(a.store.hashes()), small.sent);
  let down = true;
  const store = createMemoryStore();
  const f1 = await go({ store, fail: () => { if (down) throw new Error("ingest is down"); } });
  check("ingest: a failed hand-over stops the backfill as failed, without a receipt", f1.r.state === "failed" && !store.has(`artifact:${REPO}:${f1.art.id}`) && /ingest/.test(f1.r.checkpoint.last_error), f1.r.checkpoint.last_error);
  down = false;
  const f2 = await go({ store, checkpoint: f1.r.checkpoint });
  check("ingest: the next call hands over the same bytes under the same id and finishes", f2.r.state === "done" && JSON.stringify(f2.sent) === JSON.stringify(a.sent), f2.sent);
}

// ── checkpoint refusals ─────────────────────────────────────────────────────
{
  const cp = fresh();
  const refuse = async (label, mut, expect = {}) => {
    const c = JSON.parse(JSON.stringify(cp));
    mut(c);
    let calls = 0;
    const r = await runBackfill({ checkpoint: c, store: createMemoryStore(), fetchImpl: async () => { calls++; throw new Error("no"); }, clock: () => NOW, expect });
    check(`checkpoint refused: ${label}, with no request`, r.state === "refused" && r.problems.length > 0 && calls === 0, r.problems);
  };
  await refuse("another repository", () => {}, { repo: "someone/else" });
  await refuse("another workflow", () => {}, { workflow_path: ".github/workflows/tests.yml" });
  await refuse("other expected artifacts", () => {}, { expected_artifacts: ["other"] });
  await refuse("another range", () => {}, { range: { from: FROM, to: "2026-12-05T00:00:00Z" } });
  await refuse("another version", (c) => { c.schema_version = "intel.backfill-checkpoint/2.0.0"; });
  await refuse("an unknown field", (c) => { c.extra = true; });
  await refuse("a missing field", (c) => { delete c.cursor; });
  await refuse("a cursor outside the range", (c) => { c.cursor.window_start = "2026-11-01T00:00:00Z"; });
  await refuse("page 0", (c) => { c.cursor.page = 0; });
  await refuse("a negative index", (c) => { c.cursor.index = -1; });
  await refuse("a done state before the end of the range", (c) => { c.state = "done"; });
  await refuse("a window of zero hours", (c) => { c.window_hours = c.min_window_hours = c.cursor.window_hours = 0; });
  await refuse("a window larger than configured", (c) => { c.cursor.window_hours = 48; });
  await refuse("an unknown state", (c) => { c.state = "half-done"; });
  await refuse("stats that are not counts", (c) => { c.stats.requests = -3; });
  await refuse("not an object", (c) => { c.cursor = "x"; });
  check("checkpointProblems refuses null", checkpointProblems(null).length === 1);
}

// ── store semantics ─────────────────────────────────────────────────────────
{
  const s = createMemoryStore();
  const rec = { kind: "ci.evidence-gap", id: "gap:x:1", reason: "absent", detail: "first", observed_at: "2026-12-19T00:00:00Z" };
  check("store: first write is added", s.put(rec) === "added");
  check("store: same content with other volatile fields is a duplicate", s.put({ ...rec, detail: "second", observed_at: "2026-12-20T00:00:00Z" }) === "duplicate");
  check("store: same id, other content is a conflict, recorded, first kept", s.put({ ...rec, reason: "expired" }) === "conflict" && s.conflicts.length === 1 && s.records()[0].reason === "absent");
  check("store: content hash ignores key order", contentHash({ a: 1, b: { c: 2, d: 3 } }) === contentHash({ b: { d: 3, c: 2 }, a: 1 }));
  const pre = createMemoryStore();
  const altered = JSON.parse(JSON.stringify(byId.get(`run:${REPO}:101:1`)));
  altered.conclusion = "failure";
  pre.put(altered);
  const out = await runToEnd({ store: pre });
  check("backfill over a store holding a different record for the same id records a conflict and keeps the stored one",
    out.r.state === "done" && pre.conflicts.some((c) => c.id === `run:${REPO}:101:1`) && pre.records().find((r) => r.id === `run:${REPO}:101:1`).conclusion === "failure" && out.checkpoint.stats.conflicts === 1, out.checkpoint.stats);
}

// ── artifact age for history ────────────────────────────────────────────────
{
  check("history older than the collector's 30-day freshness limit is still collected (max_artifact_age_days 90)", CONTRACT.limits.max_artifact_age_days === 90);
  const hx = harness();
  hx.advance(40 * 86400e3);
  let saved = fresh();
  saved.updated_at = new Date(hx.clock()).toISOString();
  const store = createMemoryStore();
  const r = await runBackfill({ checkpoint: saved, store, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS });
  check("…artifacts 40 days old are collected, not refused as stale", r.state === "done" && store.records().some((x) => x.kind === "ci.artifact-receipt") && !store.records().some((x) => x.reason === "rejected:stale"));
  hx.advance(60 * 86400e3);
  const store2 = createMemoryStore();
  const r2 = await runBackfill({ checkpoint: fresh(), store: store2, fetchImpl: hx.net.fetchImpl, token: TOKEN, clock: hx.clock, sleep: hx.sleep, limits: LIMITS });
  check("…beyond 90 days they are recorded as rejected:stale gaps", r2.state === "done" && store2.records().some((x) => x.reason === "rejected:stale") && !store2.records().some((x) => x.kind === "ci.artifact-receipt"));
}

check("the contract is provisional and owned by #1080", CONTRACT.status === "provisional" && CONTRACT.issue === 1080 && SCHEMA_VERSION === "intel.backfill-checkpoint/1.3.0");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
