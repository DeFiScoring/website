#!/usr/bin/env node
// Release-boundary scenarios across the release lane's modules (#126, #133).
//
// Drives the three pieces end to end with local stubs: no network, no
// credentials, no deploy.
//   scripts/release-record.mjs  (#132, PR #284): one record and end state per run
//   scripts/release-ledger.mjs  (#133, PR #297): ledger, current, rollback target, publisher
//   scripts/attest.mjs          (#133, PR #291): what production serves vs main
//
// Scenarios (test/fixtures/release-boundary/scenarios.json) cover the two
// boundaries #126/#133 care about: a deployed revision that differs from
// what the ledger says, and an upload that partly happened vs a verification
// that did or did not pass.
//
//   node test/release-boundary.mjs                       # modules from this tree
//   node test/release-boundary.mjs --root <dir>          # modules from another tree
//   node test/release-boundary.mjs --prs 284@sha 297@sha # modules from pinned PR heads (read-only git)
//
// A stage whose module is absent is reported "not tested (module absent)",
// never as a pass. Registered in test/run.mjs once all three modules are in the tree.
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const FX = JSON.parse(readFileSync(path.join(here, "fixtures", "release-boundary", "scenarios.json"), "utf8"));
const MODULES = { record: "scripts/release-record.mjs", ledger: "scripts/release-ledger.mjs", attest: "scripts/attest.mjs" };

