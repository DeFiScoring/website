// One exact-revision release contract for the API Worker (deploy audit, S04).
//
// Nonproduction fixtures only: stub HTTP answers and temporary directories.
// No credential, no network, no Cloudflare. Each case the release gate must
// handle is driven through the real modules the workflow runs:
//
//   scripts/release-assets.mjs  candidate built once, carried to upload unchanged
//   scripts/smoke.mjs           both public markers name the exact commit
//   scripts/release-record.mjs  one end state per run, plus the rollback record
//
// A release of commit C is accepted only if the build job built C, the
// upload job uploaded those same bytes, and production then answers
// /health release == C and /release.json sha == C, each through a healthy
// HTTP 200 JSON response. A successful build somewhere else (for example a
// green "Workers Builds" check) is not evidence of what production serves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildManifest, verifyAgainst } from "../scripts/release-assets.mjs";
import { runSmoke, smokeRecord } from "../scripts/smoke.mjs";
import { uploadSummary, uploadStage, buildRecord, summaryMarkdown, endState } from "../scripts/release-record.mjs";
import { evaluateSchemaGate, migrationFiles, suggestFromDump, evaluateEvidence, healthDbId, columnsSha256, sha256 as sha256Hex, expectedRevision } from "../scripts/release-schema-gate.mjs";
import { evidenceManifest, DUMP_SQL, objectsSha256 } from "../scripts/schema-readiness.mjs";
import { releaseConfig } from "../scripts/release-assets.mjs";
import { parseJsonc, configFacts } from "../scripts/check-dryrun.mjs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const C = "0123456789abcdef0123456789abcdef01234567";      // the candidate
const PREV = "fedcba9876543210fedcba9876543210fedcba98";   // last verified release
const NEWER = "1111111111111111111111111111111111111111";  // main moved on
const VID = "9387077e-4093-436c-8fc9-535904364882";
const PREV_VID = "58fc0123-e2d6-474d-9b56-a727dc08b82b";
const BASE = "https://defiscoring.com";
const HOME = "<!doctype html><title>DeFi Scoring</title>";
const fast = { timeoutMs: 1000, retries: 0, retryDelayMs: 0, settle: 2, settleDelayMs: 0 };

// Production as a stub: what /health and /release.json answer, plus the
// fixed routes the other smoke checks read.
function production({ worker = C, site = C, siteMissing = false } = {}) {
  return async (url) => {
    const u = new URL(url);
    const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    if (u.hostname === "www.defiscoring.com") return new Response(null, { status: 301, headers: { location: `${BASE}${u.pathname}${u.search}` } });
    if (u.pathname === "/health") return json({ ok: true, release: worker });
    if (u.pathname === "/release.json") {
      return siteMissing ? new Response(HOME, { headers: { "content-type": "text/html" } }) : json({ sha: site });
    }
    if (u.pathname.startsWith("/badge/")) {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" aria-label="DeFi Score — no scan yet"></svg>', { headers: { "content-type": "image/svg+xml" } });
    }
    return new Response(`<html><head><title>DeFi Scoring</title></head></html>`, {
      headers: { "content-type": "text/html", "strict-transport-security": "max-age=63072000" } });
  };
}
const smokeOf = async (prod) => {
  const out = await runSmoke({ base: BASE, sha: C, fetchImpl: prod, ...fast });
  return { out, rec: smokeRecord(out, { base: BASE, sha: C }) };
};
const failing = (o) => o.results.filter((r) => !r.ok).map((r) => r.name);
const okUpload = uploadSummary({ commit: C, outcome: "success", attempt: 1,
  wranglerOutput: JSON.stringify({ type: "deploy", version_id: VID, targets: ["defiscoring.com/*"] }), log: "" });
// The last verified release's own record. Since #553 the rollback plan names a
// version only from evidence the ledger would accept: a schema-1 record whose
// smoke check is about its upload, with a version id and an artifact digest
// (fixture change, S02: this used to be a bare {commit, version_id} stub).
const prior = buildRecord({ commit: PREV, runId: "4242", runAttempt: 1, event: "push", test: "success", upload: "success", verify: "success",
  artifactDigest: "a".repeat(64),
  uploadRecord: { ...uploadSummary({ commit: PREV, outcome: "success", attempt: 1, runId: "4242", artifactDigest: "a".repeat(64),
    wranglerOutput: JSON.stringify({ type: "deploy", version_id: PREV_VID }), log: "", at: "2026-12-08T10:00:00Z" }) },
  smoke: { ok: true, base: BASE, sha: PREV, checked_at: "2026-12-08T10:01:00Z", results: [{ name: "worker-release", ok: true }] }, at: "2026-12-08T10:02:00Z" });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "release-contract-"));
const mk = (dir, files) => { for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); } return dir; };

