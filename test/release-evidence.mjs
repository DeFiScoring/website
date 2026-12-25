// Release evidence (#133 follow-up): artifact fetch outcomes, rollback-target
// basis, served static identity, the second read of both stamps and the
// attestation's time (#586), records checked against their listed run, the
// serving version's identity and a publisher whose record is unread (#585),
// scheduled-run observation and legacy GitHub Pages. Offline: every API, fetch and download is a stub.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classifyHttp, readZipEntry, collectRecords, recordMismatch, staticIdentity, workerIdentity, probeServed, observeSchedule, legacyPages,
         listScheduledRuns, scheduleObservation, collectAttestations, buildEvidence, summaryMarkdown, HOURLY_TITLE, isHourlyRun, FETCH_STATES, FAIL_ON,
         isoTimeMs, scheduleFindings, scheduleCheck, scheduleSummaryMarkdown, SCHEDULE_FAIL_ON, secondPublisherBuilds, readSecondPublisher, readCheckRuns, readBranchPolicy } from "../scripts/release-evidence.mjs";
import { buildLedger, identifyPublisher } from "../scripts/release-ledger.mjs";
import { buildRecord } from "../scripts/release-record.mjs";
import { smokeRecord } from "../scripts/smoke.mjs";
import { attest } from "../scripts/attest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const NOW = "2026-12-10T12:00:00Z";
const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40), M = "f".repeat(40);

// ---------------------------------------------------------------- HTTP classes
const H = (status, headers = {}) => ({ status, headers });
check("classify: 2xx ok", classifyHttp(H(200)) === "ok");
check("classify: 401 permission-denied", classifyHttp(H(401)) === "permission-denied");
check("classify: 403 without rate-limit headers is permission-denied", classifyHttp(H(403, { "x-ratelimit-remaining": "41" })) === "permission-denied");
check("classify: 403 with x-ratelimit-remaining 0 is rate-limited", classifyHttp(H(403, { "x-ratelimit-remaining": "0" })) === "rate-limited");
check("classify: 403 with retry-after is rate-limited (secondary limit)", classifyHttp(H(403, { "retry-after": "60" })) === "rate-limited");
check("classify: 429 rate-limited", classifyHttp(H(429)) === "rate-limited");
check("classify: 404 not-found", classifyHttp(H(404)) === "not-found");
check("classify: 410 expired (artifact past retention)", classifyHttp(H(410)) === "expired");
check("classify: 5xx and network errors are fetch-failed", classifyHttp(H(502)) === "fetch-failed" && classifyHttp({ error: "ECONNRESET" }) === "fetch-failed");

// ---------------------------------------------------------------- zip
function zip(entries, method = 8) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, text] of entries) {
    const raw = Buffer.from(text), data = method === 8 ? zlib.deflateRawSync(raw) : raw, n = Buffer.from(name);
    const crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data); centrals.push(ch, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
check("zip: a deflated entry is read", String(readZipEntry(zip([["x.txt", "nope"], ["release-record.json", '{"a":1}']]), "release-record.json")) === '{"a":1}');
check("zip: a stored entry is read", String(readZipEntry(zip([["release-record.json", "stored"]], 0), "release-record.json")) === "stored");
check("zip: a missing entry is null", readZipEntry(zip([["other.json", "{}"]]), "release-record.json") === null);
let threw = false; try { readZipEntry(Buffer.from("<html>not a zip</html>"), "x"); } catch { threw = true; }
check("zip: a non-zip body throws (reported as unreadable, not as an empty ledger)", threw);

// ---------------------------------------------------------------- collect
// A record as deploy.yml writes it. A rollback target needs the artifact
// digest and a smoke record about that upload (#553), so the fixture has both.
// The smoke record names the host it checked (#585): the one attested below.
const rec = (commit, end_state, id, at, extra = {}) => ({
  schema: 1, commit, end_state, generated_at: at,
  run: { id: String(id), attempt: 1, event: "push", verify_only: false },
  candidate: { artifact_id: `70${id}`, artifact_digest: commit.slice(0, 1).repeat(64) },
  upload: { outcome: "success", attempt: 1, version_id: `${commit.slice(0, 8)}-0000-0000-0000-000000000000`, finished_at: at },
  verify: { attempt: 1, base: "https://example.test", expected_release: commit, checked_at: at, failing_checks: [] }, ...extra,
});
function fakeGitHub({ runs, artifacts, downloads, listing = null }) {
  const calls = [];
  const api = async (p) => {
    calls.push(p);
    if (/\/workflows\/.+\/runs/.test(p)) return listing ?? { status: 200, headers: {}, json: { workflow_runs: runs } };
    const id = p.match(/runs\/(\d+)\/artifacts/)[1];
    const a = artifacts[id];
    if (a && (a.error || a.status)) return a;
    return { status: 200, headers: {}, json: { artifacts: a ?? [] } };
  };
  const download = async (art) => { calls.push(`download ${art.id}`); return downloads[art.id]; };
  return { api, download, calls };
}
const run = (id, at, extra = {}) => ({ id, run_attempt: 1, head_sha: A, event: "push", status: "completed", conclusion: "success", created_at: at, ...extra });
const art = (id, extra = {}) => ({ id, name: "release-record", expired: false, created_at: "2026-12-01T00:00:00Z", expires_at: "2027-03-01T00:00:00Z", ...extra });
const ok = (r) => ({ status: 200, headers: {}, bytes: zip([["release-record.json", JSON.stringify(r)]]) });

const gh = fakeGitHub({
  runs: [run(1, "2026-12-01T10:00:00Z"), run(2, "2026-12-02T10:00:00Z"), run(3, "2026-12-03T10:00:00Z"), run(4, "2026-12-04T10:00:00Z"),
         run(5, "2026-12-05T10:00:00Z"), run(6, "2026-12-06T10:00:00Z"), run(7, "2026-12-07T10:00:00Z"), run(8, "2026-12-08T10:00:00Z"),
         run(9, "2026-12-09T10:00:00Z"), run(10, "2026-12-09T11:00:00Z", { head_sha: B })],
  artifacts: {
    1: [art(101)], 2: [], 3: [art(103, { expired: true, expires_at: "2026-12-03T00:00:00Z" })], 4: [art(104)],
    5: [art(105)], 6: [art(106)], 7: [art(107)], 8: { status: 404, headers: {} }, 9: { error: "socket hang up" },
    10: [art(110, { expired: true, created_at: "2026-12-09T11:00:00Z" }), art(111, { created_at: "2026-12-09T11:30:00Z" })],
  },
  downloads: {
    101: ok(rec(A, "published-verified", 1, "2026-12-01T10:05:00Z")),
    104: { status: 410, headers: {} },
    105: { status: 200, headers: {}, bytes: zip([["release-record.json", "{\"schema\":2}"]]) },
    106: { status: 403, headers: { "x-ratelimit-remaining": "17" } },
    107: { status: 403, headers: { "x-ratelimit-remaining": "0" } },
    111: ok(rec(B, "published-unverified", 10, "2026-12-09T11:35:00Z")),
  },
});
const { report: R, records: RECS } = await collectRecords({ ...gh, repo: "o/n", at: NOW });
const st = Object.fromEntries(R.runs.map((r) => [r.run_id, r.state]));
check("collect: a downloaded schema-1 record is present", st[1] === "present" && st[10] === "present", st);
check("collect: a run without a release-record artifact is absent", st[2] === "absent", st);
check("collect: an artifact the listing marks expired is expired, and is not downloaded", st[3] === "expired" && !gh.calls.includes("download 103"), st);
check("collect: a download answering 410 is expired", st[4] === "expired", st);
check("collect: a non-schema-1 record is unreadable", st[5] === "unreadable", st);
check("collect: 403 without rate-limit signal is permission-denied", st[6] === "permission-denied", st);
check("collect: 403 with remaining 0 is rate-limited", st[7] === "rate-limited", st);
check("collect: 404 on a run's artifact list is not-found", st[8] === "not-found", st);
check("collect: a network failure is fetch-failed", st[9] === "fetch-failed", st);
check("collect: with an expired and a live artifact, the live one is read", !gh.calls.includes("download 110") && gh.calls.includes("download 111"));
check("collect: counts cover every state and sum to the runs", FETCH_STATES.every((s) => s in R.counts) && Object.values(R.counts).reduce((a, b) => a + b, 0) === 10, R.counts);
check("collect: only present records are returned", RECS.length === 2 && RECS.every((r) => r.schema === 1));

const denied = await collectRecords({ ...fakeGitHub({ runs: [], artifacts: {}, downloads: {}, listing: { status: 403, headers: {} } }), repo: "o/n", at: NOW });
const empty = await collectRecords({ ...fakeGitHub({ runs: [], artifacts: {}, downloads: {} }), repo: "o/n", at: NOW });
check("collect: a refused run listing is permission-denied, not an empty list", denied.report.listing === "permission-denied" && denied.report.listing_detail === "HTTP 403");
check("collect: a listing with no runs is ok with zero runs", empty.report.listing === "ok" && empty.report.runs.length === 0);

// ---- a window full of cancelled runs does not hide the release behind it (#585)
{
  const named = (id, runId, sha, extra = {}) => ({ ...art(id), workflow_run: { id: runId, head_branch: "main", head_sha: sha }, ...extra });
  const cancelled = [run(92, "2026-12-09T12:00:00Z", { head_sha: B, conclusion: "cancelled" }), run(91, "2026-12-09T11:00:00Z", { head_sha: B, conclusion: "cancelled" })];
  const older = { 50: { ...run(50, "2026-12-08T10:00:00Z"), path: ".github/workflows/deploy.yml" }, 49: { ...run(49, "2026-12-07T10:00:00Z"), path: ".github/workflows/other.yml" }, 40: { ...run(40, "2026-12-01T10:00:00Z", { head_sha: B }), path: ".github/workflows/deploy.yml" } };
  const world = ({ pages = [[named(150, 50, A), named(149, 49, A), named(148, 48, A, { workflow_run: { id: 48, head_branch: "feature", head_sha: A } }), named(140, 40, B)]], byName = null, oneRun = null } = {}) => {
    const g = fakeGitHub({ runs: cancelled, artifacts: {}, downloads: { 150: ok(rec(A, "published-verified", 50, "2026-12-08T10:05:00Z")), 140: ok(rec(B, "published-verified", 40, "2026-12-01T10:05:00Z")) } });
    return { ...g, api: async (p) => {
      const n = /\/actions\/artifacts\?name=release-record&per_page=100&page=(\d+)$/.exec(p), one = /\/actions\/runs\/(\d+)$/.exec(p);
      if (!n && !one) return g.api(p);
      g.calls.push(p);
      return n ? byName ?? { status: 200, headers: {}, json: { artifacts: pages[n[1] - 1] ?? [] } } : oneRun ?? { status: 200, headers: {}, json: older[one[1]] };
    } };
  };
  const collect = (g, extra = {}) => collectRecords({ ...g, repo: "o/n", at: NOW, limit: 2, ...extra });
  const serving = (sha) => ({ state: "current", worker: { sha }, site: { sha } });
  const states = (r) => r.report.runs.map((x) => `${x.run_id}:${x.state}`).join();
  const full = await collect(world()), L = buildLedger(full.records), who = identifyPublisher(L, serving(A), full.report);
  check("#585 window: a release behind a window of cancelled runs is found by its record, in time order; another workflow's or branch's artifact is not",
    states(full) === "92:absent,91:absent,50:present,40:present" && full.report.older.state === "ok" && full.report.older.unread.length === 0, full.report);
  check("#585 window: that release is the publisher and the rollback target again", who.publisher === "github-actions" && String(who.run_id) === "50" && L.rollback_target?.commit === A, { who, target: L.rollback_target });
  const short = world(); const few = await collect(short, { limit: 50 });
  check("#585 window: a window that is not full has nothing behind it and asks nothing more", few.report.older.state === "not-needed" && !short.calls.some((c) => /artifacts\?name=/.test(c)), short.calls);
  const capped = await collect(world(), { olderLimit: 1 }), cl = buildLedger(capped.records);
  const past = identifyPublisher(cl, serving(B), capped.report), foreign = identifyPublisher(cl, serving("c".repeat(40)), capped.report);
  check("#585 window: a commit whose older record was listed but not read is unknown, and names the run", capped.report.older.unread.some((x) => x.run_id === 40) && past.publisher === "unknown" && /run 40/.test(past.reason), { past, older: capped.report.older });
  check("#585 window: a commit in no record at all is still never published by the workflow", foreign.publisher === "unidentified" && /never published/.test(foreign.reason), foreign);
  for (const [name, w] of [["the list of records is refused", { byName: { status: 403, headers: { "x-ratelimit-remaining": "0" } } }], ["one older run cannot be read", { oneRun: { error: "socket hang up" } }]]) {
    const g = await collect(world(w)), id = identifyPublisher(buildLedger(g.records), serving("c".repeat(40)), g.report);
    const E = buildEvidence({ attestation: null, ledger: buildLedger(g.records), fetchReport: g.report, records: g.records, now: NOW });
    check(`#585 window: when ${name}, the publisher is unknown, never "never published", and the report says why`,
      id.publisher === "unknown" && /could not be listed/.test(id.reason) && E.findings.some((f) => f.code.startsWith("records-older-") && f.severity === "unknown") && E.records.complete === false, { id, f: E.findings });
  }
  // A hold: refused deploys leave records too, more than `olderLimit` of them.
  {
    const held = [60, 59, 58], g = world({ pages: [[...held.map((id) => named(100 + id, id, B)), named(150, 50, A), named(140, 40, B)]] });
    const api = g.api, download = g.download, no = (id) => rec(B, "not-published", id, "2026-12-08T12:05:00Z");
    const w = { ...g, api: async (q) => { const m = /\/actions\/runs\/(\d+)$/.exec(q); return m && held.includes(+m[1]) ? { status: 200, headers: {}, json: { ...run(+m[1], "2026-12-08T12:00:00Z", { head_sha: B }), path: ".github/workflows/deploy.yml" } } : api(q); },
      download: async (a) => (held.includes(a.id - 100) ? ok(no(a.id - 100)) : download(a)) };
    const far = await collect(w, { olderLimit: 1 }), fl = buildLedger(far.records), stop = await collect(w, { olderLimit: 1, olderMax: 2 });
    check("#585 window: past the usual number, the search goes on until it reaches a verified release, and no further",
      states(far).endsWith("60:present,59:present,58:present,50:present") && far.report.older.unread.map((x) => x.run_id).join() === "40" && fl.rollback_target?.commit === A && identifyPublisher(fl, serving(A), far.report).publisher === "github-actions", { s: states(far), o: far.report.older, t: fl.rollback_target });
    const sp = identifyPublisher(buildLedger(stop.records), serving(A), stop.report);
    check("#585 window: the search has an end; the release behind it is unknown and names its run, not never published",
      states(stop).endsWith("60:present,59:present") && stop.report.older.unread.length === 3 && sp.publisher === "unknown" && /run 50/.test(sp.reason), { s: states(stop), sp });
  }
  const many = Array.from({ length: 100 }, (_, i) => named(1000 + i, 1000 + i, A, { workflow_run: { id: 1000 + i, head_branch: "feature", head_sha: A } }));
  check("#585 window: the record list is read past its first page", states(await collect(world({ pages: [many, [named(150, 50, A)]] }))) === "92:absent,91:absent,50:present");
}

// ---------------------------------------------------------------- evidence from the real attest + ledger
function site({ health = { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release: M }) },
                stamp = { status: 200, type: "application/json", body: JSON.stringify({ sha: M }) },
                home = { status: 200, type: "text/html", body: "<html>" }, headers = { "cf-ray": "8f00-XXX" } } = {}) {
  const resp = (x) => (x.error ? Promise.reject(new Error(x.error)) : Promise.resolve(new Response(x.body, { status: x.status, headers: { "content-type": x.type, ...headers } })));
  return async (url) => (url.endsWith("/health") ? resp(health) : url.endsWith("/release.json") ? resp(stamp) : resp(home));
}
const relation = (map) => async (sha) => map[sha] ?? "not-on-main";
const att = (fetchImpl, rel = { [M]: "identical" }) => attest({ base: "https://example.test", mainSha: M, fetchImpl, relation: relation(rel), retries: 0, retryDelayMs: 0, at: "2026-12-10T11:30:00Z" });
const goodRecords = [rec(A, "published-verified", 1, "2026-12-01T10:05:00Z"), rec(M, "published-verified", 2, "2026-12-09T10:05:00Z")];
const goodReport = { schema: 1, listing: "ok", runs: [{ run_id: 1, state: "present", created_at: "2026-12-01T10:00:00Z" }, { run_id: 2, state: "present", created_at: "2026-12-09T10:00:00Z" }],
                     counts: { present: 2 } };
async function evidence({ fetchImpl = site(), rel, records = goodRecords, fetchReport = goodReport, schedule = observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T11:23:00Z", conclusion: "success" }], { now: NOW }),
                          legacy = legacyPages([], { now: NOW }), attestation, now = NOW, editLedger = null, editAttestation = null, limits = {}, history = null } = {}) {
  const a = attestation === undefined ? await att(fetchImpl, rel) : attestation;
  const L = buildLedger(records);
  // As attest.yml's ledger step does: the publisher is identified with the fetch report in hand.
  L.serving = identifyPublisher(L, a, fetchReport);
  if (editLedger) editLedger(L);
  // After the ledger: the fixture is a good attestation whose time alone is damaged.
  if (editAttestation) editAttestation(a);
  const probe = await probeServed({ base: "https://example.test", fetchImpl });
  return buildEvidence({ attestation: a, ledger: L, fetchReport, records, staticId: staticIdentity(probe), workerId: workerIdentity(probe), schedule, history, legacy, now, ...limits });
}
// Production names no Worker version id, so every report with an Actions
// publisher and one version of the served commit on record carries the info
// note `served-version-identity-unverified` (#585). The checks below are
// about the other findings: `codes` leaves the note out, and `noFindings`
// allows it and nothing else. The note itself is checked in the #585 section.
const NOTE = "served-version-identity-unverified";
const codes = (e) => e.findings.map((f) => f.code).filter((c) => c !== NOTE);
const noFindings = (e) => e.findings.every((f) => f.code === NOTE && f.severity === "info");

let E = await evidence();
check("verified: match, both stamps agree, Actions publisher, every record read, rollback confirmed, schedule observed, Pages quiet",
  E.verdict === "verified" && E.production.agree === true && E.rollback.basis === "confirmed" && E.rollback.commit === M, { v: E.verdict, f: E.findings });
check("static identity: deploy.yml's {sha} stamp is the worker-deploy format, served by Cloudflare", E.static_identity.format === "worker-deploy" && E.static_identity.served_by === "cloudflare");
check("worker identity: the report's own read of /health is in the evidence", E.worker_identity?.state === "stamped" && E.worker_identity.sha === M, E.worker_identity);

// ---------------------------------------------------------------- #584: the serving release must itself be verified
// A known rollback target is recovery information, never evidence about what
// production serves. Records are built the way the deploy workflow builds
// them: smoke results → smoke record → release record → ledger → publisher.
const V1 = "11111111-0000-4000-8000-000000000000", V2 = "22222222-0000-4000-8000-000000000000";
const smokeOf = (sha, at, failing = null, detail = "expected a score badge, got an error page") => smokeRecord({ ok: !failing,
  results: [{ name: "worker-release", ok: true, detail: "ok" }, { name: failing ?? "badge-svg", ok: !failing, detail: failing ? detail : "ok" }] }, { base: "https://example.test", sha, at });
// A deploy run that uploaded `commit` as version `vid` at `up`; its verify job checked 30 s later.
const deployRun = (commit, id, up, vid, failing = null) => buildRecord({ commit, runId: String(id), runAttempt: 1, event: "push", test: "success", build: "success", candidate: "success",
  artifactId: `70${id}`, artifactDigest: commit.slice(0, 1).repeat(64), upload: "success", verify: failing ? "failure" : "success",
  uploadRecord: { commit, outcome: "success", attempt: 1, finished_at: up, version_id: vid, run_id: String(id), artifact_id: `70${id}`, artifact_digest: commit.slice(0, 1).repeat(64), superseded_by: null },
  smoke: smokeOf(commit, up.replace(":00Z", ":30Z"), failing), verifyAttempt: 1, at: up.replace(":00Z", ":50Z") });
// A verify_only dispatch for `commit`, checked at `at`. It uploads nothing.
const verifyOnlyRun = (commit, id, at, failing = null, detail) => buildRecord({ commit, runId: String(id), runAttempt: 1, event: "workflow_dispatch", test: "success",
  upload: "skipped", verify: failing ? "failure" : "success", verifyOnly: true, smoke: smokeOf(commit, at, failing, detail), at });
const listed = (...runs) => ({ schema: 1, listing: "ok", runs: runs.map(([run_id, created_at]) => ({ run_id, state: "present", created_at })), counts: {} });
const R1 = [1, "2026-12-01T10:00:00Z"], R2 = [2, "2026-12-09T10:00:00Z"], R3 = [3, "2026-12-09T11:00:00Z"], R4 = [4, "2026-12-09T11:30:00Z"];
const sev = (e, code) => e.findings.find((f) => f.code === code)?.severity ?? null;
const goodA = deployRun(A, 1, "2026-12-01T10:05:00Z", "aaaaaaaa-0000-4000-8000-000000000000");
const goodM = deployRun(M, 2, "2026-12-09T10:05:00Z", V2);
const badM = deployRun(M, 2, "2026-12-09T10:05:00Z", V2, "badge-svg");
check("#584 fixtures: the deploy records end published-verified and published-unverified with the failing check named",
  goodA.end_state === "published-verified" && goodM.end_state === "published-verified" && badM.end_state === "published-unverified" && badM.verify.failing_checks.join() === "badge-svg",
  [goodA.end_state, goodM.end_state, badM.end_state, badM.verify.failing_checks]);

E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#584 control: two verified releases, production on the newer → verified, no finding",
  E.verdict === "verified" && noFindings(E) && E.publisher.end_state === "published-verified" && E.publisher.last_verify?.ok === true, { v: E.verdict, f: E.findings, p: E.publisher });

E = await evidence({ records: [badM], fetchReport: listed(R2) });
check("#584 a published-unverified release alone: attention, with rollback-none and served-run-unverified",
  E.verdict === "attention" && codes(E).includes("rollback-none") && sev(E, "served-run-unverified") === "attention", { v: E.verdict, f: E.findings });
check("#584 …the finding names the run, its end state and the failing check",
  /\brun 2\b/.test(E.findings.find((f) => f.code === "served-run-unverified")?.message ?? "") && /published-unverified/.test(E.findings.find((f) => f.code === "served-run-unverified").message)
  && /badge-svg/.test(E.findings.find((f) => f.code === "served-run-unverified").message), E.findings);

E = await evidence({ records: [goodA, badM], fetchReport: listed(R1, R2) });
check("#584 the same release after a verified release on an older commit: attention, not verified",
  E.verdict === "attention" && sev(E, "served-run-unverified") === "attention" && E.publisher.run_id === "2" && E.publisher.end_state === "published-unverified", { v: E.verdict, f: E.findings, p: E.publisher });
check("#584 …and the rollback target is still the older release, confirmed, with no rollback finding",
  E.rollback.commit === A && E.rollback.basis === "confirmed" && E.rollback.version_id === goodA.upload.version_id && !codes(E).some((c) => c.startsWith("rollback-")), { r: E.rollback, c: codes(E) });
check("#584 …the summary heading says attention and the publisher row names the serving run's end state",
  /Release evidence: `attention`/.test(summaryMarkdown(E)) && !/Release evidence: `verified`/.test(summaryMarkdown(E)) && /\| Publisher \| github-actions \(run 2: published-unverified\) \|/.test(summaryMarkdown(E)), summaryMarkdown(E));

E = await evidence({ records: [deployRun(M, 1, "2026-12-01T10:05:00Z", V1), badM], fetchReport: listed(R1, R2) });
check("#584 a failed redeploy of the same commit under a new version id: attention, not verified",
  E.verdict === "attention" && sev(E, "served-run-unverified") === "attention" && E.publisher.run_id === "2", { v: E.verdict, f: E.findings, p: E.publisher });
