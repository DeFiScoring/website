// A small GitHub Actions API for the local intel commands (#1079, #1080): runs,
// attempts, jobs, artifacts and their storage host, over an injected fetch. The
// artifacts are real zip files holding valid ci-intel records. Synthetic data.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { buildRecords } from "../../tools/intel/ci/emit.mjs";
import { rekey } from "../../tools/intel/ci/rekey.mjs";

export const REPO = "example-org/example-repo", WF = ".github/workflows/tests.yml";
export const TOKEN = "fake-github-token-for-tests-0123456789";
export const NOW = Date.parse("2026-12-19T12:00:00Z");
export const HEAD = "a".repeat(40);
const T = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

export function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), packed = zlib.deflateRawSync(data), nameB = Buffer.from(name), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30), ch = Buffer.alloc(46);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(packed.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameB.length, 26);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(packed.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameB.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameB, packed); centrals.push(ch, nameB);
    offset += 30 + nameB.length + packed.length;
  }
  const cd = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/** The records of one attempt as .jsonl. `plant` is put into an assertion name after the producer's own filter, as an old producer would. */
export function records({ run_id, attempt = 1, tests = 1, plant = "boom", commit = HEAD }) {
  const at = Date.parse("2026-12-19T10:00:00Z");
  const results = Array.from({ length: tests }, (_, i) => ({ name: `test/t${i}.mjs`, code: 1, signal: null, status: "failed", passed: 1, total: 2, ms: 5, startedAt: at, timedOut: false,
    firstFailure: "bad zzplanted", assertions: [{ name: `ok ${i}`, outcome: "passed" }, { name: "bad zzplanted", outcome: "failed" }] }));
  const recs = buildRecords({ results, startedAt: at, finishedAt: at + 300000, exitCode: 1,
    provenance: { repository: REPO, commit, ref: "refs/heads/main", event: "push", source_trust: "trusted-default-branch", run_id: String(run_id), run_attempt: attempt, job: "worker", workflow: "Tests", producer: { name: "defi-test-runner", version: "1.0.0" }, produced_at: "2026-12-19T10:10:00Z" } });
  return rekey(recs.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" ? v.replaceAll("zzplanted", () => plant) : v]))))
    .map((r) => JSON.stringify(r) + "\n").join("");
}

/**
 * jobs and conclusions are { [attempt]: value }; without them one job passed, and
 * each attempt ended as the run did.
 * runs: [{ id, attempts?, created?, jobs?, conclusions?, artifacts?: [{ name, attempt, text?, bytes?, expired? }], ...fields of the run }]
 * faults: [{ match, times, status, headers, throws, hook }], each use takes one.
 */
export function github(runs, { faults = [] } = {}) {
  const calls = [], byId = new Map(), blobs = new Map();
  let nextId = 5000;
  for (const { id, attempts = 1, created = NOW - 5 * 3600e3, artifacts, jobs = {}, conclusions = {}, ...over } of runs) {
    const run = { id, run_attempt: attempts, path: WF, event: "push", status: "completed", conclusion: "success", head_sha: HEAD, head_branch: "main",
      head_repository: { full_name: REPO }, repository: { full_name: REPO }, pull_requests: [], created_at: T(created), run_started_at: T(created + (attempts - 1) * 600e3), ...over };
    const list = (artifacts ?? Array.from({ length: attempts }, (_, i) => ({ name: `ci-intel-${i + 1}`, attempt: i + 1 }))).map((a) => {
      const bytes = a.bytes ?? zip([["ci-intel.jsonl", a.text ?? records({ run_id: id, attempt: a.attempt ?? 1 })]]), aid = nextId++;
      blobs.set(aid, a.serve ?? bytes);
      return { id: aid, name: a.name, size_in_bytes: bytes.length, expired: a.expired === true, digest: `sha256:${sha256(bytes)}`,
        created_at: T(created + ((a.attempt ?? 1) - 1) * 600e3 + 300e3), workflow_run: { id, head_sha: run.head_sha } };
    });
    byId.set(id, { run, list, jobs, attempt: (n) => (n >= 1 && n <= attempts ? { ...run, run_attempt: n, run_started_at: T(created + (n - 1) * 600e3), status: n < attempts ? "completed" : run.status, conclusion: conclusions[n] ?? run.conclusion } : null) });
  }
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), pq = u.pathname + u.search;
    calls.push({ url, host: u.host, auth: init.headers?.authorization ?? null });
    const f = faults.find((x) => x.times > 0 && x.match.test(pq));
    if (f) {
      f.times--;
      if (f.throws) throw new Error("connect ECONNRESET");
      return new Response("{}", { status: f.status, headers: f.headers ?? {} });
    }
    if (u.host === "store.blob.core.windows.net") return new Response(blobs.get(Number(u.pathname.split("/").pop())), { status: 200 });
    if (u.host !== "api.github.com" || !u.pathname.startsWith(`/repos/${REPO}/actions/`)) return json({}, 404);
    const p = u.pathname.slice(`/repos/${REPO}/actions/`.length), per = Number(u.searchParams.get("per_page") ?? 30), page = Number(u.searchParams.get("page") ?? 1);
    const part = (key, all) => json({ total_count: all.length, [key]: all.slice((page - 1) * per, page * per) });
    let m;
    if ((m = /^runs\/(\d+)$/.exec(p))) return byId.has(+m[1]) ? json(byId.get(+m[1]).run) : json({}, 404);
    if ((m = /^runs\/(\d+)\/attempts\/(\d+)$/.exec(p))) { const a = byId.get(+m[1])?.attempt(+m[2]); return a ? json(a) : json({}, 404); }
    if ((m = /^runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(p))) return part("jobs", byId.get(+m[1])?.jobs[+m[2]] ?? [{ id: +m[1] * 10 + +m[2], name: "worker", status: "completed", conclusion: "success" }]);
    if ((m = /^runs\/(\d+)\/artifacts$/.exec(p))) return part("artifacts", byId.get(+m[1])?.list ?? []);
    if ((m = /^artifacts\/(\d+)\/zip$/.exec(p))) return new Response(null, { status: 302, headers: { location: `https://store.blob.core.windows.net/zips/${m[1]}` } });
    if (/^workflows\/tests\.yml\/runs$/.test(p)) {
      const [a, b] = u.searchParams.get("created").split("..").map((s) => Date.parse(s));
      return part("workflow_runs", [...byId.values()].map((r) => r.run).filter((r) => Date.parse(r.created_at) >= a && Date.parse(r.created_at) <= b).reverse());
    }
    return json({}, 404);
  };
  return { fetchImpl, calls, artifactId: (run, i = 0) => byId.get(run).list[i].id };
}

/**
 * openWorkspace, but after `ops` uses of the database and the buckets every
 * further one fails: what is on disk is then what a process killed at that
 * point leaves. `used` counts them.
 */
export function dyingWorkspace(openWorkspace, ops) {
  const state = { used: 0 };
  const step = () => { if (++state.used > ops) throw new Error("the process is gone"); };
  const guard = (o, names) => new Proxy(o, { get: (t, k) => {
    const v = t[k];
    if (typeof v !== "function") return v;
    return names.includes(k) ? (...a) => { step(); return v.apply(t, a); } : v.bind(t);
  } });
  const open = (dir, options) => {
    const ws = openWorkspace(dir, options);
    return { ...ws, db: guard(ws.db, ["prepare", "batch"]), buckets: Object.fromEntries(Object.entries(ws.buckets).map(([k, b]) => [k, guard(b, ["head", "get", "put", "delete", "list"])])) };
  };
  return { open, state };
}

/** Every byte a command left in a directory, as one string. */
export const everything = (fs, path, dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name)).toString("latin1")).join("\n");
