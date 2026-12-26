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
// 5. Whether the scheduled attestation itself is running (#573). The report
//    lists the workflow's scheduled runs and reads what the earlier ones left
//    in their `attestation` artifact. It says when runs are missing from the
//    last 24 h, when the last completed run is overdue, when the run list
//    could not be read, when the earlier run left no attestation.json or
//    evidence.json, and when several attestations in a row got no answer. It
//    keeps the time of the last attempt apart from the time of the last
//    observation that did get an answer. All of this is seen from inside the
//    workflow: when no run starts at all, nothing here reports it; the
//    `schedule` subcommand is the same check for another trigger to run.
//
// 6. Whether the release stayed (#548): a verified release followed within
//    30 minutes by an unidentified release or another commit is
//    `release-displaced`, and with --second-publisher the commits' check
//    runs are read for another publisher's production builds.
//
// 7. Whether the published ranking is right (#759): with --ranking-journey,
//    the verdict of evaluateJourney() (worker/lib/reliability/ranking-journey.js)
//    is read. A hold, an unusable file, or a verdict about another revision
//    than the one served is a finding, and ends the report with exit 1.
//
// 8. Whether `main` is still protected as agreed (#549): with --branch-policy,
//    what the GitHub API reports for the branch is compared with
//    docs/branch-policy.json. Read-only; it changes no setting.
//
//   node scripts/release-evidence.mjs collect --repo o/n [--workflow deploy.yml] [--branch main]
//        [--limit 50] --dir records --report fetch-report.json
//   node scripts/release-evidence.mjs report --attestation attestation.json --ledger ledger.json
//        --fetch-report fetch-report.json [--base https://…] [--repo o/n] [--out evidence.json]
//        [--max-age-hours 2] [--max-skew-minutes 5] [--history 30] [--fail-on code,code]
//        [--run-id <the run the report is in; default $GITHUB_RUN_ID>] [--second-publisher]
//        [--branch-policy] [--ranking-journey <verdict.json>]
//   node scripts/release-evidence.mjs schedule --repo o/n [--workflow attest.yml] [--branch main]
//        [--fail-on overdue,gap,unknown,not-observed] [--max-gap-intervals 3] [--every-hours 1] [--out schedule.json]
//
// Read-only. `collect` needs `actions: read`; `report` makes public GETs,
// lists workflow runs and, with --repo, downloads earlier `attestation`
// artifacts; with --second-publisher it also reads the check runs of the
// served commits (`checks: read`, #548). `schedule` only lists runs (#573). Every function below takes its fetch or API injected, so
// test/release-evidence.mjs drives each state offline.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { consecutiveUnverified, publicationOrder, recordKey, timeMs } from "./release-record.mjs";
import { readWorker } from "./attest.mjs";
import { compare as compareBranchPolicy, readPolicy } from "./branch-policy.mjs";

export const FETCH_STATES = ["present", "absent", "expired", "unreadable", "mismatched", "permission-denied", "rate-limited", "not-found", "fetch-failed"];
export const KNOWN_GAPS = new Set(["absent", "expired"]);
export const READ_FAILURES = new Set(["unreadable", "mismatched", "permission-denied", "rate-limited", "not-found", "fetch-failed"]);
const VERIFIED = new Set(["published-verified", "verify-rerun-passed"]);
// Run conclusions that cannot go with a record that ended verified (#585).
const RUN_FAILED = new Set(["failure", "cancelled", "timed_out"]);
// The findings about the scheduled attestation itself (#573), which `report
// --fail-on` can turn into a failing step. A finding of severity `info` never
// fails it.
export const FAIL_ON = ["schedule-unknown", "schedule-not-observed", "schedule-overdue", "schedule-gap", "attestation-unreachable-repeated", "evidence-missing", "evidence-unread"];
const SHA = /^[0-9a-f]{7,40}$/i;

// ---------------------------------------------------------------- time
// A time the report compares is an ISO-8601 date-time with a zone (#586):
// `2026-12-10T11:30:00Z`, with optional fractional seconds, or with a
// `+hh:mm`/`-hh:mm` offset. `Date.parse` alone also takes a time with no zone
// (read in the runner's local zone), RFC-2822 strings, and impossible dates
// such as 30 February (rolled over into March); none of those is a time here.
// Returns epoch milliseconds, or null.
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
export function isoTimeMs(t) {
  if (typeof t !== "string") return null;
  const m = ISO_TIME.exec(t);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > days || h > 23 || mi > 59 || s > 59) return null;
  if (m[9] != null && (Number(m[9]) > 23 || Number(m[10]) > 59)) return null;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${(m[7] ?? "").slice(0, 4)}${m[8]}`);
  return Number.isFinite(ms) ? ms : null;
}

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
//   conclusion   when the listing states one. A run listed `failure`,
//                `cancelled` or `timed_out` whose record says it ended
//                verified (`published-verified`, `verify-rerun-passed`) is
//                not that record's run: the record is about something that
//                did not end the way the run did. A run still in progress
//                (no conclusion) is not compared.
// `verify.expected_release` is not compared here: a smoke record for another
// commit is something a run can legitimately record (the release is then
// published-unverified), and the ledger already refuses to count it (#553).
// `component` (S20): which publisher's record a workflow leaves. A deploy.yml
// run writes a Worker record (`component` absent or "worker"), a pages.yml run
// a Pages record. A record of the other component is not that run's record.
export function recordMismatch(run, rec, { component = null } = {}) {
  const out = [];
  const differ = (field, listed, record) => out.push({ field, listed, record: record ?? null });
  if (String(rec.run?.id ?? "") !== String(run.id)) differ("run.id", run.id, rec.run?.id);
  if (run.run_attempt != null && (rec.run?.attempt == null || Number(rec.run.attempt) !== Number(run.run_attempt))) differ("run.attempt", run.run_attempt, rec.run?.attempt);
  const namesItsOwn = run.event === "workflow_dispatch" && rec.run?.verify_only === true;
  if (run.head_sha != null && !namesItsOwn && String(rec.commit).toLowerCase() !== String(run.head_sha).toLowerCase()) differ("commit", run.head_sha, rec.commit);
  if (RUN_FAILED.has(run.conclusion) && VERIFIED.has(rec.end_state)) differ("conclusion", run.conclusion, rec.end_state);
  if (component && (rec.component ?? "worker") !== component) differ("component", component, rec.component ?? "worker");
  return out;
}

// What each publishing workflow leaves behind (S20). pages.yml names its
// artifact and file differently from deploy.yml, so a collector that only
// knew `release-record` read no Pages record at all. A workflow not listed
// here keeps the deploy.yml names and is not checked for a component.
export const RECORD_SOURCES = {
  "deploy.yml": { component: "worker", artifact: "release-record", file: "release-record.json" },
  "pages.yml": { component: "pages", artifact: "pages-release-record", file: "pages-release-record.json" },
};

// api(path) → { status, headers, json?, body? } | { error }
// download(artifact) → { status, headers, bytes } | { error }
// Were the records behind the newest runs found too? A report written before
// `older` existed says nothing about it and keeps its former meaning.
export const olderKnown = (report) => !report?.older || ["ok", "not-needed"].includes(report.older.state);

export async function collectRecords({ api, download, repo, workflow = "deploy.yml", branch = "main", limit = 50, olderLimit = 20, olderMax = 100, at = new Date().toISOString() }) {
  const source = RECORD_SOURCES[workflow] ?? { component: null, artifact: "release-record", file: "release-record.json" };
  const report = { schema: 1, repo, workflow, component: source.component, branch, collected_at: at, listing: null, listing_detail: null, older: null, runs: [], counts: {} };
  const records = [];
  const list = await api(`/repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&per_page=${limit}`);
  report.listing = classifyHttp(list);
  if (report.listing !== "ok") {
    report.listing_detail = list.error ?? `HTTP ${list.status}`;
    return { report: finishCounts(report), records };
  }
  const listed = list.json?.workflow_runs ?? [];
  const read = async (run, known = null) => {
    const row = { run_id: run.id, run_attempt: run.run_attempt ?? null, head_sha: run.head_sha, event: run.event,
                  conclusion: run.conclusion ?? run.status ?? null, created_at: run.created_at, updated_at: run.updated_at ?? null, state: null, detail: null };
    report.runs.push(row);
    const arts = known ? { status: 200, json: { artifacts: known } } : (await api(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`)) ?? { error: "API returned nothing" };
    const ac = classifyHttp(arts);
    if (ac !== "ok") { row.state = ac === "expired" ? "fetch-failed" : ac; row.detail = arts.error ?? `artifact list: HTTP ${arts.status}`; return; }
    const named = (arts.json?.artifacts ?? []).filter((a) => a.name === source.artifact)
      .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
    if (!named.length) { row.state = "absent"; row.detail = `the run uploaded no ${source.artifact} artifact`; return; }
    const live = named.find((a) => !a.expired);
    if (!live) { row.state = "expired"; row.detail = `expired at ${named[0].expires_at ?? "unknown"}`; row.artifact_id = named[0].id; return; }
    row.artifact_id = live.id; row.expires_at = live.expires_at ?? null;
    const d = (await download(live)) ?? { error: "downloader returned nothing" };
    const dc = classifyHttp(d);
    if (dc !== "ok") { row.state = dc; row.detail = d.error ?? `download: HTTP ${d.status}`; return; }
    let rec = null;
    try {
      const raw = d.json ?? JSON.parse(String(readZipEntry(d.bytes, source.file) ?? ""));
      rec = raw && raw.schema === 1 && raw.commit && raw.end_state ? raw : null;
      if (!rec) row.detail = `${source.file} is not a schema-1 record`;
    } catch (e) { row.detail = e.message; }
    if (!rec) { row.state = "unreadable"; return; }
    // Not this run's record (#585): left out of the ledger, and a read failure.
    const differs = recordMismatch(run, rec, { component: source.component });
    if (differs.length) {
      const shown = (d, v) => (v == null ? "none" : d.field === "commit" ? String(v).slice(0, 12) : String(v));
      row.state = "mismatched"; row.mismatch = differs.map((d) => d.field);
      row.detail = differs.map((d) => `${d.field}: listed ${shown(d, d.listed)}, record says ${shown(d, d.record)}`).join("; ");
      return;
    }
    row.state = "present"; row.end_state = rec.end_state;
    records.push(rec);
  };
  for (const run of listed) await read(run);
  report.older = listed.length < limit ? { state: "not-needed", unread: [] } : await olderRecords();
  return { report: finishCounts(report), records };

  // A full window hides older runs, and cancelled runs fill it: on 2026-12-25
  // 49 of 50 deploys were superseded, and the run that published production
  // was outside (#585). Artifacts are listed by name across all runs, so the
  // older records are found without reading every cancelled run. The newest
  // `olderLimit` are read, and then as many as it takes to reach a verified
  // release: a refused or superseded deploy leaves a record too, so a long hold
  // would push the release in production past any fixed number. `olderMax` ends
  // the search; the records not read are named in `unread`, by commit.
  async function olderRecords() {
    const seen = new Set(listed.map((r) => r.id)), byRun = new Map();
    for (let page = 1; ; page++) {
      const res = (await api(`/repos/${repo}/actions/artifacts?name=${encodeURIComponent(source.artifact)}&per_page=100&page=${page}`)) ?? { error: "API returned nothing" };
      const state = classifyHttp(res);
      if (state !== "ok") return { state, detail: res.error ?? `artifacts by name: HTTP ${res.status}`, unread: [] };
      const got = res.json?.artifacts ?? [];
      for (const a of got) {
        const w = a.workflow_run;
        if (!w || seen.has(w.id) || w.head_branch !== branch) continue;
        if (!byRun.has(w.id)) byRun.set(w.id, []);
        byRun.get(w.id).push(a);
      }
      if (got.length < 100) break;
      if (page === 20) return { state: "too-many", detail: "more than 2000 records by that name", unread: [] };
    }
    const unread = []; let taken = 0;
    for (const [id, arts] of [...byRun].sort(([a], [b]) => b - a)) {
      if (taken >= olderMax || (taken >= olderLimit && records.some((r) => r.end_state === "published-verified"))) { unread.push({ run_id: id, head_sha: arts[0].workflow_run.head_sha ?? null }); continue; }
      const one = (await api(`/repos/${repo}/actions/runs/${id}`)) ?? { error: "API returned nothing" };
      const state = classifyHttp(one);
      if (state !== "ok") return { state, detail: `run ${id}: ${one.error ?? `HTTP ${one.status}`}`, unread: [] };
      if (one.json?.path !== `.github/workflows/${workflow}`) continue;   // another workflow's artifact of the same name
      taken++; await read(one.json, arts);
    }
    return { state: "ok", unread };
  }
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
  return { state: "stamped", sha: r.sha, version_id: r.version_id ?? null };
}

