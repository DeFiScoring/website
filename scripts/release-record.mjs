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
//                         cancelled) without reporting a version id, or the
//                         upload job ran and left no upload receipt (#553) —
//                         in this attempt, or in a later attempt than the
//                         receipts on file: Cloudflare may or may not have
//                         accepted it. Check the deployment state read-only
//                         before doing anything else
//   superseded            this run's commit is no longer the head of main (a
//                         newer push, or a re-run of an old run): the upload
//                         was skipped on purpose so production never moves
//                         backwards. Rollback is a separate, owner-run path
//   published-verified    uploaded, then every smoke check passed. The smoke
//                         record must be about that upload (#553): the same
//                         commit, checked no earlier than the upload finished,
//                         by a verify attempt no older than the upload's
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
//        [--run-id <id>] [--artifact-id <id>] [--artifact-digest <sha256 hex>] \
//        [--superseded <main head sha>] [--site-sha256 <hex>] [--bundle-sha256 <hex>] \
//        [--compat-date <yyyy-mm-dd> | --wrangler-config <wrangler.release.jsonc>] [--validation-evidence <id>] \
//        --wrangler-output <ndjson> --log <file> --out upload-<n>.json
//   node scripts/release-record.mjs finalize --dir <artifacts> --commit <sha> \
//        --test <result> --upload <result> --verify <result> [--verify-only] \
//        [--last-verified <sha>] [--last-verified-record <release-ledger.mjs rollback-target output>] \
//        --run-id <id> --run-attempt <n> --out release-record.json
//   node scripts/release-record.mjs pages-upload --revision <sha> --digest <hex> --outcome <upload step outcome> \
//        --attempt <n> --run-id <id> --wrangler-output <ndjson> [--validation-evidence <id>] --out pages-upload-<n>.json
//   node scripts/release-record.mjs pages-verify --revision <sha> --deployment-id <id> --url <immutable url> \
//        --check <name>=<step outcome> … --attempt <n> --out pages-verify-<n>.json
//   node scripts/release-record.mjs pages-finalize --dir <artifacts> --revision <sha> --digest <hex> \
//        --build <result> --upload <result> --verify <result> --run-id <id> --run-attempt <n> [--superseded <main head sha>] --out pages-release-record.json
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
// `runId`, `artifactId` and `artifactDigest` bind the receipt to the run that
// wrote it and to the candidate artifact that run uploaded (#553).
// `siteSha256` and `bundleSha256` are the build job's digests of the static
// tree and the Worker bundle that the upload job verified before deploying
// (scripts/release-assets.mjs), `compatibilityDate` the Worker's
// compatibility date, and `validationEvidence` the id of the validation
// evidence the build was checked against (#81, #571). Each is kept only when
// it has the expected shape; anything else is recorded as null, never guessed.
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const COMPAT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const shaOrNull = (x) => (typeof x === "string" && SHA256_HEX.test(x.replace(/^sha256:/, "")) ? x.replace(/^sha256:/, "") : null);
export function uploadSummary({ commit, outcome, wranglerOutput, log, attempt = 1, superseded = null,
                                runId = null, artifactId = null, artifactDigest = null,
                                siteSha256 = null, bundleSha256 = null, compatibilityDate = null, validationEvidence = null,
                                node = process.versions.node, at = new Date().toISOString() }) {
  const w = parseWranglerOutput(wranglerOutput);
  const l = parseUploadLog(log);
  return {
    commit, outcome, attempt, finished_at: at, node, superseded_by: superseded || null,
    run_id: runId || null, artifact_id: artifactId || null, artifact_digest: artifactDigest || null,
    site_sha256: shaOrNull(siteSha256), bundle_sha256: shaOrNull(bundleSha256),
    compatibility_date: typeof compatibilityDate === "string" && COMPAT_DATE.test(compatibilityDate) ? compatibilityDate : null,
    validation_evidence: validationEvidence ? String(validationEvidence) : null,
    cli: w.cli, version_id: w.version_id || l.version_id, targets: w.targets, bundle: w.bundle,
    assets: { read: l.assets_read, uploaded: l.assets_uploaded, already_uploaded: l.assets_already, unchanged: l.no_asset_changes },
  };
}

