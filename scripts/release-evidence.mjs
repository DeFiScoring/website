#!/usr/bin/env node
// Release evidence (#133 follow-up): what production serves, who published
// it, how far back the ledger can be trusted, and whether legacy GitHub Pages
// still answers. It combines scripts/attest.mjs (attestation.json) and
// scripts/release-ledger.mjs (ledger.json) with two things they do not cover:
//
// 1. Artifact fetch outcome per deploy run. A run's `release-record` artifact
//    can be:
//      present            downloaded and parsed (schema 1)
//      absent             the run uploaded no release-record (it predates
//                         #132, or stopped before the record job)
//      expired            the artifact passed its retention (listing says
//                         expired, or the download answers 410)
//      unreadable         downloaded, but not a schema-1 record
//      mismatched         downloaded and parsed, but it names another run id,
//                         attempt or commit than the run it was listed under
//                         (#585): it is not that run's record
//      permission-denied  401, or 403 without a rate-limit signal
//      rate-limited       429, or 403 with x-ratelimit-remaining: 0
//      not-found          404 listing a run's artifacts (deleted run, or no
//                         access to a private repository)
//      fetch-failed       network error, timeout or 5xx
//    `absent` and `expired` are known gaps. The rest are failures to read,
//    and the ledger built from such a set is incomplete, not "empty". Only
//    `present` records reach the ledger.
//
// 2. The served static identity. /release.json and / are read with their
//    headers, so the report can say which artifact pipeline stamped the
//    static build (`{"sha"}` from the Worker deploy, `{"sha","built_at"}` from
//    the Pages build of #86) and whether GitHub Pages answered instead.
//
// 3. A second read of both stamps (#586). The attestation read /health and
//    /release.json once; the report reads them again and says so when a stamp
//    changed, went missing or got no answer in between. The attestation's
//    `checked_at` must be a time, not older than --max-age-hours and not
//    ahead of the report's clock by more than --max-skew-minutes.
//
// 4. What the records can and cannot say about the version being served
//    (#585). Production names a commit, never a Worker version id. The report
//    therefore says so when the ledger holds more than one published version
//    of the served commit, when a run for that commit left no record, and
//    when the check that verified the serving run was made against another
//    host than the one attested.
//
//   node scripts/release-evidence.mjs collect --repo o/n [--workflow deploy.yml] [--branch main]
//        [--limit 50] --dir records --report fetch-report.json
//   node scripts/release-evidence.mjs report --attestation attestation.json --ledger ledger.json
//        --fetch-report fetch-report.json [--base https://…] [--repo o/n] [--out evidence.json]
//        [--max-age-hours 2] [--max-skew-minutes 5]
//
// Read-only. `collect` needs `actions: read`; `report` makes public GETs and
// lists workflow runs. Every function below takes its fetch or API injected,
// so test/release-evidence.mjs drives each state offline.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { publicationOrder, recordKey, timeMs } from "./release-record.mjs";
import { readWorker } from "./attest.mjs";

export const FETCH_STATES = ["present", "absent", "expired", "unreadable", "mismatched", "permission-denied", "rate-limited", "not-found", "fetch-failed"];
export const KNOWN_GAPS = new Set(["absent", "expired"]);
export const READ_FAILURES = new Set(["unreadable", "mismatched", "permission-denied", "rate-limited", "not-found", "fetch-failed"]);
const VERIFIED = new Set(["published-verified", "verify-rerun-passed"]);
const SHA = /^[0-9a-f]{7,40}$/i;

// ---------------------------------------------------------------- HTTP outcome
// r = { status, headers: {lower-case name: value}, body } | { error }
export function classifyHttp(r) {
  if (!r || r.error) return "fetch-failed";
  const s = r.status, h = r.headers || {};
  if (s >= 200 && s < 300) return "ok";
  if (s === 410) return "expired";
  if (s === 429) return "rate-limited";
  if (s === 403 && (h["x-ratelimit-remaining"] === "0" || h["retry-after"] != null)) return "rate-limited";
  if (s === 401 || s === 403) return "permission-denied";
  if (s === 404) return "not-found";
  return "fetch-failed";
}

// ---------------------------------------------------------------- zip
// Enough of the zip format to read one entry of an Actions artifact
// (stored or deflated). Returns a Buffer, or null when the entry is absent.
export function readZipEntry(buf, name) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-central-directory record)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entry = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    if (entry === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`zip entry ${name} uses unsupported compression method ${method}`);
    }
    p += 46 + nlen + elen + clen;
  }
  return null;
}

