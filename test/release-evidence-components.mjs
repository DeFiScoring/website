// Release evidence per component (S20, #584/#585/#570 residual). Before the
// Pages cutover the Worker's assets serve /release.json, so the Worker's
// deploy run is also the static release. After it (#81) Pages serves the
// static stamp: that release is the pages.yml entry in the Pages ledger, and
// it is verified only by its own record. A verified Worker release of the
// same commit must not stand in for a failed Pages release (the #584 rule,
// per component), and a partial deployment (one component published, the
// other not) must be visible as such.
//
// Offline. Every record is built with the repository's own builders; the
// cases are also committed as failure fixtures under
// test/fixtures/release-evidence-components/cases.json, checked here against
// what the builders produce. `node test/release-evidence-components.mjs --write`
// regenerates that file.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { buildEvidence, collectRecords, recordMismatch, summaryMarkdown, RECORD_SOURCES } from "../scripts/release-evidence.mjs";
import { buildLedger, identifyPublisher, STATIC_PUBLISHERS } from "../scripts/release-ledger.mjs";
import { buildPagesRecord, pagesUploadSummary, pagesVerifySummary } from "../scripts/release-record.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(root, "test/fixtures/release-evidence-components/cases.json");
const SCHEMA = path.join(root, "docs/schemas/release-evidence-static-release.schema.json");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = "2026-12-10T12:00:00Z", HOST = "https://example.test";
const A = "a".repeat(40), B = "b".repeat(40);

// A Worker record as deploy.yml writes it (same shape as test/release-evidence.mjs).
const wrec = (commit, end_state, id, at) => ({
  schema: 1, commit, end_state, generated_at: at,
  run: { id: String(id), attempt: 1, event: "push", verify_only: false },
  candidate: { artifact_id: `70${id}`, artifact_digest: commit.slice(0, 1).repeat(64) },
  upload: { outcome: "success", attempt: 1, version_id: `${commit.slice(0, 8)}-0000-0000-0000-000000000000`, finished_at: at },
  verify: { attempt: 1, base: HOST, expected_release: commit, checked_at: at, failing_checks: [] },
});

// A Pages record as pages.yml writes it, through the real builders.
// outcome: "verified" | "failed" | "not-published" | "uncertain".
function prec(commit, runId, minute, outcome = "verified", dep = null) {
  const at = (m) => `2026-12-10T10:${String(m).padStart(2, "0")}:00Z`;
  const DEP = dep ?? `${commit.slice(0, 8)}-${runId.padStart(4, "0")}-4000-8000-000000000000`;
  const URL = `https://${DEP.slice(0, 8)}.defiscoring.pages.dev`;
  const detailed = JSON.stringify({ type: "pages-deploy-detailed", version: 1, pages_project: "defiscoring", deployment_id: DEP, url: URL,
    environment: "production", deployment_trigger: { metadata: { commit_hash: commit } } });
  const digest = commit.slice(0, 1).repeat(64);
  const pu = pagesUploadSummary({ revision: commit, digest, outcome: "success", attempt: 1, runId, wranglerOutput: detailed, at: at(minute), node: "22.23.5" });
  const pv = (ok) => pagesVerifySummary({ revision: commit, deploymentId: DEP, url: URL, attempt: 1, at: at(minute + 2),
    checks: { "immutable-url": "success", "production-alias": ok ? "success" : "failure" } });
  const base = { commit, runId, runAttempt: 1, event: "push", build: "success", digest, at: at(minute + 3) };
  if (outcome === "verified") return buildPagesRecord({ ...base, upload: "success", verify: "success", uploadRecord: pu, smoke: pv(true) });
  if (outcome === "failed") return buildPagesRecord({ ...base, upload: "success", verify: "failure", uploadRecord: pu, smoke: pv(false) });
  if (outcome === "not-published") return buildPagesRecord({ ...base, upload: "failure", verify: "skipped", smoke: null,
    uploadRecord: { ...pu, outcome: "skipped", deployment_id: null, url: null } });
  if (outcome === "uncertain") return buildPagesRecord({ ...base, upload: "success", verify: "skipped", smoke: null, uploadRecord: null });
  throw new Error(outcome);
}
const present = (records) => ({ listing: "ok", runs: records.map((r) => ({ run_id: r.run.id, state: "present", created_at: r.generated_at, head_sha: r.commit })) });
const att = (worker, site = worker, state = worker === site ? "match" : "mixed") =>
  ({ state, checked_at: "2026-12-10T11:50:00Z", base: HOST, worker: { sha: worker }, site: { sha: site } });