check("#584 …and the rollback target is the earlier version of that commit, confirmed",
  E.rollback.commit === M && E.rollback.version_id === V1 && E.rollback.run_id === "1" && E.rollback.basis === "confirmed", E.rollback);

E = await evidence({ records: [goodA, badM, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a failed release followed by a passing verify_only run is verified",
  E.verdict === "verified" && noFindings(E) && E.publisher.end_state === "verify-rerun-passed" && E.publisher.last_verify?.ok === true && E.rollback.commit === M, { v: E.verdict, f: E.findings, p: E.publisher });

// A later verify_only run that fails: the serving entry keeps its end state,
// and the report says so. Expectation change (S02): it is no longer the
// rollback target, the safe answer to the open #584 question.
const failedRecheck = verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z", "badge-svg");
const unreachableRecheck = verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z", "worker-health", "no answer after 4 attempts: fetch failed");
check("#584 fixtures: a failed verify_only record is published-unverified; the unreachable one says the host gave no answer",
  failedRecheck.end_state === "published-unverified" && failedRecheck.run.verify_only === true && failedRecheck.verify.unreachable === false &&
  unreachableRecheck.end_state === "published-unverified" && unreachableRecheck.verify.unreachable === true, [failedRecheck.verify, unreachableRecheck.verify]);
E = await evidence({ records: [goodA, goodM, failedRecheck], fetchReport: listed(R1, R2, R3) });
check("#584 a verified release whose later verify_only run fails an assertion: attention, not verified",
  E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention" && E.publisher.end_state === "published-verified" && E.publisher.last_verify?.ok === false, { v: E.verdict, f: E.findings, p: E.publisher });
check("#584 …the finding names the verify_only run, the check time and the failing check; the rollback target is the last release whose latest check passed",
  /\brun 3\b/.test(E.findings.find((f) => f.code === "served-run-reverify-failed")?.message ?? "") && /2026-12-09T11:05:00Z/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message)
  && /badge-svg/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message) && E.rollback.commit === A && E.rollback.basis === "confirmed", { f: E.findings, r: E.rollback });
E = await evidence({ records: [goodA, goodM, unreachableRecheck], fetchReport: listed(R1, R2, R3) });
check("#584 …an unreachable re-run is unknown: no answer is not a wrong answer, and not verified either",
  E.verdict === "unknown" && sev(E, "served-run-reverify-failed") === "unknown" && !E.findings.some((f) => f.severity === "attention")
  && /got no answer from the host/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, failedRecheck, verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z")], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …a passing verify_only run after the failed one is verified again (the latest check speaks)",
  E.verdict === "verified" && noFindings(E) && E.publisher.last_verify?.run_id === "4", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, badM, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg")], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …and a failed verify_only run after a passing one is attention, whatever order the records are read in",
  E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention" && E.publisher.end_state === "verify-rerun-passed", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg"), verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), badM, goodA], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …read newest first: the same verdict", E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention", { v: E.verdict, f: E.findings });
// A failed check of another commit, or one made before the serving upload, is not about the serving release.
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(A, 3, "2026-12-09T11:05:00Z", "worker-release", "release names another commit")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a failed verify_only run for another commit does not touch the serving release", E.verdict === "verified" && noFindings(E), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, "2026-12-09T09:00:00Z", "worker-release", "release names another commit")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a failed verify_only check made before the serving upload finished does not count against it", E.verdict === "verified" && noFindings(E), { v: E.verdict, f: E.findings });

// A record that calls itself verified on a smoke check older than its upload
// (records written before #553 could): the ledger does not accept it as a
// rollback target, and the report does not accept it as a verified release.
{
  const stale = deployRun(M, 2, "2026-12-09T10:05:00Z", V2);
  stale.verify = { ...stale.verify, checked_at: "2026-12-09T10:04:00Z" };
  E = await evidence({ records: [goodA, stale], fetchReport: listed(R1, R2) });
  check("#584 a serving run whose record says verified on a smoke check older than its upload: attention, rollback target still the older release",
    stale.end_state === "published-verified" && E.verdict === "attention" && sev(E, "served-run-unverified") === "attention" && E.publisher.end_state === "published-verified"
    && /older than the upload/.test(E.findings.find((f) => f.code === "served-run-unverified").message) && E.rollback.commit === A && E.rollback.basis === "confirmed", { v: E.verdict, f: E.findings, r: E.rollback });
  E = await evidence({ records: [goodA, stale, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z")], fetchReport: listed(R1, R2, R3) });
  check("#584 …and a passing verify_only check made after the upload verifies it", E.verdict === "verified" && noFindings(E) && E.rollback.commit === M, { v: E.verdict, f: E.findings });
}

// The serving run's end state is a condition of `verified` in its own right:
// the "not verified" checks below hold by that condition alone, and by the
// finding alone; the checks after them are about the finding.
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editLedger: (L) => { delete L.serving.end_state; } });
check("#584 a serving run with no end state on record is not verified", E.verdict !== "verified", { v: E.verdict, f: E.findings });
check("#584 …it is unknown, with served-run-unverified saying no end state is on record",
  E.verdict === "unknown" && sev(E, "served-run-unverified") === "unknown" && /no end state/.test(E.findings.find((f) => f.code === "served-run-unverified").message), { v: E.verdict, f: E.findings });
for (const state of ["published-unverified", "outcome-uncertain", "not-published", "superseded", "something-new"]) {
  E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editLedger: (L) => { L.serving.end_state = state; } });
  check(`#584 a serving run that ended ${state} is not verified`, E.verdict !== "verified", { v: E.verdict, f: E.findings });
  check(`#584 …it needs attention, with served-run-unverified naming ${state}`,
    E.verdict === "attention" && sev(E, "served-run-unverified") === "attention" && E.findings.find((f) => f.code === "served-run-unverified").message.includes(`ended ${state}`), { v: E.verdict, f: E.findings });
}
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editLedger: (L) => { L.serving.last_verify = { ok: false }; } });
check("#584 a serving run whose latest check failed is not verified, even with nothing else on record about that check",
  E.verdict !== "verified" && codes(E).includes("served-run-reverify-failed"), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editLedger: (L) => { L.serving.verification_gap = "no smoke record"; } });
check("#584 a serving run whose verification does not count for its upload is not verified", E.verdict !== "verified", { v: E.verdict, f: E.findings });

E = await evidence({ now: "2026-12-10T15:00:00Z", schedule: null });
check("stale: an attestation older than the limit is unknown, never verified", E.verdict === "unknown" && codes(E).includes("attestation-stale") && E.production.freshness === "stale" && E.production.age_hours === 3.5, { c: codes(E), p: E.production });
E = await evidence({ attestation: null, schedule: null });
check("missing: no attestation is unknown with attestation-missing", E.verdict === "unknown" && codes(E).includes("attestation-missing") && E.production.state === "missing", codes(E));
E = await evidence({ fetchImpl: site({ stamp: { status: 200, type: "application/json", body: JSON.stringify({ sha: A }) } }), rel: { [M]: "identical", [A]: "behind" } });
check("mixed: Worker and static on different commits disagree and need attention", E.verdict === "attention" && E.production.agree === false && codes(E).includes("production-mixed"), codes(E));
E = await evidence({ fetchImpl: site({ health: { error: "ETIMEDOUT" }, stamp: { error: "ETIMEDOUT" }, home: { error: "ETIMEDOUT" } }) });
check("unreachable: no answer is unknown, never a mismatch or attention", E.verdict === "unknown" && codes(E).includes("production-unreachable") && !E.findings.some((f) => f.severity === "attention" && f.code.startsWith("production")), E.findings);
check("unreachable: the static probe also reports unreachable, legacy-Pages answering unknown", E.static_identity.state === "unreachable" && E.static_identity.legacy_pages_answering === null, E.static_identity);
check("unreachable: the publisher is unknown without a finding of its own", E.publisher.publisher === "unknown" && !codes(E).some((c) => c.startsWith("publisher-")), { p: E.publisher, c: codes(E) });
check("unreachable: a whole-site outage has no attention finding at all; both second reads are reported as unreachable (#586)",
  E.worker_identity.state === "unreachable" && sev(E, "static-stamp-unreachable") === "unknown" && sev(E, "worker-stamp-unreachable") === "unknown" && !E.findings.some((f) => f.severity === "attention"), E.findings);
E = await evidence({ fetchImpl: site({ health: { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release: A }) }, stamp: { status: 200, type: "application/json", body: JSON.stringify({ sha: A }) } }), rel: { [A]: "behind" } });
check("behind: production on an older main commit needs attention; the publisher is the older Actions run", E.verdict === "attention" && codes(E).includes("production-behind") && E.publisher.publisher === "github-actions", codes(E));
E = await evidence({ fetchImpl: site({ health: { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release: null }) }, stamp: { status: 200, type: "text/html", body: "<html>home</html>" } }) });
check("missing stamps: release:null + HTML fallback → unknown-release, publisher unidentified, static stamp missing",
  codes(E).includes("production-unknown-release") && codes(E).includes("publisher-unidentified") && E.static_identity.state === "missing", { c: codes(E), s: E.static_identity });

// Pages artifact identity (#86/#467) and legacy GitHub Pages.
E = await evidence({ fetchImpl: site({ stamp: { status: 200, type: "application/json", body: JSON.stringify({ sha: M, built_at: "2026-12-09T10:00:00Z" }) } }) });
check("Pages build stamp {sha, built_at} is the pages-build format", E.static_identity.format === "pages-build" && E.static_identity.built_at === "2026-12-09T10:00:00Z");
E = await evidence({ fetchImpl: site({ stamp: { status: 200, type: "application/json", body: JSON.stringify({ sha: M, head_sha: C, built_at: "x" }) } }) });
check("a pull-request merge build in production (head_sha ≠ sha) needs attention", E.verdict === "attention" && codes(E).includes("pr-build-served"), codes(E));
E = await evidence({ fetchImpl: site({ headers: { "x-github-request-id": "ABCD:1234", server: "GitHub.com" } }) });
check("GitHub Pages answering production is legacy-pages-answering", E.static_identity.served_by === "github-pages" && codes(E).includes("legacy-pages-answering"), codes(E));
E = await evidence({ legacy: legacyPages([{ created_at: "2026-12-10T00:40:52Z", conclusion: "success", head_sha: M }, { created_at: "2026-12-10T00:40:47Z", conclusion: "cancelled" }], { now: NOW }) });
check("pages-build-deployment still running on main is legacy-pages-building", codes(E).includes("legacy-pages-building") && E.legacy_pages.last_success_sha === M && E.legacy_pages.runs_last_30d === 2, E.legacy_pages);
check("legacy Pages: no build for 14 days is quiet", legacyPages([{ created_at: "2026-11-20T00:00:00Z", conclusion: "success" }], { now: NOW }).quiet === true);
const pushes = ["2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z"];
check("retirement evidence: quiet for 14 days while main moved is met",
  legacyPages([{ created_at: "2026-11-20T00:00:00Z", conclusion: "success" }], { now: NOW, mainPushes: pushes }).retirement_evidence === "met");
check("retirement evidence: quiet with no push since is not evidence",
  legacyPages([{ created_at: "2026-11-20T00:00:00Z", conclusion: "success" }], { now: NOW, mainPushes: ["2026-11-19T00:00:00Z"] }).retirement_evidence === "quiet-without-pushes");
check("retirement evidence: a build in the window is not-met",
  legacyPages([{ created_at: "2026-12-10T00:40:52Z", conclusion: "success" }], { now: NOW, mainPushes: pushes }).retirement_evidence === "not-met");
let flip = 0;
const changing = async (url) => { if (url.endsWith("/release.json")) flip++; return site({ stamp: { status: 200, type: "application/json", body: JSON.stringify({ sha: flip > 1 ? A : M }) } })(url); };
E = await evidence({ fetchImpl: changing, rel: { [M]: "identical", [A]: "behind" } });
check("a stamp that changes between the attestation and the probe is reported", codes(E).includes("static-identity-changed"), codes(E));
check("…as attention, with both commits named", E.verdict === "attention" && sev(E, "static-identity-changed") === "attention" && flip === 2
  && E.findings.find((f) => f.code === "static-identity-changed").message.includes(`${M.slice(0, 12)} then ${A.slice(0, 12)}`), { v: E.verdict, f: E.findings });

// ---------------------------------------------------------------- #586: the second read and the attestation's time
// The attestation reads /health and /release.json once, the report reads them
// again. `second` answers the first read of a path from a clean release and
// every later read with `answer`. Everything else is a verified release.
const json = (o) => ({ status: 200, type: "application/json", body: typeof o === "string" ? o : JSON.stringify(o) });
const html = { status: 200, type: "text/html", body: "<html>home</html>" };
function second(key, answer) {
  const p = { stamp: "/release.json", health: "/health" }[key];
  let reads = 0;
  const f = async (url) => (url.endsWith(p) && ++reads > 1 ? site({ [key]: answer })(url) : site()(url));
  f.reads = () => reads;
  return f;
}
const finding = (e, code) => e.findings.find((f) => f.code === code)?.message ?? "";
for (const [name, answer, code, severity, detail] of [
  ["the HTML fallback", html, "static-stamp-missing", "attention", /200 text\/html/],
  ["HTTP 404", { status: 404, type: "text/plain", body: "not found" }, "static-stamp-missing", "attention", /404/],
  ["JSON without a commit id", json({ sha: "main" }), "static-stamp-missing", "attention", /not a commit id/],
  ["a body that is not JSON", json("<html>"), "static-stamp-missing", "attention", /not JSON/],
  ["HTTP 503", { status: 503, type: "text/plain", body: "unavailable" }, "static-stamp-unreachable", "unknown", /HTTP 503/],
  ["no answer", { error: "ETIMEDOUT" }, "static-stamp-unreachable", "unknown", /ETIMEDOUT/],
]) {
  const f = second("stamp", answer);
  E = await evidence({ fetchImpl: f });
  check(`#586 static stamp read, then ${name} on the second read: not verified`, f.reads() === 2 && E.production.state === "match" && E.production.freshness === "fresh" && E.verdict !== "verified", { reads: f.reads(), v: E.verdict, f: E.findings });
  check(`#586 …${name}: ${code} (${severity}) is the only finding and names what was lost`,
    E.verdict === severity && codes(E).join() === code && sev(E, code) === severity && /\/release\.json/.test(finding(E, code)) && detail.test(finding(E, code)) && finding(E, code).includes(M.slice(0, 12)), { v: E.verdict, f: E.findings });
}
for (const [name, answer, code, severity, detail] of [
  ["another commit", json({ ok: true, release: A }), "worker-identity-changed", "attention", new RegExp(`${M.slice(0, 12)} then ${A.slice(0, 12)}`)],
  ["release: null", json({ ok: true, release: null }), "worker-stamp-missing", "attention", /release null/],
  ["HTML", html, "worker-stamp-missing", "attention", /200 text\/html/],
  ["HTTP 404", { status: 404, type: "text/plain", body: "not found" }, "worker-stamp-missing", "attention", /404/],
  ["a JSON body that is not an object", json("null"), "worker-stamp-missing", "attention", /not a JSON object/],
  ["HTTP 503", { status: 503, type: "text/plain", body: "unavailable" }, "worker-stamp-unreachable", "unknown", /HTTP 503/],
  ["no answer", { error: "ETIMEDOUT" }, "worker-stamp-unreachable", "unknown", /ETIMEDOUT/],
]) {
  const f = second("health", answer);
  E = await evidence({ fetchImpl: f });
  check(`#586 /health read, then ${name} on the second read: not verified`, f.reads() === 2 && E.production.state === "match" && E.production.freshness === "fresh" && E.verdict !== "verified", { reads: f.reads(), v: E.verdict, f: E.findings });
  check(`#586 …${name}: ${code} (${severity}) is the only finding and names what was lost`,
    E.verdict === severity && codes(E).join() === code && sev(E, code) === severity && /\/health/.test(finding(E, code)) && detail.test(finding(E, code)) && finding(E, code).includes(M.slice(0, 12)), { v: E.verdict, f: E.findings });
}
{
  const f = second("health", json({ ok: true, release: M.slice(0, 12) }));
  E = await evidence({ fetchImpl: f });
  check("#586 control: /health is read twice, and the same commit in short form on the second read is no change", f.reads() === 2 && E.verdict === "verified" && noFindings(E), { reads: f.reads(), v: E.verdict, f: E.findings });
  check("#586 the summary shows the second Worker read", /\| Worker stamp \| stamped \|/.test(summaryMarkdown(E)), summaryMarkdown(E));
  // A report without a second read (no --base) says so and adds no finding.
  const noProbe = buildEvidence({ attestation: await att(site()), ledger: (() => { const L = buildLedger(goodRecords); L.serving = identifyPublisher(L, { state: "match", worker: { sha: M }, site: { sha: M } }); return L; })(),
    fetchReport: goodReport, records: goodRecords, now: NOW });
  check("#586 control: no second read at all is 'not probed', not a finding", noProbe.worker_identity === null && noProbe.static_identity === null && !codes(noProbe).some((c) => /stamp|identity/.test(c)) && /\| Worker stamp \| not probed \|/.test(summaryMarkdown(noProbe)), noProbe.findings);
  check("#586 workerIdentity: a probe without a /health read is not-probed", workerIdentity(null).state === "not-probed" && workerIdentity({ stamp: {}, home: {} }).state === "not-probed");
}

// The attestation's `checked_at`. NOW is 12:00; the fixture attestation says 11:30.
for (const [name, edit, shown] of [
  ["absent", (a) => { delete a.checked_at; }, "null"],
  ["null", (a) => { a.checked_at = null; }, "null"],
  ["malformed", (a) => { a.checked_at = "yesterday"; }, '"yesterday"'],
  ["an empty string", (a) => { a.checked_at = ""; }, '""'],
  ["a number, not a timestamp string", (a) => { a.checked_at = Date.parse("2026-12-10T11:30:00Z"); }, String(Date.parse("2026-12-10T11:30:00Z"))],
]) {
  E = await evidence({ editAttestation: edit });
  check(`#586 checked_at ${name}: unknown, attestation-time-invalid, never fresh`,
    E.verdict === "unknown" && codes(E).join() === "attestation-time-invalid" && sev(E, "attestation-time-invalid") === "unknown" && E.production.freshness === "invalid" && E.production.age_hours === null
    && finding(E, "attestation-time-invalid").includes(`checked_at ${shown} is not a time`), { v: E.verdict, p: E.production, f: E.findings });
}
for (const [name, at, ahead] of [["6 minutes", "2026-12-10T12:06:00Z", "6 min"], ["12 hours", "2026-12-11T00:00:00Z", "12 h"], ["10 years", "2036-12-10T12:00:00Z", "87672 h"]]) {
  E = await evidence({ editAttestation: (a) => { a.checked_at = at; } });
  check(`#586 checked_at ${name} ahead: unknown, attestation-time-future, never fresh`,
    E.verdict === "unknown" && codes(E).join() === "attestation-time-future" && sev(E, "attestation-time-future") === "unknown" && E.production.freshness === "future" && E.production.age_hours < 0
    && finding(E, "attestation-time-future").includes(`${at} is ${ahead} ahead`) && /allowed skew 5 min/.test(finding(E, "attestation-time-future")), { v: E.verdict, p: E.production, f: E.findings });
}
for (const [name, at] of [["one minute ahead", "2026-12-10T12:01:00Z"], ["exactly the 5-minute skew budget ahead", "2026-12-10T12:05:00Z"], ["exactly the 2-hour limit old", "2026-12-10T10:00:00Z"]]) {
  E = await evidence({ editAttestation: (a) => { a.checked_at = at; } });
  check(`#586 control: checked_at ${name} stays fresh and verified`, E.verdict === "verified" && E.production.freshness === "fresh" && noFindings(E), { v: E.verdict, p: E.production, f: E.findings });
}
E = await evidence({ editAttestation: (a) => { a.checked_at = "2026-12-10T09:00:00Z"; } });
check("#586 control: three hours old is unknown with attestation-stale", E.verdict === "unknown" && codes(E).join() === "attestation-stale" && E.production.freshness === "stale" && E.production.age_hours === 3, { v: E.verdict, p: E.production, f: E.findings });
// Both limits are parameters, and a limit that is not a number never reads as fresh.
E = await evidence({ editAttestation: (a) => { a.checked_at = "2026-12-10T12:06:00Z"; }, limits: { maxSkewMinutes: 10 } });
check("#586 maxSkewMinutes is a parameter: 6 minutes ahead is fresh with a 10-minute budget", E.verdict === "verified" && E.production.freshness === "fresh", E.production);
E = await evidence({ editAttestation: (a) => { a.checked_at = "2026-12-10T12:01:00Z"; }, limits: { maxSkewMinutes: 0 } });
check("#586 …and one minute ahead is future with none", E.verdict === "unknown" && E.production.freshness === "future", E.production);
E = await evidence({ editAttestation: (a) => { a.checked_at = "2026-12-10T09:00:00Z"; }, limits: { maxAgeHours: 4 } });
check("#586 maxAgeHours is a parameter: three hours old is fresh with a 4-hour limit", E.verdict === "verified" && E.production.freshness === "fresh", E.production);
for (const bad of [NaN, null, "abc"]) {
  E = await evidence({ editAttestation: (a) => { a.checked_at = "2020-01-01T00:00:00Z"; }, limits: { maxAgeHours: bad } });
  check(`#586 an age limit of ${String(bad)} does not make a 2020 attestation fresh`, E.verdict === "unknown" && E.production.freshness === "stale", E.production);
  E = await evidence({ editAttestation: (a) => { a.checked_at = "2036-12-10T12:00:00Z"; }, limits: { maxSkewMinutes: bad } });
  check(`#586 a skew budget of ${String(bad)} does not make a 2036 attestation fresh`, E.verdict === "unknown" && E.production.freshness === "future", E.production);
}
E = await evidence({ now: "not a time" });
check("#586 a report time that is not a time is unknown, not fresh", E.verdict === "unknown" && E.production.freshness === "invalid" && /report time/.test(finding(E, "attestation-time-invalid")), { p: E.production, f: E.findings });

// ---------------------------------------------------------------- #585: a record must be its run's; the version is not read from production
// The collector lists runs and downloads each run's record. Nothing compared
// the two, so a record naming another run, attempt or commit counted as that
// run's. `collected` runs the real collector over a listing and the records
// the listed runs hand back, then the ledger, the publisher and the report.
const V3 = "33333333-0000-4000-8000-000000000000";
const L1 = run(1, "2026-12-01T10:00:00Z", { updated_at: "2026-12-01T10:06:00Z" });
const L2 = run(2, "2026-12-09T10:00:00Z", { head_sha: M, updated_at: "2026-12-09T10:06:00Z" });
async function collected(runs, byRun) {
  const artifacts = {}, downloads = {};
  for (const [id, r] of Object.entries(byRun)) { artifacts[id] = [art(900 + Number(id))]; downloads[900 + Number(id)] = ok(r); }
  const got = await collectRecords({ ...fakeGitHub({ runs, artifacts, downloads }), repo: "o/n", at: NOW });
  return { ...got, row: (id) => got.report.runs.find((r) => r.run_id === id), E: await evidence({ records: got.records, fetchReport: got.report }) };
}
let G = await collected([L1, L2], { 1: goodA, 2: goodM });
check("#585 control: records that match their listed runs are present and the release is verified",
  G.row(1).state === "present" && G.row(2).state === "present" && G.records.length === 2 && G.E.verdict === "verified" && noFindings(G.E), { runs: G.report.runs, v: G.E.verdict, f: G.E.findings });