const args = process.argv.slice(2);
let root = repo, tmp = null;
const ri = args.indexOf("--root");
if (ri >= 0) root = path.resolve(args[ri + 1]);
const pi = args.indexOf("--prs");
const pins = [];
if (pi >= 0) {
  tmp = mkdtempSync(path.join(tmpdir(), "relbound-"));
  root = tmp;
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  for (const spec of args.slice(pi + 1).filter((a) => !a.startsWith("--"))) {
    const [pr, pin] = spec.replace(/^#/, "").split("@");
    git("fetch", "-q", "origin", `pull/${pr}/head`);
    const sha = git("rev-parse", "FETCH_HEAD");
    if (pin && !sha.startsWith(pin)) { console.error(`#${pr}: pinned ${pin} but head is ${sha.slice(0, 8)}`); process.exit(2); }
    pins.push(`#${pr}@${sha.slice(0, 8)}`);
    for (const rel of Object.values(MODULES)) {
      try {
        const src = execFileSync("git", ["show", `${sha}:${rel}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
        writeFileSync(path.join(tmp, rel), src);
      } catch { /* not in this PR */ }
    }
  }
}

const mods = {};
for (const [k, rel] of Object.entries(MODULES)) {
  const p = path.join(root, rel);
  mods[k] = existsSync(p) ? await import(pathToFileURL(p)) : null;
}

let passed = 0, failed = 0;
const notTested = new Set();
const ok = (c, m, d) => { if (c) { passed++; console.log(`  ✓ ${m}`); } else { failed++; console.log(`  ✗ ${m}${d !== undefined ? `\n      got ${JSON.stringify(d)}` : ""}`); } };

const main = FX.main_history;
const head = main[main.length - 1];
const relation = async (sha) => {
  const i = main.findIndex((c) => c.startsWith(sha) || sha.startsWith(c));
  if (i < 0) return "not-on-main";
  return i === main.length - 1 ? "identical" : "behind";
};
const BASE = "https://release.example.test";
function prodFetch(p) {
  const answer = (v, file) => {
    if (v === "unreachable") return Promise.reject(new Error("ECONNREFUSED"));
    if (file === "health") return Promise.resolve(new Response(JSON.stringify({ ok: true, release: v }), { headers: { "content-type": "application/json" } }));
    if (v === "html-fallback") return Promise.resolve(new Response("<!doctype html><title>home</title>", { headers: { "content-type": "text/html; charset=utf-8" } }));
    return Promise.resolve(new Response(JSON.stringify({ sha: v, built_at: "2026-12-09T00:00:00Z" }), { headers: { "content-type": "application/json" } }));
  };
  return (url) => answer(url.endsWith("/health") ? p.health : p.release_json, url.endsWith("/health") ? "health" : "site");
}

function smokeFor(run, i) {
  if (run.smoke_ok === undefined) return null;
  const names = ["worker-health", "worker-release", "site-release", "home-page", "badge-svg"];
  return { ok: run.smoke_ok, base: BASE, sha: run.commit, checked_at: `2026-12-09T1${i}:30:00Z`,
    results: names.map((name) => ({ name, ok: !(run.failing || []).includes(name), kind: "fixture", detail: null })) };
}

console.log(`modules from ${pins.length ? pins.join(" ") : path.relative(process.cwd(), root) || "."}: ` +
  Object.entries(mods).map(([k, m]) => `${k} ${m ? "loaded" : "absent"}`).join(", "));

for (const sc of FX.scenarios) {
  console.log(`\n${sc.name}`);
  const e = sc.expect;
  // 1. one record per run (#284)
  let records = null;
  if (!mods.record) notTested.add("record (scripts/release-record.mjs absent)");
  else {
    records = [];
    let lastVerified = null, uploadAttempt = {};
    sc.runs.forEach((run, i) => {
      const at = `2026-12-09T1${i}:00:00Z`;
      const verifyOnly = !!run.verify_only;
      // The receipt names its run and the candidate artifact it uploaded, as
      // deploy.yml records them: the ledger needs both for a rollback target (#553).
      const uploadRecord = verifyOnly ? null : mods.record.uploadSummary({
        commit: run.commit, outcome: run.deploy_step ?? run.upload, attempt: 1, at,
        runId: 9000 + i, artifactId: 7000 + i, artifactDigest: String(i).repeat(64),
        wranglerOutput: run.version_id ? JSON.stringify({ type: "deploy", version_id: run.version_id, targets: ["defiscoring.example.test"] }) : "",
        log: run.version_id ? `Uploaded 3 new or modified static assets (41 already uploaded)\nCurrent Version ID: ${run.version_id}` : "",
      });
      if (!verifyOnly) uploadAttempt[run.commit] = 1;
      const rec = mods.record.buildRecord({
        commit: run.commit, runId: 9000 + i, runAttempt: 1, event: verifyOnly ? "workflow_dispatch" : "push",
        test: "success", upload: verifyOnly ? "skipped" : run.upload, verify: run.verify, verifyOnly,
        uploadRecord, smoke: smokeFor(run, i), verifyAttempt: 1, lastVerified, at,
      });
      records.push(rec);
      if (rec.end_state === "published-verified" || rec.end_state === "verify-rerun-passed") lastVerified = run.commit;
    });
    ok(JSON.stringify(records.map((r) => r.end_state)) === JSON.stringify(e.end_states), `end states ${e.end_states.join(" → ")}`, records.map((r) => r.end_state));
    if (e.failing_checks) ok(JSON.stringify(records.map((r) => r.verify.failing_checks)) === JSON.stringify(e.failing_checks), "failing checks named per run", records.map((r) => r.verify.failing_checks));
    if (e.record_rollback) ok(JSON.stringify(records.map((r) => r.rollback_target)) === JSON.stringify(e.record_rollback), "each unverified record names the last verified commit", records.map((r) => r.rollback_target));
    for (const r of records) if (r.end_state === "published-unverified") ok(!!mods.record.summaryMarkdown(r).match(/live/i), `summary for ${r.commit.slice(0, 6)} says it is live`);
  }
  // 2. ledger (#297)
  let ledger = null;
  if (!mods.ledger) notTested.add("ledger (scripts/release-ledger.mjs absent)");
  else if (records) {
    ledger = mods.ledger.buildLedger(records);
    ok((ledger.current?.commit ?? null) === e.current, `ledger current is ${e.current}`, ledger.current?.commit ?? null);
    ok((ledger.rollback_target?.commit ?? null) === e.rollback, `rollback target is ${e.rollback}`, ledger.rollback_target?.commit ?? null);
  }
  // 3. attestation (#291), then publisher (#297)
  if (!mods.attest) notTested.add("attestation (scripts/attest.mjs absent)");
  else {
    const a = await mods.attest.attest({ base: BASE, mainSha: head, fetchImpl: prodFetch(sc.production), relation, retries: 0, retryDelayMs: 0, timeoutMs: 1000, at: "2026-12-09T20:00:00Z" });
    ok(a.state === e.attest, `attestation ${e.attest}`, { state: a.state, reason: a.reason });
    if (ledger && mods.ledger.identifyPublisher) {
      const who = mods.ledger.identifyPublisher(ledger, a);
      ok(who?.publisher === e.publisher, `serving publisher ${e.publisher}${e.basis ? ` (${e.basis})` : ""}`, who);
      if (e.publisher_is_older) ok(/older Actions release/.test(who?.reason || ""), "identified as an older Actions release, not the latest", who?.reason);
    }
  }
}

if (tmp) rmSync(tmp, { recursive: true, force: true });
for (const n of notTested) console.log(`\n  – not tested: ${n}`);
console.log(`\n${passed} passed, ${failed} failed${notTested.size ? `, ${notTested.size} stage(s) not tested` : ""}`);
process.exitCode = failed ? 1 : 0;