// The compatibility date in a wrangler config (JSONC), or null.
export function compatibilityDateOf(text) {
  const m = String(text ?? "").match(/"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
  return m ? m[1] : null;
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

// An ISO time as milliseconds, or null when there is none or it does not parse.
export const timeMs = (t) => { const n = typeof t === "string" ? Date.parse(t) : NaN; return Number.isFinite(n) ? n : null; };

// Is a smoke record evidence about this upload (#553)? It is when it names
// the same commit, was checked no earlier than the upload finished, and comes
// from a verify attempt no older than the upload's. Returns why it is not, or
// null. `upload` is the upload receipt (`finished_at`, `attempt`); pass null
// for a verify-only dispatch, which has no upload of its own.
export function bindingGap({ commit, sha, checkedAt, verifyAttempt = 1, upload = null }) {
  if (!sha && !checkedAt) return "no smoke record";
  if (!commit || sha !== commit) return `the smoke record is for ${sha ? String(sha).slice(0, 12) : "no commit"}, not this commit`;
  const checked = timeMs(checkedAt);
  if (checked == null) return "the smoke record has no check time";
  if (!upload) return null;
  const published = timeMs(upload.finished_at);
  if (published == null) return "the upload has no finish time on record";
  if (checked < published) return `the smoke check (${checkedAt}) is older than the upload (${upload.finished_at})`;
  if (verifyAttempt < (upload.attempt ?? 1)) return `the smoke record is from attempt ${verifyAttempt}, older than upload attempt ${upload.attempt}`;
  return null;
}

// Did the upload job run again after every receipt on file, and leave none
// (#553)? The verify job starts only after a green upload job, so a smoke
// record of attempt k means the upload job had succeeded by attempt k. A
// result of `failure` or `cancelled` is therefore that of a later attempt; with
// no receipt newer than the smoke record, nothing says what that attempt did,
// and the earlier receipt and its verification are not about it.
// `latestReceiptAttempt` is the newest attempt that left a receipt of any kind
// (readArtifacts). Job results carry no attempt, so without a smoke record a
// failed upload job that ran again cannot be told from one whose result is
// carried over from the attempt that wrote the receipt: that case keeps the
// receipt, and is never reported verified.
export function unrecordedRerun({ upload, verifyOnly = false, verifyAttempt = 1, uploadRecord = null, smoke = null, latestReceiptAttempt = null }) {
  if (verifyOnly || !uploadRecord || !smoke || !["failure", "cancelled"].includes(upload)) return false;
  return Math.max(latestReceiptAttempt ?? 0, uploadRecord.attempt ?? 1) <= verifyAttempt;
}

// Whether this run's upload is verified, and — when a green verify job does
// not count — why (`gap`). `verify` is the verify job's result in this attempt.
export function verification({ commit = null, verify, verifyOnly = false, verifyAttempt = 1, uploadRecord = null, smoke = null }) {
  // A verify job that ran in this attempt and did not pass settles it, whatever
  // an older smoke record says. "skipped" on a deploy run means this attempt
  // verified nothing new: a smoke record of an earlier attempt still stands
  // when it is about the upload on record (a full re-run of a superseded run).
  if (verify !== "success" && (verifyOnly || verify !== "skipped")) return { verified: false, gap: null };
  if (!smoke) return { verified: false, gap: verify === "success" ? "the verify job succeeded but left no smoke record" : null };
  if (smoke.ok !== true) return { verified: false, gap: null };
  const gap = !verifyOnly && !uploadRecord ? "there is no upload receipt for it to verify"
    : bindingGap({ commit, sha: smoke.sha, checkedAt: smoke.checked_at, verifyAttempt, upload: verifyOnly ? null : uploadRecord });
  return { verified: !gap, gap: gap && verify === "success" ? gap : null };
}

// The end state. `upload` is the upload job's result (success | failure |
// cancelled | skipped); `uploadRecord` is what that job wrote, if anything.
// `commit` is the commit this run releases: a smoke record for any other
// commit verifies nothing here.
export function endState({ commit = null, test, upload, verify, verifyOnly = false, verifyAttempt = 1, uploadRecord = null, smoke = null,
                           candidateSuperseded = null, latestReceiptAttempt = null }) {
  // A receipt older than the upload job's latest run says nothing about that
  // run: the job ran and left no receipt, as below.
  if (unrecordedRerun({ upload, verifyOnly, verifyAttempt, uploadRecord, smoke, latestReceiptAttempt })) uploadRecord = null;
  const { verified } = verification({ commit, verify, verifyOnly, verifyAttempt, uploadRecord, smoke });
  if (verifyOnly) return verified ? "verify-rerun-passed" : "published-unverified";
  // Whether wrangler ran with the token, by the receipt's deploy-step outcome.
  const deployRan = ["success", "failure", "cancelled"].includes(uploadRecord?.outcome);
  // Superseded before the production lane (deploy.yml `candidate` job): the
  // upload job never started. A receipt of an earlier attempt whose deploy
  // step ran still counts: superseding a re-run does not undo that upload.
  if (candidateSuperseded && !uploadRecord?.version_id && !deployRan) return "superseded";
  if (uploadRecord?.superseded_by && !uploadRecord?.version_id) return "superseded";
  // Something reached production if the upload job succeeded, or if wrangler
  // reported a version id before a later step failed or the job was cancelled.
  // Either way it takes the receipt (#553): a green upload job with no
  // receipt is not evidence of what, if anything, was uploaded.
  const published = (upload === "success" && uploadRecord?.outcome === "success") || Boolean(uploadRecord?.version_id);
  if (!published) {
    // A wrangler deploy that ran and failed, or was killed, without a version
    // id is not proof that nothing was published: Cloudflare may have accepted
    // the version before the CLI died. Same for an upload job that ran
    // (succeeded, failed or was cancelled) and left no receipt at all.
    if (deployRan || (!uploadRecord && ["success", "failure", "cancelled"].includes(upload))) return "outcome-uncertain";
    return "not-published";
  }
  if (!verified) return "published-unverified";
  // Re-running only `verify` gives it a later attempt than the upload that
  // published; re-running the whole workflow uploads again in the same attempt.
  return verifyAttempt > (uploadRecord?.attempt ?? 1) ? "verify-rerun-passed" : "published-verified";
}

// ---------------------------------------------------------------- ledger entries
// End states that count as verified (#553). Shared with scripts/release-ledger.mjs,
// so the ledger and the per-run rollback plan judge a release the same way.
export const VERIFIED_STATES = new Set(["published-verified", "verify-rerun-passed"]);

// Is a Pages smoke record evidence about this Pages upload? The Worker rule
// (bindingGap), plus the same Pages deployment: a check of another deployment
// of the same revision verifies nothing here.
export function pagesBindingGap({ commit, verify = {}, upload = {} }) {
  const gap = bindingGap({ commit, sha: verify.expected_release, checkedAt: verify.checked_at, verifyAttempt: verify.attempt ?? 1, upload });
  if (gap) return gap;
  if (!upload.deployment_id) return "the upload names no Pages deployment id";
  if (verify.deployment_id !== upload.deployment_id) return `the smoke record is for Pages deployment ${verify.deployment_id ?? "(none)"}, not ${upload.deployment_id}`;
  return null;
}

// One check of an entry's upload, as `last_verify` carries it (#584).
// `unreachable`: the host gave no answer, which is not a wrong answer
// (scripts/smoke.mjs). `no_result`: a verify_only run that left no smoke
// record at all (timed out, cancelled, crashed): it is not a pass.
export const checkOf = (r, ok) => ({ ok, checked_at: r.verify?.checked_at ?? null, run_id: r.run?.id ?? null, verify_only: !!r.run?.verify_only,
  unreachable: !ok && r.verify?.unreachable === true, failing_checks: ok ? [] : r.verify?.failing_checks ?? [] });

// A record as one ledger entry: what it published, by which run and attempt,
// and whether its own check is about that upload. The time, version id (or
// Pages deployment id) and artifact digest come from the upload receipt, so
// a later record for the same upload cannot move or re-label the entry.
// A receipt written before #553 has no artifact digest of its own; the
// record's candidate digest stands in only when the record was written by
// the attempt that uploaded. A later attempt may have rebuilt the candidate,
// so its digest is not the uploaded one (`artifact_unbound`).
export function ledgerEntry(r) {
  const pages = r.component === "pages";
  const u = r.upload ?? {};
  const verified = VERIFIED_STATES.has(r.end_state);
  const gap = pages ? pagesBindingGap({ commit: r.commit, verify: r.verify ?? {}, upload: u })
    : bindingGap({ commit: r.commit, sha: r.verify?.expected_release, checkedAt: r.verify?.checked_at, verifyAttempt: r.verify?.attempt ?? 1, upload: u });
  const sameAttempt = u.attempt != null && r.run?.attempt != null && Number(u.attempt) === Number(r.run.attempt);
  const fromCandidate = (k) => (sameAttempt ? r.candidate?.[k] ?? null : null);
  const digest = pages ? u.digest ?? fromCandidate("artifact_digest") : u.artifact_digest ?? fromCandidate("artifact_digest");
  const unbound = !digest && !sameAttempt && r.candidate?.artifact_digest ? "artifact digest not bound to the uploading attempt" : null;
  const identity = pages
    ? { component: "pages", deployment_id: u.deployment_id ?? null, url: u.url ?? null, environment: u.environment ?? null }
    : { component: "worker", version_id: u.version_id ?? null };
  return {
    commit: r.commit,
    ...identity,
    publisher: "github-actions",
    run_id: r.run?.id ?? null,
    // The attempt that uploaded, and the attempt that wrote the record.
    run_attempt: u.attempt ?? r.run?.attempt ?? null,
    record_attempt: r.run?.attempt ?? null,
    artifact_id: pages ? null : u.artifact_id ?? fromCandidate("artifact_id"),
    artifact_digest: digest ?? null,
    artifact_unbound: unbound,
    // What the upload verified before it deployed (#81); null on older receipts.
    ...(pages ? {} : { site_sha256: u.site_sha256 ?? null, bundle_sha256: u.bundle_sha256 ?? null, compatibility_date: u.compatibility_date ?? null }),
    validation_evidence: u.validation_evidence ?? null,
    end_state: r.end_state,
    published_at: u.finished_at ?? null,
    // What placed the entry: the receipt's time, or the run id when there is no receipt.
    order_basis: timeMs(u.finished_at) != null ? "upload-receipt" : r.run?.id != null ? "run-id" : "none",
    verified_at: verified ? r.verify?.checked_at ?? null : null,
    // The host that check was made against (#585); a passing verify_only check replaces both.
    verified_base: verified ? r.verify?.base ?? null : null,
    // A record may call itself verified on evidence that is not about its
    // upload (records written before #553 could); the ledger checks again.
    verification_gap: verified ? gap : null,
    failing_checks: r.verify?.failing_checks ?? [],
    // The run's own check of this upload, until a later one replaces it.
    last_verify: gap ? null : checkOf(r, verified),
  };
}

// Why an entry cannot be a rollback target, or null when it can (#553). A
// target is verified by evidence about its upload, names the Worker version
// id (or the Pages deployment id) and the artifact digest to return to, and
// its latest check did not fail. A verify_only check that failed, got no
// answer or left no result after the release was verified takes it out of
// the running: whether such a release may still be offered is an open owner
// decision (#584), and until it is made the safe answer is no. The entry
// keeps its end state and verified-at; only eligibility changes.
export function rollbackExcluded(e) {
  if (!e) return "no release on record";
  if (!VERIFIED_STATES.has(e.end_state)) return `not verified (${e.end_state})`;
  if (e.verification_gap) return e.verification_gap;
  if (e.component === "pages" ? !e.deployment_id : !e.version_id) return e.component === "pages" ? "no Pages deployment id on record" : "no Worker version id on record";
  if (!e.artifact_digest) return e.artifact_unbound ?? "no artifact digest on record";
  const lv = e.last_verify;
  if (lv && lv.ok === false) {
    return `latest check ${lv.no_result ? "left no result" : lv.unreachable ? "got no answer" : "failed"} (${lv.checked_at ?? "time unknown"}, run ${lv.run_id ?? "unknown"})`;
  }
  return null;
}

// The prior release a rollback plan is given, as a ledger entry. It may be
// the output of `release-ledger.mjs rollback-target` ({ rollback_target }),
// a ledger entry, or (older workflows) a run's release-record.json.
export function priorEntry(prior) {
  if (!prior || typeof prior !== "object") return null;
  if ("rollback_target" in prior && !("end_state" in prior)) return prior.rollback_target ?? null;
  if (prior.schema === 1 && prior.end_state && prior.upload && typeof prior.upload === "object") return prior.run?.verify_only ? null : ledgerEntry(prior);
  return prior.commit ? prior : null;
}

// The owner's rollback record: what to return production to, and how. It is
// never executed by the workflow. `lastVerified` is the commit the workflow
// names as the last verified release; `prior` is the evidence for it (see
// priorEntry). The plan names a version only when that evidence agrees with
// the ledger's rule (rollbackExcluded): the same commit, verified, with a
// Worker version id and an artifact digest. Otherwise `target_version_id` is
// null and `target_excluded` says why. With no evidence at all, the version
// id is unknown and the record says where to find it.
export function rollbackPlan({ state, lastVerified, prior = null, priorRunId = null }) {
  if (state !== "published-unverified" && state !== "outcome-uncertain") return null;
  const none = { target_commit: null, target_version_id: null, target_artifact_digest: null, target_run_id: null, target_run_attempt: null, target_excluded: null, owner_only: true };
  if (!lastVerified) {
    return { ...none,
      steps: ["No verified release is on record: there is no known-good version to roll back to. Fix forward, or pick a version by hand in Cloudflare → Deployments."] };
  }
  const entry = priorEntry(prior);
  const excluded = !prior ? null
    : !entry ? "the ledger names no rollback target"
    : entry.commit !== lastVerified ? `the evidence names ${String(entry.commit).slice(0, 12)}, not ${lastVerified.slice(0, 12)}`
    : rollbackExcluded(entry);
  const ok = entry && !excluded && prior;
  const vid = ok ? entry.version_id : null;
  return {
    target_commit: lastVerified,
    target_version_id: vid,
    target_artifact_digest: ok ? entry.artifact_digest : null,
    target_run_id: ok ? entry.run_id ?? null : priorRunId ?? entry?.run_id ?? null,
    target_run_attempt: ok ? entry.run_attempt ?? null : null,
    target_excluded: excluded,
    owner_only: true,
    steps: [
      vid ? `Cloudflare → Workers & Pages → defiscoring → Deployments → version ${vid} → Rollback, or \`npx wrangler rollback ${vid} --message "rollback to ${lastVerified.slice(0, 12)}"\``
        : excluded ? `${lastVerified.slice(0, 12)} is not a confirmed rollback target (${excluded}): confirm a verified version by hand in Cloudflare → Deployments before rolling back`
        : `Find the version for ${lastVerified.slice(0, 12)} in Cloudflare → Deployments (its message names the commit), then Rollback`,
      `Run Deploy to Cloudflare with verify_only and commit=${lastVerified}: both markers must name it`,
      "D1 is not rolled back: confirm the target release is compatible with the current schema (docs/release-publisher.md §6)",
    ],
  };
}

export function buildRecord({ commit, runId, runAttempt, event, test, build = null, candidate = null, candidateSuperseded = null,
                              schema = null, artifactId = null, artifactDigest = null, upload, verify, verifyOnly = false,
                              uploadRecord = null, smoke = null, verifyAttempt = 1, latestReceiptAttempt = null, lastVerified = null,
                              lastVerifiedRecord = null, lastVerifiedRun = null,
                              migrations = null, schemaEvidence = null, at = new Date().toISOString() }) {
  // The upload job ran again after the receipt on file and left none: the
  // record keeps that receipt only as `upload.earlier_receipt`, not as what
  // the upload job did.
  const earlier = unrecordedRerun({ upload, verifyOnly, verifyAttempt, uploadRecord, smoke, latestReceiptAttempt }) ? uploadRecord : null;
  if (earlier) uploadRecord = null;
  const state = endState({ commit, test, upload, verify, verifyOnly, verifyAttempt, uploadRecord, smoke, candidateSuperseded, latestReceiptAttempt });
  const gap = earlier ? "the upload job ran again after this smoke record and left no receipt"
    : verification({ commit, verify, verifyOnly, verifyAttempt, uploadRecord, smoke }).gap;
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
      // #550: which D1 evidence manifest the gate evaluated (its sha256 and
      // capture time), not only the state it reached.
      // Also the schema revision the candidate expects and the commit the
      // evidence was judged for; commit_matches is false when that commit is
      // not this record's (the artifact's) commit.
      schema_evidence: schemaEvidence?.sha256 ? { sha256: schemaEvidence.sha256, taken_at: schemaEvidence.taken_at ?? null,
        database_id: schemaEvidence.database_id ?? null, state: schemaEvidence.state ?? null,
        expected_revision: schemaEvidence.expected_revision ?? null, candidate_commit: schemaEvidence.candidate_commit ?? null,
        commit_matches: schemaEvidence.candidate_commit ? schemaEvidence.candidate_commit === commit : null } : null,
    },
    // `receipt`: whether an upload-<n>.json about the upload job's latest run
    // was read. Without one, nothing below says what the upload job did.
    // `latest_receipt_attempt`: the newest attempt that left a receipt of any
    // kind. `earlier_receipt`: what an earlier attempt uploaded, when the job
    // ran again after it and left no receipt.
    upload: verifyOnly ? { outcome: "not-run (verify-only dispatch)" } : {
      outcome: upload, receipt: Boolean(uploadRecord), ...(uploadRecord || {}),
      ...(latestReceiptAttempt != null ? { latest_receipt_attempt: latestReceiptAttempt } : {}),
      ...(earlier ? { earlier_receipt: { attempt: earlier.attempt ?? null, outcome: earlier.outcome ?? null, version_id: earlier.version_id ?? null, finished_at: earlier.finished_at ?? null } } : {}),
    },
    verify: {
      outcome: verify,
      attempt: verifyAttempt,
      // Why a green verify job, or an earlier attempt's passing smoke record,
      // does not count for this upload (#553); null otherwise.
      not_counted: gap,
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
  // The same state when no receipt says what the upload job did (it may have ended green).
  "outcome-uncertain/no-receipt": "## ⚠️ outcome-uncertain — what the upload did is not on record; production may or may not have changed",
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
  const lines = [HEAD[s === "outcome-uncertain" && rec.upload?.receipt === false ? "outcome-uncertain/no-receipt" : s], ""];
  const stateCheck = [
    "Check what production serves, read-only, before acting:",
    `- Cloudflare deployments: ${STATE_CHECK.dashboard}`,
    `- \`${STATE_CHECK.cli}\``,
    `- ${STATE_CHECK.canary}`,
  ];
  if (s === "not-published") {
    const why = rec.jobs.test !== "success" ? `tests ${rec.jobs.test}` : rec.jobs.build && rec.jobs.build !== "success" ? `build ${rec.jobs.build}`
      : rec.candidate?.schema_readiness === "refused" ? "D1 schema readiness refused: a migration above the owner's attestation is not confirmed applied"
      : rec.candidate?.schema_readiness && !["ready", "unattested"].includes(rec.candidate.schema_readiness) ? `D1 evidence refused (${rec.candidate.schema_readiness})`
      : rec.jobs.candidate && rec.jobs.candidate !== "success" ? `pre-production checks ${rec.jobs.candidate}`
      : `upload job ${rec.jobs.upload} before the wrangler deploy step ran`;
    lines.push(`Publication never started for ${short(rec.commit)} (${why}): wrangler did not run with the deploy token, so production still serves the previous release. Fix the cause and re-run; there is nothing to roll back.`);
  } else if (s === "outcome-uncertain") {
    const e = rec.upload?.earlier_receipt;
    lines.push(e
      ? `The upload job for ${short(rec.commit)} ended \`${rec.jobs.upload}\` in a later attempt than the receipt on file (attempt ${e.attempt ?? "?"}: deploy step \`${e.outcome}\`${e.version_id ? `, version \`${e.version_id}\`` : ""}) and left no receipt of its own, ` +
        "so nothing on record says whether wrangler ran again or what it published. Do not assume production still serves that version."
      : rec.upload?.receipt === false
      ? `The upload job for ${short(rec.commit)} ended \`${rec.jobs.upload}\` and left no upload receipt, so nothing on record says whether wrangler ran or what it published. Do not assume production is unchanged.`
      : `The wrangler deploy step for ${short(rec.commit)} ran and ended \`${rec.upload?.outcome ?? rec.jobs.upload}\` without reporting a version id. ` +
        "Cloudflare may have accepted the version before the CLI failed, so do not assume production is unchanged.",
      "", ...stateCheck, "",
      `If a version for this commit is live, treat it as published-unverified (run \`verify_only\`). Owner-run rollback target (last verified release): ${short(rec.rollback_target)}.`);
  } else if (s === "superseded") {
    lines.push(`${short(rec.commit)} is not the head of main (head: ${short(rec.candidate?.superseded_by ?? rec.upload?.superseded_by)}), so the upload was skipped: re-running an old deploy never moves production backwards. ` +
      "The newer commit's own run publishes it. To return production to an older release, use the owner-run rollback path (docs/release-publisher.md), not a re-run.");
  } else if (s === "published-unverified") {
    const why = rec.verify.failing_checks.length
      ? `failing checks: ${rec.verify.failing_checks.map((c) => `\`${c}\``).join(", ")}${rec.verify.unreachable ? " (host unreachable — no answer, not a wrong answer)" : ""}`
      : rec.verify.not_counted ? `verification ${rec.jobs.verify}, but it does not count for this upload: ${rec.verify.not_counted}`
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
  // A later attempt that uploaded nothing (a re-run that was superseded or
  // stopped before wrangler) reports the run's earlier upload, not a new one.
  // "Uploaded nothing" is only said when the record supports it: a failed or
  // cancelled upload job with no receipt of this attempt may have run again.
  if ((s === "published-verified" || s === "published-unverified") && rec.upload?.attempt && rec.run?.attempt > rec.upload.attempt) {
    const ranAgain = ["failure", "cancelled"].includes(rec.jobs.upload) && rec.upload.latest_receipt_attempt !== rec.run.attempt;
    lines.push("", ranAgain
      ? `The upload on record is attempt ${rec.upload.attempt}'s. The upload job's result is \`${rec.jobs.upload}\` and there is no receipt of attempt ${rec.run.attempt}: if that job ran again, what it did is not on record.`
      : `The upload on record is attempt ${rec.upload.attempt}'s; attempt ${rec.run.attempt} of this run uploaded nothing.`);
  }
  lines.push("", "| | |", "|---|---|",
    `| Commit | ${short(rec.commit)} |`,
    `| Jobs (test / build / candidate / upload / verify) | ${rec.jobs.test} / ${rec.jobs.build ?? "—"} / ${rec.jobs.candidate ?? "—"} / ${rec.jobs.upload} / ${rec.jobs.verify} |`,
    `| Candidate artifact | ${rec.candidate?.artifact_id ? `id \`${rec.candidate.artifact_id}\` · \`${String(rec.candidate.artifact_digest ?? "").slice(0, 23)}…\`` : "—"} |`,
    `| D1 schema readiness | ${rec.candidate?.schema_readiness ?? "—"} |`,
    ...(rec.candidate?.schema_evidence ? [`| D1 evidence | \`sha256:${rec.candidate.schema_evidence.sha256.slice(0, 16)}…\` · taken ${rec.candidate.schema_evidence.taken_at ?? "—"}` +
      (rec.candidate.schema_evidence.expected_revision ? ` · expects \`${rec.candidate.schema_evidence.expected_revision.latest}\`` : "") +
      (rec.candidate.schema_evidence.commit_matches === false ? ` · ⛔ judged for \`${rec.candidate.schema_evidence.candidate_commit.slice(0, 12)}\`, not this commit` : "") + " |"] : []),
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

