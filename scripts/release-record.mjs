#!/usr/bin/env node
// Release record for the production deploy workflow (#132).
//
// Upload and verification are separate jobs with separate results. This
// script turns their outputs into one machine-readable record per run and a
// summary that states exactly one end state:
//
//   not-published         tests, build, preflight or the pre-upload asset
//                         verification failed: wrangler never ran with the
//                         token, so publication never started
//   outcome-uncertain     the wrangler deploy step ran and failed (or was
//                         cancelled) without reporting a version id: Cloudflare
//                         may or may not have accepted it. Check the deployment
//                         state read-only before doing anything else
//   superseded            this run's commit is no longer the head of main (a
//                         newer push, or a re-run of an old run): the upload
//                         was skipped on purpose so production never moves
//                         backwards. Rollback is a separate, owner-run path
//   published-verified    uploaded, then every smoke check passed
//   published-unverified  uploaded (or possibly uploaded), and verification
//                         failed or did not run: the release IS live; the
//                         summary names the failing checks and the rollback
//                         target (last verified commit)
//   verify-rerun-passed   verification passed on a re-run of the verify job, or
//                         on a verify-only dispatch — no new upload happened
//
// (A run superseded while still pending never starts a job, so it leaves no
// record; concurrency in deploy.yml never cancels a run that has started.)
//
//   node scripts/release-record.mjs upload --commit <sha> --outcome <deploy step outcome> --attempt <n> \
//        [--superseded <main head sha>] --wrangler-output <ndjson> --log <file> --out upload-<n>.json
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

export const END_STATES = ["not-published", "outcome-uncertain", "superseded", "published-verified", "published-unverified", "verify-rerun-passed"];

// Read-only ways to see what production is serving; linked from every
// summary that cannot say for certain.
export const STATE_CHECK = {
  dashboard: "https://dash.cloudflare.com/c016d64a9a4f4a2900fb3385bd08144f/workers/services/view/defiscoring/production/deployments",
  cli: "npx wrangler deployments status  (read-only, from a checkout; needs a token that can read Workers)",
  canary: "Actions → Deploy to Cloudflare → Run workflow → verify_only (no upload; checks both release markers)",
};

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

// `outcome` is the wrangler deploy STEP's outcome (success | failure |
// cancelled | skipped), not the job's: "skipped" means wrangler never ran
// with the token. `superseded` is the newer main head when the run was stale.
export function uploadSummary({ commit, outcome, wranglerOutput, log, attempt = 1, superseded = null,
                                node = process.versions.node, at = new Date().toISOString() }) {
  const w = parseWranglerOutput(wranglerOutput);
  const l = parseUploadLog(log);
  return {
    commit, outcome, attempt, finished_at: at, node, superseded_by: superseded || null,
    cli: w.cli, version_id: w.version_id || l.version_id, targets: w.targets, bundle: w.bundle,
    assets: { read: l.assets_read, uploaded: l.assets_uploaded, already_uploaded: l.assets_already, unchanged: l.no_asset_changes },
  };
}

// What the upload job can say about itself, stage by stage — the same
// distinctions as the end state, for the job's own summary. null on success.
export function uploadStage(u) {
  if (u.superseded_by) return `## ⏭️ Upload skipped — superseded by \`${String(u.superseded_by).slice(0, 12)}\` on main\n\nPublication never started for this commit; production is unchanged by this run.`;
  if (u.outcome === "success") return null;
  if (u.version_id) return `## ❌ Upload step failed AFTER Cloudflare returned version \`${u.version_id}\`\n\nThat version may be live. See the release-record job for the end state and rollback target.`;
  if (u.outcome === "failure" || u.outcome === "cancelled") return `## ⚠️ Upload step ${u.outcome} — outcome uncertain\n\nwrangler ran with the deploy token and stopped without reporting a version id. Production may or may not have changed: check ${STATE_CHECK.dashboard} (read-only) before re-running.`;
  return "## ⏹️ Publication never started\n\nA step before the wrangler deploy (preflight, asset verification) failed, so wrangler never ran with the token. Production still serves the previous release.";
}