// The last column is the publisher of the served commit M. Its record is out
// of the ledger in every case. Where the run is listed for M, the report says
// the publisher is unknown because that record is unread; where the run is
// listed for another commit, no run listed for M is unread and M stays
// unidentified.
for (const [name, listRun, record, field, detail, who] of [
  ["a listed run id the record does not name (listed 20, record says 2)", { ...L2, id: 20 }, goodM, "run.id", /^run\.id: listed 20, record says 2$/, "unknown"],
  ["a listed attempt later than the record's (listed 2, record says 1)", { ...L2, run_attempt: 2 }, goodM, "run.attempt", /^run\.attempt: listed 2, record says 1$/, "unknown"],
  ["a push run whose record is for another commit", { ...L2, head_sha: A }, goodM, "commit", new RegExp(`^commit: listed ${A.slice(0, 12)}, record says ${M.slice(0, 12)}$`), "unidentified"],
  ["a record that names no run", L2, { ...goodM, run: { ...goodM.run, id: null } }, "run.id", /^run\.id: listed 2, record says none$/, "unknown"],
  ["a record that names no attempt", L2, { ...goodM, run: { ...goodM.run, attempt: null } }, "run.attempt", /^run\.attempt: listed 1, record says none$/, "unknown"],
  ["a push run whose record claims to be a verify_only dispatch for another commit", { ...L2, head_sha: A }, { ...goodM, run: { ...goodM.run, verify_only: true } }, "commit", /^commit: listed a{12}, record says f{12}$/, "unidentified"],
  ["a dispatched run that is not verify_only and whose record is for another commit", { ...L2, event: "workflow_dispatch", head_sha: A }, goodM, "commit", /^commit: listed a{12}, record says f{12}$/, "unidentified"],
]) {
  G = await collected([L1, listRun], { 1: goodA, [listRun.id]: record });
  const row = G.row(listRun.id), f = finding(G.E, "records-mismatched");
  check(`#585 ${name}: mismatched, not present, and left out of the ledger`,
    row.state === "mismatched" && row.mismatch?.join() === field && detail.test(row.detail ?? "") && row.end_state === undefined && G.records.length === 1 && G.records[0].run.id === "1" && G.records[0].commit === A
    && G.report.counts.mismatched === 1 && G.report.counts.present === 1, { row, n: G.records.length, counts: G.report.counts });
  check(`#585 …${field}: the release is not verified, and records-mismatched (unknown) names the run and the field`,
    G.E.verdict !== "verified" && sev(G.E, "records-mismatched") === "unknown" && f.includes(`run ${listRun.id} (${field}: listed `) && G.E.records.complete === false && G.E.records.read_failures === 1
    && G.E.records.counts.mismatched === 1, { v: G.E.verdict, f: G.E.findings, r: G.E.records });
  check(`#585 …${name}: the served commit's publisher is ${who === "unknown" ? "unknown, naming the unread run, and nothing says it was never published" : "still unidentified, no run listed for it being unread"}`,
    who === "unknown"
      ? G.E.publisher.publisher === "unknown" && G.E.publisher.unread_runs.join() === String(listRun.id) && sev(G.E, "publisher-unknown") === "unknown" && !codes(G.E).includes("publisher-unidentified")
        && finding(G.E, "publisher-unknown").includes(`run ${listRun.id} (mismatched)`) && !G.E.findings.some((x) => /never published/.test(x.message))
      : G.E.publisher.publisher === "unidentified" && sev(G.E, "publisher-unidentified") === "attention" && !codes(G.E).includes("publisher-unknown"), { p: G.E.publisher, f: G.E.findings });
}
// A re-run of the serving run in progress: the listing is on attempt 2 and the
// run still holds attempt 1's record. The record stays out of the ledger and
// the rollback target falls back, unconfirmed; the report does not add that
// the served commit "was never published by the deploy workflow".
G = await collected([L1, { ...L2, run_attempt: 2, status: "in_progress", conclusion: null }], { 1: goodA, 2: goodM });
check("#585 a re-run of the serving run in progress: records-mismatched, rollback-unconfirmed and publisher-unknown (unknown), and no finding says never published",
  G.row(2).state === "mismatched" && codes(G.E).join() === "records-mismatched,rollback-unconfirmed,publisher-unknown" && sev(G.E, "publisher-unknown") === "unknown" && G.E.verdict === "attention"
  && G.E.rollback.commit === A && G.E.rollback.basis === "unconfirmed" && G.E.publisher.publisher === "unknown" && G.E.serving_version === null
  && finding(G.E, "publisher-unknown") === `${M.slice(0, 12)} is not in the ledger, and the release record of run 2 (mismatched) for that commit could not be read: whether the deploy workflow published it is not known`
  && !G.E.findings.some((f) => /never published/.test(f.message)) && /\| Publisher \| unknown \|/.test(summaryMarkdown(G.E)), { v: G.E.verdict, f: G.E.findings, p: G.E.publisher });
{
  // The same for a serving run whose record was not fetched; a run that left
  // no record at all is a known gap and the commit stays unidentified.
  const servingRow = (state) => ({ ...listed(R1), runs: [...listed(R1).runs, { run_id: 2, run_attempt: 1, head_sha: M, event: "push", created_at: R2[1], state }] });
  for (const state of ["rate-limited", "fetch-failed"]) {
    E = await evidence({ records: [goodA], fetchReport: servingRow(state) });
    check(`#585 a serving run whose record is ${state}: publisher-unknown, not publisher-unidentified`,
      sev(E, "publisher-unknown") === "unknown" && !codes(E).includes("publisher-unidentified") && E.publisher.unread_runs.join() === "2" && finding(E, "publisher-unknown").includes(`run 2 (${state})`) && E.verdict !== "verified", { v: E.verdict, f: E.findings });
  }
  E = await evidence({ records: [goodA], fetchReport: servingRow("absent") });
  check("#585 control: a serving commit whose only run left no record stays publisher-unidentified (attention)",
    sev(E, "publisher-unidentified") === "attention" && !codes(E).includes("publisher-unknown") && /was never published by the deploy workflow$/.test(finding(E, "publisher-unidentified")), { v: E.verdict, f: E.findings });
  E = await evidence({ records: [goodA], fetchReport: servingRow("rate-limited"), editLedger: (L) => { delete L.serving.unread_runs; } });
  check("#585 control: an unknown publisher that names no unread run adds no publisher finding", E.publisher.publisher === "unknown" && !codes(E).some((c) => c.startsWith("publisher-")), E.findings);
}
G = await collected([L1, { ...L2, id: 20, run_attempt: 2 }], { 1: goodA, 20: goodM });
check("#585 a record that differs in two fields names both", G.row(20).mismatch?.join() === "run.id,run.attempt" && /^run\.id: listed 20, record says 2; run\.attempt: listed 2, record says 1$/.test(G.row(20).detail ?? ""), G.row(20));
// The reachable case: a later attempt that never wrote a record leaves the
// earlier attempt's in place. On a run that is not the serving one and is
// older than the rollback target, it is the only finding: unresolved.
{
  const stale = { ...rec(C, "not-published", 0, "2026-11-20T10:05:00Z"), upload: { outcome: "skipped", receipt: false } };
  G = await collected([run(0, "2026-11-20T10:00:00Z", { head_sha: C, run_attempt: 2 }), L1, L2], { 0: stale, 1: goodA, 2: goodM });
  check("#585 an older run whose newest record is from an earlier attempt: unknown, records-mismatched is the only finding",
    G.row(0).state === "mismatched" && G.E.verdict === "unknown" && codes(G.E).join() === "records-mismatched" && G.E.rollback.basis === "confirmed" && G.E.publisher.run_id === "2", { v: G.E.verdict, f: G.E.findings });
  G = await collected([L1, L2, run(3, "2026-12-10T10:00:00Z", { head_sha: C, run_attempt: 2 })], { 1: goodA, 2: goodM, 3: { ...stale, run: { ...stale.run, id: "3" } } });
  check("#585 a newer mismatched run leaves the rollback target unconfirmed, like any unread record",
    G.row(3).state === "mismatched" && G.E.rollback.basis === "unconfirmed" && /mismatched\): run 3$/.test(G.E.rollback.reason ?? "") && G.E.verdict !== "verified", { r: G.E.rollback, v: G.E.verdict });
}
// A verify_only dispatch names the commit it was asked to check, which need
// not be the head it was dispatched on. Only a dispatched run can be one.
G = await collected([L1, { ...L2, head_sha: M }, run(3, "2026-12-09T11:00:00Z", { head_sha: M, event: "workflow_dispatch" })], { 1: goodA, 2: goodM, 3: verifyOnlyRun(A, 3, "2026-12-09T11:05:00Z") });
check("#585 control: a verify_only dispatch for another commit than the head it ran on is present",
  G.row(3).state === "present" && G.records.length === 3 && G.E.verdict === "verified" && noFindings(G.E), { row: G.row(3), v: G.E.verdict, f: G.E.findings });
G = await collected([L1, L2, run(3, "2026-12-09T11:00:00Z", { head_sha: M, event: "workflow_dispatch" })], { 1: goodA, 2: badM, 3: verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z") });
check("#585 control: a failed release followed by a passing verify_only run is still verified, through the collector",
  G.report.counts.present === 3 && G.E.verdict === "verified" && noFindings(G.E) && G.E.publisher.end_state === "verify-rerun-passed" && G.E.serving_version?.candidates.length === 1, { v: G.E.verdict, f: G.E.findings });
check("#585 recordMismatch: a field the listing does not state is not compared; the run id always is",
  recordMismatch({ id: 2 }, goodM).length === 0 && recordMismatch({ id: 3 }, goodM).map((d) => d.field).join() === "run.id"
  && JSON.stringify(recordMismatch({ id: 2, run_attempt: 3, head_sha: M, event: "push" }, goodM)) === JSON.stringify([{ field: "run.attempt", listed: 3, record: 1 }]));
check("#585 recordMismatch: the attempt compares as a number and the commit without regard to case",
  recordMismatch({ id: "2", run_attempt: "1", head_sha: M.toUpperCase(), event: "push" }, goodM).length === 0);

// `verify.expected_release` is not the collector's to judge. A run can record
// a smoke check that named another commit: that release is live and not
// verified, and dropping its record would hide it. The ledger refuses to
// count such a check (#553) and the report says so (#584).
{
  const wrongSmoke = buildRecord({ commit: M, runId: "2", runAttempt: 1, event: "push", test: "success", build: "success", candidate: "success", artifactId: "702", artifactDigest: "f".repeat(64),
    upload: "success", verify: "success", uploadRecord: goodM.upload, smoke: smokeOf(A, "2026-12-09T10:05:30Z"), verifyAttempt: 1, at: "2026-12-09T10:05:50Z" });
  G = await collected([L1, L2], { 1: goodA, 2: wrongSmoke });
  check("#585 a run whose smoke check named another commit: its record is present, the release published-unverified and not verified",
    wrongSmoke.end_state === "published-unverified" && wrongSmoke.verify.expected_release === A && G.row(2).state === "present" && G.E.verdict === "attention"
    && sev(G.E, "served-run-unverified") === "attention" && G.E.publisher.run_id === "2", { s: wrongSmoke.end_state, row: G.row(2), v: G.E.verdict, f: G.E.findings });
  G = await collected([L1, L2], { 1: goodA, 2: { ...goodM, verify: { ...goodM.verify, expected_release: A } } });
  check("#585 a record that says verified on a smoke check for another commit does not verify the release",
    G.row(2).state === "present" && G.E.verdict === "attention" && sev(G.E, "served-run-unverified") === "attention" && /not this commit/.test(finding(G.E, "served-run-unverified")) && G.E.rollback.commit === A, { v: G.E.verdict, f: G.E.findings });
}

// The host the verifying check was made against must be the attested one.
// The record builder copies the smoke record's `base` to `verify.base`.
const onHost = (r, base) => ({ ...r, verify: { ...r.verify, base } });
E = await evidence({ records: [goodA, onHost(goodM, "https://staging.example.test")], fetchReport: listed(R1, R2) });
check("#585 a serving run verified against another host than the one attested: attention, not verified",
  E.verdict === "attention" && codes(E).join() === "served-run-other-host" && sev(E, "served-run-other-host") === "attention" && E.publisher.end_state === "published-verified"
  && E.publisher.verified_base === "https://staging.example.test", { v: E.verdict, f: E.findings, p: E.publisher });
check("#585 …the finding names the run, the host that was checked and the host that was attested",
  /\brun 2\b/.test(finding(E, "served-run-other-host")) && finding(E, "served-run-other-host").includes("was made against https://staging.example.test")
  && finding(E, "served-run-other-host").includes("production was attested at https://example.test"), E.findings);
E = await evidence({ records: [goodA, onHost(goodM, null)], fetchReport: listed(R1, R2) });
check("#585 a serving run whose record names no host: unknown, not verified",
  E.verdict === "unknown" && codes(E).join() === "served-run-other-host" && /names no host/.test(finding(E, "served-run-other-host")), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editAttestation: (a) => { delete a.base; } });
check("#585 an attestation that names no host: unknown, not verified",
  E.verdict === "unknown" && codes(E).join() === "served-run-other-host" && /the attestation names no host/.test(finding(E, "served-run-other-host")), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, onHost(goodM, "HTTPS://Example.test/")], fetchReport: listed(R1, R2) });
check("#585 control: the same host written with a trailing slash or in another case is the same host", E.verdict === "verified" && noFindings(E), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, onHost(goodM, "https://staging.example.test"), verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z")], fetchReport: listed(R1, R2, R3) });
check("#585 control: verified elsewhere, then a passing verify_only check against the attested host: verified",
  E.verdict === "verified" && noFindings(E) && E.publisher.verified_base === "https://example.test", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, badM, onHost(verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), "https://staging.example.test")], fetchReport: listed(R1, R2, R3) });
check("#585 a failed release whose only passing check was a verify_only run against another host is not verified",
  E.verdict === "attention" && codes(E).join() === "served-run-other-host" && E.publisher.end_state === "verify-rerun-passed", { v: E.verdict, f: E.findings, p: E.publisher });
// The host on record is that of the latest passing check, so a later passing
// check against another host reads as not verified here until one passes here.
E = await evidence({ records: [goodA, goodM, onHost(verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), "https://staging.example.test")], fetchReport: listed(R1, R2, R3) });
check("#585 a verified release whose latest passing check was a verify_only run against another host: attention until one passes against the attested host",
  E.verdict === "attention" && codes(E).join() === "served-run-other-host" && E.publisher.verified_base === "https://staging.example.test", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, goodM, onHost(verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), "https://staging.example.test"), verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z")], fetchReport: listed(R1, R2, R3, R4) });
check("#585 …and verified again once one does", E.verdict === "verified" && noFindings(E) && E.publisher.verified_base === "https://example.test", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2), editLedger: (L) => { L.serving.verified_base = "https://staging.example.test"; } });
check("#585 the verifying host is a condition of the verdict in its own right", E.verdict !== "verified" && codes(E).includes("served-run-other-host"), { v: E.verdict, f: E.findings });

// A run for the served commit that left no record. `absent` stays a known
// gap for coverage and the rollback target; it is no longer silent when the
// run may have published another version of the commit being served.
const noRecord = (id, created_at, updated_at, extra = {}) => ({ run_id: id, run_attempt: 1, head_sha: M, event: "workflow_dispatch", conclusion: "cancelled", created_at, updated_at, state: "absent", ...extra });
const withRun = (row) => ({ ...listed(R1, R2), runs: [...listed(R1, R2).runs, row] });
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(3, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z")) });
check("#585 a newer run for the served commit that left no record: unknown, served-commit-run-unrecorded is the only finding",
  E.verdict === "unknown" && codes(E).join() === "served-commit-run-unrecorded" && sev(E, "served-commit-run-unrecorded") === "unknown" && E.rollback.basis === "confirmed" && E.records.known_gaps === 1 && E.records.complete === true,
  { v: E.verdict, f: E.findings, r: E.records });
check("#585 …the finding names the run, the commit, its state and the serving upload it came after",
  /run 3 \(absent, workflow_dispatch, cancelled\)/.test(finding(E, "served-commit-run-unrecorded")) && finding(E, "served-commit-run-unrecorded").includes(M.slice(0, 12))
  && finding(E, "served-commit-run-unrecorded").includes("run 2 finished (2026-12-09T10:05:00Z)") && E.serving_version?.unrecorded_runs.join() === "3", E.findings);
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(0, "2026-12-09T09:00:00Z", "2026-12-09T09:02:00Z")) });
check("#585 control: a run for the served commit that ended before the serving upload finished stays a known gap, verified",
  E.verdict === "verified" && noFindings(E) && E.records.known_gaps === 1 && E.serving_version?.unrecorded_runs.length === 0, { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(0, "2026-12-09T09:00:00Z", "2026-12-09T10:30:00Z")) });
check("#585 a run created before the serving upload finished and still active after it is not older: unknown",
  E.verdict === "unknown" && codes(E).join() === "served-commit-run-unrecorded", { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(3, undefined, undefined)) });