// When a record's release happened: the time its upload finished, from the
// upload receipt. A verify-only dispatch uploads nothing; its time is that of
// its smoke check.
export const recordKey = (r) => ({ at: r?.run?.verify_only ? r?.verify?.checked_at : r?.upload?.finished_at, run: r?.run?.id, attempt: r?.run?.attempt });

// Publication order, oldest first (#553). Releases are ordered by when their
// upload finished, never by `generated_at`: re-running the record job writes a
// new `generated_at` for the same upload. `key(item)` gives `{ at, run,
// attempt }`. An item with no publication time (no receipt) is placed by its
// run id, after every item of an earlier or the same run; with no run id
// either, last.
export function publicationOrder(items, key = recordKey) {
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  const keyed = items.map((item) => {
    const k = key(item) ?? {};
    const run = k.run == null || k.run === "" ? NaN : Number(k.run);
    return { item, at: timeMs(k.at), run: Number.isFinite(run) ? run : Infinity, attempt: Number(k.attempt) || 0 };
  });
  const byRun = (a, b) => cmp(a.run, b.run) || cmp(a.attempt, b.attempt);
  const out = keyed.filter((k) => k.at != null).sort((a, b) => cmp(a.at, b.at) || byRun(a, b));
  for (const k of keyed.filter((x) => x.at == null).sort(byRun)) {
    let i = k.run === Infinity ? out.length : 0;
    if (k.run !== Infinity) out.forEach((o, j) => { if (o.run <= k.run) i = j + 1; });
    out.splice(i, 0, k);
  }
  return out.map((k) => k.item);
}