// The end state. `upload` is the upload job's result (success | failure |
// cancelled | skipped); `uploadRecord` is what that job wrote, if anything.
export function endState({ test, upload, verify, verifyOnly = false, verifyAttempt = 1, uploadRecord = null, smoke = null,
                           candidateSuperseded = null }) {
  const verified = verify === "success" && (!smoke || smoke.ok === true);
  if (verifyOnly) return verified ? "verify-rerun-passed" : "published-unverified";
  // Superseded before the production lane (deploy.yml `candidate` job): the
  // upload job never started, so there is no upload record to read.
  if (candidateSuperseded && !uploadRecord?.version_id) return "superseded";
  // Something reached production if the upload job succeeded, or if wrangler
  // reported a version id before a later step failed or the job was cancelled.
  if (uploadRecord?.superseded_by && !uploadRecord?.version_id) return "superseded";
  // The upload job is green only when the deploy step itself succeeded.
  const deployRan = ["success", "failure", "cancelled"].includes(uploadRecord?.outcome);
  const published = (upload === "success" && (!uploadRecord || uploadRecord.outcome === "success")) || Boolean(uploadRecord?.version_id);
  if (!published) {
    // A wrangler deploy that ran and failed, or was killed, without a version
    // id is not proof that nothing was published: Cloudflare may have accepted
    // the version before the CLI died. Same for a job cancelled with no record.
    if (deployRan || (upload === "cancelled" && !uploadRecord)) return "outcome-uncertain";
    return "not-published";
  }
  if (!verified) return "published-unverified";
  // Re-running only `verify` gives it a later attempt than the upload that
  // published; re-running the whole workflow uploads again in the same attempt.
  return verifyAttempt > (uploadRecord?.attempt ?? 1) ? "verify-rerun-passed" : "published-verified";
}

// The owner's rollback record: what to return production to, and how. It is
// never executed by the workflow. `prior` is the release-record.json of the
// last run whose upload and verify both succeeded, when it could be fetched.
// Without it, the version id is unknown and the record says where to find it.
export function rollbackPlan({ state, lastVerified, prior = null, priorRunId = null }) {
  if (state !== "published-unverified" && state !== "outcome-uncertain") return null;
  if (!lastVerified) {
    return { target_commit: null, target_version_id: null, target_run_id: null, owner_only: true,
      steps: ["No verified release is on record: there is no known-good version to roll back to. Fix forward, or pick a version by hand in Cloudflare → Deployments."] };
  }
  const vid = prior && prior.commit === lastVerified ? prior.upload?.version_id ?? null : null;
  return {
    target_commit: lastVerified,
    target_version_id: vid,
    target_run_id: priorRunId ?? prior?.run?.id ?? null,
    owner_only: true,
    steps: [
      vid ? `Cloudflare → Workers & Pages → defiscoring → Deployments → version ${vid} → Rollback, or \`npx wrangler rollback ${vid} --message "rollback to ${lastVerified.slice(0, 12)}"\``
        : `Find the version for ${lastVerified.slice(0, 12)} in Cloudflare → Deployments (its message names the commit), then Rollback`,
      `Run Deploy to Cloudflare with verify_only and commit=${lastVerified}: both markers must name it`,
      "D1 is not rolled back: confirm the target release is compatible with the current schema (docs/release-publisher.md §6)",
    ],
  };
}