// ---------------------------------------------------------------- a second publisher (#548)
// Workers Builds (Cloudflare's Git integration) reports each build as a check
// run on the commit, named "Workers Builds: <project>" (app
// `cloudflare-workers-and-pages`). A production build's summary names the
// version it uploaded ("Version ID: <uuid>"); a branch build's names a
// "Preview URL" (or alias) and changes nothing in production. Read with the
// same REST helper as the run lists: `checks: read` for a private repository
// or a token with explicit permissions.
// api(path) → { status, headers, json?, body? } | { error }
export async function readCheckRuns({ api, repo, sha }) {
  const r = (await api(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`)) ?? { error: "API returned nothing" };
  const state = classifyHttp(r);
  if (state !== "ok") return { commit: sha, state: state === "expired" ? "fetch-failed" : state, detail: r.error ?? `HTTP ${r.status}`, check_runs: [] };
  if (!Array.isArray(r.json?.check_runs)) return { commit: sha, state: "fetch-failed", detail: "the answer is not a list of check runs", check_runs: [] };
  // One page of 100 is read. A commit with more check runs than that could
  // hold a production build on a later page: not known, never clean.
  const total = r.json.total_count;
  if (Number.isInteger(total) && total > r.json.check_runs.length)
    return { commit: sha, state: "incomplete", detail: `${total} check runs, ${r.json.check_runs.length} read`, check_runs: [] };
  return { commit: sha, state: "ok", detail: null, check_runs: r.json.check_runs };
}
const SECOND_PUBLISHER = /^Workers Builds\b/i;
const VERSION_ID = /Version ID:\s*`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PREVIEW = /Preview (URL|Alias)/i;
// The production builds among a commit's check runs. A build counts while it
// runs and when it succeeded; a failed, cancelled or skipped one published
// nothing. `displaced` says whether it finished after the Actions upload of
// that commit finished (`uploadFinishedAt`): `null` when either time is not
// known, or it has not finished.
export function secondPublisherBuilds(checkRuns = [], { uploadFinishedAt = null } = {}) {
  const up = isoTimeMs(uploadFinishedAt);
  return checkRuns
    .filter((c) => SECOND_PUBLISHER.test(String(c?.name ?? "")) || c?.app?.slug === "cloudflare-workers-and-pages")
    .map((c) => ({ c, text: `${c.output?.title ?? ""}\n${c.output?.summary ?? ""}\n${c.output?.text ?? ""}` }))
    .filter(({ c, text }) => !PREVIEW.test(text) && (c.conclusion == null || c.conclusion === "success"))
    .map(({ c, text }) => {
      const done = isoTimeMs(c.completed_at);
      return { name: String(c.name ?? "(no name)"), status: c.status ?? null, conclusion: c.conclusion ?? null, version_id: text.match(VERSION_ID)?.[1]?.toLowerCase() ?? null,
               started_at: c.started_at ?? null, completed_at: c.completed_at ?? null, html_url: c.html_url ?? null,
               displaced: done == null || up == null ? null : done > up };
    });
}
// The reads the report makes: each commit once, with the Actions upload of
// that commit from the ledger (its newest published entry).
export async function readSecondPublisher({ api, repo, commits = [], ledger = null }) {
  const reads = [];
  // A commit that is not a full SHA cannot be looked up exactly: it is
  // reported unread (`unknown`), not skipped.
  for (const c of [...new Set(commits.filter((c) => typeof c === "string" && c !== "" && !/^[0-9a-f]{40}$/i.test(c)))])
    reads.push({ commit: c, state: "not-a-full-sha", detail: "a full 40-character commit is needed to read its check runs", upload_finished_at: null, builds: [] });
  for (const sha of [...new Set(commits.filter((c) => typeof c === "string" && /^[0-9a-f]{40}$/i.test(c)).map((c) => c.toLowerCase()))]) {
    const r = await readCheckRuns({ api, repo, sha });
    const upload = (ledger?.entries ?? []).filter((e) => String(e.commit).toLowerCase() === sha && isoTimeMs(e.published_at) != null)
      .sort((a, b) => isoTimeMs(b.published_at) - isoTimeMs(a.published_at))[0] ?? null;
    reads.push({ commit: sha, state: r.state, detail: r.detail, upload_finished_at: upload?.published_at ?? null,
                 builds: r.state === "ok" ? secondPublisherBuilds(r.check_runs, { uploadFinishedAt: upload?.published_at ?? null }) : [] });
  }
  return { reads };
}

// ---------------------------------------------------------------- branch policy (#549)
// The two reads scripts/branch-policy.mjs compares with the recorded policy.
// `rules/branches/{b}` needs no more than read access. A failed read is passed
// on as an error body, which `compare` reports as `unknown`, never as matching.
export async function readBranchPolicy({ api, repo, policy, branch = policy?.branch ?? "main" }) {
  const read = async (p) => {
    const r = (await api(p)) ?? { error: "API returned nothing" };
    if (classifyHttp(r) === "ok" && r.json != null) return r.json;
    return { status: String(r.status ?? "no answer"), message: r.error ?? (classifyHttp(r) === "ok" ? "the answer is not JSON" : `HTTP ${r.status}`) };
  };
  const b = encodeURIComponent(branch);
  const [branchJson, rules] = await Promise.all([read(`/repos/${repo}/branches/${b}`), read(`/repos/${repo}/rules/branches/${b}?per_page=100`)]);
  return { branch, findings: compareBranchPolicy({ policy, branch: branchJson, rules }) };
}

// ---------------------------------------------------------------- workflow observations
const hoursBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 3600e3;
const tenth = (h) => Math.round(h * 10) / 10;
// A listed run that finished. Fixtures that state a conclusion and no status
// are finished runs too.
const isCompleted = (r) => r.status === "completed" || (r.status == null && r.conclusion != null);
const newestFirst = (a, b) => String(b.created_at).localeCompare(String(a.created_at));
// Scheduled attestation on the default branch: GitHub only runs `schedule`
// for workflows on the default branch, so until attest.yml is on main every
// run is a pull_request fixture run and nothing is attested.
//
// Three more readings of the same list (#573):
//   - expected runs. 24 h of slots, or the slots since the first scheduled run
//     in the list when that is later: slots from before the schedule existed
//     are not expected.
//   - the longest gap between two consecutive scheduled runs that reaches into
//     the 24 h window, or between the newest one and `now`.
//   - the last *completed* run other than the one this report runs in
//     (`currentRunId`). The newest listed run is usually that run itself, in
//     progress, which says nothing about the runs before it. `overdue` is set
//     when that completed run is more than `maxGapIntervals` intervals old.
//
// Times are checked first (#573). A run whose `created_at` is not an ISO time
// with a zone, or lies more than `maxSkewMinutes` after `now`, is left out of
// every count and listed in `invalid_runs`; the report says so as
// `schedule-unknown`, since a run the list cannot place in time may be one
// that fired or one that did not. A `now` that is not a time leaves nothing to
// count against: `observed: null`, with the reason.
//
// An hourly run is one GitHub's schedule started, or one the outside scheduler
// started with `hourly: true` (#573): attest.yml gives that run this title. A
// manual run has another title and is never counted.
export const HOURLY_TITLE = "Hourly attestation (outside scheduler)";
export const isHourlyRun = (r) => r?.event === "schedule" || (r?.event === "workflow_dispatch" && r.display_title === HOURLY_TITLE);
export function observeSchedule(runs = [], { branch = "main", now = new Date().toISOString(), expectEveryHours = 1, currentRunId = null, maxGapIntervals = 3, maxSkewMinutes = 5 } = {}) {
  const nowMs = isoTimeMs(now);
  const onBranch = runs.filter((r) => isHourlyRun(r) && r.head_branch === branch);
  if (nowMs == null) return { observed: null, branch, total_runs: runs.length, scheduled_runs: onBranch.length, invalid_runs: [],
    reason: `the report time ${JSON.stringify(now ?? null)} is not a time, so the scheduled runs cannot be placed against it` };
  const skewMs = (Number.isFinite(maxSkewMinutes) && maxSkewMinutes >= 0 ? maxSkewMinutes : 0) * 60e3;
  const invalid = [];
  const timed = onBranch.filter((r) => {
    const t = isoTimeMs(r.created_at);
    if (t == null) { invalid.push({ id: r.id ?? null, created_at: r.created_at ?? null, problem: "not a time" }); return false; }
    if (t > nowMs + skewMs) { invalid.push({ id: r.id ?? null, created_at: r.created_at, problem: `${tenth((t - nowMs) / 3600e3)} h after the report time` }); return false; }
    return true;
  });
  const at = (r) => isoTimeMs(r.created_at);
  const ago = (ms) => (nowMs - ms) / 3600e3;
  const sched = timed.sort((a, b) => at(b) - at(a));
  const last = sched[0] ?? null, first = sched[sched.length - 1] ?? null;
  const day = sched.filter((r) => ago(at(r)) <= 24);
  const windowHours = first ? Math.min(24, Math.max(0, ago(at(first)))) : 0;
  const out = { observed: !!last, branch, total_runs: runs.length, scheduled_runs: sched.length,
                last_run_at: last?.created_at ?? null, last_conclusion: last?.conclusion ?? null,
                last_run_url: last?.html_url ?? null, runs_last_24h: day.length,
                outside_runs_last_24h: day.filter((r) => r.event !== "schedule").length,
                expected_last_24h: Math.floor(windowHours / expectEveryHours), invalid_runs: invalid };
  if (!last) {
    out.reason = invalid.length
      ? `no scheduled run on ${branch} with a usable time: ${invalid.length} scheduled run(s) whose created_at is not a time or lies ahead of the report time`
      : runs.length
        ? `no scheduled run on ${branch}: ${runs.length} run(s), all ${[...new Set(runs.map((r) => r.event))].join("/")}; the workflow is not on the default branch or its schedule is disabled`
        : `no run of the attestation workflow at all on ${branch}`;
    return out;
  }
  out.first_scheduled_at = first.created_at;
  out.window_hours = tenth(windowHours);
  // Gaps: the run just before the window (if any), the runs in it, then now.
  const before = sched.find((r) => ago(at(r)) > 24) ?? null;
  const points = [...(before ? [before] : []), ...[...day].reverse()].map((r) => ({ ms: at(r), shown: r.created_at }));
  points.push({ ms: nowMs, shown: now });
  let gap = { hours: 0, from: null, to: null };
  for (let i = 1; i < points.length; i++) {
    const h = (points[i].ms - points[i - 1].ms) / 3600e3;
    if (h > gap.hours) gap = { hours: h, from: points[i - 1].shown, to: i === points.length - 1 ? null : points[i].shown };
  }
  // `longest_gap_to` is null when the gap runs up to `now`.
  out.longest_gap_hours = tenth(gap.hours); out.longest_gap_from = gap.from; out.longest_gap_to = gap.to;
  out.max_gap_hours = maxGapIntervals * expectEveryHours;
  // The last completed run that is not this one.
  const others = sched.filter((r) => currentRunId == null || String(r.id ?? "") !== String(currentRunId));
  const done = others.find(isCompleted) ?? null;
  out.last_completed_at = done?.created_at ?? null; out.last_completed_conclusion = done?.conclusion ?? null;
  out.last_completed_url = done?.html_url ?? null;
  const ref = done ?? others[0] ?? null;
  out.overdue = !!ref && ago(at(ref)) > out.max_gap_hours;
  if (out.overdue) out.reason = `last ${done ? "completed " : ""}scheduled run ${ref.created_at}${done ? "" : ` (${ref.status ?? "not completed"})`} is ${ago(at(ref)).toFixed(1)} h old`;
  return out;
}

// The scheduled runs of the attestation workflow, as the report reads them.
// A list that could not be read is a result of its own (`listing`), so the
// report can say "unknown" instead of saying nothing (#573). With no
// scheduled run at all, the unfiltered list says what did run.
// api(path) → { status, headers, json?, body? } | { error }
export async function listScheduledRuns({ api, repo, workflow = "attest.yml", branch = "main", limit = 100 }) {
  const q = `/repos/${repo}/actions/workflows/${workflow}/runs`;
  const read = async (query) => {
    const r = (await api(`${q}?${query}`)) ?? { error: "API returned nothing" };
    const state = classifyHttp(r);
    if (state !== "ok") return { listing: state === "expired" ? "fetch-failed" : state, listing_detail: r.error ?? `HTTP ${r.status}`, runs: [] };
    if (!Array.isArray(r.json?.workflow_runs)) return { listing: "fetch-failed", listing_detail: "the run list is not a list of workflow runs", runs: [] };
    return { listing: "ok", listing_detail: null, runs: r.json.workflow_runs };
  };
  const sched = await read(`branch=${encodeURIComponent(branch)}&event=schedule&per_page=${limit}`);
  if (sched.listing !== "ok") return { workflow, branch, ...sched };
  // The runs the outside scheduler started. If they cannot be read, the counts
  // would be too low, so the whole list is unread.
  const manual = await read(`branch=${encodeURIComponent(branch)}&event=workflow_dispatch&per_page=${limit}`);
  if (manual.listing !== "ok") return { workflow, branch, ...manual };
  const runs = [...sched.runs, ...manual.runs.filter((r) => r.event === "workflow_dispatch" && isHourlyRun(r))];
  if (runs.length) return { workflow, branch, ...sched, runs };
  return { workflow, branch, ...(await read(`per_page=${limit}`)) };
}
const shownValue = (v) => (typeof v === "string" ? JSON.stringify(v) : String(v));

// The findings about the schedule itself (#573), from `scheduleObservation`:
// used by the report and by the `schedule` subcommand alike. A run list that
// could not be read is said, not skipped; so is a run the list cannot place
// in time. Runs missing from the window are always stated: `attention` when a
// gap is longer than the allowed intervals or fewer than half the expected
// runs happened, `info` for a smaller shortfall.
export function scheduleFindings(schedule) {
  const out = [];
  const add = (code, severity, message) => out.push({ code, severity, message });
  if (!schedule) return out;
  if (schedule.listing && schedule.listing !== "ok") { add("schedule-unknown", "unknown", `${schedule.reason}: whether the schedule is firing is not known`); return out; }
  if (schedule.observed === null) { add("schedule-unknown", "unknown", `${schedule.reason}: whether the schedule is firing is not known`); return out; }
  const bad = schedule.invalid_runs ?? [];
  if (bad.length) add("schedule-unknown", "unknown",
    `${bad.length} scheduled run(s) cannot be placed in time and are left out of the counts: `
    + bad.slice(0, 5).map((r) => `run ${r.id ?? "(no id)"} created_at ${String(JSON.stringify(r.created_at ?? null)).slice(0, 40)} (${r.problem})`).join("; ")
    + `${bad.length > 5 ? "; …" : ""}: whether the schedule fired then is not known`);
  if (!schedule.observed) { add("schedule-not-observed", "unknown", schedule.reason); return out; }
  if (schedule.overdue) add("schedule-overdue", "attention", `${schedule.reason} (allowed ${schedule.max_gap_hours} h)`);
  const short = schedule.runs_last_24h < schedule.expected_last_24h, long = schedule.longest_gap_hours > schedule.max_gap_hours;
  if (short || long) add("schedule-gap", long || schedule.runs_last_24h * 2 < schedule.expected_last_24h ? "attention" : "info",
    `${schedule.runs_last_24h} of ${schedule.expected_last_24h} expected scheduled run(s) in the last ${schedule.window_hours} h; `
    + `longest gap ${schedule.longest_gap_hours} h (${schedule.longest_gap_from} to ${schedule.longest_gap_to ?? "now"}, allowed ${schedule.max_gap_hours} h)`);
  return out;
}

// The schedule observation from that list: `observeSchedule`, or a statement
// that the list is unread.
export function scheduleObservation(listed, opts = {}) {
  if (!listed) return null;
  if (listed.listing !== "ok") return { observed: null, branch: opts.branch ?? listed.branch ?? "main", listing: listed.listing, listing_detail: listed.listing_detail ?? null,
    reason: `the attestation workflow's runs could not be listed (${listed.listing_detail ?? listed.listing})` };
  return { ...observeSchedule(listed.runs, opts), listing: "ok" };
}

// What earlier scheduled runs observed (#573): the `attestation` artifact of
// the completed scheduled runs before this one, newest first. Each row says
// what happened to the artifact (`fetch_state`, as for release records), and
// whether it holds an attestation.json with a state and an evidence.json.
// Reading stops at the first run whose attestation got an answer (a state
// other than `unreachable`): that is the last good observation, and nothing
// older is needed. `limit` bounds the walk when there is none.
// download(artifact) → { status, headers, bytes } | { error }
export async function collectAttestations({ api, download, repo, runs = [], branch = "main", currentRunId = null, limit = 30 }) {
  const out = { schema: 1, artifact: "attestation", runs: [], stopped: "end" };
  const done = runs.filter((r) => isHourlyRun(r) && r.head_branch === branch && isCompleted(r) && String(r.id ?? "") !== String(currentRunId ?? "")).sort(newestFirst);
  for (const run of done) {
    if (out.runs.length >= limit) { out.stopped = "limit"; break; }
    const row = { run_id: run.id, run_attempt: run.run_attempt ?? null, created_at: run.created_at, conclusion: run.conclusion ?? null,
                  fetch_state: null, detail: null, attestation: false, evidence: false, state: null, checked_at: null };
    out.runs.push(row);
    const arts = (await api(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`)) ?? { error: "API returned nothing" };
    const ac = classifyHttp(arts);
    if (ac !== "ok") { row.fetch_state = ac === "expired" ? "fetch-failed" : ac; row.detail = arts.error ?? `artifact list: HTTP ${arts.status}`; continue; }
    const named = (arts.json?.artifacts ?? []).filter((a) => a.name === out.artifact).sort(newestFirst);
    if (!named.length) { row.fetch_state = "absent"; row.detail = `the run uploaded no ${out.artifact} artifact`; continue; }
    const live = named.find((a) => !a.expired);
    if (!live) { row.fetch_state = "expired"; row.detail = `expired at ${named[0].expires_at ?? "unknown"}`; continue; }
    const d = (await download(live)) ?? { error: "downloader returned nothing" };
    const dc = classifyHttp(d);
    if (dc !== "ok") { row.fetch_state = dc; row.detail = d.error ?? `download: HTTP ${d.status}`; continue; }
    const json = (name) => { const b = readZipEntry(d.bytes, name); if (b == null) return undefined; try { return JSON.parse(String(b)); } catch { return null; } };
    let a, e;
    try { a = json("attestation.json"); e = json("evidence.json"); } catch (err) { row.fetch_state = "unreadable"; row.detail = err.message; continue; }
    row.fetch_state = "present";
    row.attestation = !!a && typeof a === "object" && typeof a.state === "string" && a.state !== "";
    row.evidence = !!e && typeof e === "object";
    const lacks = (name, v, okay) => (okay ? null : v === undefined ? `no ${name}` : `${name} is not ${name === "attestation.json" ? "an attestation" : "a JSON object"}`);
    row.detail = [lacks("attestation.json", a, row.attestation), lacks("evidence.json", e, row.evidence)].filter(Boolean).join("; ") || null;
    if (row.attestation) {
      row.state = a.state; row.checked_at = typeof a.checked_at === "string" ? a.checked_at : null;
      // A `checked_at` that is not an ISO time with a zone is kept as written
      // and marked; the report then places the observation by the run's own
      // `created_at` and says so (#573). What each endpoint named is kept for
      // the displacement check (#548).
      if (a.checked_at != null && isoTimeMs(a.checked_at) == null) row.checked_at_invalid = true;
      row.worker = typeof a.worker?.sha === "string" ? a.worker.sha : null;
      row.site = typeof a.site?.sha === "string" ? a.site.sha : null;
      if (a.observation && typeof a.observation === "object") row.observation = a.observation;
      if (a.state !== "unreachable") { out.stopped = "good-observation"; break; }
    }
  }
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

// ---------------------------------------------------------------- ranking journey
// The findings of a seeded ranking journey (#759). `verdict` is undefined when
// no journey was asked for, which adds nothing and is shown as "not run".
// null, or a file that does not hold one consistent verdict, is `unknown`:
// it is never read as a pass.
export function rankingJourneyFindings(verdict, { servedRevision = null } = {}) {
  if (verdict === undefined) return [];
  const usable = verdict && typeof verdict.pass === "boolean" && Array.isArray(verdict.holds) && Array.isArray(verdict.route_verdicts) && verdict.route_verdicts.length > 0
    && verdict.pass === (verdict.holds.length === 0) && verdict.identities?.observed && verdict.identities?.expected;
  if (!usable) return [{ code: "ranking-journey-unread", severity: "unknown", message: "the ranking journey verdict is missing or not usable, so the published ranking was not checked" }];
  const out = [];
  if (!verdict.pass) {
    const reasons = [...new Set(verdict.holds.map((h) => String(h?.reason)))].sort();
    const release = verdict.holds.some((h) => h?.expected_response?.effect === "hold_release");
    out.push({ code: "ranking-journey-held", severity: "attention", message: `${release ? "hold the release" : "hold publication"}: ${reasons.join(", ")} (docs/ops/semantic-release-hold.md)` });
  }
  const judged = verdict.identities.observed.release_revision ?? null;
  if (!servedRevision || !judged) out.push({ code: "ranking-journey-unmatched", severity: "unknown", message: "the revision of the ranking journey cannot be compared with the one served" });
  else if (judged !== servedRevision) out.push({ code: "ranking-journey-other-revision", severity: "attention", message: `the ranking journey read ${judged.slice(0, 12)}, production serves ${servedRevision.slice(0, 12)}` });
  return out;
}

// ---------------------------------------------------------------- evidence
// The rollback target is the newest verified ledger entry. It is only
// "confirmed" if no deploy run after it went unread: a record that could
// not be fetched may be a newer verified release (a better target) or an
// outcome-uncertain upload (production changed without a record).
// The verdict is `verified` only when the release production serves is itself
// verified (#584); a confirmed rollback target never stands in for that.
export function buildEvidence({ attestation = null, ledger = null, fetchReport = null, records = [], staticId = null, workerId = null,
                                schedule = null, history = null, legacy = null, secondPublisher = null, branchPolicy = null, now = new Date().toISOString(), maxAgeHours = 2, maxSkewMinutes = 5,
                                maxConsecutiveUnreachable = 3, maxConsecutiveUnverified = 2, displacementWindowMinutes = 30,
                                staticPublisher = "worker", pagesFetchReport = null, rankingJourney = undefined }) {
  const findings = [];
  const add = (code, severity, message) => findings.push({ code, severity, message });

  // The limits themselves (#586). The CLI refuses a limit that is not a
  // number, is not finite, or is out of range; a caller of this function gets
  // `evidence-limits-invalid` (unknown) instead, and the limit is treated as
  // one no time can meet: an age limit that is not more than 0 never reads
  // as fresh (`stale`), and a skew budget that is not 0 or more allows no
  // time at all (`future`).
  const ageLimitOk = typeof maxAgeHours === "number" && Number.isFinite(maxAgeHours) && maxAgeHours > 0;
  const skewOk = typeof maxSkewMinutes === "number" && Number.isFinite(maxSkewMinutes) && maxSkewMinutes >= 0;
  const skewMs = skewOk ? maxSkewMinutes * 60e3 : 0;
  if (!ageLimitOk || !skewOk) add("evidence-limits-invalid", "unknown",
    [!ageLimitOk && `max age ${shownValue(maxAgeHours)} is not a number of hours more than 0`,
     !skewOk && `skew budget ${shownValue(maxSkewMinutes)} is not a number of minutes, 0 or more`].filter(Boolean).join("; ")
    + ": no attestation can be judged fresh against it");

  // Production identity and its freshness (#586). `fresh` is stated only for
  // a `checked_at` that is an ISO time with a zone (isoTimeMs), at most
  // `maxSkewMinutes` ahead of `now` and at most `maxAgeHours` behind it.
  // Each comparison has to hold: an age that cannot be computed, or a limit
  // that is not a usable number, is never fresh.
  const at = isoTimeMs(attestation?.checked_at), nowMs = isoTimeMs(now);
  const ageMs = at == null || nowMs == null ? null : nowMs - at, age = ageMs == null ? null : ageMs / 3600e3;
  const production = {
    state: attestation?.state ?? "missing", checked_at: attestation?.checked_at ?? null,
    age_hours: age == null ? null : Math.round(age * 10) / 10,
    freshness: !attestation ? "missing" : ageMs == null ? "invalid" : !(skewOk && ageMs >= -skewMs) ? "future" : !(ageLimitOk && ageMs <= maxAgeHours * 3600e3) ? "stale" : "fresh",
    worker: attestation?.worker?.sha ?? null, site: attestation?.site?.sha ?? null,
  };
  // A settle check (#548) says how long after which deploy run it was made.
  if (attestation?.observation && typeof attestation.observation === "object") production.observation = attestation.observation;
  production.agree = production.worker && production.site
    ? production.worker.startsWith(production.site) || production.site.startsWith(production.worker) : null;
  if (production.freshness === "missing") add("attestation-missing", "unknown", "no attestation: nothing says what production serves");
  else if (production.freshness === "invalid") add("attestation-time-invalid", "unknown", at == null
    ? `attestation checked_at ${String(JSON.stringify(attestation.checked_at ?? null)).slice(0, 80)} is not a time (an ISO-8601 date-time with a zone): nothing says when production was read`
    : `the report time ${JSON.stringify(now)} is not a time (an ISO-8601 date-time with a zone): the attestation's age cannot be computed`);
  else if (production.freshness === "future" && skewOk) add("attestation-time-future", "unknown",
    `attestation checked_at ${attestation.checked_at} is ${-age >= 1 ? `${Math.round(-age * 10) / 10} h` : `${Math.round(-age * 600) / 10} min`} ahead of the report time ${now} (allowed skew ${maxSkewMinutes} min)`);
  else if (production.freshness === "stale" && ageLimitOk) add("attestation-stale", "unknown", `attestation is ${production.age_hours} h old (limit ${maxAgeHours} h)`);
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
    complete: !!fetchReport && fetchReport.listing === "ok" && failed.length === 0 && olderKnown(fetchReport),
  };
  if (!fetchReport) add("records-not-collected", "unknown", "no fetch report: the ledger's inputs are unknown");
  else if (fetchReport.listing !== "ok") add(`records-listing-${fetchReport.listing}`, "unknown", `deploy runs could not be listed (${fetchReport.listing_detail ?? fetchReport.listing}); an empty ledger here means unread, not no releases`);
  else if (!olderKnown(fetchReport)) add(`records-older-${fetchReport.older.state}`, "unknown", `the newest ${runs.length} deploy runs were read, but older release records could not be listed (${fetchReport.older.detail ?? fetchReport.older.state})`);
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

  // Publisher. `unknown` with `unread_runs` is the ledger saying that a run
  // for the served commit left a record that could not be read (#585): who
  // published the commit is then not known, which is not "never published".
  const serving = ledger?.serving ?? null;
  if (serving?.publisher === "unidentified") add("publisher-unidentified", "attention", serving.reason);
  if (serving?.publisher === "unknown" && serving.unread_runs?.length) add("publisher-unknown", "unknown", serving.reason);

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
    // A check dated after the report's clock (#584): a passing check from the
    // future would otherwise stay "the latest check" against every real one
    // made after it. The check that verified the run (`verified_at`, from the
    // ledger entry) and the latest check of its upload (`last_verify`) are
    // both compared; either one ahead of now by more than the skew budget is
    // `unknown`, never verified.
    const entry = (ledger?.entries ?? []).find((e) => e.run_id != null && String(e.run_id) === String(serving.run_id ?? "")) ?? null;
    // A check time that is present but not a strict ISO time with a zone
    // (#586): the ledger orders checks with a lenient parser, so such a time
    // could still rank as "the latest check" while escaping the future-date
    // test below. It is `unknown`, never verified.
    const badTimes = [["the check that verified it", entry?.verified_at], ["the latest check of its upload", recheck?.checked_at]]
      .filter(([, t]) => t != null && t !== "" && isoTimeMs(t) == null);
    if (badTimes.length) add("served-run-check-time-invalid", "unknown",
      `${run} published what production serves, and ${badTimes.map(([what, t]) => `${what} is dated ${JSON.stringify(t)}`).join(" and ")}, `
      + "which is not an ISO time with a zone: when it was checked is not known");
    if (nowMs != null) {
      const ahead = [["the check that verified it", entry?.verified_at], ["the latest check of its upload", recheck?.checked_at]]
        .filter(([, t]) => isoTimeMs(t) != null && isoTimeMs(t) > nowMs + skewMs);
      if (ahead.length) add("served-run-check-future", "unknown",
        `${run} published what production serves, and ${ahead.map(([what, t]) => `${what} is dated ${t}`).join(" and ")}, ahead of the report time ${now} by more than ${skewMs / 60e3} min: `
        + "a check from the future says nothing about the release now");
    }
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
  // (decision A in #585: the /health `version` field, once deployed), the report states what is on record and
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
    // Decision A (#585, 2026-12-16): production names its Worker version id on
    // /health once the version_metadata binding is deployed. With it, the
    // record is matched by version id; without it, by commit as before.
    const servedVid = serving.served_version_id ?? null, vmatch = serving.version_match ?? null;
    const byVersion = vmatch === "matched";
    const several = candidates.length > 1 && !byVersion;
    const since = timeMs(serving.published_at);
    const lastActive = (r) => { const t = [timeMs(r.created_at), timeMs(r.updated_at)].filter((x) => x != null); return t.length ? Math.max(...t) : null; };
    // A version production names and a record carries cannot be another run's
    // unrecorded upload, so with a matched version id no unrecorded run counts.
    const unrecorded = byVersion ? [] : runs.filter((r) => KNOWN_GAPS.has(r.state) && ofCommit(r.head_sha) && (since == null || lastActive(r) == null || lastActive(r) > since));
    servingVersion = {
      // `by-commit`: the one published version of the served commit on
      // record, named by the commit and not read from production.
      // `unverified`: more than one, and nothing says which.
      // `by-version`: production named a version id and a record of the
      // served commit carries it. `unrecorded`: production named a version id
      // no record of that commit carries.
      identity: byVersion ? "by-version" : servedVid ? "unrecorded" : several ? "unverified" : "by-commit", commit: serving.commit,
      run_id: byVersion || (!several && !servedVid) ? serving.run_id ?? null : null,
      version_id: byVersion ? serving.version_id ?? null : servedVid ? servedVid : several ? null : serving.version_id ?? null,
      served_version_id: servedVid, candidates, unrecorded_runs: unrecorded.map((r) => r.run_id),
      // Whether the version id that serves was read and compared with the record's.
      version_identity: byVersion ? "verified" : servedVid ? "unrecorded" : "unverified",
      version_identity_reason: byVersion ? null : servedVid
        ? (vmatch === "other-commit" ? `production names version ${servedVid}, which the ledger records for another commit` : `production names version ${servedVid}, which no release record carries`)
        : "production names no Worker version id yet; owner decision #585 is A (2026-12-16): the version_metadata binding and the /health `version` field are not deployed",
    };
    if (servedVid && !byVersion) {
      if (vmatch === "other-commit") add("served-version-commit-mismatch", "attention",
        `production serves commit ${short(serving.commit)} as Worker version ${servedVid}, but the ledger records that version for another commit: the two stamps disagree`);
      else add("served-version-unrecorded", "attention",
        `production serves Worker version ${servedVid} (commit ${short(serving.commit)}), which no release record names: it was not uploaded by a recorded deploy run`
        + (candidates.length ? ` (on record for that commit: ${candidates.map((c) => c.version_id ?? "no version id").join(", ")})` : ""));
    }
    if (workerId?.state === "stamped" && workerId.version_id && servedVid && workerId.version_id !== servedVid)
      add("worker-version-changed", "attention", `/health named version ${servedVid} to the attestation and ${workerId.version_id} to the report's own read`);
    // The single-version case says so too (#585): the commit is known, the
    // version is the ledger's, and nothing read from production confirms it.
    // `info`: it neither blocks nor gives `verified` (the open decision's C
    // reading); the several-versions case has its own finding above.
    if (!several && !servedVid) add("served-version-identity-unverified", "info",
      `production names commit ${short(serving.commit)} and no Worker version id, so version identity is unverified: `
      + `${serving.version_id ? `version ${serving.version_id}` : "a version with no id on record"} (run ${serving.run_id ?? "(no run id)"}) is the ledger's one published version of that commit, known by commit only `
      + "(owner decision #585: A, not deployed yet)");
    if (several && !servedVid) {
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

  // The static release, judged on its own record (S20). Before the Pages
  // cutover the Worker's assets serve /release.json, so the Worker run above
  // is also the static release. After it (#81, #570) Pages serves the static
  // stamp: its release is the pages.yml entry for that commit, and it is
  // verified only by its own record. A verified Worker release of the same
  // commit says nothing about it (the #584 rule, per component), and a Pages
  // release that failed, or whose latest check failed, is never `verified`.
  // Pages checks run against the deployment's pages.dev URLs, not the
  // production host, so the binding is the deployment id on the record; what
  // production names is the commit only, and that is stated (`info`).
  let staticRelease = null, staticVerified = true;
  const staticPubOk = staticPublisher === "worker" || staticPublisher === "pages";
  // The ledger's publisher answer was computed for one topology; a report
  // declaring another would judge the static stamp against the wrong ledger.
  const ledgerStatic = serving?.static_publisher ?? "worker";
  if (staticPubOk && serving && ledgerStatic !== staticPublisher) add("static-publisher-inconsistent", "unknown",
    `the ledger identified the publisher with static publisher "${ledgerStatic}", and this report declares "${staticPublisher}": rebuild the ledger with the same --static-publisher`);
  if (!staticPubOk) {
    staticVerified = false;
    add("static-publisher-invalid", "unknown", `static publisher ${shownValue(staticPublisher)} is not "worker" or "pages": who serves /release.json is not declared`);
  } else if (staticPublisher === "pages") {
    staticVerified = false;
    const pruns = pagesFetchReport?.runs ?? [];
    const pfailed = pruns.filter((r) => READ_FAILURES.has(r.state));
    const pcomplete = !!pagesFetchReport && pagesFetchReport.listing === "ok" && pfailed.length === 0;
    if (!pagesFetchReport) add("static-records-not-collected", "unknown", "no Pages fetch report: the Pages ledger's inputs (pages.yml release records) are unknown");
    else if (pagesFetchReport.listing !== "ok") add(`static-records-listing-${pagesFetchReport.listing}`, "unknown", `Pages runs could not be listed (${pagesFetchReport.listing_detail ?? pagesFetchReport.listing}); an empty Pages ledger here means unread, not no releases`);
    for (const st of READ_FAILURES) { const n = pruns.filter((r) => r.state === st); if (n.length) add(`static-records-${st}`, "unknown",
      `${n.length} Pages run(s) with release-record ${st}: ${n.map((r) => `run ${r.run_id}${r.detail ? ` (${r.detail})` : ""}`).join("; ")}`); }
    const pl = ledger?.pages ?? null, st = serving?.static ?? null;
    const ptarget = pl?.rollback_target ?? null;
    staticRelease = { publisher: "pages", run_id: st?.run_id ?? null, commit: st?.commit ?? null, end_state: st?.end_state ?? null,
      deployment_id: st?.deployment_id ?? null, published_at: st?.published_at ?? null, is_current: st?.is_current ?? null, verified: false,
      records: { listing: pagesFetchReport ? pagesFetchReport.listing : "missing", runs: pruns.length, read_failures: pfailed.length, complete: pcomplete },
      rollback_target: ptarget ? { commit: ptarget.commit, deployment_id: ptarget.deployment_id ?? null, run_id: ptarget.run_id ?? null, verified_at: ptarget.verified_at ?? null } : null,
      deployment_identity: "unverified" };
    if (serving?.publisher === "github-actions" && st) {
      const run = `Pages run ${st.run_id ?? "(no run id)"} (${String(st.commit).slice(0, 12)}${st.deployment_id ? `, deployment ${st.deployment_id}` : ""})`;
      const lv = st.last_verify, failing = lv?.ok === false && lv.failing_checks?.length ? `; failing checks: ${lv.failing_checks.join(", ")}` : "";
      if (!st.end_state) add("static-run-unverified", "unknown", `${run} published the static site production serves and has no end state on record`);
      else if (!VERIFIED.has(st.end_state)) add("static-run-unverified", "attention", `${run} published the static site production serves and ended ${st.end_state}: the static release is not verified${failing}`);
      else if (st.verification_gap) add("static-run-unverified", "attention", `${run} published the static site production serves and its record says ${st.end_state}, but that does not count for its upload: ${st.verification_gap}`);
      else if (lv?.ok === false) add("static-run-reverify-failed", lv.unreachable ? "unknown" : "attention",
        `${run} ended ${st.end_state}, but the latest check of it, ${lv.checked_at} by run ${lv.run_id ?? "(no run id)"}, ${lv.unreachable ? "got no answer" : "failed"}${failing}`);
      const ownVerified = (e) => VERIFIED.has(e?.end_state) && !e.verification_gap && e.last_verify?.ok !== false;
      const ofCommit = (pl?.entries ?? []).filter((e) => same(String(e.commit).toLowerCase(), String(st.commit).toLowerCase()));
      if (ofCommit.length > 1) {
        const all = ofCommit.every(ownVerified);
        add("static-deployment-unverified", all ? "info" : "unknown", `${ofCommit.length} Pages deployments of ${String(st.commit).slice(0, 12)} are on record (`
          + ofCommit.map((e) => `run ${e.run_id ?? "—"} ${e.deployment_id ?? "no deployment id"}, ${e.end_state}${ownVerified(e) ? "" : ", not verified"}`).join("; ")
          + `); /release.json names only the commit, so which one serves is not verified${all ? ", and each of them is verified" : ""}`);
      } else add("static-deployment-identity-unverified", "info", `/release.json names commit ${String(st.commit).slice(0, 12)} and no Pages deployment id: ${st.deployment_id ?? "a deployment with no id on record"} is the Pages ledger's one deployment of that commit, known by commit only`);
      if (!ptarget) add("static-rollback-none", "attention", "no verified Pages deployment in the Pages ledger: the static site has no rollback target of its own (a Worker rollback never names a Pages deployment)");
      staticRelease.verified = ownVerified(st) && !!st.end_state;
      staticVerified = staticRelease.verified && pcomplete && !!ptarget;
    }
  }

  // The schedule itself (#573). A run list that could not be read is said, not
  // skipped. Runs missing from the window are always stated: `attention` when
  // a gap is longer than the allowed intervals or fewer than half the expected
  // runs happened, `info` for a smaller shortfall.
  findings.push(...scheduleFindings(schedule));

  // Observations over time (#573). The attempt this report belongs to is kept
  // apart from the last observation that got an answer: an attestation that is
  // `unreachable` is an attempt, not an observation of production. `history`
  // is what earlier scheduled runs left behind (collectAttestations), newest
  // first; a run whose artifact could not be read neither counts nor ends a
  // run of unreachable results.
  //
  // Every time used here is checked (#573): an earlier run's `checked_at`
  // that is not an ISO time with a zone, or lies ahead of the report's clock,
  // is never shown as the time of an observation. The run's own `created_at`
  // stands in for it (`time_basis: "run-created"`) when that is a time, and
  // `schedule-unknown` says so. This report's own attestation has its
  // findings above (`attestation-time-invalid`, `attestation-time-future`)
  // and has no other time to fall back on.
  const rows = history?.runs ?? [];
  const usable = (t) => { const ms = isoTimeMs(t); return ms != null && (nowMs == null || ms <= nowMs + skewMs) ? ms : null; };
  const badTimes = [];
  const seen = [...(attestation ? [{ run_id: null, state: attestation.state, at: usable(attestation.checked_at) != null ? attestation.checked_at : null,
                                     basis: usable(attestation.checked_at) != null ? "checked-at" : null, worker: production.worker, site: production.site, observation: production.observation ?? null }] : []),
                ...rows.filter((r) => r.attestation).map((r) => {
                  const own = usable(r.checked_at) != null, created = usable(r.created_at) != null;
                  if (!own) badTimes.push(r);
                  return { run_id: r.run_id, state: r.state, at: own ? r.checked_at : created ? r.created_at : null, basis: own ? "checked-at" : created ? "run-created" : null,
                           worker: r.worker ?? null, site: r.site ?? null, observation: r.observation ?? null };
                })];
  const firstGood = seen.findIndex((o) => o.state !== "unreachable");
  const lastGood = seen[firstGood] ?? null, streak = firstGood === -1 ? seen.length : firstGood;
  const prev = rows[0] ?? null;
  if (badTimes.length) add("schedule-unknown", "unknown",
    `${badTimes.length} earlier attestation(s) carry a checked_at that is not a time or lies ahead of the report time: `
    + badTimes.map((r) => `run ${r.run_id} (${String(JSON.stringify(r.checked_at ?? null)).slice(0, 40)}; ${usable(r.created_at) != null ? `placed at the run's created_at ${r.created_at}` : "the run's created_at is not a time either"})`).join("; ")
    + ": when those observations were made is not known");
  const observations = {
    last_attempt_at: attestation?.checked_at ?? null, last_attempt_state: attestation?.state ?? null,
    // `last_good_run_id` is null when the last good observation is this report's own attestation.
    last_good_observation_at: lastGood?.at ?? null, last_good_state: lastGood?.state ?? null, last_good_run_id: lastGood?.run_id ?? null,
    last_good_time_basis: lastGood?.basis ?? null,
    consecutive_unreachable: streak,
    history: history ? { runs_read: rows.length, stopped: history.stopped ?? null } : null,
    previous_run: prev ? { run_id: prev.run_id, created_at: prev.created_at ?? null, conclusion: prev.conclusion ?? null, fetch_state: prev.fetch_state,
                           attestation: !!prev.attestation, evidence: !!prev.evidence, detail: prev.detail ?? null } : null,
  };
  if (streak >= maxConsecutiveUnreachable) add("attestation-unreachable-repeated", "attention",
    `${streak} attestations in a row got no answer (${seen.slice(0, streak).map((o) => (o.run_id == null ? "this one" : `run ${o.run_id}`)).join(", ")}); `
    + (lastGood ? `the last observation that got one was ${lastGood.at} (${lastGood.state}, run ${lastGood.run_id})` : `none of the ${rows.length} earlier scheduled run(s) read holds one that did`));
  if (prev) {
    const which = `the previous scheduled run ${prev.run_id} (${prev.created_at ?? "no time"}${prev.conclusion ? `, ${prev.conclusion}` : ""})`;
    if (READ_FAILURES.has(prev.fetch_state) && prev.fetch_state !== "unreadable") add("evidence-unread", "unknown", `the attestation artifact of ${which} could not be read (${prev.fetch_state}${prev.detail ? `: ${prev.detail}` : ""}): whether it left its evidence is not known`);
    else if (prev.fetch_state !== "present") add("evidence-missing", "attention", `${which} left no readable attestation artifact (${prev.fetch_state}${prev.detail ? `: ${prev.detail}` : ""})`);
    else if (!prev.attestation || !prev.evidence) add("evidence-missing", "attention", `the attestation artifact of ${which} is incomplete: ${prev.detail ?? "a file is missing"}`);
  }

  // Smoke streak (#84): published-unverified releases in a row, newest
  // first, among the deploy records read, ended by the first verified one
  // (consecutiveUnverified in release-record.mjs; not-published neither
  // counts nor resets). Kept apart from the attestation streak above, and
  // from score-data freshness, which this report does not read (admin health
  // and job_runs last_success_at carry that, #142).
  const smokeStreak = consecutiveUnverified(records);
  const smoke = { consecutive_unverified: smokeStreak, records_read: records.length };
  if (smokeStreak >= maxConsecutiveUnverified) add("smoke-unverified-repeated", "attention",
    `${smokeStreak} releases in a row were published without a passing smoke check (published-unverified), newest first among the ${records.length} deploy record(s) read`);

  // A verified release that did not stay (#548). Workers Builds deployed each
  // main commit as well, a minute or so after the Actions upload: the Actions
  // release verified, then production served the other build's version.
  // Each observation on hand with a usable time (this attestation, and what
  // the earlier runs read here left) is set against the ledger entry
  // published last before it. When that entry ended verified, the
  // observation is at most `displacementWindowMinutes` after its upload, and
  // production then served an unidentified release (`unknown-release`) or
  // another commit, the release was displaced: `attention`, naming the
  // verified version and the first observation that did not match it.
  const published = (ledger?.entries ?? []).filter((e) => isoTimeMs(e.published_at) != null).sort((a, b) => isoTimeMs(a.published_at) - isoTimeMs(b.published_at));
  const displaced = [];
  for (const o of [...seen].reverse()) {
    const t = isoTimeMs(o.at);
    if (t == null || o.state === "unreachable") continue;
    const before = published.filter((e) => isoTimeMs(e.published_at) <= t).pop();
    if (!before || !VERIFIED.has(before.end_state) || t - isoTimeMs(before.published_at) > displacementWindowMinutes * 60e3) continue;
    const other = [o.worker, o.site].find((x) => typeof x === "string" && x && !same(x.toLowerCase(), String(before.commit).toLowerCase()));
    if (o.state === "unknown-release" || other) displaced.push({ entry: before, o, other });
  }
  if (displaced.length) {
    const { entry: e, o, other } = displaced[0];
    const mins = Math.round((isoTimeMs(o.at) - isoTimeMs(e.published_at)) / 6e3) / 10;
    add("release-displaced", "attention",
      `run ${e.run_id ?? "(no run id)"} (${String(e.commit).slice(0, 12)}${e.version_id ? `, version ${e.version_id}` : ""}) was published at ${e.published_at} and ended ${e.end_state}, `
      + `but ${o.run_id == null ? "this attestation" : `the attestation of run ${o.run_id}`}${o.observation?.offset_minutes != null ? ` (settle check +${o.observation.offset_minutes} min)` : ""}, ${mins} min later at ${o.at}, `
      + (other ? `read ${other.slice(0, 12)} (${o.state})` : `found an unidentified release (${o.state})`)
      + `: something replaced it within ${displacementWindowMinutes} min (a second publisher, #548)`);
  }

  // A second publisher's builds (#548): check runs on the commits read by
  // `readCheckRuns`. Each production build (not a preview) is `attention`,
  // with its version id, its time and whether it finished after the Actions
  // upload of that commit (`displaced`). A read that failed is
  // `second-publisher-unread` (`unknown`), never a clean result. Not given
  // (`secondPublisher: null`): not read, and nothing is said.
  const publisherBuilds = [];
  if (secondPublisher) {
    for (const r of secondPublisher.reads ?? []) {
      if (r.state !== "ok") { add("second-publisher-unread", "unknown", `the check runs of ${String(r.commit).slice(0, 12)} could not be read (${r.state}${r.detail ? `: ${r.detail}` : ""}): whether another publisher built it is not known`); continue; }
      for (const b of r.builds ?? []) {
        publisherBuilds.push({ commit: r.commit, ...b });
        add("second-publisher-build", "attention",
          `"${b.name}" built ${String(r.commit).slice(0, 12)} for production${b.version_id ? ` as version ${b.version_id}` : " (no version id in its summary)"}, `
          + `${b.completed_at ? `completed ${b.completed_at}` : `${b.status ?? "not completed"}`}`
          + (b.displaced === true ? `, after the Actions upload finished (${r.upload_finished_at}): it may have displaced that release`
            : b.displaced === false ? `, before the Actions upload finished (${r.upload_finished_at})` : ", with no Actions upload time to compare")
          + ` (displaced: ${b.displaced === null ? "unknown" : b.displaced})`);
      }
    }
  }

  // The protection of main (#549). A difference from the recorded policy is
  // `attention`; a setting that could not be read is `unknown`.
  for (const f of branchPolicy?.findings ?? []) {
    const detail = f.detail == null ? "" : ` (${typeof f.detail === "string" ? f.detail : JSON.stringify(f.detail)})`;
    if (f.level === "attention") add("branch-policy-differs", "attention", `${branchPolicy.branch}: ${f.code}${detail}: the live settings differ from docs/branch-policy.json`);
    else add("branch-policy-unread", "unknown", `${branchPolicy.branch}: ${f.code}${detail}: whether the settings match docs/branch-policy.json is not known`);
  }

  if (legacy && !legacy.quiet) add("legacy-pages-building", "attention", `pages-build-deployment ran ${legacy.runs_last_30d} time(s) in 30 days, last ${legacy.last_run_at} (${legacy.last_conclusion})`);

  findings.push(...rankingJourneyFindings(rankingJourney, { servedRevision: production.worker }));

  // `servedVerified` is a condition in its own right, not only a finding above.
  const verified = production.freshness === "fresh" && attestation.state === "match" && serving?.publisher === "github-actions" && servedVerified && staticVerified
    && coverage.complete && rollback.basis === "confirmed" && !findings.some((f) => f.severity !== "info");
  const verdict = verified ? "verified" : findings.some((f) => f.severity === "attention") ? "attention" : "unknown";
  return { schema: 1, generated_at: now, verdict, production, worker_identity: workerId, static_identity: staticId, publisher: serving,
           serving_version: servingVersion, static_publisher: staticPublisher, static_release: staticRelease, records: coverage, rollback, uncertain_uploads: uncertain, schedule, observations, smoke,
           second_publisher: secondPublisher ? { reads: (secondPublisher.reads ?? []).map((r) => ({ commit: r.commit, state: r.state, detail: r.detail ?? null, builds: (r.builds ?? []).length })), builds: publisherBuilds } : null,
           branch_policy: branchPolicy,
           displacements: displaced.map(({ entry: e, o, other }) => ({ run_id: e.run_id ?? null, commit: e.commit, version_id: e.version_id ?? null, published_at: e.published_at,
             observed_at: o.at, observed_run_id: o.run_id, observed_state: o.state, observed_commit: other ?? null, offset_minutes: o.observation?.offset_minutes ?? null })),
           legacy_pages: legacy, ...(rankingJourney === undefined ? {} : { ranking_journey: rankingJourney }), findings };
}

// The version row: what the ledger has on record for the served commit. It is
// never a version id read from production (#585).
function servingVersionCell(v) {
  if (!v) return "—";
  if (v.identity === "by-version") return `\`${v.version_id}\` (run ${v.run_id ?? "—"}), named by production on /health and matched to its release record`;
  if (v.identity === "unrecorded") return `\`${v.served_version_id}\` named by production: no release record of this commit carries it`;
  if (v.identity === "unverified") return `identity unverified: ${v.candidates.length} published versions of this commit on record (${v.candidates.map((c) => `run ${c.run_id ?? "—"}${c.version_id ? ` \`${c.version_id}\`` : ""}`).join(", ")})`;
  return `version identity unverified: ${v.version_id ? `\`${v.version_id}\`` : "no version id on record"} (run ${v.run_id ?? "—"}), by commit: production names no version id`;
}

// The static release row (S20): who serves /release.json, and, for Pages,
// that release's own record.
function staticReleaseCell(e) {
  if (e.static_publisher !== "pages") return `${e.static_publisher === "worker" || e.static_publisher == null ? "served by the Worker's assets: the publisher row above" : `undeclared (${e.static_publisher})`}`;
  const r = e.static_release;
  if (!r || r.run_id == null) return `Pages: no Pages release on record for the served commit; records ${r?.records?.listing ?? "missing"}`;
  return `Pages run ${r.run_id}${r.deployment_id ? ` \`${r.deployment_id}\`` : ""}: ${r.end_state ?? "no end state"}${r.verified ? ", verified by its own record" : ", not verified"}; `
    + `Pages rollback target ${r.rollback_target ? `\`${String(r.rollback_target.commit).slice(0, 12)}\`` : "none"}`;
}

// The schedule row: the last completed run (not the run the report is in), the
// count against the slots expected, and the longest gap (#573).
function scheduleCell(s) {
  if (!s) return "—";
  if (s.listing && s.listing !== "ok") return `run list unread (${s.listing})`;
  if (s.observed === null) return "unknown (the report time is not a time)";
  if (!s.observed) return `not observed${s.invalid_runs?.length ? `; ${s.invalid_runs.length} run(s) with an unusable time` : ""}`;
  return `last completed ${s.last_completed_at ? `${s.last_completed_at} (${s.last_completed_conclusion})` : "none"}, `
    + `${s.runs_last_24h}/${s.expected_last_24h} in ${s.window_hours} h, longest gap ${s.longest_gap_hours} h${s.overdue ? ", overdue" : ""}${s.outside_runs_last_24h ? ` (${s.outside_runs_last_24h} started by the outside scheduler)` : ""}`
    + `${s.invalid_runs?.length ? `; ${s.invalid_runs.length} run(s) with an unusable time` : ""}`;
}
// The second-publisher row (#548): not read, a read that failed, or the
// production builds found on the commits read.
function secondPublisherCell(p) {
  if (!p) return "not read";
  const unread = p.reads.filter((r) => r.state !== "ok");
  const parts = [`${p.reads.length} commit(s) read`];
  if (unread.length) parts.push(`unread: ${unread.map((r) => `\`${String(r.commit).slice(0, 12)}\` (${r.state})`).join(", ")}`);
  parts.push(p.builds.length ? `${p.builds.length} production build(s): ${p.builds.map((b) => `${b.version_id ? `\`${b.version_id}\`` : "no version id"} at ${b.completed_at ?? b.status ?? "—"} (displaced: ${b.displaced ?? "unknown"})`).join(", ")}`
    : unread.length ? "no build on the commits read" : "none");
  return parts.join("; ");
}
// The branch-policy row (#549): "matches" only when both reads worked and nothing differs.
function branchPolicyCell(p) {
  if (!p) return "not read";
  if (!p.findings.length) return `\`${p.branch}\` matches the recorded policy`;
  return p.findings.map((f) => `${f.level === "attention" ? "differs" : "unknown"}: ${f.code}`).join("; ");
}
function observationsCell(o) {
  if (!o) return "—";
  const good = o.last_good_observation_at
    ? `last good ${o.last_good_observation_at} (${o.last_good_state}, ${o.last_good_run_id == null ? "this attestation" : `run ${o.last_good_run_id}`})`
    : `no good observation${o.history ? ` in ${o.history.runs_read} earlier run(s) read` : " on record"}`;
  return `last attempt ${o.last_attempt_at ?? "—"} (${o.last_attempt_state ?? "none"}); ${good}${o.consecutive_unreachable ? `; ${o.consecutive_unreachable} unreachable in a row` : ""}`;
}

// The ranking journey row (#759). Always labelled synthetic: it is a seeded
// check, never an observation of a reader's request.
function rankingJourneyCell(e) {
  if (!("ranking_journey" in e)) return "not run";
  if (e.findings.some((f) => f.code === "ranking-journey-unread")) return "unread";
  const v = e.ranking_journey;
  return `${v.pass ? "passed" : `held (${v.holds.length} hold(s))`}, ${v.route_verdicts.length} route(s), synthetic, seeded clock ${v.seeded_clock?.now ?? "—"}`;
}

export function summaryMarkdown(e) {
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  const icon = { verified: "✅", attention: "❌", unknown: "⚪" }[e.verdict];
  return [
    `## ${icon} Release evidence: \`${e.verdict}\``, "",
    "| | |", "|---|---|",
    `| Production | \`${e.production.state}\` (${e.production.freshness}${e.production.age_hours != null ? `, ${e.production.age_hours} h` : ""}${e.production.observation?.offset_minutes != null ? `; settle check +${e.production.observation.offset_minutes} min${e.production.observation.after_run_id != null ? ` after run ${e.production.observation.after_run_id}` : ""}` : ""}) |`,
    `| Worker / static | ${short(e.production.worker)} / ${short(e.production.site)} |`,
    `| Worker stamp | ${e.worker_identity?.state ?? "not probed"} |`,
    `| Static stamp | ${e.static_identity?.state ?? "not probed"}${e.static_identity?.format ? ` (${e.static_identity.format})` : ""}, served by ${e.static_identity?.served_by ?? "—"} |`,
    `| Publisher | ${e.publisher?.publisher ?? "—"}${e.publisher?.publisher === "github-actions" ? ` (run ${e.publisher.run_id ?? "—"}: ${e.publisher.end_state ?? "no end state"})` : ""} |`,
    `| Serving version | ${servingVersionCell(e.serving_version)} |`,
    `| Static release | ${staticReleaseCell(e)} |`,
    `| Records | listing ${e.records.listing}; ${e.records.runs} run(s); ${Object.entries(e.records.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ") || "none"} |`,
    `| Rollback target | ${short(e.rollback.commit)} — ${e.rollback.basis}${e.rollback.reason ? `: ${e.rollback.reason}` : ""} |`,
    `| Scheduled attestation | ${scheduleCell(e.schedule)} |`,
    `| Observations | ${observationsCell(e.observations)} |`,
    `| Smoke streak | ${e.smoke ? `${e.smoke.consecutive_unverified} published-unverified in a row (${e.smoke.records_read} record(s) read)` : "—"} |`,
    `| Second publisher | ${secondPublisherCell(e.second_publisher)} |`,
    `| Branch policy | ${branchPolicyCell(e.branch_policy)} |`,
    `| Legacy GitHub Pages | ${e.legacy_pages ? (e.legacy_pages.quiet ? "quiet" : `building: ${e.legacy_pages.runs_last_30d} run(s) in 30 d, last ${e.legacy_pages.last_run_at}`) : "—"} |`,
    `| Ranking journey | ${rankingJourneyCell(e)} |`,
    "", ...e.findings.map((f) => `- **${f.severity}** \`${f.code}\`: ${f.message}`), "",
  ].join("\n");
}

// ---------------------------------------------------------------- schedule check
// The schedule on its own (#573), for a trigger other than the schedule it
// watches: it lists the attestation workflow's runs and nothing else (no
// production read, no artifact download; `actions: read` is enough), and
// says whether the schedule kept its interval. The short names on the CLI's
// --fail-on are the codes without their `schedule-` prefix.
export const SCHEDULE_FAIL_ON = ["schedule-overdue", "schedule-gap", "schedule-unknown", "schedule-not-observed"];
export async function scheduleCheck({ api, repo, workflow = "attest.yml", branch = "main", now = new Date().toISOString(), currentRunId = null, maxGapIntervals = 3, expectEveryHours = 1 }) {
  const listed = await listScheduledRuns({ api, repo, workflow, branch });
  const schedule = scheduleObservation(listed, { branch, now, currentRunId, maxGapIntervals, expectEveryHours });
  const findings = scheduleFindings(schedule);
  const verdict = findings.some((f) => f.severity === "attention") ? "attention" : findings.some((f) => f.severity === "unknown") ? "unknown" : "kept";
  return { schema: 1, generated_at: now, repo, workflow, branch, verdict, schedule, findings };
}
export function scheduleSummaryMarkdown(c) {
  const icon = { kept: "✅", attention: "❌", unknown: "⚪" }[c.verdict];
  return [`## ${icon} Scheduled attestation (\`${c.workflow}\` on ${c.branch}): \`${c.verdict}\``, "", "| | |", "|---|---|",
    `| Scheduled attestation | ${scheduleCell(c.schedule)} |`, "", ...c.findings.map((f) => `- **${f.severity}** \`${f.code}\`: ${f.message}`), ""].join("\n");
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
    // --history: how many earlier scheduled runs to read at most (#573).
    // --fail-on: the schedule findings that end the step with exit 1; the
    // default is none, and the report stays advisory for every other finding.
    // Given with no code (no value, or an empty one) it is a usage error: it
    // would otherwise read as "fail on nothing" without a word.
    const historyLimit = Number(arg("--history", "30"));
    const failOn = String(arg("--fail-on", "") ?? "").split(",").map((c) => c.trim()).filter(Boolean);
    const failOnEmpty = process.argv.includes("--fail-on") && failOn.length === 0;
    if (!(Number.isInteger(historyLimit) && historyLimit >= 1) || failOnEmpty || failOn.some((c) => !FAIL_ON.includes(c))) {
      console.error(`usage: release-evidence.mjs report … [--history <runs, 1 or more>] [--fail-on <${FAIL_ON.join("|")}>[,…]]`);
      process.exit(2);
    }
    const fetchReport = readJson(arg("--fetch-report"));
    const ledger = readJson(arg("--ledger"));
    const attestation = readJson(arg("--attestation"));
    const records = arg("--dir") && fs.existsSync(arg("--dir"))
      ? fs.readdirSync(arg("--dir")).filter((f) => f.endsWith(".json")).map((f) => readJson(path.join(arg("--dir"), f))).filter(Boolean) : [];
    let staticId = null, workerId = null, schedule = null, history = null, legacy = null, secondPublisher = null, branchPolicy = null;
    // --second-publisher (#548): read the check runs of the served commits and
    // of main's head for another publisher's builds. Needs --repo, and
    // `checks: read` where the token's permissions are listed.
    if (process.argv.includes("--second-publisher")) {
      if (!repo) { console.error("usage: release-evidence.mjs report … --second-publisher needs --repo <o/n>"); process.exit(2); }
      secondPublisher = await readSecondPublisher({ api: ghApi(), repo, ledger,
        commits: [attestation?.worker?.sha, attestation?.site?.sha, attestation?.main] });
    }
    // --branch-policy (#549): compare the protection of main with the policy.
    if (process.argv.includes("--branch-policy")) {
      if (!repo) { console.error("usage: release-evidence.mjs report … --branch-policy needs --repo <o/n>"); process.exit(2); }
      branchPolicy = await readBranchPolicy({ api: ghApi(), repo, policy: readPolicy(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) });
    }
    if (arg("--base")) {
      const probe = await probeServed({ base: arg("--base") });
      staticId = staticIdentity(probe); workerId = workerIdentity(probe);
    }
    if (repo) {
      const api = ghApi();
      // The run this report is in is not one of the earlier runs (#573).
      const branch = arg("--branch", "main"), currentRunId = arg("--run-id", process.env.GITHUB_RUN_ID || null);
      const listed = await listScheduledRuns({ api, repo, workflow: arg("--attest-workflow", "attest.yml"), branch });
      schedule = scheduleObservation(listed, { branch, currentRunId });
      // With an answer in hand only the previous run is read (did it leave its
      // evidence?); otherwise back to the last run that got one.
      if (listed.listing === "ok") history = await collectAttestations({ api, download: ghDownload(repo), repo, runs: listed.runs, branch, currentRunId,
        limit: attestation && attestation.state !== "unreachable" ? 1 : historyLimit });
      const wf = await api(`/repos/${repo}/actions/workflows?per_page=100`);
      const pagesWf = wf.json?.workflows?.find((w) => w.path === "dynamic/pages/pages-build-deployment");
      const dep = await api(`/repos/${repo}/actions/workflows/deploy.yml/runs?branch=${encodeURIComponent(arg("--branch", "main"))}&event=push&per_page=100`);
      const mainPushes = classifyHttp(dep) === "ok" ? dep.json.workflow_runs.map((r) => r.created_at) : null;
      if (pagesWf) {
        const pr = await api(`/repos/${repo}/actions/workflows/${pagesWf.id}/runs?per_page=100`);
        if (classifyHttp(pr) === "ok") legacy = legacyPages(pr.json.workflow_runs, { mainPushes });
      } else if (classifyHttp(wf) === "ok") legacy = legacyPages([], { mainPushes });
    }
    // --static-publisher worker|pages (or RELEASE_STATIC_PUBLISHER), S20: who
    // serves /release.json. With "pages", --pages-fetch-report is the
    // collector's report for pages.yml. An unknown value exits 2.
    const staticPublisher = arg("--static-publisher") ?? (process.env.RELEASE_STATIC_PUBLISHER || "worker");
    if (!["worker", "pages"].includes(staticPublisher)) {
      console.error("usage: release-evidence.mjs report … [--static-publisher worker|pages] [--pages-fetch-report <file>]"); process.exit(2);
    }
    const pagesFetchReport = readJson(arg("--pages-fetch-report"));
    // --ranking-journey (#759): with no value it is a usage error, not a check that never runs.
    const journeyArg = process.argv.includes("--ranking-journey") ? arg("--ranking-journey", "") : null;
    if (journeyArg !== null && (!journeyArg || journeyArg.startsWith("--"))) {
      console.error("usage: release-evidence.mjs report … [--ranking-journey <verdict.json>]"); process.exit(2);
    }
    const rankingJourney = journeyArg === null ? undefined : readJson(journeyArg);
    const ev = buildEvidence({ attestation, ledger, fetchReport, records, staticId, workerId, schedule, history, legacy, secondPublisher, branchPolicy,
                               maxAgeHours, maxSkewMinutes, staticPublisher, pagesFetchReport, rankingJourney });
    const md = summaryMarkdown(ev);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
    if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(ev, null, 2) + "\n");
    // The warning names what keeps the verdict from `verified`: `info` findings do not.
    if (ev.verdict !== "verified") console.log(`::warning::release evidence is ${ev.verdict}: ${ev.findings.filter((f) => f.severity !== "info").map((f) => f.code).join(", ")}`);
    const failing = ev.findings.filter((f) => (failOn.includes(f.code) || f.code.startsWith("ranking-journey-")) && f.severity !== "info");
    for (const f of failing) console.log(`::error::${f.code}: ${f.message}`);
    process.exit(failing.length ? 1 : 0);
  }
  if (cmd === "schedule") {
    // `--fail-on overdue,gap,unknown,not-observed` (or the full codes): the
    // findings that end the step with exit 1. None by default.
    const failOnArg = arg("--fail-on", "");
    const failOn = String(failOnArg ?? "").split(",").map((c) => c.trim()).filter(Boolean).map((c) => (c.startsWith("schedule-") ? c : `schedule-${c}`));
    const maxGapIntervals = Number(arg("--max-gap-intervals", "3")), everyHours = Number(arg("--every-hours", "1"));
    if (!repo || (process.argv.includes("--fail-on") && !failOn.length) || failOn.some((c) => !SCHEDULE_FAIL_ON.includes(c))
        || !(Number.isFinite(maxGapIntervals) && maxGapIntervals > 0) || !(Number.isFinite(everyHours) && everyHours > 0)) {
      console.error("usage: release-evidence.mjs schedule --repo <o/n> [--workflow attest.yml] [--branch main] [--max-gap-intervals 3] [--every-hours 1] "
        + `[--fail-on <${SCHEDULE_FAIL_ON.map((c) => c.replace(/^schedule-/, "")).join("|")}>[,…]] [--run-id <id>] [--out <file>]`);
      process.exit(2);
    }
    const c = await scheduleCheck({ api: ghApi(), repo, workflow: arg("--workflow", "attest.yml"), branch: arg("--branch", "main"),
      currentRunId: arg("--run-id", null), maxGapIntervals, expectEveryHours: everyHours });
    const md = scheduleSummaryMarkdown(c);
    console.log(md);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
    if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(c, null, 2) + "\n");
    const failing = c.findings.filter((f) => failOn.includes(f.code) && f.severity !== "info");
    for (const f of failing) console.log(`::error::${f.code}: ${f.message}`);
    process.exit(failing.length ? 1 : 0);
  }
  console.error("usage: release-evidence.mjs collect|report|schedule …"); process.exit(2);
}