// Consecutive published-unverified releases, newest first, stopping at the
// first verified one (hand-off to #84's "consecutive smoke failures").
// `records` in any order; counted in publication order.
export function consecutiveUnverified(records) {
  let n = 0;
  for (const r of publicationOrder(records).reverse()) {
    if (r.end_state === "published-unverified") n++;
    else if (r.end_state === "published-verified" || r.end_state === "verify-rerun-passed") break;
    // not-published changes nothing in production: neither counts nor resets.
  }
  return n;
}

// Artifacts are downloaded into one directory: upload-<n>.json and verify-<n>.json
// (n = the run attempt that wrote them). The latest verify record wins. The
// upload receipt is that of the latest attempt whose wrangler step ran: a
// later attempt that uploaded nothing (superseded, or stopped before wrangler)
// does not replace the receipt of the upload the run made (#553). A receipt
// that names another run is not this run's evidence and is ignored.
// `latestReceiptAttempt` is the newest attempt that left a receipt of any
// kind, so the end state can tell when the upload job ran again without one.
export function readArtifacts(dir, { runId = null, prefix = "" } = {}) {
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; } };
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const all = (prefix) => files.map((f) => f.match(new RegExp(`^${prefix}-(\\d+)\\.json$`))).filter(Boolean)
    .map((m) => ({ attempt: Number(m[1]), data: read(m[0]) })).filter((v) => v.data)
    .sort((a, b) => b.attempt - a.attempt);
  const uploads = all(`${prefix}upload`).filter((x) => !runId || x.data.run_id == null || String(x.data.run_id) === String(runId));
  const ran = (x) => ["success", "failure", "cancelled"].includes(x.data.outcome) || Boolean(x.data.version_id);
  const u = uploads.find(ran) ?? uploads[0] ?? null, v = all(`${prefix}verify`)[0] ?? null;
  return { uploadRecord: u ? { attempt: u.attempt, ...u.data } : null, smoke: v?.data ?? null, verifyAttempt: v?.attempt ?? 1,
           latestReceiptAttempt: uploads[0]?.attempt ?? null };
}