// ---------------------------------------------------------------- collect
// Is a downloaded record the record of the run it was listed under (#585)?
// The ledger keys every entry on the record's own run id, attempt and commit,
// so each is compared with what the run listing states. Returns the fields
// that differ, as [{ field, listed, record }]; empty when the record matches.
//   run.id       always. A record that names no run is not this run's.
//   run.attempt  when the listing states one. A later attempt that left no
//                record leaves the earlier attempt's in place: that record
//                does not say what the later attempt did.
//   commit       when the listing states a head commit. deploy.yml releases
//                the run's own commit; only a verify_only dispatch names
//                another (its `commit` input), and only a workflow_dispatch
//                run can be one.
// `verify.expected_release` is not compared here: a smoke record for another
// commit is something a run can legitimately record (the release is then
// published-unverified), and the ledger already refuses to count it (#553).
export function recordMismatch(run, rec) {
  const out = [];
  const differ = (field, listed, record) => out.push({ field, listed, record: record ?? null });
  if (String(rec.run?.id ?? "") !== String(run.id)) differ("run.id", run.id, rec.run?.id);
  if (run.run_attempt != null && (rec.run?.attempt == null || Number(rec.run.attempt) !== Number(run.run_attempt))) differ("run.attempt", run.run_attempt, rec.run?.attempt);
  const namesItsOwn = run.event === "workflow_dispatch" && rec.run?.verify_only === true;
  if (run.head_sha != null && !namesItsOwn && String(rec.commit).toLowerCase() !== String(run.head_sha).toLowerCase()) differ("commit", run.head_sha, rec.commit);
  return out;
}