check("#585 a run for the served commit with no record and no time on its row is not assumed older", E.verdict === "unknown" && codes(E).join() === "served-commit-run-unrecorded", { v: E.verdict, f: E.findings });
{
  // The serving upload itself can have no finish time: it left no receipt, and
  // a passing verify_only check settled it afterwards. Nothing then says that
  // a run without a record ended before it, however early that run was.
  const lost = buildRecord({ commit: M, runId: "2", runAttempt: 1, event: "push", test: "success", build: "success", candidate: "success", artifactId: "702", artifactDigest: "f".repeat(64),
    upload: "failure", verify: "skipped", uploadRecord: null, smoke: null, at: "2026-12-09T10:05:50Z" });
  const settled = [goodA, lost, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z")];
  const plus = (...rows) => ({ ...listed(R1, R2, R3), runs: [...listed(R1, R2, R3).runs, ...rows] });
  E = await evidence({ records: settled, fetchReport: plus() });
  check("#585 fixture: an upload with no receipt, settled by a passing verify_only check, is the serving release with no finish time on record: verified",
    lost.end_state === "outcome-uncertain" && E.publisher.run_id === "2" && E.publisher.end_state === "verify-rerun-passed" && E.publisher.published_at === null && E.verdict === "verified" && noFindings(E),
    { s: lost.end_state, p: E.publisher, v: E.verdict, f: E.findings });
  for (const [when, r] of [["after it was written", noRecord(4, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z")], ["before it was written", noRecord(0, "2026-12-09T09:00:00Z", "2026-12-09T09:02:00Z")]]) {
    E = await evidence({ records: settled, fetchReport: plus(r) });
    check(`#585 a serving upload with no finish time on record and a run for the served commit that left no record ${when}: unknown, not assumed older`,
      E.verdict === "unknown" && codes(E).join() === "served-commit-run-unrecorded" && sev(E, "served-commit-run-unrecorded") === "unknown" && E.serving_version?.unrecorded_runs.join() === String(r.run_id)
      && finding(E, "served-commit-run-unrecorded").includes(`left no release record and the serving upload has no finish time on record: run ${r.run_id} (absent, workflow_dispatch, cancelled)`), { v: E.verdict, f: E.findings });
  }
  E = await evidence({ records: settled, fetchReport: plus(noRecord(4, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z", { head_sha: C })) });
  check("#585 control: with no finish time on record, a run without a record for another commit is still a known gap, verified", E.verdict === "verified" && noFindings(E) && E.records.known_gaps === 1, { v: E.verdict, f: E.findings });
}
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(3, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z", { head_sha: C })) });
check("#585 control: a newer run with no record for another commit is a known gap, verified", E.verdict === "verified" && noFindings(E) && E.records.known_gaps === 1, { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM], fetchReport: withRun(noRecord(3, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z", { state: "expired" })) });
check("#585 a newer run for the served commit whose record expired is reported the same way, next to the unconfirmed rollback target",
  sev(E, "served-commit-run-unrecorded") === "unknown" && /run 3 \(expired/.test(finding(E, "served-commit-run-unrecorded")) && codes(E).includes("rollback-unconfirmed"), E.findings);
G = await collected([L1, L2, run(3, "2026-12-10T10:00:00Z", { head_sha: M, event: "workflow_dispatch", conclusion: "cancelled", updated_at: "2026-12-10T10:02:00Z" })], { 1: goodA, 2: goodM });
check("#585 through the collector: the row carries the run's commit and last update, and the report is unknown",
  G.row(3).state === "absent" && G.row(3).head_sha === M && G.row(3).updated_at === "2026-12-10T10:02:00Z" && G.E.verdict === "unknown" && codes(G.E).join() === "served-commit-run-unrecorded", { row: G.row(3), v: G.E.verdict, f: G.E.findings });

// Which version is served. Production names a commit; the report names what
// the ledger has on record for it and never reads a version id from
// production. How it should learn one is the open decision in #585.
const row = (md, name) => md.split("\n").find((l) => l.startsWith(`| ${name} |`)) ?? "";
E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 one published version of the served commit: named by commit, with the run and version id the ledger has",
  E.verdict === "verified" && E.serving_version?.identity === "by-commit" && E.serving_version?.version_id === V2 && E.serving_version?.run_id === "2" && E.serving_version?.candidates.length === 1
  && E.serving_version?.candidates[0]?.verified === true && E.publisher.version_id === V2 && E.publisher.published_at === "2026-12-09T10:05:00Z", E.serving_version);
check("#585 …the summary says the version is known by commit and that production names none",
  row(summaryMarkdown(E), "Serving version") === `| Serving version | version identity unverified: \`${V2}\` (run 2), by commit: production names no version id |`, row(summaryMarkdown(E), "Serving version"));
const redeploy = (failing = null) => ({ ...deployRun(M, 3, "2026-12-09T11:05:00Z", V3, failing), run: { id: "3", attempt: 1, event: "workflow_dispatch", verify_only: false } });
E = await evidence({ records: [goodA, badM, redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 two published versions of the served commit, the earlier one unverified: unknown, never verified on the commit alone",
  E.verdict === "unknown" && codes(E).join() === "served-version-unverified" && sev(E, "served-version-unverified") === "unknown" && E.publisher.run_id === "3" && E.publisher.end_state === "published-verified",
  { v: E.verdict, f: E.findings, p: E.publisher });
check("#585 …the finding names both runs, their version ids and end states, and which is not verified",
  finding(E, "served-version-unverified").includes(`run 2 (version ${V2}, published-unverified, not verified); run 3 (version ${V3}, published-verified)`)
  && /^2 published versions of f{12} are on record/.test(finding(E, "served-version-unverified")) && /commit alone does not verify/.test(finding(E, "served-version-unverified")), E.findings);
check("#585 …the report states that version identity is unverified, with every candidate, and names no serving version",
  E.serving_version?.identity === "unverified" && E.serving_version?.version_id === null && E.serving_version?.run_id === null
  && E.serving_version?.candidates.map((c) => `${c.run_id}:${c.version_id}:${c.verified}`).join() === `2:${V2}:false,3:${V3}:true`
  && row(summaryMarkdown(E), "Serving version") === `| Serving version | identity unverified: 2 published versions of this commit on record (run 2 \`${V2}\`, run 3 \`${V3}\`) |`, { s: E.serving_version, md: row(summaryMarkdown(E), "Serving version") });
E = await evidence({ records: [goodA, goodM, redeploy("badge-svg")], fetchReport: listed(R1, R2, R3) });
check("#585 two published versions, the later one unverified: attention for the serving run, and identity still unverified",
  E.verdict === "attention" && sev(E, "served-run-unverified") === "attention" && sev(E, "served-version-unverified") === "unknown" && E.rollback.version_id === V2, { v: E.verdict, f: E.findings, r: E.rollback });
E = await evidence({ records: [goodA, goodM, redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 two published versions, both verified: verified, and the report still states that version identity is unverified",
  E.verdict === "verified" && codes(E).join() === "served-version-unverified" && sev(E, "served-version-unverified") === "info" && /each of them is verified/.test(finding(E, "served-version-unverified"))
  && E.serving_version?.identity === "unverified" && /identity unverified: 2 published versions/.test(row(summaryMarkdown(E), "Serving version"))
  && summaryMarkdown(E).includes("- **info** `served-version-unverified`"), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 4, "2026-12-09T10:30:00Z", "badge-svg"), redeploy()], fetchReport: listed(R1, R2, R3, R4) });
check("#585 two published versions, the earlier one verified and then failing its latest check: unknown",
  E.verdict === "unknown" && codes(E).join() === "served-version-unverified" && E.serving_version?.candidates.map((c) => c.verified).join() === "false,true"
  && finding(E, "served-version-unverified").includes(`run 2 (version ${V2}, published-verified, which does not count here); run 3 (version ${V3}, published-verified)`), { v: E.verdict, f: E.findings, s: E.serving_version });
E = await evidence({ records: [goodA, onHost(goodM, "https://staging.example.test"), redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 two published versions, the earlier one verified against another host: unknown",
  E.verdict === "unknown" && codes(E).join() === "served-version-unverified" && E.serving_version?.candidates[0]?.verified === false, { v: E.verdict, f: E.findings });
{
  // The earlier version's record says verified on a smoke check made before
  // its upload finished: the ledger does not count that check for the upload
  // (`verification_gap`), and neither does the report.
  const stale = deployRun(M, 2, "2026-12-09T10:05:00Z", V2);
  stale.verify = { ...stale.verify, checked_at: "2026-12-09T10:04:00Z" };
  let gapOnRecord = null;
  E = await evidence({ records: [goodA, stale, redeploy()], fetchReport: listed(R1, R2, R3), editLedger: (L) => { gapOnRecord = L.entries.find((e) => e.run_id === "2")?.verification_gap ?? null; } });
  check("#585 two published versions, the earlier one verified only on a smoke check older than its upload: unknown",
    stale.end_state === "published-verified" && /older than the upload/.test(gapOnRecord ?? "") && E.verdict === "unknown" && codes(E).join() === "served-version-unverified" && sev(E, "served-version-unverified") === "unknown"
    && E.publisher.run_id === "3" && E.serving_version?.candidates.map((c) => `${c.run_id}:${c.end_state}:${c.verified}`).join() === "2:published-verified:false,3:published-verified:true"
    && finding(E, "served-version-unverified").includes(`run 2 (version ${V2}, published-verified, which does not count here); run 3 (version ${V3}, published-verified)`), { gap: gapOnRecord, v: E.verdict, f: E.findings, s: E.serving_version });
}
{
  // An upload of the same commit whose outcome is unknown may be a version too.
  const lostEarlier = { ...rec(M, "outcome-uncertain", 1, "2026-12-08T10:05:00Z"), upload: { outcome: "failure", receipt: false } };
  E = await evidence({ records: [lostEarlier, goodM], fetchReport: listed(R1, R2) });
  check("#585 an earlier upload of the served commit with an unknown outcome counts as a possible version: unknown",
    E.verdict === "unknown" && codes(E).join() === "served-version-unverified" && /run 1 \(no version id, outcome-uncertain, not verified\)/.test(finding(E, "served-version-unverified")), { v: E.verdict, f: E.findings });
  // A run that published nothing is no version.
  E = await evidence({ records: [goodA, rec(M, "not-published", 0, "2026-12-08T10:05:00Z"), rec(M, "superseded", 5, "2026-12-08T11:05:00Z"), goodM], fetchReport: listed(R1, R2) });
  check("#585 control: not-published and superseded runs of the served commit are not versions", E.verdict === "verified" && noFindings(E) && E.serving_version?.candidates.length === 1, { v: E.verdict, f: E.findings });
}
E = await evidence({ fetchImpl: site({ health: json({ ok: true, release: null }), stamp: html }) });
check("#585 control: with no Actions publisher the report names no serving version", E.serving_version === null && row(summaryMarkdown(E), "Serving version") === "| Serving version | — |", E.serving_version);

// Rollback target basis.
const rr = (runs) => ({ schema: 1, listing: "ok", runs, counts: Object.fromEntries(FETCH_STATES.map((s) => [s, runs.filter((r) => r.state === s).length])) });
const base2 = [{ run_id: 1, state: "present", created_at: "2026-12-01T10:00:00Z" }, { run_id: 2, state: "present", created_at: "2026-12-09T10:00:00Z" }];
E = await evidence({ fetchReport: rr([...base2, { run_id: 3, state: "fetch-failed", created_at: "2026-12-10T10:00:00Z" }]) });
check("rollback: a newer run whose record failed to fetch makes the target unconfirmed", E.rollback.basis === "unconfirmed" && /fetch-failed/.test(E.rollback.reason) && E.verdict === "attention", E.rollback);
E = await evidence({ fetchReport: rr([...base2, { run_id: 3, state: "permission-denied", created_at: "2026-12-10T10:00:00Z" }]) });
check("rollback: a newer permission-denied record makes it unconfirmed and is reported as records-permission-denied", E.rollback.basis === "unconfirmed" && codes(E).includes("records-permission-denied"), codes(E));
E = await evidence({ fetchReport: rr([...base2, { run_id: 3, state: "expired", created_at: "2026-12-10T10:00:00Z" }]) });
check("rollback: a newer expired record makes it unconfirmed, as an expiry not a fetch failure", E.rollback.basis === "unconfirmed" && codes(E).includes("records-expired") && !codes(E).includes("records-fetch-failed") && E.records.read_failures === 0, codes(E));
E = await evidence({ fetchReport: rr([{ run_id: 0, state: "fetch-failed", created_at: "2026-11-01T10:00:00Z" }, ...base2]) });
check("rollback: an older unread run leaves the target confirmed (records still incomplete)", E.rollback.basis === "confirmed" && E.records.complete === false && E.verdict !== "verified", { r: E.rollback, v: E.verdict });
E = await evidence({ fetchReport: rr([...base2, { run_id: 3, state: "absent", created_at: "2026-12-10T10:00:00Z" }]) });
check("rollback: a newer run with no record artifact (absent) is a known gap, target confirmed", E.rollback.basis === "confirmed" && E.records.known_gaps === 1, E.rollback);
E = await evidence({ fetchReport: { schema: 1, listing: "rate-limited", listing_detail: "HTTP 403", runs: [], counts: {} }, records: [] });
check("rollback: listing refused → no target and 'unread, not no releases'", E.rollback.basis === "none" && /could be read/.test(E.rollback.reason) && codes(E).includes("records-listing-rate-limited"), E);
E = await evidence({ fetchReport: rr([]), records: [] });
check("rollback: listing ok with no records → 'no verified release in the ledger'", E.rollback.basis === "none" && E.rollback.reason === "no verified release in the ledger" && E.records.complete === true);
E = await evidence({ fetchReport: null });
check("no fetch report: records-not-collected, rollback unconfirmed", codes(E).includes("records-not-collected") && E.rollback.basis === "unconfirmed");

// #468 states the ledger ignores.
const unc = rec(C, "outcome-uncertain", 3, "2026-12-10T10:05:00Z");
const sup = rec(D, "superseded", 4, "2026-12-10T10:06:00Z");
E = await evidence({ records: [...goodRecords, unc, sup], fetchReport: rr([...base2, { run_id: 3, state: "present", created_at: "2026-12-10T10:00:00Z" }, { run_id: 4, state: "present", created_at: "2026-12-10T10:01:00Z" }]) });
check("outcome-uncertain after the latest recorded release is surfaced (production may have changed)", codes(E).includes("upload-outcome-uncertain") && E.uncertain_uploads[0].commit === C && E.verdict === "attention", codes(E));
check("superseded runs add no finding", !E.findings.some((f) => f.message.includes(D.slice(0, 12))));
// Since 58b85a0 the ledger counts outcome-uncertain as live: it is the current
// entry, the finding names it as current, and the rollback target stays the
// last verified release (S08-42: an unknown outcome is never a rollback basis).
check("outcome-uncertain as the ledger's current entry is surfaced as the current release",
  E.uncertain_uploads.length === 1 && E.uncertain_uploads[0].is_current === true && E.findings.some((f) => f.code === "upload-outcome-uncertain" && /current release/.test(f.message)), E.uncertain_uploads);
check("the rollback target stays the last verified release, never the uncertain one", E.rollback.commit === M && E.rollback.basis === "confirmed", E.rollback);
// A ledger that drops the state (before 58b85a0) still gets the 'after the latest' finding.
{
  const L = buildLedger(goodRecords);
  const Eold = buildEvidence({ attestation: await att(site()), ledger: L, fetchReport: goodReport, records: [...goodRecords, unc], staticId: staticIdentity(await probeServed({ base: "https://example.test", fetchImpl: site() })),
    schedule: observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T11:23:00Z", conclusion: "success" }], { now: NOW }), legacy: legacyPages([], { now: NOW }), now: NOW });
  check("an uncertain upload after a ledger's current entry is still surfaced as 'after the latest'",
    Eold.uncertain_uploads.length === 1 && Eold.uncertain_uploads[0].is_current === false && Eold.findings.some((f) => /after the latest recorded release/.test(f.message)), Eold.uncertain_uploads);
}

// #553: "after the latest" is by publication. An older uncertain upload whose
// record was written again later is not a newer upload.
{
  const stale = { ...rec(C, "outcome-uncertain", 0, "2026-11-30T10:05:00Z"), generated_at: "2026-12-10T10:05:00Z" };
  const args = async (records) => ({ attestation: await att(site()), ledger: buildLedger(goodRecords), fetchReport: goodReport, records, staticId: staticIdentity(await probeServed({ base: "https://example.test", fetchImpl: site() })),
    schedule: observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T11:23:00Z", conclusion: "success" }], { now: NOW }), legacy: legacyPages([], { now: NOW }), now: NOW });
  const Eregen = buildEvidence(await args([...goodRecords, stale]));
  check("#553 an older uncertain upload with a regenerated record is not reported as after the latest release",
    Eregen.uncertain_uploads.length === 0 && !codes(Eregen).includes("upload-outcome-uncertain"), Eregen.uncertain_uploads);
  // No receipt, so no publication time: placed by run id.
  const lost = (id) => ({ ...rec(C, "outcome-uncertain", id, "2026-12-10T10:05:00Z"), upload: { outcome: "failure", receipt: false } });
  check("#553 an uncertain upload with no receipt counts as after the latest only for a newer run",
    buildEvidence(await args([...goodRecords, lost(3)])).uncertain_uploads.length === 1 && buildEvidence(await args([...goodRecords, lost(0)])).uncertain_uploads.length === 0);
  // The owner follows that record's advice and dispatches verify_only for the
  // commit. Once the check passes, the ledger's entry is settled and the
  // record's old state is no longer a finding.
  const settled = { ...rec(C, "verify-rerun-passed", 5, "2026-12-10T11:00:00Z"), run: { id: "5", attempt: 1, event: "workflow_dispatch", verify_only: true }, upload: { outcome: "not-run (verify-only dispatch)" } };
  const own = async (records) => ({ ...(await args(records)), ledger: buildLedger(records) });
  const Elost = buildEvidence(await own([...goodRecords, lost(3)])), Esettled = buildEvidence(await own([...goodRecords, lost(3), settled]));
  check("#553 a no-receipt upload that is the current release is reported until a passing verify_only check settles it",
    Elost.uncertain_uploads.length === 1 && Elost.uncertain_uploads[0].is_current === true &&
    Esettled.uncertain_uploads.length === 0 && !codes(Esettled).includes("upload-outcome-uncertain") && Esettled.rollback.commit === M,
    { lost: Elost.uncertain_uploads, settled: Esettled.uncertain_uploads });
  const Eunc = await evidence({ records: [...goodRecords, unc, { ...rec(A, "published-verified", 1, "2026-12-01T10:05:00Z"), run: { id: "1", attempt: 2, event: "push", verify_only: false }, generated_at: "2026-12-10T11:00:00Z" }],
    fetchReport: rr([...base2, { run_id: 3, state: "present", created_at: "2026-12-10T10:00:00Z" }]) });
  check("#553 an uncertain current release stays current when an older run's record is regenerated",
    Eunc.uncertain_uploads.length === 1 && Eunc.uncertain_uploads[0].is_current === true && Eunc.uncertain_uploads[0].published_at === "2026-12-10T10:05:00Z" && Eunc.rollback.commit === M, { u: Eunc.uncertain_uploads, r: Eunc.rollback });
}

// S08-43: a run that skipped upload and verify (not-published) leaves no ledger
// entry, yet the static artifact identity is still probed and shown.
{
  const skipped = rec(C, "not-published", 3, "2026-12-10T10:05:00Z");
  const Es = await evidence({ records: [...goodRecords, skipped] });
  check("S08-43: a skipped upload and verify still shows the served static identity",
    Es.static_identity && Es.static_identity.sha === M && Es.static_identity.state && /Static stamp \| /.test(summaryMarkdown(Es)), Es.static_identity);
  check("S08-43: a not-published run moves neither the current release nor the rollback target, and is not an uncertain upload",
    Es.rollback.commit === M && Es.uncertain_uploads.length === 0, { rollback: Es.rollback, u: Es.uncertain_uploads });
}

// Scheduled attestation observation.
const prOnly = Array.from({ length: 9 }, (_, i) => ({ event: "pull_request", head_branch: `x${i}`, created_at: "2026-12-10T00:18:00Z", conclusion: "success" }));
let S = observeSchedule(prOnly, { now: NOW });
check("schedule: only pull_request runs → not observed, reason says so", !S.observed && S.total_runs === 9 && /pull_request/.test(S.reason), S);
E = await evidence({ schedule: S });
check("schedule not observed blocks 'verified'", E.verdict !== "verified" && codes(E).includes("schedule-not-observed"));
S = observeSchedule(Array.from({ length: 24 }, (_, i) => ({ event: "schedule", head_branch: "main", created_at: new Date(Date.parse(NOW) - (i + 0.5) * 3600e3).toISOString(), conclusion: i ? "success" : "failure", html_url: `u${i}` })), { now: NOW });
check("schedule: hourly runs on main → observed, 24/24 in 24 h, last conclusion and link", S.observed && S.runs_last_24h === 24 && S.last_conclusion === "failure" && S.last_run_url === "u0" && !S.reason, S);
S = observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T05:23:00Z", conclusion: "success" }], { now: NOW });
check("schedule: last scheduled run 6.6 h ago is flagged", S.observed && /h old/.test(S.reason), S);
S = observeSchedule([{ event: "schedule", head_branch: "feature", created_at: "2026-12-10T11:23:00Z" }], { now: NOW });
check("schedule: a scheduled run on another branch does not count", !S.observed);

// ---------------------------------------------------------------- #573: gaps in the scheduled attestation
// The schedule is read from the workflow's own run list; what earlier runs
// observed is read from their `attestation` artifacts. All offline.
{
  const ago = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString();
  const sr = (id, h, extra = {}) => ({ id, run_attempt: 1, event: "schedule", head_branch: "main", status: "completed", conclusion: "success", created_at: ago(h), html_url: `u${id}`, ...extra });
  const hourly = (n, from = 0) => Array.from({ length: n }, (_, i) => sr(100 + i, from + i));
  const obs = (runs, opts = {}) => observeSchedule(runs, { now: NOW, ...opts });

  // -- runs missing from the window
  // The shape production had: two runs in the last 24 h, one more 28 h ago.
  let s = obs([sr(3, 0.02, { status: "in_progress", conclusion: null }), sr(2, 11.6), sr(1, 28.1)], { currentRunId: 3 });
  E = await evidence({ schedule: s });
  check("#573 two scheduled runs in 24 h on an hourly cron is schedule-gap, naming 2 of 24 and the longest gap",
    s.runs_last_24h === 2 && s.expected_last_24h === 24 && s.longest_gap_hours === 16.5 && sev(E, "schedule-gap") === "attention"
    && /^2 of 24 expected scheduled run\(s\) in the last 24 h; longest gap 16\.5 h \(/.test(finding(E, "schedule-gap")) && finding(E, "schedule-gap").includes(`${ago(28.1)} to ${ago(11.6)}`)
    && E.verdict === "attention", { s, f: E.findings });
  check("#573 that report's summary shows the count, the gap and the last completed run, not the run it is in",
    row(summaryMarkdown(E), "Scheduled attestation") === `| Scheduled attestation | last completed ${ago(11.6)} (success), 2/24 in 24 h, longest gap 16.5 h, overdue |`, row(summaryMarkdown(E), "Scheduled attestation"));
  s = obs(hourly(25, 0.02));
  E = await evidence({ schedule: s });
  check("#573 24 of 24 is no finding", s.runs_last_24h === 24 && s.expected_last_24h === 24 && s.longest_gap_hours === 1 && !codes(E).some((c) => /^schedule-/.test(c)) && E.verdict === "verified", { s, f: E.findings });
  s = obs(hourly(6));
  E = await evidence({ schedule: s });
  check("#573 a schedule first seen 5 h ago is judged on 5 slots, not 24", s.expected_last_24h === 5 && s.window_hours === 5 && s.runs_last_24h === 6 && !codes(E).some((c) => /^schedule-/.test(c)) && E.verdict === "verified", { s, f: E.findings });
  s = obs([sr(1, 5), sr(2, 0.02)]);
  E = await evidence({ schedule: s });
  check("#573 …and two runs in those 5 h is a gap: 2 of 5, longest 5 h", sev(E, "schedule-gap") === "attention" && /^2 of 5 expected scheduled run\(s\) in the last 5 h; longest gap 5 h/.test(finding(E, "schedule-gap")), { s, f: E.findings });
  s = obs(hourly(25, 0.02).filter((r) => r.id !== 110));
  E = await evidence({ schedule: s });
  check("#573 one missed slot is stated as info and does not block 'verified'",
    s.runs_last_24h === 23 && s.longest_gap_hours === 2 && sev(E, "schedule-gap") === "info" && /^23 of 24 /.test(finding(E, "schedule-gap")) && E.verdict === "verified", { s, f: E.findings });
  s = obs(hourly(25, 0.02).filter((r) => r.id < 104 || r.id > 107));
  E = await evidence({ schedule: s });
  check("#573 a gap longer than three intervals needs attention even when most runs happened",
    s.runs_last_24h === 20 && s.longest_gap_hours === 5 && sev(E, "schedule-gap") === "attention" && E.verdict === "attention", { s, f: E.findings });
  // The count alone: runs evenly spread, no gap over the allowed three intervals.
  const every = (n, hours) => Array.from({ length: n }, (_, i) => sr(200 + i, 0.02 + i * hours));
  s = obs(every(12, 2.5));
  E = await evidence({ schedule: s });
  check("#573 fewer than half the expected runs needs attention even when no gap is longer than three intervals",
    s.runs_last_24h === 10 && s.expected_last_24h === 24 && s.longest_gap_hours === 2.5 && s.max_gap_hours === 3 && s.overdue === false
    && codes(E).join() === "schedule-gap" && sev(E, "schedule-gap") === "attention" && /^10 of 24 expected scheduled run\(s\) in the last 24 h; longest gap 2\.5 h /.test(finding(E, "schedule-gap")) && E.verdict === "attention", { s, f: E.findings });
  s = obs(every(14, 2));
  E = await evidence({ schedule: s });
  check("#573 …and exactly half of them, two hours apart, is stated as info and does not block 'verified'",
    s.runs_last_24h === 12 && s.expected_last_24h === 24 && s.longest_gap_hours === 2 && codes(E).join() === "schedule-gap" && sev(E, "schedule-gap") === "info" && E.verdict === "verified", { s, f: E.findings });
  s = obs([sr(1, 72)]);
  E = await evidence({ schedule: s });
  check("#573 no run in the window counts the gap from the last run before it", s.runs_last_24h === 0 && s.expected_last_24h === 24 && s.longest_gap_hours === 72 && s.longest_gap_to === null && / to now, /.test(finding(E, "schedule-gap")), { s, f: E.findings });

  // -- the last completed run is overdue
  s = obs([sr(2, 0.02, { status: "in_progress", conclusion: null }), sr(1, 9)], { currentRunId: 2 });
  E = await evidence({ schedule: s });
  check("#573 a last completed scheduled run 9 h old is schedule-overdue, also when the report runs in a newer run",
    s.overdue === true && s.last_run_at === ago(0.02) && s.last_completed_at === ago(9) && sev(E, "schedule-overdue") === "attention"
    && finding(E, "schedule-overdue") === `last completed scheduled run ${ago(9)} is 9.0 h old (allowed 3 h)` && E.verdict === "attention", { s, f: E.findings });
  s = obs([sr(2, 0.02), sr(1, 9)], { currentRunId: 2 });
  check("#573 the run the report is in is not the last completed run, whatever its listed status", s.overdue === true && s.last_completed_at === ago(9), s);
  s = obs([sr(2, 0.02), sr(1, 9)]);
  check("#573 control: a completed run a minute ago that is not this one is not overdue", s.overdue === false && s.last_completed_at === ago(0.02) && !s.reason, s);
  s = obs([sr(1, 9, { status: "in_progress", conclusion: null })]);
  E = await evidence({ schedule: s });
  check("#573 a run that never completed and is 9 h old is overdue too", s.overdue === true && s.last_completed_at === null && /^last scheduled run .* \(in_progress\) is 9\.0 h old/.test(finding(E, "schedule-overdue")), { s, f: E.findings });
  s = obs([sr(1, 0.02, { status: "in_progress", conclusion: null })], { currentRunId: 1 });
  E = await evidence({ schedule: s });
  check("#573 the first scheduled run ever is neither overdue nor a gap", s.overdue === false && !codes(E).some((c) => /^schedule-/.test(c)), { s, f: E.findings });

  // -- the run list could not be read
  // Answers in order; the last one repeats, so a list that reads as empty is asked for again and answers the same.
  const lister = (answers) => { const calls = []; return { calls, api: async (p) => { calls.push(p); return answers[Math.min(calls.length, answers.length) - 1]; } }; };
  for (const [name, answer, state] of [["a 403", { status: 403, headers: {} }, "permission-denied"], ["a rate limit", { status: 429, headers: {} }, "rate-limited"],
    ["a 500", { status: 500, headers: {} }, "fetch-failed"], ["no answer", { error: "socket hang up" }, "fetch-failed"], ["an answer that is not a run list", { status: 200, headers: {}, json: null, body: "<html>" }, "fetch-failed"]]) {
    const l = lister([answer]);
    const listed = await listScheduledRuns({ api: l.api, repo: "o/n" });
    s = scheduleObservation(listed, { now: NOW });
    E = await evidence({ schedule: s });
    check(`#573 run list: ${name} is schedule-unknown, not silence`,
      listed.listing === state && s.listing === state && s.observed === null && sev(E, "schedule-unknown") === "unknown" && E.verdict === "unknown"
      && /could not be listed \(.+\): whether the schedule is firing is not known$/.test(finding(E, "schedule-unknown"))
      && row(summaryMarkdown(E), "Scheduled attestation") === `| Scheduled attestation | run list unread (${state}) |`, { listed, f: E.findings });
  }
  let l = lister([{ status: 200, headers: {}, json: { workflow_runs: hourly(3) } }]);
  let listed = await listScheduledRuns({ api: l.api, repo: "o/n" });
  check("#573 run list: the scheduled runs on main are asked for by event and branch, then the dispatched ones",
    listed.listing === "ok" && listed.runs.length === 3 && l.calls.join() === "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=schedule&per_page=100,/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=workflow_dispatch&per_page=100"
    && scheduleObservation(listed, { now: NOW }).observed === true, { listed, calls: l.calls });
  l = lister([{ status: 200, headers: {}, json: { workflow_runs: [] } }, { status: 200, headers: {}, json: { workflow_runs: [] } }, { status: 200, headers: {}, json: { workflow_runs: prOnly } }]);
  listed = await listScheduledRuns({ api: l.api, repo: "o/n" });
  s = scheduleObservation(listed, { now: NOW });
  check("#573 run list: no scheduled run at all still says what did run (schedule-not-observed, as before)",
    l.calls.length === 3 && l.calls[2] === "/repos/o/n/actions/workflows/attest.yml/runs?per_page=100" && s.observed === false && /pull_request/.test(s.reason), { s, calls: l.calls });
  check("#573 control: a report that was given no schedule says nothing about it", !codes(await evidence({ schedule: null })).some((c) => /^schedule-/.test(c)));

  // -- what earlier runs observed
  const down = site({ health: { error: "ETIMEDOUT" }, stamp: { error: "ETIMEDOUT" }, home: { error: "ETIMEDOUT" } });
  const A_UNREACHABLE = await att(down), A_MATCH = await att(site());
  const prior = (state, h) => ({ ...(state === "unreachable" ? A_UNREACHABLE : A_MATCH), state, checked_at: ago(h) });
  const NONE = null;   // the file is left out of the artifact
  const bundle = (a, ev = { schema: 1, verdict: "unknown" }) => ({ status: 200, headers: {},
    bytes: zip([...(a === NONE ? [] : [["attestation.json", typeof a === "string" ? a : JSON.stringify(a)]]), ...(ev === NONE ? [] : [["evidence.json", typeof ev === "string" ? ev : JSON.stringify(ev)]]), ["ledger.json", "{}"]]) });
  const attArt = (id, extra = {}) => art(id, { name: "attestation", ...extra });
  // Run n is n hours old; its artifact is 900+n unless the fixture says otherwise.
  const earlier = async (byRun, { runs, ...opts } = {}) => {
    const ids = Object.keys(byRun).map(Number).sort((x, y) => x - y);
    const g = fakeGitHub({ runs: [], artifacts: Object.fromEntries(ids.map((n) => [n, byRun[n] === "absent" ? [] : byRun[n]?.artifacts ?? [attArt(900 + n)]])),
      downloads: Object.fromEntries(ids.filter((n) => byRun[n] !== "absent" && !byRun[n]?.artifacts).map((n) => [900 + n, byRun[n]])) });
    const h = await collectAttestations({ ...g, repo: "o/n", runs: runs ?? ids.map((n) => sr(n, n)), ...opts });
    return { h, calls: g.calls };
  };

  let { h, calls } = await earlier({ 1: bundle(prior("match", 1)), 2: bundle(prior("match", 2)) });
  E = await evidence({ fetchImpl: down, history: h });
  check("#573 latest attempt unreachable, previous run match: the evidence carries last_attempt_at and an older last_good_observation_at",
    E.observations.last_attempt_at === "2026-12-10T11:30:00Z" && E.observations.last_attempt_state === "unreachable"
    && E.observations.last_good_observation_at === ago(1) && E.observations.last_good_state === "match" && E.observations.last_good_run_id === 1
    && E.observations.consecutive_unreachable === 1 && Date.parse(E.observations.last_good_observation_at) < Date.parse(E.observations.last_attempt_at), E.observations);
  check("#573 one unreachable observation is a warning only, as before: production-unreachable (unknown) and no attention finding",
    E.verdict === "unknown" && sev(E, "production-unreachable") === "unknown" && !codes(E).includes("attestation-unreachable-repeated") && !E.findings.some((f) => f.severity === "attention"), E.findings);
  check("#573 reading stops at the first earlier run that got an answer", h.stopped === "good-observation" && h.runs.length === 1 && calls.join() === "/repos/o/n/actions/runs/1/artifacts?per_page=100,download 901", { h, calls });
  check("#573 the summary keeps the attempt and the last good observation apart",
    row(summaryMarkdown(E), "Observations") === `| Observations | last attempt 2026-12-10T11:30:00Z (unreachable); last good ${ago(1)} (match, run 1); 1 unreachable in a row |`, row(summaryMarkdown(E), "Observations"));
  E = await evidence({ history: h });
  check("#573 an attestation that got an answer is itself the last good observation",
    E.observations.last_good_observation_at === E.observations.last_attempt_at && E.observations.last_good_run_id === null && E.observations.consecutive_unreachable === 0 && E.verdict === "verified"
    && row(summaryMarkdown(E), "Observations") === "| Observations | last attempt 2026-12-10T11:30:00Z (match); last good 2026-12-10T11:30:00Z (match, this attestation) |", E.observations);
  E = await evidence({ fetchImpl: down });
  check("#573 with no history read, an unreachable attempt has no last good observation on record",
    E.observations.last_good_observation_at === null && E.observations.history === null && E.observations.previous_run === null && /no good observation on record/.test(row(summaryMarkdown(E), "Observations")), E.observations);

  // -- unreachable several times in a row
  ({ h } = await earlier({ 1: bundle(prior("unreachable", 1)), 2: bundle(prior("unreachable", 2)), 3: bundle(prior("behind", 3)), 4: bundle(prior("match", 4)) }));
  E = await evidence({ fetchImpl: down, history: h });
  check("#573 three unreachable observations in a row need attention, naming them and the last good observation",
    E.observations.consecutive_unreachable === 3 && sev(E, "attestation-unreachable-repeated") === "attention" && E.verdict === "attention"
    && finding(E, "attestation-unreachable-repeated") === `3 attestations in a row got no answer (this one, run 1, run 2); the last observation that got one was ${ago(3)} (behind, run 3)`
    && E.observations.last_good_observation_at === ago(3) && h.runs.length === 3, { o: E.observations, f: E.findings });
  ({ h } = await earlier({ 1: bundle(prior("unreachable", 1)), 2: bundle(prior("match", 2)) }));
  E = await evidence({ fetchImpl: down, history: h });
  check("#573 two in a row is still below the limit", E.observations.consecutive_unreachable === 2 && !codes(E).includes("attestation-unreachable-repeated") && E.verdict === "unknown", { o: E.observations, f: E.findings });
  E = await evidence({ fetchImpl: down, history: h, limits: { maxConsecutiveUnreachable: 2 } });
  check("#573 the limit is a parameter", sev(E, "attestation-unreachable-repeated") === "attention", E.findings);
  ({ h } = await earlier({ 1: bundle(prior("unreachable", 1)), 2: bundle(prior("unreachable", 2)), 3: bundle(prior("match", 3)) }));
  E = await evidence({ history: h });
  check("#573 an answer now ends the run of unreachable results", E.observations.consecutive_unreachable === 0 && !codes(E).includes("attestation-unreachable-repeated") && E.verdict === "verified", { o: E.observations, f: E.findings });
  ({ h } = await earlier({ 1: bundle(prior("unreachable", 1)), 2: { status: 403, headers: { "x-ratelimit-remaining": "0" } }, 3: bundle(prior("unreachable", 3)), 4: bundle(prior("unreachable", 4)) }, { limit: 4 }));
  E = await evidence({ fetchImpl: down, history: h });
  check("#573 a run whose artifact could not be read neither counts nor ends the run; with no answer in the runs read, the finding says so",
    h.stopped === "end" && h.runs.map((r) => r.fetch_state).join() === "present,rate-limited,present,present" && E.observations.consecutive_unreachable === 4
    && E.observations.last_good_observation_at === null && /none of the 4 earlier scheduled run\(s\) read holds one that did$/.test(finding(E, "attestation-unreachable-repeated")), { h, o: E.observations, f: E.findings });
  ({ h } = await earlier(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [i + 1, bundle(prior("unreachable", i + 1))])), { limit: 4 }));
  check("#573 the walk back is bounded by its limit", h.stopped === "limit" && h.runs.length === 4, h);

  // -- the previous run left no evidence
  const missing = async (name, byRun, want, extra = () => true) => {
    ({ h } = await earlier(byRun));
    E = await evidence({ history: h });
    check(`#573 previous scheduled run ${name} is evidence-missing`,
      sev(E, "evidence-missing") === "attention" && want.test(finding(E, "evidence-missing")) && E.verdict === "attention" && extra(E), { h, f: E.findings });
  };
  await missing("has no attestation artifact", { 1: "absent", 2: bundle(prior("match", 2)) }, /^the previous scheduled run 1 \(.+, success\) left no readable attestation artifact \(absent: the run uploaded no attestation artifact\)$/,
    (e) => e.observations.previous_run.fetch_state === "absent" && e.observations.previous_run.attestation === false);
  await missing("has an artifact without attestation.json", { 1: bundle(NONE) }, /is incomplete: no attestation\.json$/, (e) => e.observations.previous_run.evidence === true);
  await missing("has an artifact without evidence.json", { 1: bundle(prior("match", 1), NONE) }, /is incomplete: no evidence\.json$/, (e) => e.observations.previous_run.attestation === true);
  await missing("has an attestation.json that is not an attestation", { 1: bundle("{\"schema\":1}") }, /is incomplete: attestation\.json is not an attestation$/);
  await missing("has an attestation.json that is not JSON", { 1: bundle("<html>") }, /is incomplete: attestation\.json is not an attestation$/);
  await missing("has only an expired artifact", { 1: { artifacts: [attArt(901, { expired: true, expires_at: "2026-12-09T00:00:00Z" })] } }, /\(expired: expired at 2026-12-09T00:00:00Z\)$/);
  await missing("has an artifact that is not a zip", { 1: { status: 200, headers: {}, bytes: Buffer.from("not a zip") } }, /\(unreadable: not a zip archive/);
  ({ h } = await earlier({ 1: { artifacts: [art(801), art(802, { name: "attestation-old" })] }, 2: bundle(prior("match", 2)) }));
  check("#573 only an artifact named `attestation` counts", h.runs[0].fetch_state === "absent", h.runs[0]);
  ({ h } = await earlier({ 1: bundle(prior("match", 1)) }));
  E = await evidence({ history: h });
  check("#573 control: a previous run that left both files is no finding", h.runs[0].attestation && h.runs[0].evidence && h.runs[0].detail === null && !codes(E).some((c) => /^evidence-/.test(c)) && E.verdict === "verified", { h, f: E.findings });
  for (const [name, answer, state] of [["a rate limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } }, "rate-limited"], ["a 403", { status: 403, headers: {} }, "permission-denied"], ["no answer", { error: "socket hang up" }, "fetch-failed"]]) {
    ({ h } = await earlier({ 1: answer }));
    E = await evidence({ history: h });
    check(`#573 previous run's artifact unread (${name}) is evidence-unread (unknown), not a claim that it is missing`,
      h.runs[0].fetch_state === state && sev(E, "evidence-unread") === "unknown" && !codes(E).includes("evidence-missing") && E.verdict === "unknown", { h, f: E.findings });
  }
  ({ h, calls } = await earlier({ 1: bundle(prior("match", 1)), 2: bundle(prior("match", 2)), 3: "absent" },
    { runs: [sr(7, 0, { status: "in_progress", conclusion: null }), sr(1, 1), sr(8, 0.5, { event: "workflow_dispatch" }), sr(9, 0.4, { head_branch: "feature" }), sr(2, 2), sr(3, 3)], currentRunId: 1 }));
  check("#573 earlier runs are the completed scheduled runs on main other than the run the report is in",
    h.runs.map((r) => r.run_id).join() === "2" && calls[0] === "/repos/o/n/actions/runs/2/artifacts?per_page=100", { h, calls });
  // -- a mismatch kept by the attestation although one check gave no answer
  const nullThenTimeout = site({ health: { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release: null }) }, stamp: { error: "ETIMEDOUT" } });
  ({ h } = await earlier({ 1: bundle(prior("unreachable", 1)), 2: bundle(prior("unreachable", 2)) }));
  E = await evidence({ fetchImpl: nullThenTimeout, history: h });
  check("#573 release null plus a timeout reaches the report as a mismatch needing attention, and counts as an observation that got an answer",
    E.production.state === "unknown-release" && sev(E, "production-unknown-release") === "attention" && /release null.*; no answer from site: /.test(finding(E, "production-unknown-release"))
    && E.verdict === "attention" && E.publisher.publisher === "unidentified" && /the site gave no answer$/.test(E.publisher.reason)
    && E.observations.consecutive_unreachable === 0 && E.observations.last_good_state === "unknown-release" && E.observations.last_good_run_id === null, { p: E.production, pub: E.publisher, o: E.observations, f: E.findings });
  check("#573 --fail-on accepts exactly the findings about the scheduled attestation itself",
    FAIL_ON.join() === "schedule-unknown,schedule-not-observed,schedule-overdue,schedule-gap,attestation-unreachable-repeated,evidence-missing,evidence-unread");
}

// Summary and CLI.
E = await evidence();
const md = summaryMarkdown(E);
check("summary names verdict, rollback basis and Pages status", /Release evidence: `verified`/.test(md) && /confirmed/.test(md) && /Legacy GitHub Pages \| quiet/.test(md));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-"));
fs.writeFileSync(path.join(tmp, "attestation.json"), JSON.stringify(await att(site())));
fs.writeFileSync(path.join(tmp, "ledger.json"), JSON.stringify(buildLedger(goodRecords)));
fs.writeFileSync(path.join(tmp, "fetch.json"), JSON.stringify({ ...goodReport, runs: [...goodReport.runs, { run_id: 3, state: "rate-limited", created_at: "2026-12-10T11:00:00Z" }] }));
const cli = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", path.join(tmp, "attestation.json"),
  "--ledger", path.join(tmp, "ledger.json"), "--fetch-report", path.join(tmp, "fetch.json"), "--out", path.join(tmp, "evidence.json"), "--max-age-hours", "100000"],
  { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
const out = fs.existsSync(path.join(tmp, "evidence.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "evidence.json"), "utf8")) : null;
check("CLI report: offline, exit 0, writes evidence.json with the rate-limited run", cli.status === 0 && out?.rollback.basis === "unconfirmed" && out.findings.some((f) => f.code === "records-rate-limited"), cli.stderr || cli.stdout.slice(0, 400));

// #584 through both CLIs, offline: the ledger CLI writes ledger.json with the
// serving publisher, the report CLI reads it. No --base, no --repo, no token.
{
  const dir = path.join(tmp, "unverified");
  fs.mkdirSync(path.join(dir, "records"), { recursive: true });
  [goodA, badM].forEach((r) => fs.writeFileSync(path.join(dir, "records", `${r.run.id}-1.json`), JSON.stringify(r)));
  fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify(listed(R1, R2)));
  const quiet = { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } };
  const led = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", path.join(dir, "records"),
    "--attestation", path.join(tmp, "attestation.json"), "--out", path.join(dir, "ledger.json")], quiet);
  const ledger = fs.existsSync(path.join(dir, "ledger.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8")) : null;
  const rep = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", path.join(tmp, "attestation.json"),
    "--ledger", path.join(dir, "ledger.json"), "--fetch-report", path.join(dir, "fetch.json"), "--out", path.join(dir, "evidence.json"), "--max-age-hours", "100000"], quiet);
  const ev = fs.existsSync(path.join(dir, "evidence.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8")) : null;
  check("#584 CLI fixture: the ledger's current entry is published-unverified (badge-svg), its predecessor is verified and the rollback target",
    led.status === 0 && ledger?.current?.end_state === "published-unverified" && ledger.current.failing_checks.join() === "badge-svg" && ledger.rollback_target?.commit === A
    && ledger.serving?.publisher === "github-actions" && ledger.serving.end_state === "published-unverified", { status: led.status, err: led.stderr, ledger });
  check("#584 CLI report: a published-unverified serving release with a verified predecessor prints attention, not verified",
    rep.status === 0 && /^## \S+ Release evidence: `attention`/m.test(rep.stdout) && !/Release evidence: `verified`/.test(rep.stdout) && ev?.verdict === "attention"
    && ev.rollback.commit === A && ev.rollback.basis === "confirmed" && /::warning::release evidence is attention: served-run-unverified$/m.test(rep.stdout),
    { status: rep.status, out: rep.stdout.slice(0, 600), err: rep.stderr.slice(0, 300) });
}

// #585 through both CLIs, offline: a failed release redeployed from the same
// commit. The second version is verified; which of the two serves is not.
{
  const dir = path.join(tmp, "versions");
  fs.mkdirSync(path.join(dir, "records"), { recursive: true });
  [goodA, badM, redeploy()].forEach((r) => fs.writeFileSync(path.join(dir, "records", `${r.run.id}-1.json`), JSON.stringify(r)));
  fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify(listed(R1, R2, R3)));
  const quiet = { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } };
  const led = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", path.join(dir, "records"),
    "--attestation", path.join(tmp, "attestation.json"), "--out", path.join(dir, "ledger.json")], quiet);
  const ledger = fs.existsSync(path.join(dir, "ledger.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8")) : null;
  const rep = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", path.join(tmp, "attestation.json"),
    "--ledger", path.join(dir, "ledger.json"), "--fetch-report", path.join(dir, "fetch.json"), "--out", path.join(dir, "evidence.json"), "--max-age-hours", "100000"], quiet);
  const ev = fs.existsSync(path.join(dir, "evidence.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8")) : null;
  check("#585 CLI fixture: the ledger holds two versions of the served commit; the serving run is the later, verified one, with its version, publication time and verified host",
    led.status === 0 && ledger?.entries.filter((e) => e.commit === M).map((e) => e.end_state).join() === "published-unverified,published-verified" && ledger.serving?.run_id === "3"
    && ledger.serving.version_id === V3 && ledger.serving.published_at === "2026-12-09T11:05:00Z" && ledger.serving.verified_base === "https://example.test", { status: led.status, err: led.stderr, serving: ledger?.serving });
  check("#585 CLI report: two versions of the served commit, one unverified, print unknown and state that version identity is unverified",
    rep.status === 0 && /^## \S+ Release evidence: `unknown`/m.test(rep.stdout) && !/Release evidence: `verified`/.test(rep.stdout) && ev?.verdict === "unknown" && ev.serving_version?.identity === "unverified"
    && rep.stdout.includes(`| Serving version | identity unverified: 2 published versions of this commit on record (run 2 \`${V2}\`, run 3 \`${V3}\`) |`)
    && /::warning::release evidence is unknown: served-version-unverified$/m.test(rep.stdout), { status: rep.status, out: rep.stdout.slice(0, 900), err: rep.stderr.slice(0, 300) });
}

// #586 through the CLI, offline. A limit that is not a number used to compare
// false against every age, so `--max-age-hours abc` called a 2020 attestation
// fresh. It is a usage error now, before anything is read or written.
{
  const dir = path.join(tmp, "limits");
  fs.mkdirSync(dir);
  const quiet = { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } };
  const write = (name, checked_at) => {
    const a = { ...attGood, checked_at }, L = buildLedger(goodRecords);
    L.serving = identifyPublisher(L, a);
    fs.writeFileSync(path.join(dir, `${name}-attestation.json`), JSON.stringify(a));
    fs.writeFileSync(path.join(dir, `${name}-ledger.json`), JSON.stringify(L));
  };
  const attGood = await att(site());
  fs.writeFileSync(path.join(dir, "fetch.json"), JSON.stringify(goodReport));
  const outFile = path.join(dir, "evidence.json");
  const report = (name, ...extra) => {
    fs.rmSync(outFile, { force: true });
    const r = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", path.join(dir, `${name}-attestation.json`),
      "--ledger", path.join(dir, `${name}-ledger.json`), "--fetch-report", path.join(dir, "fetch.json"), "--out", outFile, ...extra], quiet);
    return { ...r, ev: fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : null };
  };
  write("old", "2020-01-01T00:00:00Z");
  let r = report("old", "--max-age-hours", "1000000");
  check("#586 CLI fixture: with a limit large enough, the 2020 attestation is the only thing between this report and verified", r.status === 0 && r.ev?.verdict === "verified", { status: r.status, out: r.stdout.slice(0, 400), err: r.stderr });
  r = report("old", "--max-age-hours", "2");
  check("#586 CLI control: --max-age-hours 2 reports it stale and unknown", r.status === 0 && r.ev?.verdict === "unknown" && r.ev.production.freshness === "stale" && /Release evidence: `unknown`/.test(r.stdout), { status: r.status, out: r.stdout.slice(0, 400) });
  r = report("old");
  check("#586 CLI control: so does the default limit", r.status === 0 && r.ev?.verdict === "unknown" && r.ev.production.freshness === "stale", { status: r.status, out: r.stdout.slice(0, 400) });
  for (const bad of [["--max-age-hours", "abc"], ["--max-age-hours", "0"], ["--max-age-hours", "-1"], ["--max-age-hours", "Infinity"], ["--max-age-hours", ""], ["--max-age-hours"],
                     ["--max-skew-minutes", "abc"], ["--max-skew-minutes", "-1"], ["--max-skew-minutes"]]) {
    r = report("old", ...bad);
    check(`#586 CLI: ${bad[0]} ${bad.length > 1 ? JSON.stringify(bad[1]) : "with no value"} exits 2 with a usage message and writes no report`,
      r.status === 2 && /^usage: release-evidence\.mjs report/.test(r.stderr) && r.stderr.includes(bad[0]) && !/Release evidence/.test(r.stdout) && r.ev === null, { status: r.status, out: r.stdout.slice(0, 200), err: r.stderr });
  }
  // An hour ahead of this machine's clock: future by default, inside a two-hour budget.
  write("ahead", new Date(Date.now() + 3600e3).toISOString());
  r = report("ahead");
  check("#586 CLI: an attestation dated an hour ahead is unknown with attestation-time-future",
    r.status === 0 && r.ev?.verdict === "unknown" && r.ev.production.freshness === "future" && /::warning::release evidence is unknown: attestation-time-future$/m.test(r.stdout), { status: r.status, out: r.stdout.slice(0, 600) });
  r = report("ahead", "--max-skew-minutes", "120");
  check("#586 CLI: --max-skew-minutes is the budget for that", r.status === 0 && r.ev?.verdict === "verified" && r.ev.production.freshness === "fresh", { status: r.status, out: r.stdout.slice(0, 400) });
  r = report("ahead", "--max-skew-minutes", "0");
  check("#586 CLI: --max-skew-minutes 0 is accepted and allows none", r.status === 0 && r.ev?.production.freshness === "future", { status: r.status, out: r.stdout.slice(0, 400), err: r.stderr });
}

// The CLI's own GitHub and site paths, offline: a preloaded fetch stub
// answers api.github.com and the site from a fixture map.
// The command line reads the real clock, and 14 quiet days change its answer: the last Pages build
// stays 5 days old whenever this runs. (With a fixed date this suite failed from 2026-12-24 00:40:52 UTC.)
const daysAgo = (days, minutes = 0) => new Date(Date.now() - days * 864e5 - minutes * 6e4).toISOString().replace(/\.\d+Z$/, "Z");
const routes = {
  "/repos/o/n/actions/workflows/deploy.yml/runs?branch=main&per_page=50": { status: 200, json: { workflow_runs: [
    { id: 1, run_attempt: 1, head_sha: M, event: "push", conclusion: "success", created_at: "2026-12-09T10:00:00Z" },
    { id: 2, run_attempt: 1, head_sha: C, event: "push", conclusion: "failure", created_at: "2026-12-10T10:00:00Z" }] } },
  "/repos/o/n/actions/runs/1/artifacts?per_page=100": { status: 200, json: { artifacts: [art(201)] } },
  "/repos/o/n/actions/runs/2/artifacts?per_page=100": { status: 403, headers: { "x-ratelimit-remaining": "0" } },
  "/repos/o/n/actions/artifacts/201/zip": { status: 200, zip: JSON.stringify(rec(M, "published-verified", 1, "2026-12-09T10:05:00Z")) },
  "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=schedule&per_page=100": { status: 200, json: { workflow_runs: [] } },
  "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=workflow_dispatch&per_page=100": { status: 200, json: { workflow_runs: [] } },
  "/repos/o/n/actions/workflows/attest.yml/runs?per_page=100": { status: 200, json: { workflow_runs: prOnly } },
  "/repos/o/n/actions/workflows?per_page=100": { status: 200, json: { workflows: [{ id: 77, path: "dynamic/pages/pages-build-deployment" }] } },
  "/repos/o/n/actions/workflows/deploy.yml/runs?branch=main&event=push&per_page=100": { status: 200, json: { workflow_runs: [{ created_at: daysAgo(5, 1) }] } },
  "/repos/o/n/actions/workflows/77/runs?per_page=100": { status: 200, json: { workflow_runs: [{ created_at: daysAgo(5), conclusion: "success", head_sha: M }] } },
  "SITE/release.json": { status: 200, json: { sha: M }, headers: { "x-github-request-id": "AB:CD" } },
  "SITE/health": { status: 200, json: { ok: true, release: M } },
  "SITE/": { status: 200, body: "<html>", headers: { "content-type": "text/html" } },
};
fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify(routes));
fs.writeFileSync(path.join(tmp, "stub.mjs"), `
import fs from "node:fs"; import zlib from "node:zlib";
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(tmp, "routes.json"))}, "utf8"));
${zip.toString()}
globalThis.fetch = async (url, init = {}) => {
  if (init.headers?.authorization && !init.headers.authorization.startsWith("Bearer stub")) throw new Error("unexpected token");
  const u = new URL(url); const key = u.hostname === "api.github.com" ? u.pathname + u.search : "SITE" + u.pathname;
  const r = routes[key]; if (!r) throw new Error("no route " + key);
  const headers = { "content-type": r.json ? "application/json" : "text/plain", ...(r.headers || {}) };
  const body = r.zip ? zip([["release-record.json", r.zip]]) : r.files ? zip(r.files) : r.json ? JSON.stringify(r.json) : (r.body ?? "");
  return new Response(body, { status: r.status, headers });
};`);
const env = { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "stub", GITHUB_TOKEN: "" };
const run1 = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "collect", "--repo", "o/n",
  "--dir", path.join(tmp, "recs"), "--report", path.join(tmp, "fr.json")], { encoding: "utf8", env });
const fr = fs.existsSync(path.join(tmp, "fr.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "fr.json"), "utf8")) : null;
check("CLI collect: downloads and unzips the record, classifies the rate-limited run, warns, exits 0",
  run1.status === 0 && fr?.runs.map((r) => r.state).join() === "present,rate-limited" && fs.readdirSync(path.join(tmp, "recs")).length === 1 && /::warning::run 2: release-record rate-limited/.test(run1.stdout),
  { status: run1.status, err: run1.stderr.slice(0, 300), fr });
const run2 = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "report",
  "--attestation", path.join(tmp, "attestation.json"), "--ledger", path.join(tmp, "ledger.json"), "--fetch-report", path.join(tmp, "fr.json"),
  "--dir", path.join(tmp, "recs"), "--base", "https://site.test", "--repo", "o/n", "--out", path.join(tmp, "ev2.json"), "--max-age-hours", "100000"], { encoding: "utf8", env });
const ev2 = fs.existsSync(path.join(tmp, "ev2.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "ev2.json"), "utf8")) : null;
check("CLI report: schedule not observed, Pages still building with retirement not-met, GitHub Pages answering, rollback unconfirmed",
  run2.status === 0 && ev2?.schedule?.observed === false && ev2.legacy_pages?.retirement_evidence === "not-met" && ev2.static_identity?.served_by === "github-pages"
  && ev2.rollback.basis === "unconfirmed" && ev2.verdict === "attention",
  { status: run2.status, err: run2.stderr.slice(0, 300), ev: ev2 && { s: ev2.schedule, l: ev2.legacy_pages, st: ev2.static_identity, r: ev2.rollback } });
check("CLI report: --base also reads /health a second time; the same commit adds no finding (#586)",
  ev2?.worker_identity?.state === "stamped" && ev2.worker_identity.sha === M && !ev2.findings.some((f) => /^(worker|static)-/.test(f.code)) && /\| Worker stamp \| stamped \|/.test(run2.stdout), ev2 && { w: ev2.worker_identity, f: ev2.findings });
// The same report after production changed: /health names another commit and /release.json answers 503.
fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify({ ...routes, "SITE/health": { status: 200, json: { ok: true, release: C } }, "SITE/release.json": { status: 503, body: "unavailable" } }));
const run3 = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "report",
  "--attestation", path.join(tmp, "attestation.json"), "--ledger", path.join(tmp, "ledger.json"), "--fetch-report", path.join(tmp, "fr.json"),
  "--dir", path.join(tmp, "recs"), "--base", "https://site.test", "--repo", "o/n", "--out", path.join(tmp, "ev3.json"), "--max-age-hours", "100000"], { encoding: "utf8", env });
const ev3 = fs.existsSync(path.join(tmp, "ev3.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "ev3.json"), "utf8")) : null;
check("CLI report: a Worker commit that changed and a static stamp that got no answer on the second read are both reported (#586)",
  run3.status === 0 && ev3?.worker_identity?.sha === C && ev3.static_identity?.state === "unreachable" && ev3.findings.some((f) => f.code === "worker-identity-changed" && f.severity === "attention")
  && ev3.findings.some((f) => f.code === "static-stamp-unreachable" && f.severity === "unknown") && /::warning::release evidence is attention: .*worker-identity-changed/.test(run3.stdout),
  { status: run3.status, err: run3.stderr.slice(0, 300), f: ev3?.findings });

// #573 through the report CLI, offline. The CLI reads the clock, so these
// runs are placed relative to it: the run the report is in (30, in progress),
// one 11.6 h ago, one 28.1 h ago and one 40 h ago.
{
  const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const sched = (id, h, extra = {}) => ({ id, run_attempt: 1, event: "schedule", head_branch: "main", status: "completed", conclusion: "failure", created_at: hoursAgo(h), ...extra });
  const noAnswer = await att(site({ health: { error: "ETIMEDOUT" }, stamp: { error: "ETIMEDOUT" }, home: { error: "ETIMEDOUT" } }));
  const earlierAtt = (state, h) => JSON.stringify({ ...noAnswer, state, checked_at: hoursAgo(h) });
  const LIST = "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=schedule&per_page=100";
  const artifactsOf = (id) => `/repos/o/n/actions/runs/${id}/artifacts?per_page=100`;
  const sparse = { ...routes,
    [LIST]: { status: 200, json: { workflow_runs: [sched(30, 0.01, { status: "in_progress", conclusion: null }), sched(21, 11.6), sched(20, 28.1), sched(19, 40)] } },
    [artifactsOf(21)]: { status: 200, json: { artifacts: [art(921, { name: "attestation" })] } },
    [artifactsOf(20)]: { status: 200, json: { artifacts: [art(920, { name: "attestation" })] } },
    [artifactsOf(19)]: { status: 200, json: { artifacts: [art(919, { name: "attestation" })] } },
    "/repos/o/n/actions/artifacts/921/zip": { status: 200, files: [["attestation.json", earlierAtt("unreachable", 11.6)]] },
    "/repos/o/n/actions/artifacts/920/zip": { status: 200, files: [["attestation.json", earlierAtt("unreachable", 28.1)], ["evidence.json", "{}"]] },
    "/repos/o/n/actions/artifacts/919/zip": { status: 200, files: [["attestation.json", earlierAtt("match", 40)], ["evidence.json", "{}"]] } };
  fs.writeFileSync(path.join(tmp, "attestation-down.json"), JSON.stringify({ ...noAnswer, checked_at: hoursAgo(0.005) }));
  const report573 = (name, routeMap, attestation, ...more) => {
    fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify(routeMap));
    const out = path.join(tmp, `ev573-${name}.json`);
    const r = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "report",
      "--attestation", path.join(tmp, attestation), "--ledger", path.join(tmp, "ledger.json"), "--fetch-report", path.join(tmp, "fetch.json"), "--repo", "o/n", "--out", out, "--max-age-hours", "100000", ...more],
      { encoding: "utf8", env: { ...env, GITHUB_RUN_ID: "30" } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ev: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null };
  };
  const has = (r, ...want) => want.every((c) => r.ev?.findings.some((f) => f.code === c));
  const FOUR = ["schedule-gap", "schedule-overdue", "attestation-unreachable-repeated", "evidence-missing"];

  let r = report573("sparse", sparse, "attestation-down.json");
  check("#573 CLI report: 2 of 24 runs, an overdue last completed run, three unreachable in a row and a previous run without evidence.json are all findings; the step stays advisory by default",
    r.status === 0 && has(r, ...FOUR) && r.ev.schedule.runs_last_24h === 2 && r.ev.schedule.expected_last_24h === 24 && r.ev.schedule.last_completed_at === sparse[LIST].json.workflow_runs[1].created_at
    && r.ev.observations.consecutive_unreachable === 3 && r.ev.observations.last_good_run_id === 19 && r.ev.observations.previous_run.run_id === 21 && r.ev.verdict === "attention"
    && /\| Scheduled attestation \| last completed .+ \(failure\), 2\/24 in 24 h, longest gap 16\.5 h, overdue \|/.test(r.stdout) && !/^::error::/m.test(r.stdout),
    { status: r.status, f: r.ev?.findings, s: r.ev?.schedule, o: r.ev?.observations, err: r.stderr.slice(0, 300) });
  r = report573("fail", sparse, "attestation-down.json", "--fail-on", FOUR.join(","));
  check("#573 CLI report: --fail-on ends the step with exit 1 and one error line per named finding, after writing the evidence",
    r.status === 1 && has(r, ...FOUR) && FOUR.every((c) => new RegExp(`^::error::${c}: `, "m").test(r.stdout)) && (r.stdout.match(/^::error::/gm) ?? []).length === 4, { status: r.status, out: r.stdout.slice(-900) });
  r = report573("fail-other", sparse, "attestation-down.json", "--fail-on", "evidence-unread,schedule-unknown");
  check("#573 CLI report: --fail-on fails only on the findings it names", r.status === 0 && has(r, ...FOUR) && !/^::error::/m.test(r.stdout), { status: r.status, out: r.stdout.slice(-400) });
  r = report573("typo", sparse, "attestation-down.json", "--fail-on", "schedule-gap,schedule-overdu");
  check("#573 CLI report: a --fail-on code that is not a schedule finding is a usage error (exit 2), not a switch that never fires",
    r.status === 2 && r.ev === null && /usage: .*--fail-on/.test(r.stderr), { status: r.status, err: r.stderr });
  for (const [name, ...empty] of [["with no value", "--fail-on"], ["with an empty value", "--fail-on", ""], ["with only separators", "--fail-on", " , "]]) {
    r = report573("fail-empty", sparse, "attestation-down.json", ...empty);
    check(`#573 CLI report: --fail-on ${name} is a usage error (exit 2) and writes no report, not a switch that fails on nothing`,
      r.status === 2 && r.ev === null && /^usage: release-evidence\.mjs report .*--fail-on/.test(r.stderr) && !/Release evidence/.test(r.stdout), { status: r.status, err: r.stderr, out: r.stdout.slice(0, 200) });
  }
  r = report573("history0", sparse, "attestation-down.json", "--history", "0");
  check("#573 CLI report: --history must be 1 or more", r.status === 2 && r.ev === null, { status: r.status, err: r.stderr });
  r = report573("history2", sparse, "attestation-down.json", "--history", "2");
  check("#573 CLI report: --history bounds how far back earlier runs are read", r.status === 0 && r.ev?.observations.history.runs_read === 2 && r.ev.observations.history.stopped === "limit" && r.ev.observations.last_good_observation_at === null,
    { status: r.status, o: r.ev?.observations });
  // An attestation that got an answer: only the previous run is read.
  r = report573("answered", sparse, "attestation.json");
  check("#573 CLI report: with an answer in hand only the previous run's artifact is read, and it is still checked for its evidence",
    r.status === 0 && r.ev?.observations.history.runs_read === 1 && r.ev.observations.consecutive_unreachable === 0 && r.ev.observations.last_good_run_id === null && has(r, "evidence-missing") && !has(r, "attestation-unreachable-repeated"),
    { status: r.status, o: r.ev?.observations, f: r.ev?.findings });
  // The run the report is in is left out by its id, not by its listed status:
  // listed as completed, it is still not an earlier run. The schedule is
  // judged on the run before it and that run's artifact is the one read.
  const own = { ...sparse,
    [LIST]: { status: 200, json: { workflow_runs: [sched(30, 0.01, { conclusion: "success" }), sched(21, 11.6), sched(20, 28.1), sched(19, 40)] } },
    [artifactsOf(30)]: { status: 200, json: { artifacts: [art(930, { name: "attestation" })] } },
    "/repos/o/n/actions/artifacts/930/zip": { status: 200, files: [["attestation.json", earlierAtt("match", 0.01)], ["evidence.json", "{}"]] } };
  r = report573("own-run", own, "attestation.json");
  check("#573 CLI report: the run named by GITHUB_RUN_ID is not an earlier run even when listed as completed: the last completed run and the previous run are the one before it",
    r.status === 0 && r.ev?.schedule.last_run_at === own[LIST].json.workflow_runs[0].created_at && r.ev.schedule.last_completed_at === own[LIST].json.workflow_runs[1].created_at
    && r.ev.schedule.overdue === true && has(r, "schedule-overdue", "evidence-missing") && r.ev.observations.previous_run.run_id === 21 && r.ev.observations.history.runs_read === 1,
    { status: r.status, s: r.ev?.schedule, o: r.ev?.observations, err: r.stderr.slice(0, 300) });
  // --run-id names the run instead of the environment. Run 31 is not in the
  // list, so run 30 is an earlier run like any other.
  r = report573("run-id", own, "attestation.json", "--run-id", "31");
  check("#573 CLI report: --run-id takes the place of GITHUB_RUN_ID",
    r.status === 0 && r.ev?.schedule.last_completed_at === own[LIST].json.workflow_runs[0].created_at && r.ev.schedule.overdue === false && !has(r, "schedule-overdue") && !has(r, "evidence-missing")
    && r.ev.observations.previous_run.run_id === 30 && r.ev.observations.previous_run.evidence === true, { status: r.status, s: r.ev?.schedule, o: r.ev?.observations, err: r.stderr.slice(0, 300) });
  // One missed slot in a day of hourly runs: stated, never failing.
  const steady = Array.from({ length: 26 }, (_, i) => sched(100 + i, i + 0.01, i ? {} : { id: 30, status: "in_progress", conclusion: null })).filter((x) => x.id !== 110);
  r = report573("steady", { ...routes, [LIST]: { status: 200, json: { workflow_runs: steady } },
    [artifactsOf(101)]: { status: 200, json: { artifacts: [art(901, { name: "attestation" })] } },
    "/repos/o/n/actions/artifacts/901/zip": { status: 200, files: [["attestation.json", earlierAtt("match", 1)], ["evidence.json", "{}"]] } }, "attestation.json", "--fail-on", FOUR.join(","));
  check("#573 CLI report: one missed slot is an info finding and never fails the step",
    r.status === 0 && r.ev?.schedule.runs_last_24h === 23 && r.ev.findings.find((f) => f.code === "schedule-gap")?.severity === "info" && !has(r, "schedule-overdue", "evidence-missing") && !/^::error::/m.test(r.stdout),
    { status: r.status, s: r.ev?.schedule, f: r.ev?.findings });
  // The run list answers 500.
  r = report573("unlisted", { ...routes, [LIST]: { status: 500, body: "oops" } }, "attestation.json");
  check("#573 CLI report: a run list that answers 500 is schedule-unknown in the evidence and the warning, and no earlier run is read",
    r.status === 0 && has(r, "schedule-unknown") && r.ev.schedule.listing === "fetch-failed" && r.ev.observations.history === null && /::warning::release evidence is \w+: .*schedule-unknown/.test(r.stdout),
    { status: r.status, s: r.ev?.schedule, f: r.ev?.findings });
  fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify(routes));
}
// #585 through the collector CLI: the listing says run 1 is on its second
// attempt, and the newest record that run holds is its first attempt's.
fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify({ ...routes, "/repos/o/n/actions/workflows/deploy.yml/runs?branch=main&per_page=50": { status: 200, json: { workflow_runs: [
  { id: 1, run_attempt: 2, head_sha: M, event: "push", conclusion: "success", created_at: "2026-12-09T10:00:00Z", updated_at: "2026-12-09T12:00:00Z" }] } } }));