// ---------------------------------------------------------------- Pages (#81, #132)
// The Pages production release has its own record, separate from the
// Worker's, so the ledger can keep separate Worker and Pages identities and
// rollback targets. The upload receipt (`pages-upload-<n>.json`) is written by
// an always() step of pages.yml `production`; the smoke record
// (`pages-verify-<n>.json`) by an always() step of `verify-production`; the
// record (`pages-release-record.json`) by a final job that holds no secret.
// The end states are the Worker's (END_STATES); the Pages deployment id
// plays the part of the Worker version id.

// The last `pages-deploy-detailed` object in wrangler's output file, or null.
export function parsePagesDeploy(ndjson) {
  let out = null;
  for (const line of String(ndjson || "").split("\n")) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e && e.type === "pages-deploy-detailed") out = e;
  }
  return out;
}

// `outcome` is the Pages upload STEP's outcome: "skipped" means a pre-upload
// check failed and wrangler never ran with the token.
export function pagesUploadSummary({ revision, digest = null, outcome, attempt = 1, runId = null, wranglerOutput = "", validationEvidence = null,
                                     node = process.versions.node, at = new Date().toISOString() }) {
  const d = parsePagesDeploy(wranglerOutput);
  return {
    component: "pages", commit: revision, outcome, attempt, finished_at: at, node, run_id: runId || null,
    digest: shaOrNull(digest), validation_evidence: validationEvidence ? String(validationEvidence) : null,
    deployment_id: d?.deployment_id ?? null, url: d?.url ?? null, alias: d?.alias ?? null, environment: d?.environment ?? null,
    deployed_commit: d?.deployment_trigger?.metadata?.commit_hash ?? null,
  };
}