// api(path) → { status, headers, json?, body? } | { error }
// download(artifact) → { status, headers, bytes } | { error }
export async function collectRecords({ api, download, repo, workflow = "deploy.yml", branch = "main", limit = 50, at = new Date().toISOString() }) {
  const report = { schema: 1, repo, workflow, branch, collected_at: at, listing: null, listing_detail: null, runs: [], counts: {} };
  const records = [];
  const list = await api(`/repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&per_page=${limit}`);
  report.listing = classifyHttp(list);
  if (report.listing !== "ok") {
    report.listing_detail = list.error ?? `HTTP ${list.status}`;
    return { report: finishCounts(report), records };
  }
  for (const run of list.json?.workflow_runs ?? []) {
    const row = { run_id: run.id, run_attempt: run.run_attempt ?? null, head_sha: run.head_sha, event: run.event,
                  conclusion: run.conclusion ?? run.status ?? null, created_at: run.created_at, updated_at: run.updated_at ?? null, state: null, detail: null };
    report.runs.push(row);
    const arts = (await api(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`)) ?? { error: "API returned nothing" };
    const ac = classifyHttp(arts);
    if (ac !== "ok") { row.state = ac === "expired" ? "fetch-failed" : ac; row.detail = arts.error ?? `artifact list: HTTP ${arts.status}`; continue; }
    const named = (arts.json?.artifacts ?? []).filter((a) => a.name === "release-record")
      .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
    if (!named.length) { row.state = "absent"; row.detail = "the run uploaded no release-record artifact"; continue; }
    const live = named.find((a) => !a.expired);
    if (!live) { row.state = "expired"; row.detail = `expired at ${named[0].expires_at ?? "unknown"}`; row.artifact_id = named[0].id; continue; }
    row.artifact_id = live.id; row.expires_at = live.expires_at ?? null;
    const d = (await download(live)) ?? { error: "downloader returned nothing" };
    const dc = classifyHttp(d);
    if (dc !== "ok") { row.state = dc; row.detail = d.error ?? `download: HTTP ${d.status}`; continue; }
    let rec = null;
    try {
      const raw = d.json ?? JSON.parse(String(readZipEntry(d.bytes, "release-record.json") ?? ""));
      rec = raw && raw.schema === 1 && raw.commit && raw.end_state ? raw : null;
      if (!rec) row.detail = "release-record.json is not a schema-1 record";
    } catch (e) { row.detail = e.message; }
    if (!rec) { row.state = "unreadable"; continue; }
    // Not this run's record (#585): left out of the ledger, and a read failure.
    const differs = recordMismatch(run, rec);
    if (differs.length) {
      const shown = (d, v) => (v == null ? "none" : d.field === "commit" ? String(v).slice(0, 12) : String(v));
      row.state = "mismatched"; row.mismatch = differs.map((d) => d.field);
      row.detail = differs.map((d) => `${d.field}: listed ${shown(d, d.listed)}, record says ${shown(d, d.record)}`).join("; ");
      continue;
    }
    row.state = "present"; row.end_state = rec.end_state;
    records.push(rec);
  }
  return { report: finishCounts(report), records };
}
function finishCounts(report) {
  report.counts = Object.fromEntries(FETCH_STATES.map((s) => [s, report.runs.filter((r) => r.state === s).length]));
  return report;
}

// ---------------------------------------------------------------- served identity
// GET /release.json, GET / and GET /health with headers. GitHub Pages marks
// its answers with x-github-request-id (and `server: GitHub.com`); Cloudflare
// with cf-ray.
export function servedBy(h = {}) {
  if (h["x-github-request-id"] || /github\.com/i.test(h.server || "")) return "github-pages";
  if (h["cf-ray"] || /cloudflare/i.test(h.server || "")) return "cloudflare";
  return "unknown";
}
export async function probeServed({ base, fetchImpl = fetch, timeoutMs = 10000 }) {
  const b = base.replace(/\/+$/, "");
  const one = async (p) => {
    try {
      const res = await fetchImpl(b + p, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      const headers = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      return { status: res.status, headers, body: await res.text() };
    } catch (e) { return { error: e.message }; }
  };
  const [stamp, home, health] = [await one("/release.json"), await one("/"), await one("/health")];
  return { base: b, stamp, home, health };
}
// The static build's identity from /release.json:
//   format "worker-deploy"  {"sha"} written by deploy.yml before wrangler deploy
//   format "pages-build"    {"sha","built_at"[,"head_sha"]} from scripts/build-site.mjs (#86)
export function staticIdentity(probe) {
  if (!probe) return { state: "not-probed" };
  const { stamp, home } = probe;
  const by = [stamp, home].filter((r) => r && !r.error).map((r) => servedBy(r.headers));
  const out = { served_by: by.includes("github-pages") ? "github-pages" : by[0] ?? "unknown",
                legacy_pages_answering: stamp?.error && home?.error ? null : by.includes("github-pages") };
  if (stamp?.error || (stamp?.status ?? 0) >= 500) return { ...out, state: "unreachable", detail: stamp.error ?? `HTTP ${stamp.status}` };
  const type = (stamp.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (stamp.status !== 200 || type !== "application/json") return { ...out, state: "missing", detail: `/release.json answered ${stamp.status} ${type || "no type"}` };
  let j; try { j = JSON.parse(stamp.body); } catch { return { ...out, state: "missing", detail: "/release.json is not JSON" }; }
  if (!j || !SHA.test(j.sha || "")) return { ...out, state: "missing", detail: `/release.json sha ${JSON.stringify(j?.sha ?? null)} is not a commit id` };
  const id = { ...out, state: "stamped", sha: j.sha.toLowerCase(), format: j.built_at ? "pages-build" : "worker-deploy",
               built_at: j.built_at ?? null, head_sha: j.head_sha ?? null };
  // A pull_request build stamps the merge commit as sha and the PR head as
  // head_sha (#467): production must never serve one.
  if (j.head_sha && j.head_sha !== j.sha) id.pr_build = true;
  return id;
}

// The Worker's identity from the report's own read of /health, in the
// attestation's terms (scripts/attest.mjs readWorker): no answer or a 5xx is
// `unreachable`; `release: null`, HTML or any other non-JSON answer is
// `missing`.
export function workerIdentity(probe) {
  const h = probe?.health;
  if (!h) return { state: "not-probed" };
  let r;
  try {
    r = readWorker(h.error ? h : { status: h.status, type: (h.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase(), body: h.body });
  } catch { r = { unknown: "/health body is not a JSON object" }; }
  if (r.unreachable) return { state: "unreachable", detail: r.unreachable };
  if (r.unknown) return { state: "missing", detail: r.unknown };
  return { state: "stamped", sha: r.sha };
}

// ---------------------------------------------------------------- workflow observations
const hoursBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 3600e3;
// Scheduled attestation on the default branch: GitHub only runs `schedule`
// for workflows on the default branch, so until attest.yml is on main every
// run is a pull_request fixture run and nothing is attested.
export function observeSchedule(runs = [], { branch = "main", now = new Date().toISOString(), expectEveryHours = 1 } = {}) {
  const sched = runs.filter((r) => r.event === "schedule" && r.head_branch === branch)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const last = sched[0] ?? null;
  const day = sched.filter((r) => hoursBetween(r.created_at, now) <= 24);
  const out = { observed: !!last, branch, total_runs: runs.length, scheduled_runs: sched.length,
                last_run_at: last?.created_at ?? null, last_conclusion: last?.conclusion ?? null,
                last_run_url: last?.html_url ?? null, runs_last_24h: day.length,
                expected_last_24h: Math.floor(24 / expectEveryHours) };
  if (!last) out.reason = runs.length
    ? `no scheduled run on ${branch}: ${runs.length} run(s), all ${[...new Set(runs.map((r) => r.event))].join("/")}; the workflow is not on the default branch or its schedule is disabled`
    : `no run of the attestation workflow at all on ${branch}`;
  else if (hoursBetween(last.created_at, now) > 3 * expectEveryHours) out.reason = `last scheduled run ${last.created_at} is ${hoursBetween(last.created_at, now).toFixed(1)} h old`;
  return out;
}

// Legacy GitHub Pages: GitHub's own `pages-build-deployment` workflow runs on
// every push while Pages is enabled for the repository.
// `mainPushes` (created_at of push runs on main, e.g. deploy.yml's) makes a
// quiet period evidence: no Pages build although main moved. Quiet with no
// pushes proves nothing.
export function legacyPages(runs = [], { now = new Date().toISOString(), quietDays = 14, mainPushes = null } = {}) {
  const sorted = [...runs].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const last = sorted[0] ?? null;
  const lastOk = sorted.find((r) => r.conclusion === "success") ?? null;
  const d30 = sorted.filter((r) => hoursBetween(r.created_at, now) <= 720);
  return {
    builds_observed: !!last, last_run_at: last?.created_at ?? null, last_conclusion: last?.conclusion ?? null,
    last_success_at: lastOk?.created_at ?? null, last_success_sha: lastOk?.head_sha ?? null,
    runs_last_30d: d30.length, successes_last_30d: d30.filter((r) => r.conclusion === "success").length,
    quiet: !last || hoursBetween(last.created_at, now) >= quietDays * 24,
    ...(mainPushes ? retirement(last, mainPushes, { now, quietDays }) : {}),
  };
}
function retirement(last, pushes, { now, quietDays }) {
  const window = pushes.filter((t) => hoursBetween(t, now) <= quietDays * 24 && (!last || String(t) > String(last.created_at)));
  const quiet = !last || hoursBetween(last.created_at, now) >= quietDays * 24;
  return { pushes_since_last_build: window.length,
           retirement_evidence: quiet && window.length > 0 ? "met" : quiet ? "quiet-without-pushes" : "not-met" };
}

// ---------------------------------------------------------------- evidence
// The rollback target is the newest verified ledger entry. It is only
// "confirmed" if no deploy run after it went unread: a record that could
// not be fetched may be a newer verified release (a better target) or an
// outcome-uncertain upload (production changed without a record).
// The verdict is `verified` only when the release production serves is itself
// verified (#584); a confirmed rollback target never stands in for that.
export function buildEvidence({ attestation = null, ledger = null, fetchReport = null, records = [], staticId = null, workerId = null,
                                schedule = null, legacy = null, now = new Date().toISOString(), maxAgeHours = 2, maxSkewMinutes = 5 }) {
  const findings = [];
  const add = (code, severity, message) => findings.push({ code, severity, message });

  // Production identity and its freshness (#586). `fresh` is stated only for
  // a `checked_at` that is a time, at most `maxSkewMinutes` ahead of `now`
  // and at most `maxAgeHours` behind it. Each comparison has to hold: an age
  // that cannot be computed, or a limit that is not a number, is never fresh.
  const at = timeMs(attestation?.checked_at), nowMs = timeMs(now);
  const ageMs = at == null || nowMs == null ? null : nowMs - at, age = ageMs == null ? null : ageMs / 3600e3;
  const production = {
    state: attestation?.state ?? "missing", checked_at: attestation?.checked_at ?? null,
    age_hours: age == null ? null : Math.round(age * 10) / 10,
    freshness: !attestation ? "missing" : ageMs == null ? "invalid" : !(ageMs >= -maxSkewMinutes * 60e3) ? "future" : !(ageMs <= maxAgeHours * 3600e3) ? "stale" : "fresh",
    worker: attestation?.worker?.sha ?? null, site: attestation?.site?.sha ?? null,
  };
  production.agree = production.worker && production.site
    ? production.worker.startsWith(production.site) || production.site.startsWith(production.worker) : null;
  if (production.freshness === "missing") add("attestation-missing", "unknown", "no attestation: nothing says what production serves");
  else if (production.freshness === "invalid") add("attestation-time-invalid", "unknown", at == null
    ? `attestation checked_at ${String(JSON.stringify(attestation.checked_at ?? null)).slice(0, 80)} is not a time: nothing says when production was read`
    : `the report time ${JSON.stringify(now)} is not a time: the attestation's age cannot be computed`);
  else if (production.freshness === "future") add("attestation-time-future", "unknown",
    `attestation checked_at ${attestation.checked_at} is ${-age >= 1 ? `${Math.round(-age * 10) / 10} h` : `${Math.round(-age * 600) / 10} min`} ahead of the report time ${now} (allowed skew ${maxSkewMinutes} min)`);
  else if (production.freshness === "stale") add("attestation-stale", "unknown", `attestation is ${production.age_hours} h old (limit ${maxAgeHours} h)`);
  if (attestation && attestation.state !== "match") {
    add(`production-${attestation.state.replace("/", "-")}`, attestation.state === "unreachable" ? "unknown" : "attention", attestation.reason ?? attestation.state);
  }

  // The report's own read of both stamps, after the attestation's (#586). A
  // stamp the attestation read and this read did not find is lost evidence,
  // not agreement: missing is `attention`, as the attestation's
  // `unknown-release` is; no answer is `unknown`, as its `unreachable` is.
  const same = (a, b) => a.startsWith(b) || b.startsWith(a);
  const attested = (sha) => (sha ? `; the attestation read ${sha.slice(0, 12)}` : "");
  if (workerId && workerId.state !== "not-probed") {
    if (workerId.state === "missing") add("worker-stamp-missing", "attention", `the report's read of /health found no Worker release (${workerId.detail})${attested(production.worker)}`);
    if (workerId.state === "unreachable") add("worker-stamp-unreachable", "unknown", `the report's read of /health got no answer (${workerId.detail})${attested(production.worker)}`);
    if (workerId.state === "stamped" && production.worker && !same(workerId.sha, production.worker))
      add("worker-identity-changed", "attention", `/health changed between reads: ${production.worker.slice(0, 12)} then ${workerId.sha.slice(0, 12)}`);
  }

  // Served static identity.
  if (staticId && staticId.state !== "not-probed") {
    if (staticId.state === "missing") add("static-stamp-missing", "attention", `the report's read of /release.json found no static stamp (${staticId.detail})${attested(production.site)}`);
    if (staticId.state === "unreachable") add("static-stamp-unreachable", "unknown", `the report's read of /release.json got no answer (${staticId.detail})${attested(production.site)}`);
    if (staticId.legacy_pages_answering) add("legacy-pages-answering", "attention", "GitHub Pages answered a production request (x-github-request-id / server: GitHub.com)");
    if (staticId.pr_build) add("pr-build-served", "attention", `/release.json names a pull-request merge build (sha ${staticId.sha.slice(0, 12)}, head ${String(staticId.head_sha).slice(0, 12)})`);
    if (staticId.state === "stamped" && production.site && !same(staticId.sha, production.site))
      add("static-identity-changed", "attention", `/release.json changed between reads: ${production.site.slice(0, 12)} then ${staticId.sha.slice(0, 12)}`);
  }

  // Record coverage.
  const runs = fetchReport?.runs ?? [];
  // Counted from the runs, not trusted from the report's own tally.
  const counts = Object.fromEntries(FETCH_STATES.map((s) => [s, runs.filter((r) => r.state === s).length]));
  const failed = runs.filter((r) => READ_FAILURES.has(r.state));
  const coverage = {
    listing: fetchReport ? fetchReport.listing : "missing",
    runs: runs.length, counts,
    known_gaps: runs.filter((r) => KNOWN_GAPS.has(r.state)).length,
    read_failures: failed.length,
    complete: !!fetchReport && fetchReport.listing === "ok" && failed.length === 0,
  };
  if (!fetchReport) add("records-not-collected", "unknown", "no fetch report: the ledger's inputs are unknown");
  else if (fetchReport.listing !== "ok") add(`records-listing-${fetchReport.listing}`, "unknown", `deploy runs could not be listed (${fetchReport.listing_detail ?? fetchReport.listing}); an empty ledger here means unread, not no releases`);
  // A mismatched record names what differs from its listed run (#585).
  for (const s of READ_FAILURES) if (counts[s]) add(`records-${s}`, "unknown", s === "mismatched"
    ? `${counts[s]} deploy run(s) whose release-record is not that run's, left out of the ledger: ${runs.filter((r) => r.state === s).map((r) => `run ${r.run_id} (${r.detail ?? "no detail"})`).join("; ")}`
    : `${counts[s]} deploy run(s) with release-record ${s}`);
  if (counts.expired) add("records-expired", "info", `${counts.expired} release-record artifact(s) past retention; those runs are permanently outside the ledger`);

  // Rollback target.
  const target = ledger?.rollback_target ?? null;
  const rollback = { commit: target?.commit ?? null, version_id: target?.version_id ?? null, run_id: target?.run_id ?? null,
                     verified_at: target?.verified_at ?? null, basis: "none", reason: null };
  if (!target) {
    rollback.reason = coverage.complete ? "no verified release in the ledger" : "no verified release among the records that could be read";
  } else {
    const since = target.published_at ?? target.verified_at;
    const after = runs.filter((r) => String(r.created_at) > String(since) && (READ_FAILURES.has(r.state) || r.state === "expired"));
    if (!fetchReport || fetchReport.listing !== "ok") { rollback.basis = "unconfirmed"; rollback.reason = "deploy runs could not be listed"; }
    else if (after.length) {
      rollback.basis = "unconfirmed";
      rollback.reason = `${after.length} newer run(s) unread (${[...new Set(after.map((r) => r.state))].join(", ")}): run ${after.map((r) => r.run_id).join(", ")}`;
    } else { rollback.basis = "confirmed"; rollback.reason = "every deploy run after it was read"; }
  }
  if (rollback.basis === "unconfirmed") add("rollback-unconfirmed", "attention", `rollback target ${String(rollback.commit).slice(0, 12)} unconfirmed: ${rollback.reason}`);
  if (rollback.basis === "none") add("rollback-none", "attention", rollback.reason);

  // Uploads whose outcome is unknown (#468 `outcome-uncertain`): production may
  // have changed without a version id. Older ledgers dropped that state, so it
  // can come after the current entry; since 58b85a0 the ledger counts it as
  // live, so it can also be the current entry itself. Both are surfaced, and
  // neither is ever a rollback target (the ledger keeps that to verified).
  // "After" is the ledger's publication order (#553), not `generated_at`: a
  // record regenerated for an older run is not a newer upload. The current
  // entry's own record is not after it either: once a verify_only check has
  // settled that entry in the ledger, its record's old state is not a finding.
  const current = ledger?.current ?? null;
  const ownRun = (r) => !!current && current.run_id != null && String(current.run_id) === String(r.run?.id ?? "");
  const isCurrent = (r) => !!current && current.end_state === "outcome-uncertain" && current.run_id != null && current.run_id === (r.run?.id ?? null);
  const afterCurrent = (r) => !ownRun(r) && publicationOrder([current, r], (x) => (x === current ? { at: current.published_at, run: current.run_id } : recordKey(x)))[1] === r;
  const uncertain = records.filter((r) => r.end_state === "outcome-uncertain" && (!current || isCurrent(r) || afterCurrent(r)))
    .map((r) => ({ commit: r.commit, run_id: r.run?.id ?? null, published_at: r.upload?.finished_at ?? null, generated_at: r.generated_at, is_current: isCurrent(r) }));
  for (const u of uncertain) add("upload-outcome-uncertain", "attention", u.is_current
    ? `the current release, run ${u.run_id} (${String(u.commit).slice(0, 12)}), is outcome-uncertain: production may or may not serve it`
    : `run ${u.run_id} (${String(u.commit).slice(0, 12)}) may have published after the latest recorded release`);

  // Publisher.
  const serving = ledger?.serving ?? null;
  if (serving?.publisher === "unidentified") add("publisher-unidentified", "attention", serving.reason);

  // Verification of what production serves (#584). The rollback target above
  // is recovery information: a verified earlier release, on another commit or
  // the same one, says nothing about the release being served. That release
  // is verified when the run that published it ended verified, on a smoke
  // record the ledger accepts as being about that upload (#553), and the
  // latest check of its upload (a later verify_only dispatch) did not fail.
  // The check that verified it must also have been made against the host the
  // attestation read (#585): a record verified against another host does not
  // verify this one, and one that names no host verifies none.
  const recheck = serving?.last_verify ?? null, gap = serving?.verification_gap ?? null;
  const hostOf = (b) => (typeof b === "string" && b.trim() ? b.trim().replace(/\/+$/, "").toLowerCase() : null);
  const attestedHost = hostOf(attestation?.base);
  const onAttestedHost = (e) => attestedHost != null && hostOf(e?.verified_base) === attestedHost;
  const entryVerified = (e) => VERIFIED.has(e?.end_state) && !e.verification_gap && e.last_verify?.ok !== false && onAttestedHost(e);
  const servedVerified = entryVerified(serving);
  if (serving?.publisher === "github-actions") {
    const run = `run ${serving.run_id ?? "(no run id)"} (${String(serving.commit).slice(0, 12)})`;
    const failing = (c) => (c?.ok === false && c.failing_checks?.length ? `; failing checks: ${c.failing_checks.join(", ")}${c.unreachable ? " (the host gave no answer)" : ""}` : "");
    if (!serving.end_state) add("served-run-unverified", "unknown", `${run} published what production serves and has no end state on record: nothing says it was verified`);
    else if (!VERIFIED.has(serving.end_state)) add("served-run-unverified", "attention", `${run} published what production serves and ended ${serving.end_state}: the serving release is not verified${failing(recheck)}`);
    else if (gap) add("served-run-unverified", "attention", `${run} published what production serves and its record says ${serving.end_state}, but that does not count for its upload: ${gap}`);
    else if (recheck?.ok === false) add("served-run-reverify-failed", recheck.unreachable ? "unknown" : "attention",
      `${run} published what production serves and ended ${serving.end_state}, but the latest check of it, ${recheck.checked_at} by run ${recheck.run_id ?? "(no run id)"}, `
      + (recheck.unreachable ? "got no answer from the host" : "failed") + failing(recheck));
    // Two hosts on record that differ need attention; a host missing on
    // either side leaves it unknown.
    if (VERIFIED.has(serving.end_state) && !gap && !onAttestedHost(serving)) {
      const checked = hostOf(serving.verified_base);
      add("served-run-other-host", checked && attestedHost ? "attention" : "unknown",
        `${run} published what production serves and ended ${serving.end_state}, but the check that verified it ${checked ? `was made against ${checked}` : "names no host"}, and `
        + `${attestedHost ? `production was attested at ${attestedHost}` : "the attestation names no host"}: it does not verify the release served there`);
    }
  }

  // Which version is served (#585). /health and /release.json name a commit,
  // never a Worker version id, so the serving run above is the ledger's
  // reading of that commit: its newest published entry. Nothing read from
  // production tells two versions of one commit apart. Until something does
  // (the open decision in #585), the report states what is on record and
  // never calls the release verified on the commit alone:
  //   - more than one published version of the served commit: identity is
  //     unverified. `unknown` unless every one of them is verified, in which
  //     case whichever serves is a verified version and the statement is
  //     `info`;
  //   - a run for the served commit that left no record and was still active
  //     after the serving upload finished may have published another version:
  //     `unknown`, not a silent known gap. One that ended before the serving
  //     upload finished cannot have replaced it.
  let servingVersion = null;
  if (serving?.publisher === "github-actions") {
    const short = (x) => String(x).slice(0, 12), ofCommit = (sha) => !!sha && same(String(sha).toLowerCase(), String(serving.commit).toLowerCase());
    const candidates = (ledger?.entries ?? []).filter((e) => ofCommit(e.commit))
      .map((e) => ({ run_id: e.run_id ?? null, run_attempt: e.run_attempt ?? null, version_id: e.version_id ?? null, end_state: e.end_state ?? null,
                     published_at: e.published_at ?? null, verified: entryVerified(e) }));
    // An entry can end verified and still not count here: its latest check
    // failed, or its check was about another upload or another host.
    const standing = (c) => (c.verified ? "" : VERIFIED.has(c.end_state) ? ", which does not count here" : ", not verified");
    const several = candidates.length > 1;
    const since = timeMs(serving.published_at);
    const lastActive = (r) => { const t = [timeMs(r.created_at), timeMs(r.updated_at)].filter((x) => x != null); return t.length ? Math.max(...t) : null; };
    const unrecorded = runs.filter((r) => KNOWN_GAPS.has(r.state) && ofCommit(r.head_sha) && (since == null || lastActive(r) == null || lastActive(r) > since));
    servingVersion = {
      // `by-commit`: the one published version of the served commit on
      // record, named by the commit and not read from production.
      // `unverified`: more than one, and nothing says which.
      identity: several ? "unverified" : "by-commit", commit: serving.commit, run_id: several ? null : serving.run_id ?? null,
      version_id: several ? null : serving.version_id ?? null, candidates, unrecorded_runs: unrecorded.map((r) => r.run_id),
    };
    if (several) {
      const all = candidates.every((c) => c.verified);
      add("served-version-unverified", all ? "info" : "unknown",
        `${candidates.length} published versions of ${short(serving.commit)} are on record: `
        + candidates.map((c) => `run ${c.run_id ?? "(no run id)"} (${c.version_id ? `version ${c.version_id}` : "no version id"}, ${c.end_state}${standing(c)})`).join("; ")
        + ". Production names only the commit, so which of them it serves is not verified; "
        + (all ? "each of them is verified" : "they are not all verified, and the commit alone does not verify the release"));
    }
    if (unrecorded.length) add("served-commit-run-unrecorded", "unknown",
      `${unrecorded.length} run(s) for the served commit ${short(serving.commit)} left no release record and ${since == null ? "the serving upload has no finish time on record" : `were active after the serving upload by run ${serving.run_id ?? "(no run id)"} finished (${serving.published_at})`}: `
      + unrecorded.map((r) => `run ${r.run_id} (${r.state}${r.event ? `, ${r.event}` : ""}${r.conclusion ? `, ${r.conclusion}` : ""})`).join("; ")
      + ". Such a run may have published another version of that commit");
  }

  if (schedule && !schedule.observed) add("schedule-not-observed", "unknown", schedule.reason);
  if (legacy && !legacy.quiet) add("legacy-pages-building", "attention", `pages-build-deployment ran ${legacy.runs_last_30d} time(s) in 30 days, last ${legacy.last_run_at} (${legacy.last_conclusion})`);

  // `servedVerified` is a condition in its own right, not only a finding above.
  const verified = production.freshness === "fresh" && attestation.state === "match" && serving?.publisher === "github-actions" && servedVerified
    && coverage.complete && rollback.basis === "confirmed" && !findings.some((f) => f.severity !== "info");
  const verdict = verified ? "verified" : findings.some((f) => f.severity === "attention") ? "attention" : "unknown";
  return { schema: 1, generated_at: now, verdict, production, worker_identity: workerId, static_identity: staticId, publisher: serving,
           serving_version: servingVersion, records: coverage, rollback, uncertain_uploads: uncertain, schedule, legacy_pages: legacy, findings };
}

// The version row: what the ledger has on record for the served commit. It is
// never a version id read from production (#585).
function servingVersionCell(v) {
  if (!v) return "—";
  if (v.identity === "unverified") return `identity unverified: ${v.candidates.length} published versions of this commit on record (${v.candidates.map((c) => `run ${c.run_id ?? "—"}${c.version_id ? ` \`${c.version_id}\`` : ""}`).join(", ")})`;
  return `${v.version_id ? `\`${v.version_id}\`` : "no version id on record"} (run ${v.run_id ?? "—"}), by commit: production names no version id`;
}

export function summaryMarkdown(e) {
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  const icon = { verified: "✅", attention: "❌", unknown: "⚪" }[e.verdict];
  return [
    `## ${icon} Release evidence: \`${e.verdict}\``, "",
    "| | |", "|---|---|",
    `| Production | \`${e.production.state}\` (${e.production.freshness}${e.production.age_hours != null ? `, ${e.production.age_hours} h` : ""}) |`,
    `| Worker / static | ${short(e.production.worker)} / ${short(e.production.site)} |`,
    `| Worker stamp | ${e.worker_identity?.state ?? "not probed"} |`,
    `| Static stamp | ${e.static_identity?.state ?? "not probed"}${e.static_identity?.format ? ` (${e.static_identity.format})` : ""}, served by ${e.static_identity?.served_by ?? "—"} |`,
    `| Publisher | ${e.publisher?.publisher ?? "—"}${e.publisher?.publisher === "github-actions" ? ` (run ${e.publisher.run_id ?? "—"}: ${e.publisher.end_state ?? "no end state"})` : ""} |`,
    `| Serving version | ${servingVersionCell(e.serving_version)} |`,
    `| Records | listing ${e.records.listing}; ${e.records.runs} run(s); ${Object.entries(e.records.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "none"} |`,
    `| Rollback target | ${short(e.rollback.commit)} — ${e.rollback.basis}${e.rollback.reason ? `: ${e.rollback.reason}` : ""} |`,
    `| Scheduled attestation | ${e.schedule ? (e.schedule.observed ? `last ${e.schedule.last_run_at} (${e.schedule.last_conclusion}), ${e.schedule.runs_last_24h}/${e.schedule.expected_last_24h} in 24 h` : "not observed") : "—"} |`,
    `| Legacy GitHub Pages | ${e.legacy_pages ? (e.legacy_pages.quiet ? "quiet" : `building: ${e.legacy_pages.runs_last_30d} run(s) in 30 d, last ${e.legacy_pages.last_run_at}`) : "—"} |`,
    "", ...e.findings.map((f) => `- **${f.severity}** \`${f.code}\`: ${f.message}`), "",
  ].join("\n");
}

// ---------------------------------------------------------------- CLI
function ghApi() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  return async (p) => {
    try {
      const res = await fetch(`https://api.github.com${p}`, {
        headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(20000),
      });
      const headers = {}; res.headers.forEach((v, k) => { headers[k] = v; });
      const body = await res.text();
      let json = null; try { json = JSON.parse(body); } catch { /* not JSON */ }
      return { status: res.status, headers, json, body };
    } catch (e) { return { error: e.message }; }
  };
}
function ghDownload(repo) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  return async (a) => {
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${a.id}/zip`, {
        headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(30000),
      });
      const headers = {}; res.headers.forEach((v, k) => { headers[k] = v; });
      return { status: res.status, headers, bytes: res.ok ? Buffer.from(await res.arrayBuffer()) : null };
    } catch (e) { return { error: e.message }; }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const readJson = (f) => { try { return f ? JSON.parse(fs.readFileSync(f, "utf8")) : null; } catch { return null; } };
  const repo = arg("--repo");
  if (cmd === "collect") {
    if (!repo) { console.error("usage: release-evidence.mjs collect --repo <o/n> --dir <records> --report <file>"); process.exit(2); }
    const { report, records } = await collectRecords({ api: ghApi(), download: ghDownload(repo), repo,
      workflow: arg("--workflow", "deploy.yml"), branch: arg("--branch", "main"), limit: Number(arg("--limit", "50")) });
    const dir = arg("--dir", "records");
    fs.mkdirSync(dir, { recursive: true });
    for (const r of records) fs.writeFileSync(path.join(dir, `${r.run?.id ?? r.commit}-${r.run?.attempt ?? 1}.json`), JSON.stringify(r, null, 2) + "\n");
    fs.writeFileSync(arg("--report", "fetch-report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(`release records: listing ${report.listing}; ${Object.entries(report.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "no runs"}`);
    if (report.listing !== "ok") console.log(`::warning::deploy runs could not be listed: ${report.listing_detail}`);
    for (const r of report.runs.filter((x) => READ_FAILURES.has(x.state))) console.log(`::warning::run ${r.run_id}: release-record ${r.state} (${r.detail})`);
    process.exit(0);
  }
  if (cmd === "report") {
    // Both limits have to be numbers (#586): `--max-age-hours abc` once read as no limit at all.
    const maxAgeHours = Number(arg("--max-age-hours", "2")), maxSkewMinutes = Number(arg("--max-skew-minutes", "5"));
    if (!(Number.isFinite(maxAgeHours) && maxAgeHours > 0) || !(Number.isFinite(maxSkewMinutes) && maxSkewMinutes >= 0)) {
      console.error("usage: release-evidence.mjs report … [--max-age-hours <hours, more than 0>] [--max-skew-minutes <minutes, 0 or more>]");
      process.exit(2);
    }
    const fetchReport = readJson(arg("--fetch-report"));
    const ledger = readJson(arg("--ledger"));
    const records = arg("--dir") && fs.existsSync(arg("--dir"))
      ? fs.readdirSync(arg("--dir")).filter((f) => f.endsWith(".json")).map((f) => readJson(path.join(arg("--dir"), f))).filter(Boolean) : [];
    let staticId = null, workerId = null, schedule = null, legacy = null;
    if (arg("--base")) {
      const probe = await probeServed({ base: arg("--base") });
      staticId = staticIdentity(probe); workerId = workerIdentity(probe);
    }
    if (repo) {
      const api = ghApi();
      const attest = await api(`/repos/${repo}/actions/workflows/${arg("--attest-workflow", "attest.yml")}/runs?per_page=100`);
      if (classifyHttp(attest) === "ok") schedule = observeSchedule(attest.json.workflow_runs, { branch: arg("--branch", "main") });
      const wf = await api(`/repos/${repo}/actions/workflows?per_page=100`);
      const pagesWf = wf.json?.workflows?.find((w) => w.path === "dynamic/pages/pages-build-deployment");
      const dep = await api(`/repos/${repo}/actions/workflows/deploy.yml/runs?branch=${encodeURIComponent(arg("--branch", "main"))}&event=push&per_page=100`);
      const mainPushes = classifyHttp(dep) === "ok" ? dep.json.workflow_runs.map((r) => r.created_at) : null;
      if (pagesWf) {
        const pr = await api(`/repos/${repo}/actions/workflows/${pagesWf.id}/runs?per_page=100`);
        if (classifyHttp(pr) === "ok") legacy = legacyPages(pr.json.workflow_runs, { mainPushes });
      } else if (classifyHttp(wf) === "ok") legacy = legacyPages([], { mainPushes });
    }
    const ev = buildEvidence({ attestation: readJson(arg("--attestation")), ledger, fetchReport, records, staticId, workerId, schedule, legacy,
                               maxAgeHours, maxSkewMinutes });
    const md = summaryMarkdown(ev);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
    if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(ev, null, 2) + "\n");
    if (ev.verdict !== "verified") console.log(`::warning::release evidence is ${ev.verdict}: ${ev.findings.map((f) => f.code).join(", ")}`);
    process.exit(0);
  }
  console.error("usage: release-evidence.mjs collect|report …"); process.exit(2);
}
