// Release evidence (#133 follow-up): artifact fetch outcomes, rollback-target
// basis, served static identity, the second read of both stamps and the
// attestation's time (#586), scheduled-run observation and legacy GitHub
// Pages. Offline: every API, fetch and download is a stub.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classifyHttp, readZipEntry, collectRecords, staticIdentity, workerIdentity, probeServed, observeSchedule, legacyPages,
         buildEvidence, summaryMarkdown, FETCH_STATES } from "../scripts/release-evidence.mjs";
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
const rec = (commit, end_state, id, at, extra = {}) => ({
  schema: 1, commit, end_state, generated_at: at,
  run: { id: String(id), attempt: 1, event: "push", verify_only: false },
  candidate: { artifact_id: `70${id}`, artifact_digest: commit.slice(0, 1).repeat(64) },
  upload: { outcome: "success", attempt: 1, version_id: `${commit.slice(0, 8)}-0000-0000-0000-000000000000`, finished_at: at },
  verify: { attempt: 1, expected_release: commit, checked_at: at, failing_checks: [] }, ...extra,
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
         run(9, "2026-12-09T10:00:00Z"), run(10, "2026-12-09T11:00:00Z")],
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
                          legacy = legacyPages([], { now: NOW }), attestation, now = NOW, editLedger = null, editAttestation = null, limits = {} } = {}) {
  const a = attestation === undefined ? await att(fetchImpl, rel) : attestation;
  const L = buildLedger(records);
  L.serving = identifyPublisher(L, a);
  if (editLedger) editLedger(L);
  // After the ledger: the fixture is a good attestation whose time alone is damaged.
  if (editAttestation) editAttestation(a);
  const probe = await probeServed({ base: "https://example.test", fetchImpl });
  return buildEvidence({ attestation: a, ledger: L, fetchReport, records, staticId: staticIdentity(probe), workerId: workerIdentity(probe), schedule, legacy, now, ...limits });
}
const codes = (e) => e.findings.map((f) => f.code);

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
  E.verdict === "verified" && E.findings.length === 0 && E.publisher.end_state === "published-verified" && E.publisher.last_verify?.ok === true, { v: E.verdict, f: E.findings, p: E.publisher });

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
  E.verdict === "verified" && E.findings.length === 0 && E.publisher.end_state === "verify-rerun-passed" && E.publisher.last_verify?.ok === true && E.rollback.commit === M, { v: E.verdict, f: E.findings, p: E.publisher });

// A later verify_only run that fails: the serving entry keeps its end state
// and its place as rollback target (#553's question), and the report says so.
const failedRecheck = verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z", "badge-svg");
const unreachableRecheck = verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z", "worker-health", "no answer after 4 attempts: fetch failed");
check("#584 fixtures: a failed verify_only record is published-unverified; the unreachable one says the host gave no answer",
  failedRecheck.end_state === "published-unverified" && failedRecheck.run.verify_only === true && failedRecheck.verify.unreachable === false &&
  unreachableRecheck.end_state === "published-unverified" && unreachableRecheck.verify.unreachable === true, [failedRecheck.verify, unreachableRecheck.verify]);
E = await evidence({ records: [goodA, goodM, failedRecheck], fetchReport: listed(R1, R2, R3) });
check("#584 a verified release whose later verify_only run fails an assertion: attention, not verified",
  E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention" && E.publisher.end_state === "published-verified" && E.publisher.last_verify?.ok === false, { v: E.verdict, f: E.findings, p: E.publisher });
check("#584 …the finding names the verify_only run, the check time and the failing check; the rollback target is unchanged",
  /\brun 3\b/.test(E.findings.find((f) => f.code === "served-run-reverify-failed")?.message ?? "") && /2026-12-09T11:05:00Z/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message)
  && /badge-svg/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message) && E.rollback.commit === M && E.rollback.basis === "confirmed", { f: E.findings, r: E.rollback });