// The verify-production job's checks, as a smoke record bound to one Pages
// deployment. `checks` maps a check name to its step outcome; no checks, or
// any that did not succeed, is not a pass.
export function pagesVerifySummary({ revision, deploymentId = null, url = null, checks = {}, attempt = 1, at = new Date().toISOString() }) {
  const results = Object.entries(checks).map(([name, outcome]) => ({ name, ok: outcome === "success", kind: outcome === "success" ? null : "assertion", detail: `step ${outcome || "not run"}` }));
  return { component: "pages", ok: results.length > 0 && results.every((r) => r.ok), base: url || null, sha: revision, deployment_id: deploymentId || null,
    attempt, checked_at: at, unreachable: false, results };
}

export function buildPagesRecord({ commit, runId, runAttempt, event = null, build, upload, verify, digest = null, uploadRecord = null, smoke = null,
                                   verifyAttempt = 1, latestReceiptAttempt = null, superseded = null, at = new Date().toISOString() }) {
  // `superseded`: the newer main head when this push was no longer main's
  // head before the upload (pages.yml `current` job, or the late check in the
  // production job). Same rule as the Worker's candidate: superseded only when
  // nothing was deployed.
  if (superseded != null && !/^[0-9a-f]{40}$/.test(String(superseded))) superseded = null;
  const earlier = unrecordedRerun({ upload, verifyAttempt, uploadRecord, smoke, latestReceiptAttempt }) ? uploadRecord : null;
  if (earlier) uploadRecord = null;
  // The Pages deployment id stands for the Worker version id in the shared rules.
  const asWorker = uploadRecord ? { ...uploadRecord, version_id: uploadRecord.deployment_id ?? null } : null;
  const wrongDeployment = smoke && uploadRecord && smoke.deployment_id !== uploadRecord.deployment_id
    ? `the smoke record is for Pages deployment ${smoke.deployment_id ?? "(none)"}, not ${uploadRecord.deployment_id ?? "(none)"}` : null;
  const counted = wrongDeployment ? null : smoke;
  const state = endState({ commit, test: build, upload, verify, verifyAttempt, uploadRecord: asWorker, smoke: counted, latestReceiptAttempt, candidateSuperseded: superseded });
  const gap = earlier ? "the upload job ran again after this smoke record and left no receipt"
    : wrongDeployment ?? verification({ commit, verify, verifyAttempt, uploadRecord: asWorker, smoke: counted }).gap;
  return {
    schema: 1,
    component: "pages",
    commit,
    run: { id: runId ?? null, attempt: runAttempt ?? null, event: event ?? null, verify_only: false },
    end_state: state,
    jobs: { build, upload, verify },
    candidate: { artifact_digest: shaOrNull(digest), superseded_by: superseded },
    upload: {
      outcome: upload, receipt: Boolean(uploadRecord), ...(uploadRecord || {}),
      ...(latestReceiptAttempt != null ? { latest_receipt_attempt: latestReceiptAttempt } : {}),
      ...(earlier ? { earlier_receipt: { attempt: earlier.attempt ?? null, outcome: earlier.outcome ?? null, deployment_id: earlier.deployment_id ?? null, finished_at: earlier.finished_at ?? null } } : {}),
    },
    verify: {
      outcome: verify,
      attempt: verifyAttempt,
      not_counted: gap,
      base: smoke?.base ?? null,
      expected_release: smoke?.sha ?? null,
      deployment_id: smoke?.deployment_id ?? null,
      checked_at: smoke?.checked_at ?? null,
      unreachable: smoke?.unreachable ?? null,
      failing_checks: smoke ? smoke.results.filter((r) => !r.ok).map((r) => r.name) : [],
      checks: smoke ? smoke.results.map(({ name, ok, detail, kind }) => ({ name, ok, kind: kind ?? null, detail })) : [],
    },
    state_check: state === "published-verified" ? null : { dashboard: "Cloudflare → Workers & Pages → the Pages project → Deployments" },
    generated_at: at,
  };
}