export function buildRecord({ commit, runId, runAttempt, event, test, build = null, candidate = null, candidateSuperseded = null,
                              schema = null, artifactId = null, artifactDigest = null, upload, verify, verifyOnly = false,
                              uploadRecord = null, smoke = null, verifyAttempt = 1, lastVerified = null,
                              lastVerifiedRecord = null, lastVerifiedRun = null,
                              migrations = null, at = new Date().toISOString() }) {
  const state = endState({ test, upload, verify, verifyOnly, verifyAttempt, uploadRecord, smoke, candidateSuperseded });
  const failing = smoke ? smoke.results.filter((r) => !r.ok).map((r) => r.name) : [];
  return {
    schema: 1,
    commit,
    run: { id: runId ?? null, attempt: runAttempt ?? null, event: event ?? null, verify_only: verifyOnly },
    end_state: state,
    jobs: { test, build: build ?? null, candidate: candidate ?? null, upload, verify },
    // The build job's candidate artifact, by immutable id and zip digest,
    // plus the pre-production-lane checks it passed or failed.
    candidate: {
      artifact_id: artifactId || null,
      artifact_digest: artifactDigest || null,
      superseded_by: candidateSuperseded || uploadRecord?.superseded_by || null,
      schema_readiness: schema || null,
    },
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
    rollback_target: state === "published-unverified" || state === "outcome-uncertain" ? lastVerified : null,
    rollback: rollbackPlan({ state, lastVerified, prior: lastVerifiedRecord, priorRunId: lastVerifiedRun }),
    state_check: state === "published-verified" ? null : STATE_CHECK,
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
  "not-published": "## ⏹️ not-published — publication never started",
  "outcome-uncertain": "## ⚠️ outcome-uncertain — the upload failed part-way; production may or may not have changed",
  "superseded": "## ⏭️ superseded — not uploaded: a newer commit is the head of main",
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
  const stateCheck = [
    "Check what production serves, read-only, before acting:",
    `- Cloudflare deployments: ${STATE_CHECK.dashboard}`,
    `- \`${STATE_CHECK.cli}\``,
    `- ${STATE_CHECK.canary}`,
  ];
  if (s === "not-published") {
    const why = rec.jobs.test !== "success" ? `tests ${rec.jobs.test}` : rec.jobs.build && rec.jobs.build !== "success" ? `build ${rec.jobs.build}`
      : rec.candidate?.schema_readiness === "refused" ? "D1 schema readiness refused: a migration above the owner's attestation is not confirmed applied"
      : rec.jobs.candidate && rec.jobs.candidate !== "success" ? `pre-production checks ${rec.jobs.candidate}`
      : `upload job ${rec.jobs.upload} before the wrangler deploy step ran`;
    lines.push(`Publication never started for ${short(rec.commit)} (${why}): wrangler did not run with the deploy token, so production still serves the previous release. Fix the cause and re-run; there is nothing to roll back.`);
  } else if (s === "outcome-uncertain") {
    lines.push(`The wrangler deploy step for ${short(rec.commit)} ran and ended \`${rec.upload?.outcome ?? rec.jobs.upload}\` without reporting a version id. ` +
      "Cloudflare may have accepted the version before the CLI failed, so do not assume production is unchanged.",
      "", ...stateCheck, "",
      `If a version for this commit is live, treat it as published-unverified (run \`verify_only\`). Owner-run rollback target (last verified release): ${short(rec.rollback_target)}.`);
  } else if (s === "superseded") {
    lines.push(`${short(rec.commit)} is not the head of main (head: ${short(rec.candidate?.superseded_by ?? rec.upload?.superseded_by)}), so the upload was skipped: re-running an old deploy never moves production backwards. ` +
      "The newer commit's own run publishes it. To return production to an older release, use the owner-run rollback path (docs/release-publisher.md), not a re-run.");
  } else if (s === "published-unverified") {
    const why = rec.verify.failing_checks.length
      ? `failing checks: ${rec.verify.failing_checks.map((c) => `\`${c}\``).join(", ")}${rec.verify.unreachable ? " (host unreachable — no answer, not a wrong answer)" : ""}`
      : `verification ${rec.jobs.verify}${rec.jobs.upload === "cancelled" ? " — upload was interrupted, so publication is unknown" : ""}`;
    lines.push(`${short(rec.commit)} is live; ${why}.`,
      "",
      `Re-run **only the \`verify\` job** to retry without re-publishing, or dispatch this workflow with \`verify_only\`. Rollback target (last verified release): ${short(rec.rollback_target)}.`,
      "", ...stateCheck);
  } else if (s === "verify-rerun-passed") {
    lines.push(`${short(rec.commit)} verified on verify attempt ${rec.verify.attempt}; the upload was not repeated.`);
  } else {
    lines.push(`${short(rec.commit)} uploaded and every smoke check passed.`);
  }
  lines.push("", "| | |", "|---|---|",
    `| Commit | ${short(rec.commit)} |`,
    `| Jobs (test / build / candidate / upload / verify) | ${rec.jobs.test} / ${rec.jobs.build ?? "—"} / ${rec.jobs.candidate ?? "—"} / ${rec.jobs.upload} / ${rec.jobs.verify} |`,
    `| Candidate artifact | ${rec.candidate?.artifact_id ? `id \`${rec.candidate.artifact_id}\` · \`${String(rec.candidate.artifact_digest ?? "").slice(0, 23)}…\`` : "—"} |`,
    `| D1 schema readiness | ${rec.candidate?.schema_readiness ?? "—"} |`,
    `| Worker version id | ${rec.upload?.version_id ? `\`${rec.upload.version_id}\`` : "—"} |`,
    ...(rec.rollback ? [`| Rollback (owner-only) | ${rec.rollback.target_commit ? `${short(rec.rollback.target_commit)}${rec.rollback.target_version_id ? ` · version \`${rec.rollback.target_version_id}\`` : " · version id not on record"}` : "no verified release on record"} |`] : []),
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
      superseded: arg("--superseded") || null,
      wranglerOutput: readMaybe(arg("--wrangler-output")), log: readMaybe(arg("--log")) });
    const stage = uploadStage(u);
    if (stage) appendSummary(stage);
    fs.writeFileSync(arg("--out", "upload.json"), JSON.stringify(u, null, 2) + "\n");
    console.log(JSON.stringify(u, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `version_id=${u.version_id ?? ""}\ncli=${u.cli ?? ""}\n`);
    }
  } else if (cmd === "finalize") {
    const a = readArtifacts(arg("--dir", "."));
    const rec = buildRecord({
      commit: arg("--commit"), runId: arg("--run-id"), runAttempt: Number(arg("--run-attempt", "1")), event: arg("--event"),
      test: arg("--test"), build: arg("--build"), upload: arg("--upload"),
      candidate: arg("--candidate") || null, candidateSuperseded: arg("--candidate-superseded") || null,
      schema: arg("--schema") || null, artifactId: arg("--artifact-id") || null, artifactDigest: arg("--artifact-digest") || null, verify: arg("--verify"), verifyOnly: has("--verify-only"),
      lastVerified: arg("--last-verified") || null, ...a,
      lastVerifiedRun: arg("--last-verified-run") || null,
      lastVerifiedRecord: (() => { try { return JSON.parse(readMaybe(arg("--last-verified-record"))); } catch { return null; } })(),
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
