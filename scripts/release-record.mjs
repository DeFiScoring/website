#!/usr/bin/env node
// Release record for the production deploy workflow (#132).
//
// Upload and verification are separate jobs with separate results. This
// script turns their outputs into one machine-readable record per run and a
// summary that states exactly one end state:
//
//   not-published         tests, preflight, build or upload failed: production
//                         still serves the previous release
//   published-verified    uploaded, then every smoke check passed
//   published-unverified  uploaded (or possibly uploaded), and verification
//                         failed or did not run: the release IS live; the
//                         summary names the failing checks and the rollback
//                         target (last verified commit)
//   verify-rerun-passed   verification passed on a re-run of the verify job, or
//                         on a verify-only dispatch — no new upload happened
//
// (A run superseded while pending never starts a job, so it leaves no record;
// concurrency in deploy.yml never cancels a run that has started uploading.)
//
//   node scripts/release-record.mjs upload --commit <sha> --outcome <result> --attempt <n> \
//        --wrangler-output <ndjson> --log <file> --out upload-<n>.json
//   node scripts/release-record.mjs finalize --dir <artifacts> --commit <sha> \
//        --test <result> --upload <result> --verify <result> [--verify-only] \
//        [--last-verified <sha>] --run-id <id> --run-attempt <n> --out release-record.json
//
// Every function used by those commands is exported and pure, for
// test/release-record.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const END_STATES = ["not-published", "published-verified", "published-unverified", "verify-rerun-passed"];

// WRANGLER_OUTPUT_FILE_PATH: one JSON object per line. A real deploy writes
// {"type":"deploy","version_id":…,"targets":[…],"bundle_size":{…}}.
export function parseWranglerOutput(ndjson) {
  const out = { cli: null, version_id: null, targets: null, bundle: null };
  for (const line of String(ndjson || "").split("\n")) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "wrangler-session" && e.wrangler_version) out.cli = e.wrangler_version;
    if (e.type === "deploy") {
      out.version_id = e.version_id ?? out.version_id;
      out.targets = e.targets ?? out.targets;
      if (e.bundle_size) out.bundle = { raw_bytes: e.bundle_size.raw_bytes ?? null, gzip_bytes: e.bundle_size.gzip_bytes ?? null };
    }
  }
  return out;
}