// The cases. `expect.verdict`, codes that must be present (`has`) and codes
// that must be absent (`not`); `static_verified` is static_release.verified.
function buildCases() {
  const W1 = wrec(A, "published-verified", 1, "2026-12-10T10:00:00Z");
  const W2 = wrec(B, "published-verified", 2, "2026-12-10T10:40:00Z");
  const c = [];
  const add = (name, o) => c.push({ name, ...o });
  add("worker topology: a failed Pages release does not change a report about the Worker's assets (pre-cutover control)", {
    static_publisher: "worker", worker_records: [W1], pages_records: [prec(A, "77", 10, "failed")], attestation: att(A),
    expect: { verdict: "verified", not: ["static-run-unverified"], static_verified: null } });
  add("pages topology: Worker and Pages releases both verified (control)", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10)], attestation: att(A),
    expect: { verdict: "verified", has: ["static-deployment-identity-unverified"], not: ["static-run-unverified"], static_verified: true } });
  add("pages topology: a failed Pages release behind a verified Worker release of the same commit is not verified (#584 per component)", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10, "failed")], attestation: att(A),
    expect: { verdict: "attention", has: ["static-run-unverified", "static-rollback-none"], static_verified: false } });
  add("pages topology: a failed Pages redeploy of a verified commit does not inherit the earlier deployment's verification", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10), prec(A, "78", 20, "failed")], attestation: att(A),
    expect: { verdict: "attention", has: ["static-run-unverified", "static-deployment-unverified"], not: ["static-rollback-none"], static_verified: false } });
  add("pages topology: a Pages upload whose outcome is unknown is not verified", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10, "uncertain")], attestation: att(A),
    expect: { verdict: "attention", has: ["static-run-unverified"], static_verified: false } });
  add("pages topology, partial deployment: Worker B verified, Pages B not published, the site still serves verified A", {
    static_publisher: "pages", worker_records: [W1, W2], pages_records: [prec(A, "77", 10), prec(B, "79", 41, "not-published")], attestation: att(B, A),
    expect: { verdict: "attention", has: ["production-mixed"], not: ["static-run-unverified"], static_verified: true } });
  add("pages topology: a served static commit with no Pages release on record is unidentified, never filled in from the Worker", {
    static_publisher: "pages", worker_records: [W1], pages_records: [], attestation: att(A),
    expect: { verdict: "attention", has: ["publisher-unidentified"], static_verified: false, reason: /pages\.yml/ } });
  add("pages topology: no Pages fetch report means the Pages ledger is unread, not empty", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10)], attestation: att(A), pages_fetch_report: null,
    expect: { verdict: "unknown", has: ["static-records-not-collected"], static_verified: true } });
  add("pages topology: a Pages run whose record could not be read keeps the report from verified", {
    static_publisher: "pages", worker_records: [W1], pages_records: [prec(A, "77", 10)], attestation: att(A),
    pages_fetch_report: { listing: "ok", runs: [{ run_id: "77", state: "present", created_at: "2026-12-10T10:13:00Z", head_sha: A },
      { run_id: "80", state: "mismatched", created_at: "2026-12-10T10:50:00Z", head_sha: A, detail: "component: listed pages, record says worker" }] },
    expect: { verdict: "unknown", has: ["static-records-mismatched"], static_verified: true } });
  return c.map((x) => ({ ...x, fetch_report: present(x.worker_records),
    pages_fetch_report: "pages_fetch_report" in x ? x.pages_fetch_report : present(x.pages_records),
    expect: { ...x.expect, reason: x.expect.reason ? String(x.expect.reason.source) : undefined } }));
}

function evaluate(k) {
  const records = [...k.worker_records, ...k.pages_records];
  const ledger = buildLedger(records);
  const serving = identifyPublisher(ledger, k.attestation, k.fetch_report, { staticPublisher: k.static_publisher, pagesFetchReport: k.pages_fetch_report });
  return buildEvidence({ attestation: k.attestation, ledger: { ...ledger, serving }, fetchReport: k.fetch_report, records: k.worker_records, now: NOW,
                         staticPublisher: k.static_publisher, pagesFetchReport: k.pages_fetch_report });
}