try {
  // ---- the happy path: exact revision, both markers ----
  const site = mk(path.join(tmp, "site"), { "index.html": HOME, "release.json": `{"sha":"${C}"}\n` });
  const bundle = mk(path.join(tmp, "bundle"), { "index.js": "export default {}", "README.md": "generated at t1" });
  const m = buildManifest({ sha: C, site, bundle });
  const expect = { site: m.site.sha256, bundle: m.bundle.sha256 };
  check("contract: the built candidate, carried unchanged, passes the upload check against the build job's recorded digests",
    verifyAgainst(m, { sha: C, site, bundle, expect }).length === 0, verifyAgainst(m, { sha: C, site, bundle, expect }));
  let s = await smokeOf(production());
  let rec = buildRecord({ commit: C, test: "success", build: "success", upload: "success", verify: "success", uploadRecord: okUpload, smoke: s.rec, lastVerified: PREV });
  check("contract: both markers on the exact commit → published-verified, no rollback record", s.out.ok && rec.end_state === "published-verified" && rec.rollback === null, { s: s.out.results, rec });

  // ---- build success is not the served revision ----
  // What production showed on 2026-12-10: Workers Builds reported success on
  // main 727df06, but /health said release:null and /release.json was the HTML
  // fallback. A version uploaded without the markers is never credited.
  s = await smokeOf(production({ worker: null, siteMissing: true }));
  check("served ≠ built: a version without release markers (a Git-integration build) fails both identity checks",
    JSON.stringify(failing(s.out)) === '["worker-release","site-release"]', failing(s.out));
  s = await smokeOf(production({ worker: C, site: PREV }));
  check("served ≠ built: the Worker on C but the static site still on the previous build fails site-release",
    JSON.stringify(failing(s.out)) === '["site-release"]', failing(s.out));

  // ---- cancelled candidate ----
  check("cancelled candidate: tests or build cancelled → not-published (wrangler never ran with the token)",
    endState({ test: "cancelled", upload: "skipped", verify: "skipped" }) === "not-published" &&
    endState({ test: "success", build: "cancelled", upload: "skipped", verify: "skipped" }) === "not-published");
  const cancelledMidUpload = uploadSummary({ commit: C, outcome: "cancelled", attempt: 1, wranglerOutput: "", log: "" });
  check("cancelled candidate: upload cancelled while wrangler ran, no version id → outcome-uncertain, never 'nothing was published'",
    endState({ test: "success", upload: "cancelled", verify: "skipped", uploadRecord: cancelledMidUpload }) === "outcome-uncertain" &&
    !/nothing was published/i.test(uploadStage(cancelledMidUpload)), uploadStage(cancelledMidUpload));

  // ---- stale candidate ----
  const stale = uploadSummary({ commit: C, outcome: "skipped", attempt: 1, superseded: NEWER, wranglerOutput: "", log: "" });
  rec = buildRecord({ commit: C, test: "success", build: "success", upload: "success", verify: "skipped", uploadRecord: stale, lastVerified: PREV });
  check("stale candidate: commit no longer main's head → superseded, upload skipped, nothing to roll back",
    rec.end_state === "superseded" && rec.rollback === null && /not the head of main/.test(summaryMarkdown(rec)), rec);
  check("stale candidate: an artifact built for another commit is refused before upload",
    verifyAgainst(m, { sha: NEWER, site, bundle, expect }).some((p) => /manifest is for/.test(p)));

  // ---- wrong artifact ----
  // A different candidate that carries its own, self-consistent manifest: only
  // the build job's recorded digests catch it.
  const otherSite = mk(path.join(tmp, "other-site"), { "index.html": "<html>other</html>", "release.json": `{"sha":"${C}"}\n` });
  const otherBundle = mk(path.join(tmp, "other-bundle"), { "index.js": "export default {evil:1}" });
  const otherManifest = buildManifest({ sha: C, site: otherSite, bundle: otherBundle });
  check("wrong artifact: self-consistent on its own manifest (why the manifest alone is not enough)",
    verifyAgainst(otherManifest, { sha: C, site: otherSite, bundle: otherBundle }).length === 0);
  const wrong = verifyAgainst(otherManifest, { sha: C, site: otherSite, bundle: otherBundle, expect });
  check("wrong artifact: refused against the build job's recorded digests, naming both", wrong.filter((p) => /wrong or replaced artifact/.test(p)).length === 2, wrong);
  check("wrong artifact: refused when the build job recorded no digests at all",
    verifyAgainst(m, { sha: C, site, bundle, expect: { site: "", bundle: "" } }).some((p) => /nothing vouches/.test(p)));

  // ---- partial upload ----
  const partialWithId = { ...okUpload, outcome: "failure" };
  rec = buildRecord({ commit: C, test: "success", build: "success", upload: "failure", verify: "skipped", uploadRecord: partialWithId,
    lastVerified: PREV, lastVerifiedRecord: prior });
  check("partial upload: wrangler failed AFTER Cloudflare returned a version id → published-unverified, version named",
    rec.end_state === "published-unverified" && rec.upload.version_id === VID && uploadStage(partialWithId).includes(VID), rec);
  const partialNoId = uploadSummary({ commit: C, outcome: "failure", attempt: 1, wranglerOutput: "", log: "✘ [ERROR] A request to the Cloudflare API failed" });
  rec = buildRecord({ commit: C, test: "success", build: "success", upload: "failure", verify: "skipped", uploadRecord: partialNoId,
    lastVerified: PREV, lastVerifiedRecord: prior });
  check("partial upload: wrangler failed with no version id → outcome-uncertain, with the read-only state check and rollback record",
    rec.end_state === "outcome-uncertain" && rec.state_check && rec.rollback?.target_version_id === PREV_VID, rec);

  // ---- smoke mismatch ----
  s = await smokeOf(production({ worker: PREV }));
  rec = buildRecord({ commit: C, test: "success", build: "success", upload: "success", verify: "failure", uploadRecord: okUpload, smoke: s.rec,
    lastVerified: PREV, lastVerifiedRecord: prior, lastVerifiedRun: "4242" });
  check("smoke mismatch: the previous Worker still answering after the settle window → published-unverified, failing check named",
    rec.end_state === "published-unverified" && rec.verify.failing_checks.join() === "worker-release", rec.verify);

  // ---- missing stamp ----
  const unstamped = mk(path.join(tmp, "unstamped"), { "index.html": HOME });
  let err = null; try { buildManifest({ sha: C, site: unstamped, bundle }); } catch (e) { err = e.message; }
  check("missing stamp: the build job refuses a _site without release.json", /release\.json is null/.test(err || ""), err);
  fs.rmSync(path.join(site, "release.json"));
  check("missing stamp: the upload job refuses a candidate whose release.json went missing",
    verifyAgainst(m, { sha: C, site, bundle, expect }).some((p) => /release\.json is null/.test(p)));
  fs.writeFileSync(path.join(site, "release.json"), `{"sha":"${C}"}\n`);
  s = await smokeOf(production({ siteMissing: true }));
  check("missing stamp: production serving the HTML fallback for /release.json fails site-release after the settle window",
    JSON.stringify(failing(s.out)) === '["site-release"]' && /HTML fallback/.test(s.out.results.find((r) => r.name === "site-release").detail), s.out.results);

  // ---- rollback record ----
  s = await smokeOf(production({ worker: PREV }));
  rec = buildRecord({ commit: C, test: "success", build: "success", upload: "success", verify: "failure", uploadRecord: okUpload, smoke: s.rec,
    lastVerified: PREV, lastVerifiedRecord: prior, lastVerifiedRun: "4242" });
  const md = summaryMarkdown(rec);
  check("rollback record: names the last verified commit, its Cloudflare version id and run, owner-only",
    rec.rollback?.target_commit === PREV && rec.rollback.target_version_id === PREV_VID && rec.rollback.target_run_id === "4242" && rec.rollback.owner_only === true, rec.rollback);
  check("rollback record: steps are the dashboard/CLI rollback, then verify_only on the target, then the D1 caveat",
    rec.rollback.steps.length === 3 && rec.rollback.steps[0].includes(`wrangler rollback ${PREV_VID}`) &&
    rec.rollback.steps[1].includes(`commit=${PREV}`) && /D1 is not rolled back/.test(rec.rollback.steps[2]), rec.rollback.steps);
  check("rollback record: shown in the summary", md.includes(`version \`${PREV_VID}\``), md);
  rec = buildRecord({ commit: C, test: "success", upload: "success", verify: "failure", uploadRecord: okUpload, smoke: s.rec,
    lastVerified: PREV, lastVerifiedRecord: { ...prior, commit: NEWER } });
  check("rollback record: a fetched record for a different commit is not trusted for the version id",
    rec.rollback.target_commit === PREV && rec.rollback.target_version_id === null && /not a confirmed rollback target/.test(rec.rollback.steps[0]) && /names 111111111111/.test(rec.rollback.target_excluded), rec.rollback);
  rec = buildRecord({ commit: C, test: "success", upload: "success", verify: "failure", uploadRecord: okUpload, smoke: null,
    lastVerified: PREV, lastVerifiedRecord: { commit: PREV, run: { id: "4242" }, upload: { version_id: PREV_VID }, end_state: "published-verified" } });
  check("rollback record: a bare stub with a version id but no verified upload or artifact digest names no version (#553)",
    rec.rollback.target_commit === PREV && rec.rollback.target_version_id === null && rec.rollback.target_excluded, rec.rollback);
  rec = buildRecord({ commit: C, test: "success", upload: "success", verify: "failure", uploadRecord: okUpload, smoke: s.rec, lastVerified: null });
  check("rollback record: with no verified release on record, it says so instead of inventing a target",
    rec.rollback.target_commit === null && /No verified release/.test(rec.rollback.steps[0]), rec.rollback);
  rec = buildRecord({ commit: C, test: "success", build: "failure", upload: "skipped", verify: "skipped", lastVerified: PREV, lastVerifiedRecord: prior });
  check("rollback record: none when publication never started", rec.end_state === "not-published" && rec.rollback === null, rec);

  // ---- upload succeeded, then verification failed (S04-05) ----
  s = await smokeOf(production({ worker: C, site: C, siteMissing: false }));
  const badVerify = await smokeOf(production({ worker: C, site: PREV }));
  rec = buildRecord({ commit: C, test: "success", build: "success", candidate: "success", upload: "success", verify: "failure",
    uploadRecord: okUpload, smoke: badVerify.rec, lastVerified: PREV, lastVerifiedRecord: prior, lastVerifiedRun: "4242" });
  check("upload success → verification failure: published-unverified, the uploaded version id kept, failing check and rollback named",
    rec.end_state === "published-unverified" && rec.upload.version_id === VID && rec.verify.failing_checks.join() === "site-release" &&
    rec.rollback?.target_version_id === PREV_VID && /is live/.test(summaryMarkdown(rec)), rec);

  // ---- D1 schema readiness refuses before any upload step (S04-06) ----
  // main@f879b98's real slot pattern: 0001-0017 dense, then 0023, 0028, 0038.
  const dense = Array.from({ length: 17 }, (_, i) => `${String(i + 1).padStart(4, "0")}_m${i + 1}.sql`);
  const files = [...dense, "0023_rank_snapshots.sql", "0028_admin_audit_durable.sql", "0038_endpoint_hosting.sql"];
  const ATT = "0001-0017,0023,0028,0038";
  let g = evaluateSchemaGate({ files, readyThrough: ATT });
  check("schema gate: every candidate slot listed in the attestation → ready", g.ok && g.state === "ready" && g.ready_through === ATT, g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0023,0028" });
  check("schema gate: a migration the attestation does not list is refused, named", !g.ok && g.state === "refused" && g.pending.join() === "0038_endpoint_hosting.sql", g);
  const stacked = [...files, "0018_registry.sql", "0024_inclusion_decisions.sql"].sort();
  g = evaluateSchemaGate({ files: stacked, readyThrough: ATT });
  check("schema gate: out-of-order slots BELOW the newest attested one (0018, 0024 after 0038 shipped) are refused, named",
    !g.ok && g.pending.join() === "0018_registry.sql,0024_inclusion_decisions.sql", g);
  g = evaluateSchemaGate({ files, readyThrough: "0038" });
  check("schema gate: a bare high-water mark over a gapped history is refused as ambiguous, with the list to set instead",
    !g.ok && /ambiguous/.test(g.reason) && g.reason.includes(`"${ATT}"`), g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0038" });
  check("schema gate: a range spanning empty slots is refused as ambiguous (a later 0018 would pass unapplied)", !g.ok && /range 0001-0038 is ambiguous/.test(g.reason), g);
  g = evaluateSchemaGate({ files: dense, readyThrough: "0017_m17.sql" });
  check("schema gate: a bare mark over a dense history (one file per slot from 0001) is accepted", g.ok && g.state === "ready", g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0023,0028,0030_step_up.sql" });
  check("schema gate: an attestation naming no file in the candidate (renamed/renumbered slot) is refused, never guessed", !g.ok && /not in this candidate/.test(g.reason), g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0023,0028,0030,0038" });
  check("schema gate: an attested slot number with no file in the candidate is refused", !g.ok && /slot 0030/.test(g.reason), g);
  g = evaluateSchemaGate({ files: [...files, "0038_endpoint_hosting_b.sql"].sort(), readyThrough: ATT });
  check("schema gate: two files sharing a slot attested only by number are both pending (which one was applied is unknown)", !g.ok && g.pending.join() === "0038_endpoint_hosting.sql,0038_endpoint_hosting_b.sql", g);
  g = evaluateSchemaGate({ files: [...files, "0038_endpoint_hosting_b.sql"].sort(), readyThrough: `${ATT.replace(",0038", "")},0038_endpoint_hosting.sql,0038_endpoint_hosting_b.sql` });
  check("schema gate: both files sharing a number, each attested by name → ready", g.ok, g);
  g = evaluateSchemaGate({ files, readyThrough: "through 0038" });
  check("schema gate: a malformed attestation is refused", !g.ok && /malformed/.test(g.reason), g);
  // Precise refusals (S04-N13): the exact token, both overlapping entries, the files sharing a slot.
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0023,0028,0038x" });
  check("schema gate: a malformed entry is named exactly", !g.ok && g.reason.includes('entry "0038x"'), g);
  g = evaluateSchemaGate({ files, readyThrough: "0017-0001,0023" });
  check("schema gate: a backwards range is refused, named", !g.ok && g.reason.includes('range "0017-0001" runs backwards'), g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,,0023" });
  check("schema gate: a stray comma is refused", !g.ok && /empty entry/.test(g.reason), g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0010-0012,0023,0028,0038" });
  check("schema gate: overlapping ranges are refused, naming both entries", !g.ok && /slot 0010 is attested twice, by "0001-0017" and "0010-0012"/.test(g.reason), g);
  g = evaluateSchemaGate({ files, readyThrough: "0001-0017,0023,0023_rank_snapshots.sql,0028,0038" });
  check("schema gate: a slot attested by number and again by file name is refused", !g.ok && /slot 0023 is attested twice/.test(g.reason), g);
  g = evaluateSchemaGate({ files: [...files, "0038_endpoint_hosting_b.sql"].sort(), readyThrough: "0001-0038" });
  check("schema gate: a range over a shared slot names both files", !g.ok && g.reason.includes("0038 (0038_endpoint_hosting.sql, 0038_endpoint_hosting_b.sql)"), g);

  // #266's actual candidate tree (2be1c54): the gate names every unapplied migration (S04-N12, N14, N16).
  const pr266 = [...dense.slice(0, 17), "0018_registry.sql", "0023_rank_snapshots.sql", "0024_inclusion_decisions.sql", "0027_cap_observations.sql",
    "0028_admin_audit_durable.sql", "0036_correction_requests.sql", "0037_coverage_metrics.sql", "0038_endpoint_hosting.sql"];
  const STACK = "0018_registry.sql,0024_inclusion_decisions.sql,0027_cap_observations.sql,0036_correction_requests.sql,0037_coverage_metrics.sql";
  g = evaluateSchemaGate({ files: pr266, readyThrough: ATT });
  check("schema gate on #266: today's production attestation names all five unapplied stack migrations, in order", !g.ok && g.pending.join() === STACK, g);
  g = evaluateSchemaGate({ files: pr266, readyThrough: "0001-0018,0023-0024,0027-0028,0036-0038" });
  check("schema gate on #266: the sparse list after migrate:remote → ready", g.ok, g);
  g = evaluateSchemaGate({ files: pr266, readyThrough: "0001-0038" });
  check("schema gate on #266: a dense range over its empty slots (0019-0022, 0025-0026, 0029-0035) is still refused", !g.ok && /0019-0022,0025-0026,0029-0035 have no file/.test(g.reason), g);
  g = evaluateSchemaGate({ files: pr266, readyThrough: "" });
  check("schema gate on #266: an empty attestation is reported as unchecked, not as ready", g.ok && g.state === "unattested" && /25 migration file\(s\) in this candidate are unchecked/.test(g.reason), g);
  check("schema gate on #266: an empty attestation with --require refuses", !evaluateSchemaGate({ files: pr266, readyThrough: "", require: true }).ok);

  // #391 stays the source of truth (S04-N15): the gate only transcribes the dump it reads.
  const mainRecorded = files.slice();
  let sug = suggestFromDump({ migrations: mainRecorded }, pr266);
  check("suggest: a #391 dump of today's d1_migrations → the attestation, and #266's five files as pending", sug.ok && sug.attestation === ATT && sug.pending.join() === STACK, sug);
  check("suggest → gate round trip refuses #266 until migrate:remote", !evaluateSchemaGate({ files: pr266, readyThrough: sug.attestation }).ok);
  sug = suggestFromDump({ migrations: [...mainRecorded, "0030_step_up.sql"] }, pr266);
  check("suggest: a recorded name the candidate lacks is #391's drift: no attestation is offered", !sug.ok && /0030_step_up\.sql/.test(sug.reason) && /drift/.test(sug.reason), sug);
  sug = suggestFromDump({ migrations: [...mainRecorded, "0038_endpoint_hosting_b.sql"] }, [...files, "0038_endpoint_hosting_b.sql"].sort());
  check("suggest: a shared slot is transcribed by file name, and the gate accepts it", sug.ok && /0038_endpoint_hosting\.sql,0038_endpoint_hosting_b\.sql/.test(sug.attestation) &&
    evaluateSchemaGate({ files: [...files, "0038_endpoint_hosting_b.sql"].sort(), readyThrough: sug.attestation }).ok, sug);
  check("suggest: a dump without a migrations list is refused", !suggestFromDump({}, files).ok);
  g = evaluateSchemaGate({ files, readyThrough: "" });
  check("schema gate: no attestation → reported, not enforced (owner turns enforcement on by setting the variable)", g.ok && g.state === "unattested", g);
  check("schema gate: no attestation with --require → refused", !evaluateSchemaGate({ files, readyThrough: "", require: true }).ok);
  // Release check 27: /health is parsed as JSON and proves liveness and the
  // Worker revision, never schema readiness. A production whose /health is
  // perfectly healthy for this exact candidate still leaves both D1 gates
  // closed when there is no attestation or evidence, and a health body handed
  // to them changes nothing.
  {
    const healthy = await smokeOf(production());
    const hRow = healthy.out.results.find((r) => r.name === "worker-health");
    check("#27 /health {ok:true, release:C} passes worker-health and worker-release (liveness and revision only)",
      hRow?.ok && healthy.out.results.find((r) => r.name === "worker-release")?.ok, healthy.out.results);
    check("#27 the smoke record claims nothing about the D1 schema", !/schema[-_ ]?read|d1|migration/i.test(JSON.stringify(healthy.rec).replace(/"schema":1/, "")), healthy.rec);
    const gHealthy = evaluateSchemaGate({ files, readyThrough: "", require: true, health: { ok: true, release: C } });
    check("#27 a healthy /health does not open the attestation gate: no attestation with --require is still refused",
      !gHealthy.ok && gHealthy.state === "unattested", gHealthy);
    const eHealthy = await evaluateEvidence({ manifestText: null, databaseId: "db", maxAgeHours: 24, health: { ok: true, release: C } });
    check("#27 a healthy /health does not open the evidence gate: no D1 evidence manifest is still 'missing'",
      !eHealthy.ok && eHealthy.state === "missing", eHealthy);
    const gateSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/release-schema-gate.mjs"), "utf8")
      .replace(/^\s*\/\/.*$/gm, "");
    check("#27 the schema gate never requests /health or anything else over the network",
      !/\bfetch\s*\(|["'`]\/health\b|https?:\/\//.test(gateSrc), (gateSrc.match(/\bfetch\s*\(|["'`]\/health\b|https?:\/\/[^\s"'`]*/g) || []));
  }
  check("schema gate: the real migrations/ directory is read (sorted, .sql only)", migrationFiles().length > 0 && migrationFiles().every((f) => /^\d{4}_.+\.sql$/.test(f)));
  rec = buildRecord({ commit: C, test: "success", build: "success", candidate: "failure", schema: "refused", upload: "skipped", verify: "skipped",
    lastVerified: PREV, lastVerifiedRecord: prior });
  check("schema gate refusal → not-published: the candidate job failed, the upload job never started, no rollback needed",
    rec.end_state === "not-published" && rec.rollback === null && /D1 schema readiness refused/.test(summaryMarkdown(rec)), summaryMarkdown(rec));

  // ---- superseded before the production lane ----
  rec = buildRecord({ commit: C, test: "success", build: "success", candidate: "success", candidateSuperseded: NEWER, upload: "skipped", verify: "skipped",
    artifactId: "5123456789", artifactDigest: "sha256:7e67cb44", lastVerified: PREV });
  check("candidate superseded before production: end state superseded with no upload record; artifact id/digest kept as evidence",
    rec.end_state === "superseded" && rec.candidate.superseded_by === NEWER && rec.candidate.artifact_id === "5123456789" &&
    /not the head of main \(head: `111111111111`\)/.test(summaryMarkdown(rec)), summaryMarkdown(rec));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- production routes and bindings are never substituted (S04-07) ----
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cfg = parseJsonc(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8"));
  const rel = releaseConfig(cfg);
  check("config: no `env` or `previews` block that could swap bindings or routes per environment",
    !("env" in cfg) && !("previews" in cfg) && !("env" in rel), Object.keys(cfg));
  check("config: the release config keeps exactly the production routes (apex and www, zone defiscoring.com)",
    JSON.stringify(rel.routes) === JSON.stringify([{ pattern: "defiscoring.com/*", zone_name: "defiscoring.com" }, { pattern: "www.defiscoring.com/*", zone_name: "defiscoring.com" }]), rel.routes);
  const ids = (c) => JSON.stringify({ kv: c.kv_namespaces, d1: c.d1_databases, ai: c.ai, assets: c.assets, vars: c.vars ?? null });
  check("config: the release config keeps every binding and resource id unchanged", ids(rel) === ids(cfg) && JSON.stringify(configFacts(rel)) === JSON.stringify(configFacts(cfg)));
  check("config: no preview_id / preview_database_id that would point a preview at other data than declared",
    !(cfg.kv_namespaces || []).some((k) => "preview_id" in k) && !(cfg.d1_databases || []).some((d) => "preview_database_id" in d));
}

// ---- Browser tooling retry, run offline (S04-N19) ----
// The real `run:` line of deploy.yml's install step (since #579 the shared
// scripts/browser-install.sh), executed from the repository root with stub
// `npx` and `sleep` first on PATH: no network, no browser download, no wait.
{
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const wf = fs.readFileSync(path.join(repoRoot, ".github/workflows/deploy.yml"), "utf8");
  const block = ((wf.match(/- name: Install Playwright Chromium\n\s+run: (.+)\n/) || [])[1] || "").trim();
  check("retry: deploy.yml's install step runs the shared install script", block === "scripts/browser-install.sh chromium", block);
  const run = (failures) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-retry-"));
    fs.writeFileSync(path.join(dir, "npx"), `#!/bin/bash\necho "$*" >> "${dir}/calls"\nn=$(wc -l < "${dir}/calls")\n[ "$n" -gt ${failures} ]\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "sleep"), `#!/bin/bash\necho "$1" >> "${dir}/sleeps"\n`, { mode: 0o755 });
    const r = spawnSync("bash", ["-c", block], { cwd: repoRoot, env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
    const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n") : []);
    const out = { status: r.status, calls: read("calls"), sleeps: read("sleeps"), stdout: r.stdout };
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };
  let r = run(0);
  check("retry: a first-time install succeeds with one call and no wait", r.status === 0 && r.calls.length === 1 && r.sleeps.length === 0, r);
  r = run(2);
  check("retry: two transient failures, then success → exit 0 after 3 calls, waits 15 s and 30 s", r.status === 0 && r.calls.length === 3 && r.sleeps.join() === "15,30" &&
    (r.stdout.match(/::warning::browser install attempt/g) || []).length === 2, r);
  r = run(3);
  check("retry: three failures → the step fails (exit 1): the candidate never reaches upload", r.status === 1 && r.calls.length === 3, r);
  const runsOn = [...wf.matchAll(/^\s+runs-on:\s*(\S+)/gm)].map((m) => m[1]);
  check("runner: every deploy.yml job runs on one pinned image, never a moving -latest label (run #111: 26.04 broke --with-deps)",
    runsOn.length >= 5 && runsOn.every((r) => r === "ubuntu-24.04"), runsOn);
  check("retry: every attempt installs the same thing (chromium with deps; version from the lockfile, no @version)",
    r.calls.every((c) => c === "playwright install --with-deps chromium"), r.calls);
  const lock = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package-lock.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
  const pinned = { ...pkg.dependencies, ...pkg.devDependencies }.playwright;
  check("retry: playwright is pinned exactly and the lockfile agrees", /^\d+\.\d+\.\d+$/.test(pinned) && lock.packages["node_modules/playwright"]?.version === pinned, pinned);
}

// ---- D1 evidence manifest (#550) ----
// Each refusal the issue lists has its own fixture here, built from a copy of
// the real migrations/ and wrangler.jsonc in a temporary candidate tree. The
// two probes from the #550 check (edited bytes in 0012, 0020 renamed in its
// slot) return `ready` from the slot-list gate on main; here they refuse.
{
  const { DatabaseSync } = await import("node:sqlite");
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const all = migrationFiles(path.join(repo, "migrations"));
  const DB_ID = healthDbId(path.join(repo, "wrangler.jsonc"));
  check("evidence: the HEALTH_DB id is read from wrangler.jsonc", /^[0-9a-f-]{36}$/.test(DB_ID ?? ""), DB_ID);
  const tree = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "d1-evidence-"));
    fs.cpSync(path.join(repo, "migrations"), path.join(d, "migrations"), { recursive: true });
    fs.copyFileSync(path.join(repo, "wrangler.jsonc"), path.join(d, "wrangler.jsonc"));
    return d;
  };
  const dumpOf = (names) => {
    const db = new DatabaseSync(":memory:");
    for (const n of names) db.exec(fs.readFileSync(path.join(repo, "migrations", n), "utf8"));
    const columns = db.prepare(DUMP_SQL.columns).all().map((r) => ({ ...r }));
    const objects = db.prepare(DUMP_SQL.objects).all().map((r) => ({ ...r }));
    db.close();
    return { migrations: [...names], columns, objects };
  };
  const T0 = "2026-12-14T09:00:00.000Z";
  const NOW = new Date("2026-12-14T12:00:00.000Z");
  const text = (m) => JSON.stringify(m, null, 2) + "\n";
  const cand = tree();
  const dirs = [cand];
  try {
    const full = await evidenceManifest(repo, dumpOf(all), { databaseId: DB_ID, takenAt: T0, state: "ready" });
    const base = { candidateRoot: cand, databaseId: DB_ID, now: NOW, maxAgeHours: 24 };
    const ev = (m, extra = {}) => evaluateEvidence({ ...base, manifestText: typeof m === "string" ? m : text(m), ...extra });
    let e = await ev(full);
    check("evidence: a manifest recording every candidate file, byte for byte, in the bound database → ready, exit 0",
      e.ok && e.state === "ready" && e.evidence.sha256 === sha256Hex(text(full)) && e.evidence.taken_at === T0 && e.evidence.age_hours === 3, e);
    check("evidence: the manifest records columns_sha256 the gate recomputes", full.columns_sha256 === columnsSha256(full.columns) && full.migrations.length === all.length);

    e = await evaluateEvidence({ ...base, manifestText: null });
    check("evidence: no manifest → missing", !e.ok && e.state === "missing", e);
    e = await ev(full, { now: new Date("2026-12-15T09:00:01.000Z") });
    check("evidence: older than the maximum age (24 h) → stale, named with its age", !e.ok && e.state === "stale" && /24 h ago, older than the maximum age of 24 h/.test(e.reason), e);
    e = await ev(full, { now: new Date("2026-12-14T08:00:00.000Z") });
    check("evidence: taken_at in the future → stale (refused)", !e.ok && e.state === "stale" && /in the future/.test(e.reason), e);
    e = await ev(full, { maxAgeHours: null });
    check("evidence: no maximum age set → unconfigured (the owner's decision), refused", !e.ok && e.state === "unconfigured", e);
    e = await ev({ ...full, database_id: "00000000-0000-4000-8000-000000000000" });
    check("evidence: a database id that is not wrangler.jsonc's HEALTH_DB id → wrong-database", !e.ok && e.state === "wrong-database" && e.reason.includes(DB_ID), e);
    e = await ev(full, { expectSha256: "0".repeat(64) });
    check("evidence: upload re-check: the manifest changed after the candidate job evaluated it → evidence-changed", !e.ok && e.state === "evidence-changed", e);
    e = await ev(full, { expectSha256: sha256Hex(text(full)) });
    check("evidence: upload re-check with the same manifest → ready", e.ok, e);

    // Probe 1 from #550: 0020 renamed in its own slot.
    const ren = tree(); dirs.push(ren);
    const r20 = all.find((f) => f.startsWith("0020_"));
    fs.renameSync(path.join(ren, "migrations", r20), path.join(ren, "migrations", r20.replace(/\.sql$/, "_v2.sql")));
    e = await ev(full, { candidateRoot: ren });
    check("evidence: a recorded name the candidate lacks, renamed in the same slot → renamed, naming both names",
      !e.ok && e.state === "renamed" && e.reason.includes(`${r20} (slot 0020 now holds ${r20.replace(/\.sql$/, "_v2.sql")})`), e);
    // The transitional slot list, set from the dump before the rename, still says ready: the defect #550 reports.
    const oldGate = evaluateSchemaGate({ files: migrationFiles(path.join(ren, "migrations")), readyThrough: suggestFromDump({ migrations: all }, all).attestation });
    check("evidence: (contrast) the transitional slot list cannot see that rename; only the manifest refuses it", oldGate.ok && oldGate.state === "ready", oldGate);

    // Probe 2 from #550: bytes appended to an applied migration.
    const ed = tree(); dirs.push(ed);
    const w12 = all.find((f) => f.startsWith("0012_"));
    fs.appendFileSync(path.join(ed, "migrations", w12), "\nDROP TABLE IF EXISTS watched_wallets;\n");
    e = await ev(full, { candidateRoot: ed });
    check("evidence: an applied migration whose bytes differ from the recorded sha256 → changed, named", !e.ok && e.state === "changed" && e.problems.join() === w12, e);

    // The database lacks a table a recorded migration creates: #391 drift.
    const t = full.columns[0].tbl;
    const cols = full.columns.filter((c) => c.tbl !== t);
    e = await ev({ ...full, columns: cols, columns_sha256: columnsSha256(cols) });
    check("evidence: readiness recomputed from the manifest is drift → drift, naming the table", !e.ok && e.state === "drift" && e.reason.includes(`missing-table: ${t}`), e);
    e = await ev({ ...full, readiness: "ready", columns: cols, columns_sha256: columnsSha256(cols) });
    check("evidence: a manifest that claims `ready` is not believed: readiness is recomputed", !e.ok && e.state === "drift", e);

    // Indexes and triggers are part of the evidence, not only tables and columns.
    const uidx = full.objects.find((o) => o.kind === "index" && Number(o.uniq) === 1 && o.origin === "c");
    const noIdx = full.objects.filter((o) => o !== uidx);
    e = await ev({ ...full, objects: noIdx, objects_sha256: objectsSha256(noIdx) });
    check(`evidence: a unique index a recorded migration creates is missing (${uidx?.name}) → drift, naming it, though every table and column is present`,
      !e.ok && e.state === "drift" && e.reason.includes(`missing-index: ${uidx?.tbl}.${uidx?.name}`), e);
    const trg = full.objects.find((o) => o.kind === "trigger");
    const noTrg = full.objects.filter((o) => o !== trg);
    e = await ev({ ...full, objects: noTrg, objects_sha256: objectsSha256(noTrg) });
    check(`evidence: a guard trigger is missing (${trg?.name}) → drift, naming it`, !e.ok && e.state === "drift" && e.reason.includes(`missing-trigger: ${trg?.tbl}.${trg?.name}`), e);
    const { objects: _o, objects_sha256: _os, ...noObjects } = full;
    e = await ev(noObjects);
    check("evidence: a manifest without index and trigger rows (an older two-query dump) → malformed, never ready from tables alone", !e.ok && e.state === "malformed" && /objects/.test(e.reason), e);
    e = await ev({ ...full, objects: noIdx });
    check("evidence: objects edited after capture (objects_sha256 no longer matches) → malformed", !e.ok && e.state === "malformed" && /objects_sha256/.test(e.reason), e);

    // The expected schema revision and the candidate commit (items 42-43).
    const SHA = "c".repeat(40), OTHER = "d".repeat(40);
    const rev = expectedRevision(cand);
    e = await ev(full, { candidateCommit: SHA, artifactManifestText: JSON.stringify({ schema: 1, sha: SHA }) });
    check("evidence: the result names the expected schema revision (newest file, count, sha256 over names and bytes) and the candidate commit",
      e.ok && e.expected_revision.latest === all[all.length - 1] && e.expected_revision.files === all.length && /^[0-9a-f]{64}$/.test(e.expected_revision.migrations_sha256) &&
      e.evidence.expected_revision.migrations_sha256 === rev.migrations_sha256 && e.evidence.candidate_commit === SHA, e);
    e = await ev(full, { candidateRoot: ed });
    check("evidence: an edited migration changes the expected revision's sha256", e.expected_revision.migrations_sha256 !== rev.migrations_sha256, e.expected_revision);
    e = await ev(full, { candidateCommit: SHA, artifactManifestText: JSON.stringify({ schema: 1, sha: OTHER }) });
    check("evidence: a release artifact built for another commit than the schema evaluation → other-candidate, naming both", !e.ok && e.state === "other-candidate" && e.reason.includes(OTHER) && e.reason.includes(SHA), e);
    e = await ev(full, { artifactManifestText: JSON.stringify({ schema: 1, sha: SHA }) });
    check("evidence: an artifact manifest with no --candidate-commit → other-candidate (the commit is unknown, not assumed)", !e.ok && e.state === "other-candidate", e);
    e = await ev(full, { candidateCommit: SHA, artifactManifestText: "" });
    check("evidence: an unreadable artifact manifest → other-candidate", !e.ok && e.state === "other-candidate", e);

    // A stale attestation cannot satisfy a current gate (item 44): evidence
    // that was ready for the previous candidate is refused for this one,
    // whether it aged out, or the candidate gained a migration since.
    e = await ev(full, { now: new Date(Date.parse(T0) + 24 * 3600e3 + 1000), candidateCommit: SHA, artifactManifestText: JSON.stringify({ schema: 1, sha: SHA }) });
    check("evidence: ready evidence one second past the maximum age is stale for the current candidate, with the same commit and artifact", !e.ok && e.state === "stale", e);

    // The candidate adds a migration the evidence does not record.
    const last = all[all.length - 1];
    const partial = await evidenceManifest(repo, dumpOf(all.slice(0, -1)), { databaseId: DB_ID, takenAt: T0, state: "pending" });
    e = await ev(partial);
    check("evidence: a candidate migration the manifest does not record → pending, named", !e.ok && e.state === "pending" && e.pending.join() === last, e);

    // Hand edits that the manifest's own hashes expose.
    e = await ev({ ...full, columns: full.columns.slice(1) });
    check("evidence: columns edited after capture (columns_sha256 no longer matches) → malformed", !e.ok && e.state === "malformed" && /edited after it was taken/.test(e.reason), e);
    const { [all[3]]: _drop, ...lessFiles } = full.files;
    e = await ev({ ...full, files: lessFiles });
    check("evidence: a recorded name without a sha256 → malformed, named", !e.ok && e.state === "malformed" && e.reason.includes(all[3]), e);
    e = await ev("{not json");
    check("evidence: not JSON → malformed", !e.ok && e.state === "malformed", e);
    e = await ev({ ...full, schema: 2 });
    check("evidence: an unknown manifest schema → malformed", !e.ok && e.state === "malformed", e);

    // The CLI the workflow calls: exit codes, no credential, no network.
    const gate = path.join(repo, "scripts/release-schema-gate.mjs");
    const mpath = path.join(cand, "evidence.json");
    fs.writeFileSync(mpath, text(full));
    const cli = (args, env = {}) => spawnSync(process.execPath, [gate, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
    let c = cli(["--manifest", path.join(cand, "absent.json"), "--candidate-root", cand, "--max-age-hours", "24", "--require"]);
    check("evidence CLI: --require with no manifest → exit 1 (missing)", c.status === 1 && /D1 evidence refused \(missing\)/.test(c.stdout), c.stdout + c.stderr);
    c = cli(["--manifest", mpath, "--candidate-root", cand, "--max-age-hours", "24", "--now", "2026-12-16T00:00:00Z"]);
    check("evidence CLI: a stale manifest → exit 1", c.status === 1 && /\(stale\)/.test(c.stdout), c.stdout + c.stderr);
    const jpath = path.join(cand, "evidence-result.json");
    c = cli(["--manifest", mpath, "--candidate-root", cand, "--now", "2026-12-14T12:00:00Z", "--json", jpath], { D1_EVIDENCE_MAX_AGE_HOURS: "24" });
    check("evidence CLI: a current manifest → exit 0; the maximum age can come from D1_EVIDENCE_MAX_AGE_HOURS; the database id from the candidate's wrangler.jsonc",
      c.status === 0 && JSON.parse(fs.readFileSync(jpath, "utf8")).evidence.sha256 === sha256Hex(text(full)), c.stdout + c.stderr);
    c = cli(["--manifest", mpath, "--candidate-root", cand, "--now", "2026-12-14T12:00:00Z"]);
    check("evidence CLI: no maximum age anywhere → exit 1 (unconfigured)", c.status === 1 && /unconfigured/.test(c.stdout), c.stdout);

    // The emitter: same bytes in, the manifest the gate accepts out.
    const dpath = path.join(cand, "dump.json");
    fs.writeFileSync(dpath, JSON.stringify(dumpOf(all)));
    const opath = path.join(cand, "emitted.json");
    c = spawnSync(process.execPath, [path.join(repo, "scripts/schema-readiness.mjs"), "--dump", dpath, "--emit-manifest", opath, "--database-id", DB_ID, "--taken-at", T0], { encoding: "utf8", env: { PATH: process.env.PATH } });
    check("emit-manifest: writes the manifest from a read-only dump; it equals the one built in-process", c.status === 0 && fs.readFileSync(opath, "utf8") === text(full), c.stderr);
    c = spawnSync(process.execPath, [path.join(repo, "scripts/schema-readiness.mjs"), "--dump", dpath, "--emit-manifest", opath + ".x"], { encoding: "utf8", env: { PATH: process.env.PATH } });
    check("emit-manifest: refused (exit 2) without --database-id; nothing written", c.status === 2 && !fs.existsSync(opath + ".x"), c.stderr);

    // The release record carries the evidence identity, not only the state.
    const rec = buildRecord({ commit: C, test: "success", build: "success", candidate: "success", schema: "ready", upload: "skipped", verify: "skipped",
      schemaEvidence: { ...JSON.parse(fs.readFileSync(jpath, "utf8")).evidence, state: "ready" } });
    check("release record: shows the evidence sha256 and capture time", rec.candidate.schema_evidence?.sha256 === sha256Hex(text(full)) &&
      rec.candidate.schema_evidence.taken_at === T0 && summaryMarkdown(rec).includes(`sha256:${sha256Hex(text(full)).slice(0, 16)}`), rec.candidate);
    {
      const r1 = await ev(full, { candidateCommit: C, artifactManifestText: JSON.stringify({ schema: 1, sha: C }) });
      const recOk = buildRecord({ commit: C, test: "success", build: "success", candidate: "success", schema: "ready", upload: "skipped", verify: "skipped",
        schemaEvidence: { ...r1.evidence, state: r1.state } });
      check("release record: names the expected schema revision and the commit the evidence was judged for, matching the artifact's",
        recOk.candidate.schema_evidence.expected_revision?.latest === all[all.length - 1] && recOk.candidate.schema_evidence.candidate_commit === C &&
        recOk.candidate.schema_evidence.commit_matches === true && summaryMarkdown(recOk).includes(`expects \`${all[all.length - 1]}\``), recOk.candidate);
      const recBad = buildRecord({ commit: C, test: "success", build: "success", candidate: "success", schema: "ready", upload: "skipped", verify: "skipped",
        schemaEvidence: { ...r1.evidence, candidate_commit: "e".repeat(40), state: r1.state } });
      check("release record: evidence judged for another commit is flagged (commit_matches false), not shown as this release's",
        recBad.candidate.schema_evidence.commit_matches === false && /judged for `eeeeeeeeeeee`, not this commit/.test(summaryMarkdown(recBad)), summaryMarkdown(recBad));
    }
    const refusedRec = buildRecord({ commit: C, test: "success", build: "success", candidate: "failure", schema: "stale", upload: "skipped", verify: "skipped" });
    check("release record: an evidence refusal in the candidate job → not-published, naming the state",
      refusedRec.end_state === "not-published" && /D1 evidence refused \(stale\)/.test(summaryMarkdown(refusedRec)), summaryMarkdown(refusedRec));
  } finally {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