// Log-only facts (wrangler writes no asset counts to the output file).
export function parseUploadLog(log) {
  const t = String(log || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const n = (re) => { const m = t.match(re); return m ? Number(m[1]) : null; };
  const versionFromLog = (t.match(/Current Version ID:\s*([0-9a-f-]{36})/i) || [])[1] || null;
  return {
    assets_uploaded: n(/Uploaded (\d+) new or modified static assets?/i) ?? n(/Success! Uploaded (\d+) files?/i),
    assets_already: n(/\((\d+) already uploaded\)/i),
    assets_read: n(/Read (\d+) files? from the assets directory/i),
    no_asset_changes: /No updated asset files to upload/i.test(t),
    version_id: versionFromLog,
  };
}

export function uploadSummary({ commit, outcome, wranglerOutput, log, attempt = 1, node = process.versions.node, at = new Date().toISOString() }) {
  const w = parseWranglerOutput(wranglerOutput);
  const l = parseUploadLog(log);
  return {
    commit, outcome, attempt, finished_at: at, node,
    cli: w.cli, version_id: w.version_id || l.version_id, targets: w.targets, bundle: w.bundle,
    assets: { read: l.assets_read, uploaded: l.assets_uploaded, already_uploaded: l.assets_already, unchanged: l.no_asset_changes },
  };
}

// The end state. `upload` is the upload job's result (success | failure |
// cancelled | skipped); `uploadRecord` is what that job wrote, if anything.
export function endState({ test, upload, verify, verifyOnly = false, verifyAttempt = 1, uploadRecord = null, smoke = null }) {
  const verified = verify === "success" && (!smoke || smoke.ok === true);
  if (verifyOnly) return verified ? "verify-rerun-passed" : "published-unverified";
  // Something reached production if the upload job succeeded, or if wrangler
  // reported a version id before a later step failed or the job was cancelled.
  const published = upload === "success" || Boolean(uploadRecord?.version_id);
  if (!published) {
    // A cancelled upload without a version id is not proof that nothing was
    // published: wrangler may have been killed after Cloudflare accepted it.
    if (upload === "cancelled") return "published-unverified";
    return "not-published";
  }
  if (!verified) return "published-unverified";
  // Re-running only `verify` gives it a later attempt than the upload that
  // published; re-running the whole workflow uploads again in the same attempt.
  return verifyAttempt > (uploadRecord?.attempt ?? 1) ? "verify-rerun-passed" : "published-verified";
}

export function buildRecord({ commit, runId, runAttempt, event, test, upload, verify, verifyOnly = false,
                              uploadRecord = null, smoke = null, verifyAttempt = 1, lastVerified = null,
                              migrations = null, at = new Date().toISOString() }) {
  const state = endState({ test, upload, verify, verifyOnly, verifyAttempt, uploadRecord, smoke });
  const failing = smoke ? smoke.results.filter((r) => !r.ok).map((r) => r.name) : [];
  return {
    schema: 1,
    commit,
    run: { id: runId ?? null, attempt: runAttempt ?? null, event: event ?? null, verify_only: verifyOnly },
    end_state: state,
    jobs: { test, upload, verify },
    upload: verifyOnly ? { outcome: "not-run (verify-only dispatch)" } : { outcome: upload, ...(uploadRecord || {}) },
    verify: {
      outcome: verify,
      attempt: verifyAttempt,
      base: smoke?.base ?? null,
      expected_release: smoke?.sha ?? null,
      checked_at: smoke?.checked_at ?? null,
      unreachable: smoke?.unreachable ?? null,
      failing_checks: failing,
      checks: smoke ? smoke.results.map(({ name, ok, detail, kind }) => ({ name, ok, kind: kind ?? null, detail })) : [],
    },
    // The last commit whose deploy run ended published-verified, i.e. what to
    // roll back to if this release is live but unverified (#84, #133).
    rollback_target: state === "published-unverified" ? lastVerified : null,
    last_verified: lastVerified,
    // Migration readiness (#84, #82): migration files that changed between
    // the last verified release and this commit. Not checked against D1
    // here (this job holds no database credential); null when there is no
    // verified release to compare with or history was unavailable.
    migrations,
    generated_at: at,
  };
}

const HEAD = {
  "not-published": "## ⏹️ not-published — production still serves the previous release",
  "published-verified": "## ✅ published-verified",
  "published-unverified": "## ❌ published-unverified — this release is live and NOT verified",
  "verify-rerun-passed": "## ✅ verify-rerun-passed — no new upload",
};

function migrationCell(m) {
  if (!m) return "unknown (no verified release to compare with)";
  if (!m.files.length) return `none since \`${String(m.since).slice(0, 12)}\``;
  return `${m.files.map((f) => `\`${f.replace(/^migrations\//, "")}\``).join(", ")}: apply with \`npm run migrate:remote\` before or with this release (not checked against D1 here)`;
}