export function pagesSummaryMarkdown(rec) {
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  return [`### Pages release record: ${rec.end_state}`, "",
    "| | |", "|---|---|",
    `| Revision | ${short(rec.commit)} |`,
    `| Jobs (build / upload / verify) | ${rec.jobs.build} / ${rec.jobs.upload} / ${rec.jobs.verify} |`,
    `| Pages deployment | ${rec.upload?.deployment_id ? `\`${rec.upload.deployment_id}\`` : "—"}${rec.upload?.url ? ` · ${rec.upload.url}` : ""} |`,
    `| Tree digest | ${rec.upload?.digest ? `\`${rec.upload.digest.slice(0, 16)}…\`` : "—"} |`,
    `| Verification | ${rec.verify.failing_checks.length ? `failing: ${rec.verify.failing_checks.join(", ")}` : rec.verify.not_counted ?? (rec.verify.checked_at ? `passed ${rec.verify.checked_at}` : "none")} |`,
    "", "Machine-readable: artifact `pages-release-record` (`pages-release-record.json`).", ""].join("\n");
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
      runId: arg("--run-id") || null, artifactId: arg("--artifact-id") || null, artifactDigest: arg("--artifact-digest") || null,
      siteSha256: arg("--site-sha256") || null, bundleSha256: arg("--bundle-sha256") || null,
      compatibilityDate: arg("--compat-date") || compatibilityDateOf(readMaybe(arg("--wrangler-config"))),
      validationEvidence: arg("--validation-evidence") || null,
      wranglerOutput: readMaybe(arg("--wrangler-output")), log: readMaybe(arg("--log")) });
    const stage = uploadStage(u);
    if (stage) appendSummary(stage);
    fs.writeFileSync(arg("--out", "upload.json"), JSON.stringify(u, null, 2) + "\n");
    console.log(JSON.stringify(u, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `version_id=${u.version_id ?? ""}\ncli=${u.cli ?? ""}\n`);
    }
  } else if (cmd === "finalize") {
    const a = readArtifacts(arg("--dir", "."), { runId: arg("--run-id") });
    const rec = buildRecord({
      commit: arg("--commit"), runId: arg("--run-id"), runAttempt: Number(arg("--run-attempt", "1")), event: arg("--event"),
      test: arg("--test"), build: arg("--build"), upload: arg("--upload"),
      candidate: arg("--candidate") || null, candidateSuperseded: arg("--candidate-superseded") || null,
      schema: arg("--schema") || null, artifactId: arg("--artifact-id") || null, artifactDigest: arg("--artifact-digest") || null, verify: arg("--verify"), verifyOnly: has("--verify-only"),
      lastVerified: arg("--last-verified") || null, ...a,
      lastVerifiedRun: arg("--last-verified-run") || null,
      lastVerifiedRecord: (() => { try { return JSON.parse(readMaybe(arg("--last-verified-record"))); } catch { return null; } })(),
      schemaEvidence: (() => { try { const j = JSON.parse(readMaybe(arg("--schema-evidence"))); return j?.evidence ? { ...j.evidence, state: j.state } : null; } catch { return null; } })(),
      migrations: migrationsSince(process.cwd(), arg("--last-verified") || null, arg("--commit")),
    });
    fs.writeFileSync(arg("--out", "release-record.json"), JSON.stringify(rec, null, 2) + "\n");
    const md = summaryMarkdown(rec);
    console.log(md);
    appendSummary(md);
    // The summary job is green when it produced a record; the state itself is
    // carried by the upload/verify job results and by the record.
  } else if (cmd === "pages-upload") {
    const u = pagesUploadSummary({ revision: arg("--revision"), digest: arg("--digest"), outcome: arg("--outcome"), attempt: Number(arg("--attempt", "1")),
      runId: arg("--run-id") || null, wranglerOutput: readMaybe(arg("--wrangler-output")), validationEvidence: arg("--validation-evidence") || null });
    fs.writeFileSync(arg("--out", "pages-upload.json"), JSON.stringify(u, null, 2) + "\n");
    console.log(JSON.stringify(u, null, 2));
  } else if (cmd === "pages-verify") {
    const checks = {};
    process.argv.forEach((a, i) => { if (a === "--check") { const [k, ...v] = String(process.argv[i + 1] ?? "").split("="); if (k) checks[k] = v.join("="); } });
    const v = pagesVerifySummary({ revision: arg("--revision"), deploymentId: arg("--deployment-id") || null, url: arg("--url") || null,
      checks, attempt: Number(arg("--attempt", "1")) });
    fs.writeFileSync(arg("--out", "pages-verify.json"), JSON.stringify(v, null, 2) + "\n");
    console.log(JSON.stringify(v, null, 2));
  } else if (cmd === "pages-finalize") {
    // The ledger cannot place a record that names no commit; say so here, in
    // the run that made it, not days later in the report that reads it.
    if (!/^[0-9a-f]{40}$/.test(arg("--revision") ?? "")) {
      console.error(`release-record: pages-finalize needs --revision <40-hex commit>, got ${JSON.stringify(arg("--revision") ?? "")}`);
      process.exit(2);
    }
    const a = readArtifacts(arg("--dir", "."), { runId: arg("--run-id"), prefix: "pages-" });
    const rec = buildPagesRecord({ commit: arg("--revision"), runId: arg("--run-id"), runAttempt: Number(arg("--run-attempt", "1")), event: arg("--event"),
      build: arg("--build"), upload: arg("--upload"), verify: arg("--verify"), digest: arg("--digest"), superseded: arg("--superseded") || null, ...a });
    fs.writeFileSync(arg("--out", "pages-release-record.json"), JSON.stringify(rec, null, 2) + "\n");
    const md = pagesSummaryMarkdown(rec);
    console.log(md);
    appendSummary(md);
  } else {
    console.error("usage: release-record.mjs upload … | finalize … | pages-upload … | pages-verify … | pages-finalize …  (see header)");
    process.exit(2);
  }
}