const run4 = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "collect", "--repo", "o/n",
  "--dir", path.join(tmp, "recs4"), "--report", path.join(tmp, "fr4.json")], { encoding: "utf8", env });
const fr4 = fs.existsSync(path.join(tmp, "fr4.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "fr4.json"), "utf8")) : null;
check("#585 CLI collect: a record from an earlier attempt than the listed one is mismatched, warned about and not written to the records directory",
  run4.status === 0 && fr4?.runs.length === 1 && fr4.runs[0].state === "mismatched" && fr4.runs[0].updated_at === "2026-12-09T12:00:00Z" && fr4.counts.mismatched === 1 && fs.readdirSync(path.join(tmp, "recs4")).length === 0
  && /^release records: listing ok; mismatched 1$/m.test(run4.stdout) && /::warning::run 1: release-record mismatched \(run\.attempt: listed 2, record says 1\)/.test(run4.stdout),
  { status: run4.status, out: run4.stdout, err: run4.stderr.slice(0, 300), fr: fr4 });
// …and on through the ledger and the report, as attest.yml chains them. That
// run is the one for the served commit: with the fetch report the ledger step
// prints no "never published" error, and the report says the publisher is unknown.
{
  const quiet = { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GH_TOKEN: "", GITHUB_TOKEN: "" } };
  const chain = (name, ...ledgerArgs) => {
    const led = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", path.join(tmp, "recs4"), "--attestation", path.join(tmp, "attestation.json"), "--out", path.join(tmp, `ledger4-${name}.json`), ...ledgerArgs], quiet);
    const rep = spawnSync(process.execPath, [path.join(root, "scripts/release-evidence.mjs"), "report", "--attestation", path.join(tmp, "attestation.json"), "--ledger", path.join(tmp, `ledger4-${name}.json`),
      "--fetch-report", path.join(tmp, "fr4.json"), "--dir", path.join(tmp, "recs4"), "--out", path.join(tmp, `ev4-${name}.json`), "--max-age-hours", "100000"], quiet);
    return { led, rep, ev: fs.existsSync(path.join(tmp, `ev4-${name}.json`)) ? JSON.parse(fs.readFileSync(path.join(tmp, `ev4-${name}.json`), "utf8")) : null };
  };
  let c = chain("with", "--fetch-report", path.join(tmp, "fr4.json"));
  check("#585 CLI chain: the ledger step, given the fetch report, prints no error that the served commit was never published",
    c.led.status === 0 && !/::error::/.test(c.led.stdout) && !/never published/.test(c.led.stdout) && /publisher \*\*unknown\*\*: .*run 1 \(mismatched\)/.test(c.led.stdout), { status: c.led.status, out: c.led.stdout.slice(0, 500), err: c.led.stderr });
  check("#585 CLI chain: the report says publisher-unknown (unknown), not publisher-unidentified",
    c.rep.status === 0 && c.ev?.findings.find((f) => f.code === "publisher-unknown")?.severity === "unknown" && !c.ev.findings.some((f) => f.code === "publisher-unidentified" || /never published/.test(f.message))
    && c.ev.publisher.unread_runs.join() === "1" && c.ev.verdict !== "verified" && /^- \*\*unknown\*\* `publisher-unknown`: /m.test(c.rep.stdout), { status: c.rep.status, f: c.ev?.findings, err: c.rep.stderr.slice(0, 300) });
  c = chain("without");
  check("#585 CLI chain control: a ledger step that is not given the fetch report still says unidentified",
    /^::error::production is served by an unidentified publisher: /m.test(c.led.stdout) && c.ev?.findings.some((f) => f.code === "publisher-unidentified" && f.severity === "attention") && !c.ev.findings.some((f) => f.code === "publisher-unknown"),
    { out: c.led.stdout.slice(-300), f: c.ev?.findings });
}

// ---------------------------------------------------------------- S02: strict times, limits, checks from the future (#584, #586)
// A time is an ISO-8601 date-time with a zone. Date.parse alone read a time
// with no zone in the runner's zone, took RFC-2822 strings, and rolled
// 30 February over into March.
check("#586 isoTimeMs: Z, an offset and fractional seconds are times; the offset is applied",
  isoTimeMs("2026-12-10T11:30:00Z") === Date.UTC(2026, 11, 10, 11, 30) && isoTimeMs("2026-12-10T12:30:00+01:00") === Date.UTC(2026, 11, 10, 11, 30)
  && isoTimeMs("2026-12-10T11:30:00.123456Z") === Date.UTC(2026, 11, 10, 11, 30, 0, 123) && isoTimeMs("2028-02-29T00:00:00Z") === Date.UTC(2028, 1, 29));
for (const [name, t] of [["no zone", "2026-12-10T11:30:00"], ["RFC 2822", "Thu, 10 Dec 2026 11:30:00 GMT"], ["30 February", "2026-02-30T11:30:00Z"], ["29 February in a common year", "2026-02-29T11:30:00Z"],
  ["hour 24", "2026-12-10T24:00:00Z"], ["month 13", "2026-13-01T00:00:00Z"], ["a date alone", "2026-12-10"], ["an offset of 25 hours", "2026-12-10T11:30:00+25:00"], ["a number", 1796902200000], ["null", null]]) {
  check(`#586 isoTimeMs: ${name} is not a time`, isoTimeMs(t) === null, t);
}
for (const [name, t] of [["with no zone", "2026-12-10T11:30:00"], ["in RFC-2822 form", "Thu, 10 Dec 2026 11:30:00 GMT"], ["on 30 February", "2026-02-30T11:30:00Z"]]) {
  E = await evidence({ editAttestation: (a) => { a.checked_at = t; } });
  check(`#586 checked_at ${name}: attestation-time-invalid, never fresh or verified`,
    E.verdict === "unknown" && codes(E).join() === "attestation-time-invalid" && E.production.freshness === "invalid" && finding(E, "attestation-time-invalid").includes(`checked_at ${JSON.stringify(t)} is not a time`), { v: E.verdict, p: E.production, f: E.findings });
}
E = await evidence({ editAttestation: (a) => { a.checked_at = "2026-12-10T12:30:00.5+01:00"; } });
check("#586 control: checked_at with an offset and a fraction is a time and stays fresh", E.verdict === "verified" && E.production.freshness === "fresh" && E.production.age_hours === 0.5, { v: E.verdict, p: E.production, f: E.findings });
E = await evidence({ now: "2026-12-10T12:00:00" });
check("#586 a report time with no zone is not a time: invalid, unknown", E.verdict === "unknown" && E.production.freshness === "invalid" && /report time "2026-12-10T12:00:00" is not a time/.test(finding(E, "attestation-time-invalid")), E.findings);

// buildEvidence refuses a limit itself, as the CLI does: a programmatic caller gets evidence-limits-invalid.
for (const [name, limits, fresh] of [["an age limit of Infinity", { maxAgeHours: Infinity }, "stale"], ["an age limit of 0", { maxAgeHours: 0 }, "stale"], ["a negative age limit", { maxAgeHours: -2 }, "stale"],
  ["an age limit given as a string", { maxAgeHours: "2" }, "stale"], ["an age limit of NaN", { maxAgeHours: NaN }, "stale"],
  ["a negative skew budget", { maxSkewMinutes: -5 }, "future"], ["a skew budget of Infinity", { maxSkewMinutes: Infinity }, "future"], ["a skew budget of NaN", { maxSkewMinutes: NaN }, "future"]]) {
  E = await evidence({ limits });
  check(`#586 buildEvidence with ${name}: evidence-limits-invalid (unknown), never fresh, never verified`,
    E.verdict === "unknown" && codes(E).join() === "evidence-limits-invalid" && sev(E, "evidence-limits-invalid") === "unknown" && E.production.freshness === fresh, { v: E.verdict, p: E.production, f: E.findings });
}
check("#586 …the finding names the limit and its value", /max age Infinity is not a number of hours more than 0/.test(finding(await evidence({ limits: { maxAgeHours: Infinity } }), "evidence-limits-invalid"))
  && /skew budget -5 is not a number of minutes, 0 or more/.test(finding(await evidence({ limits: { maxSkewMinutes: -5 } }), "evidence-limits-invalid")));
E = await evidence({ limits: { maxAgeHours: 0.6, maxSkewMinutes: 0 } });
check("#586 control: finite limits in range are no finding", E.verdict === "verified" && !codes(E).includes("evidence-limits-invalid"), E.findings);

// A check dated after the report's clock (#584). The ledger keeps the newest
// check by time, so a passing check dated 2099 outranked every real one.
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, "2099-01-01T00:00:00Z"), verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg")], fetchReport: listed(R1, R2, R3, R4) });
check("#584 verified, a passing check dated 2099, then a failing check now: not verified, served-run-check-future (unknown)",
  E.verdict === "unknown" && codes(E).join() === "served-run-check-future" && sev(E, "served-run-check-future") === "unknown"
  && /the check that verified it is dated 2099-01-01T00:00:00Z and the latest check of its upload is dated 2099-01-01T00:00:00Z/.test(finding(E, "served-run-check-future")), { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, badM, verifyOnlyRun(M, 3, "2099-01-01T00:00:00Z")], fetchReport: listed(R1, R2, R3) });