// ---------------------------------------------------------------- fixtures
const cases = buildCases();
if (process.argv.includes("--write")) {
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  fs.writeFileSync(FIXTURE, JSON.stringify({ schema: 1, generated_by: "test/release-evidence-components.mjs --write", now: NOW, cases }, null, 1) + "\n");
  console.log(`wrote ${path.relative(root, FIXTURE)} (${cases.length} cases)`);
}
let committed = null;
try { committed = JSON.parse(fs.readFileSync(FIXTURE, "utf8")); } catch (e) { check("failure fixtures: committed file parses", false, e.message); }
check("failure fixtures: the committed cases are what the record builders produce today (regenerate with --write)",
  committed && JSON.stringify(committed.cases) === JSON.stringify(cases), committed ? committed.cases.map((x) => x.name) : null);

// ---------------------------------------------------------------- cases
for (const k of (committed?.cases ?? cases)) {
  const ev = evaluate(k);
  const codes = ev.findings.map((f) => f.code);
  const missing = (k.expect.has ?? []).filter((x) => !codes.includes(x)), extra = (k.expect.not ?? []).filter((x) => codes.includes(x));
  const sv = ev.static_release ? ev.static_release.verified : null;
  const reasonOk = !k.expect.reason || new RegExp(k.expect.reason).test(ev.publisher?.reason ?? "");
  check(`${k.name} → ${k.expect.verdict}`, ev.verdict === k.expect.verdict && !missing.length && !extra.length && sv === k.expect.static_verified && reasonOk,
    { verdict: ev.verdict, codes, missing, extra, static_verified: sv, reason: ev.publisher?.reason });
}

// ---------------------------------------------------------------- mutation: the static condition is load-bearing
{
  const k = cases.find((x) => /failed Pages release behind/.test(x.name));
  const ev = evaluate({ ...k, static_publisher: "worker" });
  check("contrast: the same failed-Pages inputs judged under the worker topology read verified (the defect this suite pins)", ev.verdict === "verified", ev.findings.map((f) => f.code));
}