E = await evidence({ records: [goodA, goodM, unreachableRecheck], fetchReport: listed(R1, R2, R3) });
check("#584 …an unreachable re-run is unknown: no answer is not a wrong answer, and not verified either",
  E.verdict === "unknown" && sev(E, "served-run-reverify-failed") === "unknown" && !E.findings.some((f) => f.severity === "attention")
  && /got no answer from the host/.test(E.findings.find((f) => f.code === "served-run-reverify-failed").message), { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, failedRecheck, verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z")], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …a passing verify_only run after the failed one is verified again (the latest check speaks)",
  E.verdict === "verified" && E.findings.length === 0 && E.publisher.last_verify?.run_id === "4", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [goodA, badM, verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg")], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …and a failed verify_only run after a passing one is attention, whatever order the records are read in",
  E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention" && E.publisher.end_state === "verify-rerun-passed", { v: E.verdict, f: E.findings, p: E.publisher });
E = await evidence({ records: [verifyOnlyRun(M, 4, "2026-12-09T11:35:00Z", "badge-svg"), verifyOnlyRun(M, 3, "2026-12-09T11:05:00Z"), badM, goodA], fetchReport: listed(R1, R2, R3, R4) });
check("#584 …read newest first: the same verdict", E.verdict === "attention" && sev(E, "served-run-reverify-failed") === "attention", { v: E.verdict, f: E.findings });
// A failed check of another commit, or one made before the serving upload, is not about the serving release.
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(A, 3, "2026-12-09T11:05:00Z", "worker-release", "release names another commit")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a failed verify_only run for another commit does not touch the serving release", E.verdict === "verified" && E.findings.length === 0, { v: E.verdict, f: E.findings });
E = await evidence({ records: [goodA, goodM, verifyOnlyRun(M, 3, "2026-12-09T09:00:00Z", "worker-release", "release names another commit")], fetchReport: listed(R1, R2, R3) });
check("#584 control: a failed verify_only check made before the serving upload finished does not count against it", E.verdict === "verified" && E.findings.length === 0, { v: E.verdict, f: E.findings });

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
  check("#584 …and a passing verify_only check made after the upload verifies it", E.verdict === "verified" && E.findings.length === 0 && E.rollback.commit === M, { v: E.verdict, f: E.findings });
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
  check("#586 control: /health is read twice, and the same commit in short form on the second read is no change", f.reads() === 2 && E.verdict === "verified" && E.findings.length === 0, { reads: f.reads(), v: E.verdict, f: E.findings });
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
  check(`#586 control: checked_at ${name} stays fresh and verified`, E.verdict === "verified" && E.production.freshness === "fresh" && E.findings.length === 0, { v: E.verdict, p: E.production, f: E.findings });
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
const routes = {
  "/repos/o/n/actions/workflows/deploy.yml/runs?branch=main&per_page=50": { status: 200, json: { workflow_runs: [
    { id: 1, head_sha: M, event: "push", conclusion: "success", created_at: "2026-12-09T10:00:00Z" },
    { id: 2, head_sha: C, event: "push", conclusion: "failure", created_at: "2026-12-10T10:00:00Z" }] } },
  "/repos/o/n/actions/runs/1/artifacts?per_page=100": { status: 200, json: { artifacts: [art(201)] } },
  "/repos/o/n/actions/runs/2/artifacts?per_page=100": { status: 403, headers: { "x-ratelimit-remaining": "0" } },
  "/repos/o/n/actions/artifacts/201/zip": { status: 200, zip: JSON.stringify(rec(M, "published-verified", 1, "2026-12-09T10:05:00Z")) },
  "/repos/o/n/actions/workflows/attest.yml/runs?per_page=100": { status: 200, json: { workflow_runs: prOnly } },
  "/repos/o/n/actions/workflows?per_page=100": { status: 200, json: { workflows: [{ id: 77, path: "dynamic/pages/pages-build-deployment" }] } },
  "/repos/o/n/actions/workflows/deploy.yml/runs?branch=main&event=push&per_page=100": { status: 200, json: { workflow_runs: [{ created_at: "2026-12-10T00:40:00Z" }] } },
  "/repos/o/n/actions/workflows/77/runs?per_page=100": { status: 200, json: { workflow_runs: [{ created_at: "2026-12-10T00:40:52Z", conclusion: "success", head_sha: M }] } },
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
  const body = r.zip ? zip([["release-record.json", r.zip]]) : r.json ? JSON.stringify(r.json) : (r.body ?? "");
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

// The attestation workflow runs collect + report with read-only permissions and no secret.
const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: records come from release-evidence collect, not a silenced gh run download", /release-evidence\.mjs collect/.test(wf) && !/gh run download[^\n]*\|\| true/.test(wf));
check("attest.yml: the evidence report runs and is kept as an artifact", /release-evidence\.mjs report/.test(wf) && /evidence\.json/.test(wf) && /fetch-report\.json/.test(wf));
check("attest.yml: no secrets, no write permission", !/secrets\./.test(wf) && !/:\s*write/.test(wf));
check("attest.yml: the PR fixtures job runs this test", /node test\/release-evidence\.mjs/.test(wf));
check("attest.yml: the fixtures also run when a script this test builds its records with changes (#584)",
  ["scripts/release-record.mjs", "scripts/smoke.mjs", "scripts/release-ledger.mjs", "scripts/attest.mjs"].every((f) =>
    new RegExp(`pull_request:\\n\\s+paths:\\n(?:\\s+(?:-|#) .*\\n)*?\\s+- ${f.replace(/[./]/g, "\\$&")}\\n`).test(wf)), wf.slice(0, 1500));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