// Migration files added or changed in (from, to], from git history. null
// when either end is missing or git cannot answer (shallow clone, unknown
// commit): unknown is reported as unknown, never as "none".
export function migrationsSince(cwd, from, to, run = execFileSync) {
  if (!from || !to) return null;
  try {
    const out = run("git", ["diff", "--name-only", "--diff-filter=AMR", `${from}..${to}`, "--", "migrations/"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return { since: from, files: out.split("\n").filter((f) => /^migrations\/\d{4}_[^/]+\.sql$/.test(f)).sort(), checked_against_d1: false };
  } catch {
    return null;
  }
}

export function summaryMarkdown(rec) {
  const s = rec.end_state;
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  const lines = [HEAD[s], ""];
  if (s === "not-published") {
    lines.push(`Nothing was uploaded for ${short(rec.commit)}: ${rec.jobs.test !== "success" ? `tests ${rec.jobs.test}` : `upload ${rec.jobs.upload}`}. Fix the cause and re-run; there is nothing to roll back.`);
  } else if (s === "published-unverified") {
    const why = rec.verify.failing_checks.length
      ? `failing checks: ${rec.verify.failing_checks.map((c) => `\`${c}\``).join(", ")}${rec.verify.unreachable ? " (host unreachable — no answer, not a wrong answer)" : ""}`
      : `verification ${rec.jobs.verify}${rec.jobs.upload === "cancelled" ? " — upload was interrupted, so publication is unknown" : ""}`;
    lines.push(`${short(rec.commit)} is live; ${why}.`,
      "",
      `Re-run **only the \`verify\` job** to retry without re-publishing, or dispatch this workflow with \`verify_only\`. Rollback target (last verified release): ${short(rec.rollback_target)}.`);
  } else if (s === "verify-rerun-passed") {
    lines.push(`${short(rec.commit)} verified on verify attempt ${rec.verify.attempt}; the upload was not repeated.`);
  } else {
    lines.push(`${short(rec.commit)} uploaded and every smoke check passed.`);
  }
  lines.push("", "| | |", "|---|---|",
    `| Commit | ${short(rec.commit)} |`,
    `| Jobs (test / upload / verify) | ${rec.jobs.test} / ${rec.jobs.upload} / ${rec.jobs.verify} |`,
    `| Worker version id | ${rec.upload?.version_id ? `\`${rec.upload.version_id}\`` : "—"} |`,
    `| wrangler / Node | ${rec.upload?.cli ?? "—"} / ${rec.upload?.node ?? "—"} |`,
    `| Assets uploaded / unchanged | ${rec.upload?.assets?.uploaded ?? "—"} / ${rec.upload?.assets?.already_uploaded ?? "—"} |`,
    `| Verify attempt | ${rec.verify.attempt} |`,
    `| Migrations since last verified | ${migrationCell(rec.migrations)} |`,
    "",
    "Machine-readable: artifact `release-record` (`release-record.json`).",
    "");
  return lines.join("\n");
}

// Consecutive published-unverified releases, newest first, stopping at the
// first verified one (hand-off to #84's "consecutive smoke failures").
// `records` in any order; ordered by generated_at.
export function consecutiveUnverified(records) {
  const sorted = [...records].sort((x, y) => String(y.generated_at).localeCompare(String(x.generated_at)));
  let n = 0;
  for (const r of sorted) {
    if (r.end_state === "published-unverified") n++;
    else if (r.end_state === "published-verified" || r.end_state === "verify-rerun-passed") break;
    // not-published changes nothing in production: neither counts nor resets.
  }
  return n;
}

// Artifacts are downloaded into one directory: upload-<n>.json and verify-<n>.json
// (n = the run attempt that wrote them). The latest of each wins.
export function readArtifacts(dir) {
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; } };
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const latest = (prefix) => files.map((f) => f.match(new RegExp(`^${prefix}-(\\d+)\\.json$`))).filter(Boolean)
    .map((m) => ({ attempt: Number(m[1]), data: read(m[0]) })).filter((v) => v.data)
    .sort((a, b) => b.attempt - a.attempt)[0] || null;
  const u = latest("upload"), v = latest("verify");
  return { uploadRecord: u ? { attempt: u.attempt, ...u.data } : null, smoke: v?.data ?? null, verifyAttempt: v?.attempt ?? 1 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const has = (k) => process.argv.includes(k);
  const readMaybe = (f) => { try { return f ? fs.readFileSync(f, "utf8") : ""; } catch { return ""; } };
  const appendSummary = (md) => { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n"); };
  if (cmd === "upload") {
    const u = uploadSummary({ commit: arg("--commit"), outcome: arg("--outcome"), attempt: Number(arg("--attempt", "1")),
      wranglerOutput: readMaybe(arg("--wrangler-output")), log: readMaybe(arg("--log")) });
    fs.writeFileSync(arg("--out", "upload.json"), JSON.stringify(u, null, 2) + "\n");
    console.log(JSON.stringify(u, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `version_id=${u.version_id ?? ""}\ncli=${u.cli ?? ""}\n`);
    }
  } else if (cmd === "finalize") {
    const a = readArtifacts(arg("--dir", "."));
    const rec = buildRecord({
      commit: arg("--commit"), runId: arg("--run-id"), runAttempt: Number(arg("--run-attempt", "1")), event: arg("--event"),
      test: arg("--test"), upload: arg("--upload"), verify: arg("--verify"), verifyOnly: has("--verify-only"),
      lastVerified: arg("--last-verified") || null, ...a,
      migrations: migrationsSince(process.cwd(), arg("--last-verified") || null, arg("--commit")),
    });
    fs.writeFileSync(arg("--out", "release-record.json"), JSON.stringify(rec, null, 2) + "\n");
    const md = summaryMarkdown(rec);
    console.log(md);
    appendSummary(md);
    // The summary job is green when it produced a record; the state itself is
    // carried by the upload/verify job results and by the record.
  } else {
    console.error("usage: release-record.mjs upload … | finalize …  (see header)");
    process.exit(2);
  }
}