// ---------------------------------------------------------------- topology declaration
{
  const k = cases[1], records = [...k.worker_records, ...k.pages_records], ledger = buildLedger(records);
  let threw = null; try { identifyPublisher(ledger, k.attestation, null, { staticPublisher: "github-pages" }); } catch (e) { threw = e.message; }
  check("identifyPublisher refuses a static publisher that is not worker or pages", /not one of worker, pages/.test(String(threw)), threw);
  check("STATIC_PUBLISHERS is exactly worker and pages", JSON.stringify(STATIC_PUBLISHERS) === '["worker","pages"]');
  const serving = identifyPublisher(ledger, k.attestation, k.fetch_report, { staticPublisher: "pages", pagesFetchReport: k.pages_fetch_report });
  let ev = buildEvidence({ attestation: k.attestation, ledger: { ...ledger, serving }, fetchReport: k.fetch_report, records: k.worker_records, now: NOW,
                           staticPublisher: "bogus", pagesFetchReport: k.pages_fetch_report });
  check("buildEvidence: an undeclared static publisher is unknown, never verified", ev.verdict === "unknown" && ev.findings.some((f) => f.code === "static-publisher-invalid"), ev.findings);
  ev = buildEvidence({ attestation: k.attestation, ledger: { ...ledger, serving }, fetchReport: k.fetch_report, records: k.worker_records, now: NOW, staticPublisher: "worker" });
  check("buildEvidence: a ledger identified for pages, reported as worker, is static-publisher-inconsistent", ev.verdict === "unknown"
    && ev.findings.some((f) => f.code === "static-publisher-inconsistent"), ev.findings.map((f) => f.code));
  const sw = identifyPublisher(ledger, k.attestation, k.fetch_report);
  check("identifyPublisher default: static publisher worker, the static entry is the Worker run", sw.static_publisher === "worker" && sw.static?.component === "worker" && sw.static.run_id === "1", sw.static);
  check("identifyPublisher pages: the static entry is the Pages run and names its deployment id", serving.static?.component === "pages" && serving.static.run_id === "77"
    && /^aaaaaaaa-0077-/.test(serving.static.deployment_id) && serving.components.site.component === "pages", serving.static);
  const md = summaryMarkdown(evaluate(cases[2]));
  check("summary: the Static release row names the Pages run, its end state and that it is not verified",
    /\| Static release \| Pages run 77 `aaaaaaaa-0077-[^`]+`: published-unverified, not verified; Pages rollback target none \|/.test(md), md.split("\n").find((l) => l.startsWith("| Static release")));
  const mw = summaryMarkdown(evaluate(cases[0]));
  check("summary: under the worker topology the row says the Worker's assets serve the static stamp", /\| Static release \| served by the Worker's assets/.test(mw));
}

// ---------------------------------------------------------------- collector: per-workflow artifact and component
{
  check("RECORD_SOURCES: pages.yml is read from pages-release-record / pages-release-record.json, deploy.yml from release-record",
    RECORD_SOURCES["pages.yml"].artifact === "pages-release-record" && RECORD_SOURCES["pages.yml"].file === "pages-release-record.json"
    && RECORD_SOURCES["pages.yml"].component === "pages" && RECORD_SOURCES["deploy.yml"].artifact === "release-record" && RECORD_SOURCES["deploy.yml"].component === "worker");
  const P = prec(A, "77", 10), W = wrec(A, "published-verified", 77, "2026-12-10T10:00:00Z");
  const run = { id: 77, run_attempt: 1, head_sha: A, event: "push", conclusion: "success" };
  check("recordMismatch: a Worker record listed under a pages.yml run is not that run's", recordMismatch(run, W, { component: "pages" }).map((d) => d.field).join() === "component");
  check("recordMismatch: a Pages record listed under a deploy.yml run is not that run's", recordMismatch(run, P, { component: "worker" }).map((d) => d.field).join() === "component");
  check("recordMismatch: with no component given, nothing about components is compared (older callers)", recordMismatch(run, P).length === 0);
  const fake = (artifacts, rec) => ({
    api: async (p) => (/\/workflows\/.+\/runs/.test(p) ? { status: 200, headers: {}, json: { workflow_runs: [run] } } : { status: 200, headers: {}, json: { artifacts } }),
    download: async () => ({ status: 200, headers: {}, json: rec }),
  });
  let f = fake([{ id: 1, name: "pages-release-record", created_at: "2026-12-10T10:14:00Z", expired: false }], P);
  let out = await collectRecords({ ...f, repo: "o/n", workflow: "pages.yml" });
  check("collect pages.yml: the pages-release-record artifact is read and its Pages record is present",
    out.report.component === "pages" && out.report.runs[0].state === "present" && out.records.length === 1 && out.records[0].component === "pages", out.report.runs);
  f = fake([{ id: 1, name: "release-record", created_at: "2026-12-10T10:14:00Z", expired: false }], P);
  out = await collectRecords({ ...f, repo: "o/n", workflow: "pages.yml" });
  check("collect pages.yml: a run that left only a release-record artifact has no Pages record (absent, named)", out.report.runs[0].state === "absent"
    && /no pages-release-record artifact/.test(out.report.runs[0].detail), out.report.runs);
  f = fake([{ id: 1, name: "pages-release-record", created_at: "2026-12-10T10:14:00Z", expired: false }], W);
  out = await collectRecords({ ...f, repo: "o/n", workflow: "pages.yml" });
  check("collect pages.yml: a Worker record in the Pages artifact is mismatched (component), left out of the ledger",
    out.report.runs[0].state === "mismatched" && out.report.runs[0].mismatch.join() === "component" && out.records.length === 0, out.report.runs);
  f = fake([{ id: 1, name: "release-record", created_at: "2026-12-10T10:14:00Z", expired: false }], W);
  out = await collectRecords({ ...f, repo: "o/n", workflow: "deploy.yml" });
  check("collect deploy.yml: unchanged, the Worker record is present", out.report.component === "worker" && out.report.runs[0].state === "present", out.report.runs);
}

// ---------------------------------------------------------------- CLI
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-components-"));
  const k = cases.find((x) => /failed Pages release behind/.test(x.name));
  const rdir = path.join(dir, "records"); fs.mkdirSync(rdir);
  [...k.worker_records, ...k.pages_records].forEach((r, i) => fs.writeFileSync(path.join(rdir, `${i}.json`), JSON.stringify(r)));
  const w = (n, v) => { const p = path.join(dir, n); fs.writeFileSync(p, JSON.stringify(v)); return p; };
  const attP = w("attestation.json", { ...k.attestation, checked_at: new Date(Date.now() - 60e3).toISOString() });
  const frP = w("fetch-report.json", k.fetch_report), pfrP = w("pages-fetch-report.json", k.pages_fetch_report);
  const env = { ...process.env, RELEASE_STATIC_PUBLISHER: "" };
  const run = (script, args, extraEnv = {}) => spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], { encoding: "utf8", env: { ...env, ...extraEnv } });
  let r = run("release-ledger.mjs", ["--dir", rdir, "--attestation", attP, "--fetch-report", frP, "--static-publisher", "nope"]);
  check("CLI release-ledger: --static-publisher nope exits 2", r.status === 2, r.stderr);
  r = run("release-evidence.mjs", ["report", "--attestation", attP, "--static-publisher", "nope"]);
  check("CLI release-evidence report: --static-publisher nope exits 2", r.status === 2, r.stderr);
  r = run("release-evidence.mjs", ["report", "--attestation", attP], { RELEASE_STATIC_PUBLISHER: "nope" });
  check("CLI release-evidence report: RELEASE_STATIC_PUBLISHER=nope exits 2", r.status === 2, r.stderr);
  const ledgerP = path.join(dir, "ledger.json");
  r = run("release-ledger.mjs", ["--dir", rdir, "--attestation", attP, "--fetch-report", frP, "--pages-fetch-report", pfrP, "--out", ledgerP], { RELEASE_STATIC_PUBLISHER: "pages" });
  const L = JSON.parse(fs.readFileSync(ledgerP, "utf8"));
  check("CLI release-ledger: RELEASE_STATIC_PUBLISHER=pages identifies the static release from the Pages ledger", r.status === 0 && L.serving.static_publisher === "pages" && L.serving.static.run_id === "77", { status: r.status, serving: L.serving });
  const outP = path.join(dir, "evidence.json");
  r = run("release-evidence.mjs", ["report", "--attestation", attP, "--ledger", ledgerP, "--fetch-report", frP, "--pages-fetch-report", pfrP, "--static-publisher", "pages", "--out", outP]);
  const E = JSON.parse(fs.readFileSync(outP, "utf8"));
  check("CLI release-evidence report --static-publisher pages: the failed Pages release reads attention, static-run-unverified", r.status === 0 && E.verdict === "attention"
    && E.findings.some((f) => f.code === "static-run-unverified"), { status: r.status, verdict: E.verdict, codes: E.findings.map((f) => f.code) });
  r = run("release-evidence.mjs", ["report", "--attestation", attP, "--ledger", ledgerP, "--fetch-report", frP, "--out", outP]);
  const E2 = JSON.parse(fs.readFileSync(outP, "utf8"));
  check("CLI: a pages ledger reported without --static-publisher is static-publisher-inconsistent, not verified", E2.verdict !== "verified"
    && E2.findings.some((f) => f.code === "static-publisher-inconsistent"), E2.findings.map((f) => f.code));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- schema
{
  let S = null; try { S = JSON.parse(fs.readFileSync(SCHEMA, "utf8")); } catch (e) { check("schema: parses", false, e.message); }
  // A small validator for the subset the schema uses (type, required, enum, properties, additionalProperties, pattern, const, null unions).
  const types = (t) => (Array.isArray(t) ? t : [t]);
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  function validate(s, v, at = "$") {
    const errs = [];
    if (s.type && !types(s.type).some((t) => t === typeOf(v) || (t === "number" && typeof v === "number"))) return [`${at}: ${typeOf(v)} is not ${types(s.type).join("|")}`];
    if (s.enum && !s.enum.includes(v)) errs.push(`${at}: ${JSON.stringify(v)} not in enum`);
    if (s.pattern && typeof v === "string" && !new RegExp(s.pattern).test(v)) errs.push(`${at}: ${v} does not match ${s.pattern}`);
    if (typeOf(v) === "object") {
      for (const r of s.required ?? []) if (!(r in v)) errs.push(`${at}: missing ${r}`);
      for (const [k, sub] of Object.entries(s.properties ?? {})) if (k in v) errs.push(...validate(sub, v[k], `${at}.${k}`));
      if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!(k in (s.properties ?? {}))) errs.push(`${at}: unexpected ${k}`);
    }
    return errs;
  }
  if (S) {
    const outs = cases.filter((k) => k.static_publisher === "pages").map((k) => evaluate(k).static_release);
    const errs = outs.flatMap((o, i) => validate(S, o, `case${i}`));
    check(`schema: every pages-topology static_release validates against ${path.relative(root, SCHEMA)} (${outs.length} cases)`, errs.length === 0, errs);
    const bad = { ...outs[0], verified: "yes" };
    check("schema: a static_release whose verified is not a boolean is refused", validate(S, bad).length > 0);
    const bad2 = { ...outs[0] }; delete bad2.records;
    check("schema: a static_release with no records block is refused", validate(S, bad2).length > 0);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