check("#584 a failed serving run and a passing check dated 2099: not verified", E.verdict === "unknown" && codes(E).join() === "served-run-check-future" && E.publisher.end_state === "verify-rerun-passed", { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, "2026-12-10T12:04:00Z")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a check 4 minutes ahead of the report time is inside the skew budget", E.verdict === "verified" && !codes(E).includes("served-run-check-future"), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, "2026-12-10T12:04:00Z")], fetchReport: listed(R1, R2, R3), limits: { maxSkewMinutes: 1 } });
check("#584 …and outside a 1-minute budget", E.verdict === "unknown" && codes(E).join() === "served-run-check-future", { v: E.verdict, f: E.findings });

// A check time that is present but not strict ISO with a zone (#586): the
// ledger orders checks leniently, so it must not leave the release verified.
for (const t of ["Thu, 01 Jan 2099 00:00:00 GMT", "2099-01-01T00:00:00", "2099-01-01"]) {
  E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, t), verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg")], fetchReport: listed(R1, R2, R3, R4) });
  check(`#586 a passing check dated ${JSON.stringify(t)}, then a failing check now: never verified; served-run-check-time-invalid (unknown)`,
    E.verdict === "unknown" && codes(E).includes("served-run-check-time-invalid") && sev(E, "served-run-check-time-invalid") === "unknown"
    && finding(E, "served-run-check-time-invalid").includes(JSON.stringify(t)), { v: E.verdict, f: E.findings });
}

// ---------------------------------------------------------------- S02: a listed run's conclusion; version identity stated (#585)
check("#585 recordMismatch: a run listed failure, cancelled or timed_out whose record ended verified is mismatched on its conclusion",
  ["failure", "cancelled", "timed_out"].every((c) => JSON.stringify(recordMismatch({ id: 2, run_attempt: 1, head_sha: M, event: "push", conclusion: c }, goodM)) === JSON.stringify([{ field: "conclusion", listed: c, record: "published-verified" }]))
  && recordMismatch({ id: 3, run_attempt: 1, head_sha: M, event: "workflow_dispatch", conclusion: "failure" }, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z")).map((d) => d.field).join() === "conclusion");
check("#585 recordMismatch control: a failed run whose record says it did not verify, a successful run, and a run still in progress match",
  recordMismatch({ id: 2, run_attempt: 1, head_sha: M, event: "push", conclusion: "failure" }, badM).length === 0
  && recordMismatch({ id: 2, run_attempt: 1, head_sha: M, event: "push", conclusion: "success" }, goodM).length === 0
  && recordMismatch({ id: 2, run_attempt: 1, head_sha: M, event: "push", conclusion: null, status: "in_progress" }, goodM).length === 0);
G = await collected([L1, { ...L2, conclusion: "failure" }], { 1: goodA, 2: goodM });
check("#585 through the collector: a run listed failure whose record says published-verified is mismatched, left out of the ledger, and the release is not verified",
  G.row(2).state === "mismatched" && G.row(2).mismatch?.join() === "conclusion" && G.row(2).detail === "conclusion: listed failure, record says published-verified"
  && G.records.length === 1 && G.E.verdict !== "verified" && sev(G.E, "records-mismatched") === "unknown" && finding(G.E, "records-mismatched").includes("run 2 (conclusion: listed failure"), { row: G.row(2), v: G.E.verdict, f: G.E.findings });
G = await collected([L1, { ...L2, conclusion: "failure" }], { 1: goodA, 2: badM });
check("#585 control: a run listed failure whose record says published-unverified is present (the record agrees with its run)", G.row(2).state === "present" && G.E.verdict === "attention" && sev(G.E, "served-run-unverified") === "attention", { row: G.row(2), f: G.E.findings });

E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 one version on record: version_identity is unverified, with the reason, and the verdict stays verified",
  E.verdict === "verified" && E.serving_version?.version_identity === "unverified" && /owner decision #585 is A \(2026-12-16\).*not deployed/.test(E.serving_version.version_identity_reason)
  && E.findings.length === 1 && E.findings[0].code === NOTE && E.findings[0].severity === "info", { v: E.verdict, s: E.serving_version, f: E.findings });
check("#585 …the info finding names the commit, the version, the run and the open decision; the summary row and finding list say so",
  finding(E, NOTE).includes(`production names commit ${M.slice(0, 12)} and no Worker version id, so version identity is unverified: version ${V2} (run 2)`) && /owner decision #585: A, not deployed yet/.test(finding(E, NOTE))
  && row(summaryMarkdown(E), "Serving version").startsWith("| Serving version | version identity unverified: ") && summaryMarkdown(E).includes(`- **info** \`${NOTE}\``), { f: E.findings, md: summaryMarkdown(E) });
E = await evidence({ records: [goodA, goodM, redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 several versions on record: version_identity unverified, and served-version-unverified states it instead of the single-version note",
  E.serving_version?.version_identity === "unverified" && codes(E).join() === "served-version-unverified" && !E.findings.some((f) => f.code === NOTE), E.findings);
// Decision A (#585, 2026-12-16): /health names the Worker's version id
// (version_metadata binding). The record is then matched by version id.
const withVersion = (v, release = M) => site({ health: { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release, version: v }) } });
E = await evidence({ fetchImpl: withVersion(V2), records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 A: production names the recorded version: identity by-version, version_identity verified, no identity note, verified",
  E.verdict === "verified" && E.serving_version?.identity === "by-version" && E.serving_version?.version_identity === "verified" && E.serving_version?.version_id === V2
  && E.serving_version?.run_id === "2" && E.findings.length === 0 && E.publisher.version_match === "matched" && E.worker_identity?.version_id === V2, { v: E.verdict, s: E.serving_version, f: E.findings });
check("#585 A: …the summary names the version, the run and that production named it",
  row(summaryMarkdown(E), "Serving version") === `| Serving version | \`${V2}\` (run 2), named by production on /health and matched to its release record |`, row(summaryMarkdown(E), "Serving version"));
E = await evidence({ fetchImpl: withVersion(V3), records: [goodA, badM, redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 A: two published versions of the commit, production names the verified one: verified, no ambiguity finding",
  E.verdict === "verified" && E.serving_version?.identity === "by-version" && E.serving_version?.run_id === "3" && !codes(E).includes("served-version-unverified") && E.findings.length === 0, { v: E.verdict, f: E.findings, s: E.serving_version });
E = await evidence({ fetchImpl: withVersion(V2), records: [goodA, badM, redeploy()], fetchReport: listed(R1, R2, R3) });
check("#585 A: two published versions, production names the unverified one: the serving run is that one, attention, never verified by the newer record",
  E.verdict === "attention" && E.publisher.run_id === "2" && sev(E, "served-run-unverified") === "attention" && E.serving_version?.version_id === V2 && !codes(E).includes("served-version-unverified"), { v: E.verdict, f: E.findings, p: E.publisher });
const V9 = "99999999-0000-4000-8000-000000000000";
E = await evidence({ fetchImpl: withVersion(V9), records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 A: production names a version no record carries: served-version-unrecorded (attention), identity unrecorded, never verified",
  E.verdict === "attention" && sev(E, "served-version-unrecorded") === "attention" && E.serving_version?.identity === "unrecorded" && E.serving_version?.version_identity === "unrecorded"
  && finding(E, "served-version-unrecorded").includes(V9) && finding(E, "served-version-unrecorded").includes(`on record for that commit: ${V2}`)
  && row(summaryMarkdown(E), "Serving version").includes(`\`${V9}\` named by production: no release record of this commit carries it`), { v: E.verdict, f: E.findings, s: E.serving_version });
E = await evidence({ fetchImpl: withVersion(V9), records: [goodA, goodM], fetchReport: withRun(noRecord(3, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z", { head_sha: M })) });
check("#585 A: …with a newer unrecorded run for the commit, that run is still named as a possible source",
  sev(E, "served-version-unrecorded") === "attention" && sev(E, "served-commit-run-unrecorded") === "unknown", E.findings);
E = await evidence({ fetchImpl: withVersion(V2), records: [goodA, goodM], fetchReport: withRun(noRecord(3, "2026-12-10T10:00:00Z", "2026-12-10T10:02:00Z", { head_sha: M })) });
check("#585 A: a matched version id rules out a newer unrecorded run as the source (no served-commit-run-unrecorded)",
  !codes(E).includes("served-commit-run-unrecorded") && E.serving_version?.identity === "by-version", E.findings);
const VA = "aaaaaaaa-0000-4000-8000-000000000000"; // goodA's upload: commit A, not the served commit
E = await evidence({ fetchImpl: withVersion(VA), records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 A: production names the version recorded for another commit: served-version-commit-mismatch (attention), never verified",
  E.publisher.version_match === "other-commit" && E.verdict === "attention" && sev(E, "served-version-commit-mismatch") === "attention"
  && !codes(E).includes("served-version-unrecorded") && finding(E, "served-version-commit-mismatch").includes(VA), { p: E.publisher, f: E.findings });
E = await evidence({ fetchImpl: site({ health: { status: 200, type: "application/json", body: JSON.stringify({ ok: true, release: M, version: "v2" }) } }), records: [goodA, goodM], fetchReport: listed(R1, R2) });
check("#585 A: a /health version that is not a version id is never used: identity stays by commit",
  E.serving_version?.identity === "by-commit" && E.serving_version?.served_version_id === null && E.verdict === "verified", { s: E.serving_version, f: E.findings });
{
  let n = 0;
  const flip = async (url) => (url.endsWith("/health") ? new Response(JSON.stringify({ ok: true, release: M, version: n++ === 0 ? V2 : V3 }), { status: 200, headers: { "content-type": "application/json", "cf-ray": "x" } })
    : site()(url));
  E = await evidence({ fetchImpl: flip, records: [goodA, goodM, redeploy()], fetchReport: listed(R1, R2, R3) });
  check("#585 A: /health naming one version to the attestation and another to the report's read is worker-version-changed (attention)",
    sev(E, "worker-version-changed") === "attention" && finding(E, "worker-version-changed").includes(V2) && finding(E, "worker-version-changed").includes(V3), E.findings);
}
E = await evidence({ fetchImpl: site({ health: json({ ok: true, release: null }), stamp: html }) });
check("#585 control: with no Actions publisher there is no version to state", E.serving_version === null && !E.findings.some((f) => f.code === NOTE), E.findings);
E = await evidence({ records: [goodA, badM], fetchReport: listed(R1, R2) });
check("#585 the note never turns a failed release green", E.verdict === "attention" && E.findings.some((f) => f.code === NOTE) && sev(E, "served-run-unverified") === "attention", E.findings);

// ---------------------------------------------------------------- S02: schedule times (#573)
{
  const ago = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString();
  const sr = (id, h, extra = {}) => ({ id, run_attempt: 1, event: "schedule", head_branch: "main", status: "completed", conclusion: "success", created_at: ago(h), ...extra });
  const hourly = (n) => Array.from({ length: n }, (_, i) => sr(100 + i, 0.02 + i));
  let s = observeSchedule([...hourly(25), sr(7, 0, { created_at: "garbage" })], { now: NOW });
  E = await evidence({ schedule: s });
  check("#573 a scheduled run whose created_at is not a time is left out of the counts and is schedule-unknown, not verified",
    s.invalid_runs.length === 1 && s.invalid_runs[0].id === 7 && s.runs_last_24h === 24 && E.verdict === "unknown" && codes(E).join() === "schedule-unknown"
    && /run 7 created_at "garbage" \(not a time\)/.test(finding(E, "schedule-unknown")) && /1 run\(s\) with an unusable time/.test(row(summaryMarkdown(E), "Scheduled attestation")), { s, f: E.findings });
  s = observeSchedule([...hourly(25), sr(8, -30)], { now: NOW });
  E = await evidence({ schedule: s });
  check("#573 a scheduled run dated 30 h after the report time is not the last run: schedule-unknown, not verified",
    s.invalid_runs.length === 1 && /30 h after the report time/.test(s.invalid_runs[0].problem) && s.last_run_at === ago(0.02) && s.overdue === false && E.verdict === "unknown" && codes(E).join() === "schedule-unknown", { s, f: E.findings });
  s = observeSchedule([sr(9, 0, { created_at: "2026-12-10T11:00:00" }), sr(10, 0, { created_at: "Thu, 10 Dec 2026 11:00:00 GMT" })], { now: NOW });
  E = await evidence({ schedule: s });
  check("#573 runs whose created_at has no zone or is RFC-2822 are not times: not observed, and schedule-unknown names them",
    s.observed === false && s.invalid_runs.length === 2 && codes(E).includes("schedule-unknown") && codes(E).includes("schedule-not-observed") && E.verdict === "unknown", { s, f: E.findings });
  s = observeSchedule(hourly(25), { now: "garbage" });
  E = await evidence({ schedule: s });
  check("#573 a report time that is not a time: observed null and schedule-unknown", s.observed === null && sev(E, "schedule-unknown") === "unknown" && /report time "garbage" is not a time/.test(finding(E, "schedule-unknown"))
    && row(summaryMarkdown(E), "Scheduled attestation") === "| Scheduled attestation | unknown (the report time is not a time) |", { s, f: E.findings });
  s = observeSchedule(hourly(25).map((r) => ({ ...r, created_at: new Date(Date.parse(r.created_at)).toISOString().replace("Z", "+00:00") })), { now: NOW });
  check("#573 control: created_at with a +00:00 offset is a time", s.invalid_runs.length === 0 && s.runs_last_24h === 24 && scheduleFindings(s).length === 0, s);

  // History rows: a checked_at that is not a time never becomes the last good observation.
  const hrow = (run_id, h, state, checked_at, extra = {}) => ({ run_id, run_attempt: 1, created_at: ago(h), conclusion: "success", fetch_state: "present", detail: null, attestation: true, evidence: true, state, checked_at, ...extra });
  const down = site({ health: { error: "ETIMEDOUT" }, stamp: { error: "ETIMEDOUT" }, home: { error: "ETIMEDOUT" } });
  for (const [name, t] of [["garbage", "garbage"], ["with no zone", "2026-12-10T10:00:00"], ["dated 2099", "2099-01-01T00:00:00Z"]]) {
    E = await evidence({ fetchImpl: down, history: { runs: [hrow(1, 1, "match", t)], stopped: "good-observation" } });
    check(`#573 an earlier attestation whose checked_at is ${name}: placed at its run's created_at (run-created) and schedule-unknown`,
      E.observations.last_good_observation_at === ago(1) && E.observations.last_good_time_basis === "run-created" && E.observations.last_good_run_id === 1
      && codes(E).includes("schedule-unknown") && finding(E, "schedule-unknown").includes(`run 1 (${JSON.stringify(t)}; placed at the run's created_at ${ago(1)})`) && E.verdict === "unknown", { o: E.observations, f: E.findings });
  }
  E = await evidence({ fetchImpl: down, history: { runs: [hrow(1, 1, "match", "garbage", { created_at: "also garbage" })], stopped: "good-observation" } });
  check("#573 …and with no usable created_at either, there is no time for the last good observation", E.observations.last_good_observation_at === null && E.observations.last_good_state === "match"
    && /created_at is not a time either/.test(finding(E, "schedule-unknown")), { o: E.observations, f: E.findings });
  E = await evidence({ editAttestation: (a) => { a.checked_at = "garbage"; } });
  check("#573 this report's own attestation with a garbage checked_at is the last attempt, never the time of the last good observation",
    E.observations.last_attempt_at === "garbage" && E.observations.last_good_observation_at === null && E.observations.last_good_state === "match" && codes(E).includes("attestation-time-invalid"), E.observations);
  E = await evidence({ history: { runs: [hrow(1, 1, "match", ago(1))], stopped: "good-observation" } });
  check("#573 control: an earlier attestation with a time keeps it (basis checked-at), and this one is the last good observation", E.observations.last_good_time_basis === "checked-at" && E.verdict === "verified" && !codes(E).includes("schedule-unknown"), E.observations);
  // Through the collector: the row is marked and keeps what each endpoint named.
  const g = fakeGitHub({ runs: [], artifacts: { 1: [art(901, { name: "attestation" })] },
    downloads: { 901: { status: 200, headers: {}, bytes: zip([["attestation.json", JSON.stringify({ state: "match", checked_at: "garbage", worker: { sha: M }, site: { sha: M } })], ["evidence.json", "{}"]]) } } });
  const hc = await collectAttestations({ ...g, repo: "o/n", runs: [sr(1, 1)] });
  check("#573 collectAttestations marks a checked_at that is not a time and keeps both commits read", hc.runs[0].checked_at_invalid === true && hc.runs[0].worker === M && hc.runs[0].site === M, hc.runs[0]);

  // The schedule check on its own, for another trigger: lists runs, nothing else.
  const lister = (answer) => { const calls = []; return { calls, api: async (p) => { calls.push(p); return answer; } }; };
  let l = lister({ status: 200, headers: {}, json: { workflow_runs: hourly(25) } });
  let c = await scheduleCheck({ api: l.api, repo: "o/n", now: NOW });
  check("#573 scheduleCheck: hourly runs are kept, no finding, two listing calls", c.verdict === "kept" && c.findings.length === 0 && l.calls.length === 2 && l.calls[0] === "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=schedule&per_page=100"
    && /^## ✅ Scheduled attestation \(`attest\.yml` on main\): `kept`/.test(scheduleSummaryMarkdown(c)), { c, calls: l.calls });
  c = await scheduleCheck({ api: lister({ status: 200, headers: {}, json: { workflow_runs: [sr(1, 9)] } }).api, repo: "o/n", now: NOW });
  check("#573 scheduleCheck: a last run 9 h old is schedule-overdue (attention)", c.verdict === "attention" && c.findings.some((f) => f.code === "schedule-overdue"), c.findings);
  c = await scheduleCheck({ api: lister({ status: 500, headers: {} }).api, repo: "o/n", now: NOW });
  check("#573 scheduleCheck: a list that answers 500 is schedule-unknown", c.verdict === "unknown" && c.findings.map((f) => f.code).join() === "schedule-unknown", c.findings);
  check("#573 scheduleCheck: --fail-on takes the four schedule codes", SCHEDULE_FAIL_ON.join() === "schedule-overdue,schedule-gap,schedule-unknown,schedule-not-observed");
}

// ---------------------------------------------------------------- S02: a second publisher (#548)
// Check runs as Workers Builds reports them on a commit (account and host redacted).
const UP = "2026-12-10T11:00:00Z";
const wbCheck = (completed_at, summary, extra = {}) => ({ name: "Workers Builds: defiscoring", app: { slug: "cloudflare-workers-and-pages" }, status: "completed", conclusion: "success",
  started_at: "2026-12-10T10:58:00Z", completed_at, html_url: "https://github.test/checks/1", output: { title: "Build succeeded", summary }, ...extra });
const PROD_SUMMARY = (vid) => `Build ID: 00000000\nVersion ID: ${vid}\nDeployed to production`;
const W1 = "0cdb8a50-1111-4222-8333-444455556666", W2 = "68be2103-1111-4222-8333-444455556666";
const actionsCheck = { name: "upload", app: { slug: "github-actions" }, status: "completed", conclusion: "success", completed_at: "2026-12-10T10:59:00Z", output: { summary: "" } };
{
  const builds = secondPublisherBuilds([actionsCheck, wbCheck("2026-12-10T11:00:51Z", PROD_SUMMARY(W1))], { uploadFinishedAt: UP });
  check("#548 a production build that finished after the Actions upload: one build, its version id, displaced true",
    builds.length === 1 && builds[0].version_id === W1 && builds[0].displaced === true && builds[0].completed_at === "2026-12-10T11:00:51Z" && builds[0].name === "Workers Builds: defiscoring", builds);
  const early = secondPublisherBuilds([wbCheck("2026-12-10T10:59:30Z", PROD_SUMMARY(W2))], { uploadFinishedAt: UP });
  check("#548 …one that finished before it: displaced false", early.length === 1 && early[0].displaced === false && early[0].version_id === W2, early);
  check("#548 a preview build (its summary names a Preview URL or alias) is not a production build",
    secondPublisherBuilds([wbCheck("2026-12-10T11:00:51Z", `Version ID: ${W1}\nPreview URL: https://x.workers.test`), wbCheck("2026-12-10T11:00:51Z", `Version ID: ${W1}\nPreview Alias URL: https://b.workers.test`)], { uploadFinishedAt: UP }).length === 0);
  check("#548 no Workers Builds check run is no build", secondPublisherBuilds([actionsCheck], { uploadFinishedAt: UP }).length === 0 && secondPublisherBuilds([], {}).length === 0);
  check("#548 a failed or cancelled build published nothing; one still running counts, with displaced unknown",
    secondPublisherBuilds([wbCheck(null, "", { conclusion: "failure" }), wbCheck(null, "", { conclusion: "cancelled" })], { uploadFinishedAt: UP }).length === 0
    && secondPublisherBuilds([wbCheck(null, "", { status: "in_progress", conclusion: null })], { uploadFinishedAt: UP })[0]?.displaced === null);
  check("#548 found by app slug when the name differs, and with no upload time displaced is unknown",
    secondPublisherBuilds([wbCheck("2026-12-10T11:00:51Z", PROD_SUMMARY(W1), { name: "Cloudflare Workers" })], {})[0]?.displaced === null);

  // Read through the injected REST helper, then reported.
  const ledgerM = (() => { const L = buildLedger([goodA, deployRun(M, 2, "2026-12-10T11:00:00Z", V2)]); return L; })();
  const answers = { ok: { status: 200, headers: {}, json: { check_runs: [actionsCheck, wbCheck("2026-12-10T11:00:51Z", PROD_SUMMARY(W1))] } }, none: { status: 200, headers: {}, json: { check_runs: [actionsCheck] } },
                    403: { status: 403, headers: {} }, 500: { status: 500, headers: {} }, down: { error: "socket hang up" } };
  const readWith = async (key) => { const calls = []; const sp = await readSecondPublisher({ api: async (p) => { calls.push(p); return answers[key]; }, repo: "o/n", commits: [M, M.toUpperCase(), null], ledger: ledgerM }); return { sp, calls }; };
  let { sp, calls } = await readWith("ok");
  check("#548 readSecondPublisher: each full commit once, at the check-runs path, with the ledger's upload of that commit",
    calls.join() === `/repos/o/n/commits/${M}/check-runs?per_page=100` && sp.reads.length === 1 && sp.reads[0].upload_finished_at === "2026-12-10T11:00:00Z" && sp.reads[0].builds[0]?.displaced === true, { sp, calls });
  E = await evidence({ records: [goodA, goodM], fetchReport: listed(R1, R2) });
  const plain = E;
  const again = async (s) => { const a = await att(site()); const L = buildLedger([goodA, goodM]); L.serving = identifyPublisher(L, a, listed(R1, R2));
    return buildEvidence({ attestation: a, ledger: L, fetchReport: listed(R1, R2), records: [goodA, goodM], schedule: observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T11:23:00Z", conclusion: "success" }], { now: NOW }),
      legacy: legacyPages([], { now: NOW }), secondPublisher: s, now: NOW }); };
  E = await again(sp);
  check("#548 a production build by a second publisher: second-publisher-build (attention), with its version, time and displaced",
    E.verdict === "attention" && codes(E).join() === "second-publisher-build" && sev(E, "second-publisher-build") === "attention"
    && finding(E, "second-publisher-build") === `"Workers Builds: defiscoring" built ${M.slice(0, 12)} for production as version ${W1}, completed 2026-12-10T11:00:51Z, after the Actions upload finished (2026-12-10T11:00:00Z): it may have displaced that release (displaced: true)`
    && E.second_publisher.builds.length === 1 && /1 production build\(s\): `0cdb8a50-1111-4222-8333-444455556666` at 2026-12-10T11:00:51Z \(displaced: true\)/.test(row(summaryMarkdown(E), "Second publisher")), { f: E.findings, sp: E.second_publisher });
  ({ sp } = await readWith("none"));
  E = await again(sp);
  check("#548 control: check runs read and no Workers Builds production build: no finding, verified", E.verdict === "verified" && !codes(E).some((c) => c.startsWith("second-publisher")) && /1 commit\(s\) read; none/.test(row(summaryMarkdown(E), "Second publisher")), E.findings);
  for (const [key, state] of [[403, "permission-denied"], [500, "fetch-failed"], ["down", "fetch-failed"]]) {
    ({ sp } = await readWith(key));
    E = await again(sp);
    check(`#548 check runs unread (${key}): second-publisher-unread (unknown), never clean`, E.verdict === "unknown" && codes(E).join() === "second-publisher-unread" && sev(E, "second-publisher-unread") === "unknown"
      && finding(E, "second-publisher-unread").includes(`(${state}`) && /unread: /.test(row(summaryMarkdown(E), "Second publisher")), { f: E.findings });
  }
  {
    const calls = []; const spShort = await readSecondPublisher({ api: async (p) => { calls.push(p); return answers.ok; }, repo: "o/n", commits: [M, "2bef770"], ledger: ledgerM });
    check("#548 a commit that is not a full SHA is reported unread (not-a-full-sha), not skipped, and not looked up",
      calls.length === 1 && spShort.reads.length === 2 && spShort.reads[0].commit === "2bef770" && spShort.reads[0].state === "not-a-full-sha", { spShort, calls });
    E = await again(spShort);
    check("#548 …which adds second-publisher-unread (unknown) beside the full commit's build (attention outranks it)", E.verdict === "attention" && sev(E, "second-publisher-unread") === "unknown" && codes(E).includes("second-publisher-unread") && /2bef770/.test(finding(E, "second-publisher-unread")), E.findings);
    const many = { status: 200, headers: {}, json: { total_count: 130, check_runs: [actionsCheck] } };
    const r = await readCheckRuns({ api: async () => many, repo: "o/n", sha: M });
    check("#548 readCheckRuns: more check runs than the page holds is incomplete, never a clean 'none'", r.state === "incomplete" && r.check_runs.length === 0 && /130 check runs, 1 read/.test(r.detail), r);
    const spMany = await readSecondPublisher({ api: async () => many, repo: "o/n", commits: [M], ledger: ledgerM });
    E = await again(spMany);
    check("#548 …and the report is second-publisher-unread (unknown)", E.verdict === "unknown" && codes(E).join() === "second-publisher-unread" && finding(E, "second-publisher-unread").includes("(incomplete"), E.findings);
    const whole = await readCheckRuns({ api: async () => ({ status: 200, headers: {}, json: { total_count: 1, check_runs: [actionsCheck] } }), repo: "o/n", sha: M });
    check("#548 control: total_count equal to the runs read is ok", whole.state === "ok" && whole.check_runs.length === 1, whole);
  }
  check("#548 control: a report not asked to read check runs says 'not read' and adds nothing", plain.second_publisher === null && row(summaryMarkdown(plain), "Second publisher") === "| Second publisher | not read |" && !codes(plain).some((c) => c.startsWith("second-publisher")));
}

// ---------------------------------------------------------------- hourly runs an outside scheduler starts (#573)
{
  const h = (n, extra = {}) => ({ id: 9000 + n, event: "workflow_dispatch", display_title: HOURLY_TITLE, head_branch: "main", status: "completed", conclusion: "success",
    created_at: new Date(Date.parse(NOW) - n * 3600e3).toISOString(), html_url: `https://github.test/runs/${9000 + n}`, ...extra });
  const outside = Array.from({ length: 26 }, (_, i) => h(i));
  const byEvent = (sched, manual) => async (p) => (p.includes("event=schedule") ? sched : p.includes("event=workflow_dispatch") ? manual : ok([]));
  const ok = (workflow_runs) => ({ status: 200, headers: {}, json: { workflow_runs } });
  const look = (sched, manual) => scheduleCheck({ api: byEvent(sched, manual), repo: "o/n", now: NOW });
  let c = await look(ok([]), ok(outside));
  check("#573 outside scheduler: 24 hourly runs it started keep the schedule, and the row says who started them",
    c.verdict === "kept" && !c.findings.length && c.schedule.outside_runs_last_24h >= 24 && /started by the outside scheduler\)/.test(scheduleSummaryMarkdown(c)), c);
  c = await look(ok([]), ok(outside.map((r) => ({ ...r, display_title: "Attest production release" }))));
  check("#573 outside scheduler: as many manual runs count for nothing", c.verdict !== "kept" && c.schedule.observed === false, c.schedule);
  c = await look(ok([h(0, { event: "schedule" })]), ok(outside.filter((_, i) => i < 1 || i > 8)));
  check("#573 outside scheduler: when it stops for hours, the gap is attention", c.findings.some((f) => f.code === "schedule-gap" && f.severity === "attention"), c.findings);
  c = await look(ok(outside.map((r) => ({ ...r, event: "schedule" }))), { status: 403, headers: {} });
  check("#573 outside scheduler: its runs unread is schedule-unknown, not a count that is too low", c.verdict === "unknown" && c.findings[0]?.code === "schedule-unknown", c.findings);
  check("#573 an hourly title on another event, or on another branch, does not count",
    !isHourlyRun(h(1, { event: "pull_request" })) && observeSchedule([h(1, { head_branch: "topic" })], { now: NOW }).observed === false);
  const wf = fs.readFileSync(new URL("../.github/workflows/attest.yml", import.meta.url), "utf8");
  check("#573 attest.yml titles exactly the runs with `hourly: true` with HOURLY_TITLE, and the box is off by default",
    wf.includes(`run-name: \${{ github.event_name == 'workflow_dispatch' && inputs.hourly && '${HOURLY_TITLE}' || 'Attest production release' }}`)
    && /hourly:\n\s+description: .*\n\s+type: boolean\n\s+default: false/.test(wf));
}

// ---------------------------------------------------------------- the protection of main (#549)
{
  const policy = { schema: 1, branch: "main", require_pull_request: true, required_checks: [{ name: "CI verdict", integration_id: 15368 }], not_required: [],
                   strict_up_to_date: { value: true }, block_force_pushes: true, restrict_deletions: true, merge_queue: { enabled: false } };
  const rulesOk = [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "pull_request", parameters: {} },
                   { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "CI verdict", integration_id: 15368 }] } }];
  const ok = (json) => ({ status: 200, headers: {}, json });
  const guarded = ok({ protected: true, protection: { enabled: false } }), open = ok({ protected: false, protection: { enabled: false } });
  const read = async (branch, rules) => { const calls = [];
    const p = await readBranchPolicy({ api: async (u) => { calls.push(u); return u.includes("/rules/") ? rules : branch; }, repo: "o/n", policy }); return { p, calls }; };
  const report = async (branchPolicy) => { const a = await att(site()); const L = buildLedger([goodA, goodM]); L.serving = identifyPublisher(L, a, listed(R1, R2));
    return buildEvidence({ attestation: a, ledger: L, fetchReport: listed(R1, R2), records: [goodA, goodM], schedule: observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-10T11:23:00Z", conclusion: "success" }], { now: NOW }),
      legacy: legacyPages([], { now: NOW }), branchPolicy, now: NOW }); };
  let { p, calls } = await read(guarded, ok(rulesOk));
  E = await report(p);
  check("#549 the live settings match the policy: the row says so, no finding, still verified; two read-only paths",
    E.verdict === "verified" && !codes(E).length && row(summaryMarkdown(E), "Branch policy") === "| Branch policy | `main` matches the recorded policy |"
    && calls.sort().join() === "/repos/o/n/branches/main,/repos/o/n/rules/branches/main?per_page=100", { f: E.findings, calls });
  ({ p } = await read(open, ok([])));
  E = await report(p);
  check("#549 protected: false and no rule: branch-policy-differs (attention) names main-unprotected",
    E.verdict === "attention" && sev(E, "branch-policy-differs") === "attention" && E.findings.some((f) => f.message.startsWith("main: main-unprotected")) && /differs: main-unprotected/.test(row(summaryMarkdown(E), "Branch policy")), E.findings);
  ({ p } = await read(guarded, ok(rulesOk.map((r) => (r.type === "required_status_checks" ? { ...r, parameters: { ...r.parameters, required_status_checks: [{ context: "CI verdict", integration_id: 999 }] } } : r)))));
  E = await report(p);
  check("#549 the required check pinned to another app: attention, naming the wrong producer", E.verdict === "attention" && /required-check-wrong-producer:CI verdict/.test(finding(E, "branch-policy-differs")), E.findings);
  for (const [name, bad] of [["403", { status: 403, headers: {} }], ["no answer", { error: "socket hang up" }], ["not JSON", { status: 200, headers: {}, json: null, body: "<html>" }]]) {
    ({ p } = await read(bad, bad));
    E = await report(p);
    check(`#549 settings that cannot be read (${name}): branch-policy-unread (unknown), never a match`,
      E.verdict === "unknown" && codes(E).every((c) => c === "branch-policy-unread") && !/matches/.test(row(summaryMarkdown(E), "Branch policy")), E.findings);
  }
  ({ p } = await read(guarded, { status: 500, headers: {} }));
  E = await report(p);
  check("#549 only the rules unread: the report names them and does not claim a match", codes(E).includes("branch-policy-unread") && /rules-unreadable/.test(finding(E, "branch-policy-unread")) && E.verdict !== "verified", E.findings);
  E = await report(null);
  check("#549 control: not asked to read the policy: 'not read', no finding", E.branch_policy === null && row(summaryMarkdown(E), "Branch policy") === "| Branch policy | not read |" && !codes(E).length);
  const wf = fs.readFileSync(new URL("../.github/workflows/attest.yml", import.meta.url), "utf8");
  check("#549 the scheduled attestation asks for the branch policy", /release-evidence\.mjs report[\s\S]*?--branch-policy[\s\S]*?--fail-on/.test(wf.slice(wf.indexOf("  attest:"), wf.indexOf("  settle:"))));
}

// A verified release that did not stay (#548): what the attestations saw within 30 minutes of its upload.
{
  const up = "2026-12-10T11:10:00Z", fresh = deployRun(M, 2, up, V2);
  const hrow = (run_id, checked_at, state, worker = null, site = null, extra = {}) => ({ run_id, run_attempt: 1, created_at: checked_at, conclusion: "success", fetch_state: "present", detail: null, attestation: true, evidence: true, state, checked_at, worker, site, ...extra });
  const hist = (...rows) => ({ runs: rows, stopped: "good-observation" });
  const R2b = [2, "2026-12-10T11:05:00Z"];
  E = await evidence({ records: [goodA, fresh], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:15:00Z", "unknown-release")) });
  check("#548 verified, then an unidentified release 5 min later: release-displaced (attention), naming the version and the observation",
    E.verdict === "attention" && codes(E).includes("release-displaced") && sev(E, "release-displaced") === "attention"
    && finding(E, "release-displaced").startsWith(`run 2 (${M.slice(0, 12)}, version ${V2}) was published at ${up} and ended published-verified, but the attestation of run 5, 5 min later at 2026-12-10T11:15:00Z, found an unidentified release (unknown-release)`)
    && E.displacements.length === 1 && E.displacements[0].observed_run_id === 5, { f: E.findings, d: E.displacements });
  E = await evidence({ records: [goodA, fresh], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:20:00Z", "ahead/unknown-commit", C, C, { observation: { offset_minutes: 5, after_run_id: "2" } })) });
  check("#548 …or another commit at the markers, from a settle check: the commit and the offset are named",
    codes(E).includes("release-displaced") && /the attestation of run 5 \(settle check \+5 min\), 10 min later at 2026-12-10T11:20:00Z, read cccccccccccc \(ahead\/unknown-commit\)/.test(finding(E, "release-displaced")), E.findings);
  E = await evidence({ records: [goodA, fresh], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:40:00Z", "match", M, M)) });
  check("#548 control: the same release still served at +30 min is no displacement", !codes(E).includes("release-displaced") && E.displacements.length === 0 && E.verdict === "verified", E.findings);
  E = await evidence({ records: [goodA, fresh], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:45:00Z", "unknown-release")) });
  check("#548 control: an unidentified release 35 min after the upload is outside the window", !codes(E).includes("release-displaced"), E.findings);
  E = await evidence({ records: [goodA, deployRun(M, 2, up, V2, "badge-svg")], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:15:00Z", "unknown-release")) });
  check("#548 control: a release that never verified is not displaced (it is served-run-unverified)", !codes(E).includes("release-displaced") && codes(E).includes("served-run-unverified"), E.findings);
  E = await evidence({ records: [goodA, fresh], fetchReport: listed(R1, R2b), history: hist(hrow(5, "2026-12-10T11:15:00Z", "unreachable")) });
  check("#548 control: an attestation that got no answer displaces nothing", !codes(E).includes("release-displaced"), E.findings);
  // This report's own attestation as the +5 min settle check of a release published at 11:25.
  E = await evidence({ records: [goodA, deployRun(M, 2, "2026-12-10T11:25:00Z", V2)], fetchReport: listed(R1, [2, "2026-12-10T11:20:00Z"]), fetchImpl: site({ stamp: html }),
    editAttestation: (a) => { a.observation = { offset_minutes: 5, after_run_id: "2", label: "+5 min check after run 2" }; } });
  check("#548 this attestation as a +5 min settle check finding the HTML fallback: release-displaced, and the Production row names the check",
    codes(E).includes("release-displaced") && /but this attestation \(settle check \+5 min\), 5 min later at 2026-12-10T11:30:00Z, found an unidentified release \(unknown-release\)/.test(finding(E, "release-displaced"))
    && /\| Production \| `unknown-release` \(fresh, 0\.5 h; settle check \+5 min after run 2\) \|/.test(summaryMarkdown(E)), { f: E.findings, md: row(summaryMarkdown(E), "Production") });
}

// The schedule subcommand through the CLI, offline: only the run list is
// routed, so any other request would fail. The CLI reads the clock.
{
  const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const LIST = "/repos/o/n/actions/workflows/attest.yml/runs?branch=main&event=schedule&per_page=100";
  const sr = (id, h) => ({ id, run_attempt: 1, event: "schedule", head_branch: "main", status: "completed", conclusion: "success", created_at: hoursAgo(h) });
  const hourly = { status: 200, json: { workflow_runs: Array.from({ length: 25 }, (_, i) => sr(100 + i, i + 0.02)) } };
  const schedCli = (name, list, ...args) => {
    fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify(list ? { [LIST]: list, [LIST.replace("event=schedule", "event=workflow_dispatch")]: { status: 200, json: { workflow_runs: [] } } } : {}));
    const out = path.join(tmp, `schedule-${name}.json`);
    const r = spawnSync(process.execPath, ["--import", path.join(tmp, "stub.mjs"), path.join(root, "scripts/release-evidence.mjs"), "schedule", ...args, "--out", out], { encoding: "utf8", env });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, c: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null };
  };
  let r = schedCli("kept", hourly, "--repo", "o/n", "--workflow", "attest.yml", "--fail-on", "overdue,gap,unknown");
  check("#573 CLI schedule: hourly runs exit 0 with the verdict kept and no error line",
    r.status === 0 && r.c?.verdict === "kept" && r.c.findings.length === 0 && /^## ✅ Scheduled attestation \(`attest\.yml` on main\): `kept`/m.test(r.stdout) && !/::error::/.test(r.stdout), { status: r.status, out: r.stdout.slice(0, 400), err: r.stderr.slice(0, 300) });
  r = schedCli("overdue", { status: 200, json: { workflow_runs: [sr(1, 9)] } }, "--repo", "o/n", "--fail-on", "overdue,gap,unknown");
  check("#573 CLI schedule: a last run 9 h old exits 1 with an error line for schedule-overdue",
    r.status === 1 && r.c?.verdict === "attention" && /^::error::schedule-overdue: /m.test(r.stdout), { status: r.status, out: r.stdout.slice(-400) });
  r = schedCli("overdue-advisory", { status: 200, json: { workflow_runs: [sr(1, 9)] } }, "--repo", "o/n");
  check("#573 CLI schedule: without --fail-on it is advisory (exit 0), the finding still printed", r.status === 0 && /`schedule-overdue`/.test(r.stdout) && !/::error::/.test(r.stdout), { status: r.status });
  r = schedCli("unread", { status: 500, body: "oops" }, "--repo", "o/n", "--fail-on", "schedule-overdue,schedule-unknown");
  check("#573 CLI schedule: an unreadable run list exits 1 with schedule-unknown (full codes accepted too)",
    r.status === 1 && r.c?.schedule.listing === "fetch-failed" && /^::error::schedule-unknown: /m.test(r.stdout), { status: r.status, out: r.stdout.slice(-400) });
  for (const [name, ...args] of [["a code that is not a schedule finding", "--repo", "o/n", "--fail-on", "overdue,evidence-missing"], ["--fail-on with no value", "--repo", "o/n", "--fail-on"],
    ["no --repo", "--fail-on", "overdue"], ["a gap limit that is not a number", "--repo", "o/n", "--max-gap-intervals", "abc"]]) {
    r = schedCli("usage", hourly, ...args);
    check(`#573 CLI schedule: ${name} is a usage error (exit 2)`, r.status === 2 && r.c === null && /^usage: release-evidence\.mjs schedule /.test(r.stderr), { status: r.status, err: r.stderr });
  }
  fs.writeFileSync(path.join(tmp, "routes.json"), JSON.stringify(routes));
}

// The attestation workflow runs collect + report with read-only permissions and only an external heartbeat secret.
// Text used inside a RegExp below is escaped whole, backslash included.
const reEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: records come from release-evidence collect, not a silenced gh run download", /release-evidence\.mjs collect/.test(wf) && !/gh run download[^\n]*\|\| true/.test(wf));
check("attest.yml: the evidence report runs and is kept as an artifact", /release-evidence\.mjs report/.test(wf) && /evidence\.json/.test(wf) && /fetch-report\.json/.test(wf));
check("attest.yml: only the heartbeat secret, no write permission", [...wf.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).join() === "ATTEST_HEARTBEAT_URL" && !/:\s*write/.test(wf));
check("attest.yml: the PR fixtures job runs this test", /node test\/release-evidence\.mjs/.test(wf));
check("attest.yml: the fixtures also run when a script this test builds its records with changes (#584)",
  ["scripts/release-record.mjs", "scripts/smoke.mjs", "scripts/release-ledger.mjs", "scripts/attest.mjs"].every((f) =>
    new RegExp(`pull_request:\\n\\s+paths:\\n(?:\\s+(?:-|#) .*\\n)*?\\s+- ${reEscape(f)}\\n`).test(wf)), wf.slice(0, 1500));
// #573: what the schedule findings rely on in the workflow.
const evidenceStep = wf.slice(wf.indexOf("- name: Release evidence"), wf.indexOf("- name: CI baseline"));
check("attest.yml: the report is given --repo and the job may read Actions data, which the schedule and earlier-run findings need (#573)",
  /release-evidence\.mjs report[\s\S]*--repo "\$GITHUB_REPOSITORY"/.test(evidenceStep) && /actions: read/.test(wf), evidenceStep);
// #586: without --base the report makes no second read at all.
const attestBase = wf.slice(wf.indexOf("- name: Attest "), wf.indexOf("- name: Collect release records")).match(/attest\.mjs --base (https:\/\/\S+)/)?.[1] ?? null;
check("attest.yml: the report is given --base, the host the attestation read, so that it reads both stamps a second time (#586)",
  !!attestBase && new RegExp(`release-evidence\\.mjs report[\\s\\S]*\\s--base ${reEscape(attestBase)}(\\s|$)`).test(evidenceStep), { attestBase, evidenceStep });
check("attest.yml: the ledger step is given the collector's fetch report, which an unread record of the serving run is told from (#585)",
  /release-ledger\.mjs [^\n]*--fetch-report fetch-report\.json(\s|$)/.test(wf) && /release-evidence\.mjs collect [^\n]*--report fetch-report\.json(\s|$)/.test(wf), wf.slice(wf.indexOf("- name: Collect release records"), wf.indexOf("- name: Release evidence")));
check("attest.yml: the schedule is hourly, the interval the report expects by default (#573)",
  /cron: '\d{1,2} \* \* \* \*'/.test(wf) && observeSchedule([], {}).expected_last_24h === 0
  && observeSchedule([{ event: "schedule", head_branch: "main", created_at: "2026-12-01T00:00:00Z", conclusion: "success" }], { now: NOW }).expected_last_24h === 24, wf.slice(0, 1400));
check("attest.yml: the artifact the next run reads keeps its name and both files (#573)",
  (await collectAttestations({ api: async () => ({ status: 200, headers: {}, json: { artifacts: [] } }), download: async () => null, repo: "o/n", runs: [] })).artifact === "attestation"
  && /name: attestation\n\s+path: \|\n(?:\s+\S+\n)*?\s+attestation\.json\n(?:\s+\S+\n)*?\s+evidence\.json\n/.test(wf), wf.slice(-700));

// ---------------------------------------------------------------- smoke streak (#84)
// consecutiveUnverified() from release-record.mjs, surfaced in the report next
// to (and apart from) the attestation streak.
{
  const unv = (c, id, at) => rec(c, "published-unverified", id, at, { verify: { attempt: 1, base: "https://example.test", expected_release: c, checked_at: at, failing_checks: ["release"] } });
  const two = [...goodRecords, unv(B, 3, "2026-12-09T12:05:00Z"), unv(C, 4, "2026-12-09T14:05:00Z")];
  let E = await evidence({ records: two });
  check("#84 report: two published-unverified releases in a row are named (attention, with the count)",
    E.smoke?.consecutive_unverified === 2 && E.smoke.records_read === 4 && sev(E, "smoke-unverified-repeated") === "attention"
    && /^2 releases in a row were published without a passing smoke check/.test(finding(E, "smoke-unverified-repeated"))
    && row(summaryMarkdown(E), "Smoke streak") === "| Smoke streak | 2 published-unverified in a row (4 record(s) read) |", { smoke: E.smoke, f: E.findings });
  E = await evidence({ records: [...goodRecords.slice(0, 1), unv(B, 3, "2026-12-05T12:05:00Z"), unv(C, 4, "2026-12-06T12:05:00Z"), goodRecords[1]] });
  check("#84 report: a verified release resets the streak (no finding)",
    E.smoke?.consecutive_unverified === 0 && !codes(E).includes("smoke-unverified-repeated"), { smoke: E.smoke, f: E.findings });
  E = await evidence({ records: [...goodRecords, unv(C, 4, "2026-12-09T14:05:00Z")] });
  check("#84 report: one unverified release is counted but below the limit",
    E.smoke?.consecutive_unverified === 1 && !codes(E).includes("smoke-unverified-repeated"), { smoke: E.smoke, f: E.findings });
  E = await evidence({ records: two, limits: { maxConsecutiveUnverified: 3 } });
  check("#84 report: the limit is a parameter", E.smoke.consecutive_unverified === 2 && !codes(E).includes("smoke-unverified-repeated"), E.findings);
  const down = site({ health: { error: "ETIMEDOUT" }, stamp: { error: "ETIMEDOUT" }, home: { error: "ETIMEDOUT" } });
  const Eatt = await evidence({ fetchImpl: down });
  const Esmoke = await evidence({ records: two });
  check("#84 report: smoke streak and attestation streak are reported separately (neither moves the other)",
    Eatt.observations.consecutive_unreachable === 1 && Eatt.smoke.consecutive_unverified === 0
    && Esmoke.observations.consecutive_unreachable === 0 && Esmoke.smoke.consecutive_unverified === 2, { att: [Eatt.observations.consecutive_unreachable, Eatt.smoke], smoke: [Esmoke.observations.consecutive_unreachable, Esmoke.smoke] });
  check("#84 report: score-data freshness is not folded into the smoke streak (the report carries no score field)",
    Object.keys(Esmoke.smoke).sort().join() === "consecutive_unverified,records_read" && !Object.keys(Esmoke).some((k) => /score|fresh/i.test(k)), Object.keys(Esmoke));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
