#!/usr/bin/env node
// Release ledger and rollback target (#133, slice 2).
//
//   node scripts/release-ledger.mjs --dir <records> [--attestation attestation.json]
//        [--fetch-report fetch-report.json] [--out ledger.json]
//   node scripts/release-ledger.mjs rollback-target --dir <records> [--exclude-run <id>]
//        [--component worker|pages] [--out target.json] [--github-output $GITHUB_OUTPUT]
//
// <records> holds the `release-record.json` artifacts of past deploy runs
// (one per sub-directory or file; scripts/release-record.mjs from #132 writes
// them). The ledger is the append-only list of every run that published —
// commit, Worker version id, run id and attempt, artifact digest, publisher,
// end state, verified-at — newest last.
//
// "Newest" is by publication (#553): the time the upload finished, from the
// upload receipt in the record. A record's `generated_at` is never used for
// order, because re-running a run's record job writes a new one for the same
// upload. The current Actions release is the last published entry. The
// rollback target is the last entry that is verified, by a smoke check of the
// same commit made after the upload finished, and that names the Worker
// version id and the artifact digest to return to.
//
// Each entry also carries the latest check made of its upload (`last_verify`,
// #584): its own run's smoke check, or a later verify_only dispatch, passed
// or failed, or one that left no result. A failed verify_only check does not
// change the entry's end state, but an entry whose latest check did not pass
// is not offered as a rollback target (the safe answer to the open #584
// question); it is also carried so that the evidence report does not call a
// release verified after its latest check failed.
// `verified_base` is the host the check behind `verified_at` was made against
// (#585), so the report can tell a release verified somewhere else.
//
// With an attestation (scripts/attest.mjs), the ledger also answers "who
// published what production is serving?": an Actions run in the ledger, or
// `unidentified` — a publisher outside this repository's deploy workflow.
// With the collector's fetch report as well, a served commit the ledger does
// not hold is `unknown` instead when a run for it left a record that could
// not be read (#585): the ledger cannot say that commit was never published.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingGap, checkOf, ledgerEntry, publicationOrder, rollbackExcluded, timeMs as time, VERIFIED_STATES as VERIFIED } from "./release-record.mjs";
import { READ_FAILURES } from "./release-evidence.mjs";

// The exclusion rule is shared with the per-run rollback plan (release-record.mjs).
export { rollbackExcluded };

// outcome-uncertain (#468): wrangler ran or was cancelled without a version id,
// so Cloudflare may have accepted it. Counted as live and unverified, never as
// a rollback target, until a read-only check or a later release settles it.
const PUBLISHED = new Set(["published-verified", "published-unverified", "outcome-uncertain", "verify-rerun-passed"]);

// A verify_only record that left no smoke record (the job timed out, was
// cancelled or crashed before writing one). It checked nothing, so it is
// not a pass: it stands at the time its record was written.
const noResult = (r) => r.run?.verify_only && !VERIFIED.has(r.end_state) && time(r.verify?.checked_at) == null && time(r.generated_at) != null;
const checkTime = (r) => (noResult(r) ? time(r.generated_at) : time(r.verify?.checked_at));

// One component's ledger: Worker records (deploy.yml) or Pages records (pages.yml).
function componentLedger(records) {
  // A run can leave several records (re-runs of verify, or of the record job
  // itself); its latest attempt speaks for it.
  const byRun = new Map();
  for (const r of records) {
    const key = r.run?.id ?? `${r.commit}:${r.generated_at}`;
    const prev = byRun.get(key);
    const a = r.run?.attempt ?? 0, b = prev?.run?.attempt ?? 0;
    if (!prev || a > b || (a === b && String(r.generated_at) > String(prev.generated_at))) byRun.set(key, r);
  }
  const runs = [...byRun.values()];
  // When each entry's record was written. Never used for order; only as the
  // latest moment an upload with no receipt can have finished (below).
  const written = new Map();
  // One entry per run that published, placed by when its upload finished
  // (release-record.mjs ledgerEntry).
  const entries = publicationOrder(runs.filter((r) => !r.run?.verify_only && PUBLISHED.has(r.end_state)).map((r) => {
    const entry = ledgerEntry(r);
    written.set(entry, r.generated_at);
    return entry;
  }), (e) => ({ at: e.published_at, run: e.run_id, attempt: e.record_attempt }));
  // A verify-only dispatch publishes nothing and never reorders anything. It
  // re-verifies the latest upload of its commit that had finished when it
  // checked, so it marks that entry; one dated before every upload of the
  // commit says nothing about any of them. An upload with no receipt has no
  // finish time: it had finished by the time its record was written (the
  // record job runs after the upload job), so a later check settles it too.
  // Such an entry stops reading as uncertain, and still names no version to
  // roll back to.
  // A verify_only check that failed verifies nothing: the entry keeps its end
  // state and verified-at. It is the latest word on that upload, so it
  // becomes the entry's `last_verify` (#584), as does a passing one, and a
  // latest check that did not pass takes the entry out of the rollback
  // targets (rollbackExcluded). Checks apply in the order they were made;
  // one older than the check already on the entry does not replace it.
  // A verify_only record with no smoke record checked nothing, which is not a
  // pass: it is carried as `last_verify { ok: false, no_result: true }` at the
  // time its record was written, so the entry can no longer read as verified
  // by its latest check.
  const finishedBy = (e) => time(e.published_at) ?? time(written.get(e));
  const rechecks = runs.filter((r) => r.run?.verify_only && (noResult(r) || (time(r.verify?.checked_at) != null
    && !bindingGap({ commit: r.commit, sha: r.verify?.expected_release, checkedAt: r.verify?.checked_at }))))
    .sort((a, b) => checkTime(a) - checkTime(b));
  for (const r of rechecks) {
    const checked = checkTime(r), passed = VERIFIED.has(r.end_state) && !noResult(r);
    const target = [...entries].reverse().find((e) => e.commit === r.commit && finishedBy(e) != null && finishedBy(e) <= checked);
    if (!target) continue;
    if (passed) Object.assign(target, { end_state: "verify-rerun-passed", verified_at: r.verify.checked_at, verified_base: r.verify.base ?? null, verification_gap: null });
    if (time(target.last_verify?.checked_at) > checked) continue;
    target.last_verify = noResult(r)
      ? { ok: false, checked_at: r.generated_at, run_id: r.run?.id ?? null, verify_only: true, unreachable: null, no_result: true, failing_checks: [] }
      : checkOf(r, passed);
  }
  for (const e of entries) { e.rollback_excluded = rollbackExcluded(e); e.rollback_eligible = !e.rollback_excluded; }
  const current = entries[entries.length - 1] ?? null;
  const rollback = [...entries].reverse().find((e) => e.rollback_eligible) ?? null;
  return { entries, current, rollback_target: rollback };
}

// The top-level `entries`, `current` and `rollback_target` are the Worker's
// (deploy.yml), as before. Pages production releases (pages.yml, records with
// `component: "pages"`) are a separate identity with their own current
// release and rollback target, under `pages` (#81): a Worker rollback never
// names a Pages deployment, and the reverse.
export function buildLedger(records) {
  const valid = records.filter((r) => r && r.schema === 1 && r.commit && r.end_state);
  const worker = componentLedger(valid.filter((r) => r.component == null || r.component === "worker"));
  const pages = componentLedger(valid.filter((r) => r.component === "pages"));
  return { schema: 1, ...worker, pages };
}

// What the deploy workflow's record job needs to name the rollback target
// (S03 replaces deploy.yml's job-result loop with this): the ledger's target,
// leaving out the run that asks (its own record is being written).
export function rollbackTargetOf(records, { excludeRun = null, component = "worker" } = {}) {
  const mine = excludeRun == null ? records : records.filter((r) => String(r?.run?.id ?? "") !== String(excludeRun));
  const L = buildLedger(mine), part = component === "pages" ? L.pages : L;
  return {
    schema: 1, component,
    rollback_target: part.rollback_target,
    // Why each newer entry is not the target, newest first, for the summary.
    passed_over: part.entries.slice(part.entries.indexOf(part.rollback_target) + 1).reverse()
      .map((e) => ({ commit: e.commit, run_id: e.run_id, end_state: e.end_state, reason: e.rollback_excluded })),
    entries: part.entries.length,
  };
}

// Who published what production serves (#133). Each component (Worker and
// static build) is identified from its own stamp only: a component that
// reports no commit (`release: null`, or the HTML fallback at /release.json)
// is a failure, never filled in from the other component's stamp, and a
// commit the deploy workflow never published is not Actions' either.
// "Never published" needs the records to have been read. `fetchReport` is the
// collector's report (scripts/release-evidence.mjs collect): a run listed for
// the served commit whose record could not be read (mismatched, rate-limited,
// …) is why that commit is missing from the ledger, so the publisher is
// `unknown` and names those runs (`unread_runs`), not `unidentified` (#585).
//
// `staticPublisher` (S20) says who serves the static stamp: "worker" (today:
// the Worker's assets, published by deploy.yml) or "pages" (after the Pages
// cutover, #81/#570: published by pages.yml). The site's commit is looked up
// in that component's ledger only, never in the other one, and the matched
// static entry is returned as `static` so the report can judge that release
// on its own end state (#584) rather than on the Worker's.
export const STATIC_PUBLISHERS = ["worker", "pages"];
export function identifyPublisher(ledger, attestation, fetchReport = null, { staticPublisher = "worker", pagesFetchReport = null } = {}) {
  if (!attestation) return null;
  if (!STATIC_PUBLISHERS.includes(staticPublisher)) throw new Error(`static publisher ${JSON.stringify(staticPublisher)} is not one of ${STATIC_PUBLISHERS.join(", ")}`);
  if (attestation.state === "unreachable") return { publisher: "unknown", static_publisher: staticPublisher, reason: "production was unreachable; not a publisher finding" };
  const findIn = (entries) => (sha) => [...(entries ?? [])].reverse().find((e) => e.commit.startsWith(sha) || sha.startsWith(e.commit));
  const find = findIn(ledger.entries);
  const findStatic = staticPublisher === "pages" ? findIn(ledger.pages?.entries) : find;
  const components = {};
  for (const name of ["worker", "site"]) {
    const sha = attestation[name]?.sha ?? null;
    const match = sha ? (name === "site" ? findStatic : find)(sha) : null;
    components[name] = { commit: sha, run_id: match?.run_id ?? null, published_by_actions: !!match,
                         ...(name === "site" ? { component: staticPublisher } : {}) };
  }
  // The static release that serves /release.json, from its own ledger.
  const staticMatch = components.site.commit ? findStatic(components.site.commit) : null;
  const staticEntry = staticMatch ? {
    component: staticPublisher, commit: staticMatch.commit, run_id: staticMatch.run_id ?? null, end_state: staticMatch.end_state ?? null,
    verification_gap: staticMatch.verification_gap ?? null, last_verify: staticMatch.last_verify ?? null,
    deployment_id: staticMatch.deployment_id ?? null, version_id: staticMatch.version_id ?? null,
    published_at: staticMatch.published_at ?? null, verified_base: staticMatch.verified_base ?? null,
    is_current: (staticPublisher === "pages" ? ledger.pages?.current : ledger.current) === staticMatch,
  } : null;
  const shas = Object.values(components).map((c) => c.commit);
  const commit = components.worker.commit ?? components.site.commit;
  // A component that gave no answer (a partial attestation, #573) did not
  // report "no commit": it is unanswered, and nothing is concluded about it.
  const silent = Object.keys(components).filter((n) => !components[n].commit && attestation[n]?.unreachable);
  const missing = Object.entries(components).filter(([n, c]) => !c.commit && !silent.includes(n)).map(([n]) => n);
  if (missing.length) {
    return {
      publisher: "unidentified", static_publisher: staticPublisher, commit, components,
      reason: missing.length === 2
        ? `production reports no commit (${attestation.state}); a build without the release stamp — not this repository's deploy workflow`
        : `the ${missing[0]} reports no commit (${attestation.state}), so its publisher is unknown; the ${missing[0] === "worker" ? "site" : "worker"}`
          + (silent.length ? " gave no answer" : "'s stamp does not identify it"),
    };
  }
  const foreign = Object.entries(components).filter(([, c]) => c.commit && !c.published_by_actions);
  const sameCommit = (a, b) => { const [x, y] = [String(a).toLowerCase(), String(b).toLowerCase()]; return x.startsWith(y) || y.startsWith(x); };
  // Each component's runs come from its own workflow's fetch report (S20).
  const reportFor = (name) => (name === "site" && staticPublisher === "pages" ? pagesFetchReport : fetchReport);
  const workflowOf = (name) => (name === "site" && staticPublisher === "pages" ? "the Pages workflow (pages.yml)" : "the deploy workflow");
  const unreadFor = (sha, name = "worker") => { const rep = reportFor(name); return (Array.isArray(rep?.runs) ? rep.runs : []).filter((r) => READ_FAILURES.has(r.state) && r.head_sha && sameCommit(r.head_sha, sha)); };
  // Older records that could not be listed, or were listed and not read, leave
  // the same doubt: the commit may have been published before the newest runs.
  const olderDoubt = (sha, name) => {
    const older = reportFor(name)?.older;
    if (!older || older.state === "not-needed") return null;
    if (older.state !== "ok") return `older release records could not be listed (${older.detail ?? older.state})`;
    const rows = (older.unread ?? []).filter((r) => r.head_sha && sameCommit(r.head_sha, sha));
    return rows.length ? `the release record of ${rows.map((r) => `run ${r.run_id}`).join(", ")} for that commit was not read` : null;
  };
  const never = foreign.filter(([n, c]) => !unreadFor(c.commit, n).length && !olderDoubt(c.commit, n));
  if (never.length) {
    const [n, c] = never[0];
    const both = foreign.length === 2 && shas[0] === shas[1] && staticPublisher === "worker";
    return { publisher: "unidentified", static_publisher: staticPublisher, commit: c.commit, components, reason: `${both ? "" : `the ${n}'s `}${c.commit.slice(0, 12)} was never published by ${workflowOf(n)}` };
  }
  if (foreign.length) {
    const [fn, c] = foreign[0], rows = unreadFor(c.commit, fn);
    if (!rows.length) return { publisher: "unknown", static_publisher: staticPublisher, commit: c.commit, components, unread_runs: [],
      reason: `${c.commit.slice(0, 12)} is not in the ledger, and ${olderDoubt(c.commit, fn)}: whether ${workflowOf(fn)} published it is not known` };
    return { publisher: "unknown", static_publisher: staticPublisher, commit: c.commit, components, unread_runs: rows.map((r) => r.run_id),
      reason: `${c.commit.slice(0, 12)} is not in the ledger, and the release record of ${rows.map((r) => `run ${r.run_id} (${r.state})`).join(", ")} for that commit could not be read: `
        + `whether ${workflowOf(fn)} published it is not known` };
  }
  if (silent.length) {
    return { publisher: "unknown", static_publisher: staticPublisher, commit, components,
      reason: `the ${silent[0]} gave no answer (${attestation.state}, from the part that answered), so its publisher is not known; the ${silent[0] === "worker" ? "site" : "worker"}'s stamp does not identify it` };
  }
  // The version id production names (#585, decision A): matched against the
  // ledger by version id first, then by commit. `version_match` is
  //   "matched"       a record names that version, for the served commit;
  //   "other-commit"  a record names that version for a different commit;
  //   "unrecorded"    no record names it (another publisher, or a lost record);
  //   null            production named no version id (not deployed yet).
  const servedVersion = attestation.worker?.version_id ?? null;
  let match = find(components.worker.commit), versionMatch = null;
  if (servedVersion) {
    const byVersion = [...ledger.entries].reverse().find((e) => e.version_id && String(e.version_id).toLowerCase() === servedVersion);
    if (byVersion && sameCommit(byVersion.commit, components.worker.commit)) { match = byVersion; versionMatch = "matched"; }
    else versionMatch = byVersion ? "other-commit" : "unrecorded";
  }
  const isCurrent = ledger.current && match === ledger.current;
  return {
    publisher: "github-actions", static_publisher: staticPublisher, static: staticEntry,
    commit: components.worker.commit, run_id: match.run_id, end_state: match.end_state,
    // Why that end state does not count for its upload, if it does not (#553),
    // and the latest check of the upload (#584); the evidence report reads all three.
    verification_gap: match.verification_gap ?? null, last_verify: match.last_verify ?? null,
    // The matched entry's version, publication time and verified host (#585).
    // With `version_match: "matched"` the entry is the one production names;
    // otherwise it is the ledger's newest for the commit.
    version_id: match.version_id ?? null, published_at: match.published_at ?? null, verified_base: match.verified_base ?? null, components,
    served_version_id: servedVersion, version_match: versionMatch,
    reason: (isCurrent ? "the latest Actions release" : `an older Actions release (run ${match.run_id}); the latest is ${ledger.current.commit.slice(0, 12)}`)
      + (shas[0] !== shas[1] ? `; the site is on ${components.site.commit.slice(0, 12)} (run ${components.site.run_id})` : ""),
  };
}

export function readRecords(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json")) { try { out.push(JSON.parse(fs.readFileSync(p, "utf8"))); } catch { /* not a record */ } }
    }
  };
  walk(dir);
  return out;
}

// A verified entry whose latest check failed says so next to its verified-at.
const recheckNote = (e) => (VERIFIED.has(e.end_state) && e.last_verify?.ok === false
  ? `; latest check ${e.last_verify.no_result ? "left no result" : e.last_verify.unreachable ? "got no answer" : "failed"} ${e.last_verify.checked_at} (run ${e.last_verify.run_id ?? "unknown"})` : "");

export function summaryMarkdown(ledger, who) {
  const short = (x) => (x ? `\`${String(x).slice(0, 12)}\`` : "—");
  const lines = ["### Release ledger (deploy workflow)", ""];
  if (who) lines.push(`**Serving:** ${who.commit ? short(who.commit) : "unknown commit"}, publisher **${who.publisher}**: ${who.reason}.`, "");
  lines.push(`**Rollback target** (last verified): ${short(ledger.rollback_target?.commit)}${ledger.rollback_target?.version_id ? ` · version \`${ledger.rollback_target.version_id}\`` : ""}`,
    `**Latest Actions release:** ${short(ledger.current?.commit)} (${ledger.current?.end_state ?? "none recorded"})`, "",
    "| Commit | Version | Run / attempt | Artifact | End state | Published | Verified | Rollback target? |", "|---|---|---|---|---|---|---|---|",
    ...[...ledger.entries].reverse().slice(0, 10).map((e) =>
      `| ${short(e.commit)} | ${e.version_id ? `\`${e.version_id.slice(0, 8)}\`` : "—"} | ${e.run_id ? `${e.run_id} / ${e.run_attempt ?? "—"}` : "—"} | ${e.artifact_digest ? `\`${String(e.artifact_digest).slice(0, 19)}\`` : "—"}` +
      ` | ${e.end_state} | ${e.published_at ?? "unknown (no receipt)"} | ${e.verified_at ?? "—"}${recheckNote(e)} | ${e.rollback_eligible ? "yes" : `no: ${e.rollback_excluded}`} |`),
    "");
  if (!ledger.entries.length) lines.push("_No release records yet: they start with the first deploy after #132._", "");
  // Pages production releases: a separate identity and rollback target (#81).
  const P = ledger.pages;
  if (P?.entries?.length) {
    lines.push("### Pages releases (pages.yml)", "",
      `**Pages rollback target** (last verified): ${short(P.rollback_target?.commit)}${P.rollback_target?.deployment_id ? ` · deployment \`${P.rollback_target.deployment_id}\`` : ""}`,
      `**Latest Pages release:** ${short(P.current?.commit)} (${P.current?.end_state ?? "none recorded"})`, "",
      "| Revision | Deployment | Run / attempt | Digest | End state | Published | Verified | Rollback target? |", "|---|---|---|---|---|---|---|---|",
      ...[...P.entries].reverse().slice(0, 10).map((e) =>
        `| ${short(e.commit)} | ${e.deployment_id ? `\`${String(e.deployment_id).slice(0, 8)}\`` : "—"} | ${e.run_id ? `${e.run_id} / ${e.run_attempt ?? "—"}` : "—"} | ${e.artifact_digest ? `\`${String(e.artifact_digest).slice(0, 12)}\`` : "—"}` +
        ` | ${e.end_state} | ${e.published_at ?? "unknown (no receipt)"} | ${e.verified_at ?? "—"}${recheckNote(e)} | ${e.rollback_eligible ? "yes" : `no: ${e.rollback_excluded}`} |`),
      "");
  }
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
  if (process.argv[2] === "rollback-target") {
    // Prints the ledger's rollback target as JSON (and writes it to --out).
    // `--sha-out` appends `sha=` and `run=` lines for $GITHUB_OUTPUT.
    const component = arg("--component") || "worker";
    if (!["worker", "pages"].includes(component) || !arg("--dir")) {
      console.error("usage: release-ledger.mjs rollback-target --dir <records> [--exclude-run <id>] [--component worker|pages] [--out target.json] [--github-output <file>]");
      process.exit(2);
    }
    const t = rollbackTargetOf(readRecords(arg("--dir")), { excludeRun: arg("--exclude-run"), component });
    const json = JSON.stringify(t, null, 2) + "\n";
    if (arg("--out")) fs.writeFileSync(arg("--out"), json);
    if (arg("--github-output")) fs.appendFileSync(arg("--github-output"), `sha=${t.rollback_target?.commit ?? ""}\nrun=${t.rollback_target?.run_id ?? ""}\n`);
    process.stdout.write(json);
    process.exit(0);
  }
  const ledger = buildLedger(readRecords(arg("--dir") || "."));
  let attestation = null, fetchReport = null;
  try { attestation = arg("--attestation") ? JSON.parse(fs.readFileSync(arg("--attestation"), "utf8")) : null; } catch { /* none */ }
  try { fetchReport = arg("--fetch-report") ? JSON.parse(fs.readFileSync(arg("--fetch-report"), "utf8")) : null; } catch { /* none */ }
  // --static-publisher worker|pages (or RELEASE_STATIC_PUBLISHER): who serves
  // /release.json (S20). Default "worker", today's topology. Anything else exits 2.
  const staticPublisher = arg("--static-publisher") ?? (process.env.RELEASE_STATIC_PUBLISHER || "worker");
  if (!STATIC_PUBLISHERS.includes(staticPublisher)) {
    console.error(`usage: release-ledger.mjs … [--static-publisher ${STATIC_PUBLISHERS.join("|")}] [--pages-fetch-report <file>]`); process.exit(2);
  }
  let pagesFetchReport = null;
  try { pagesFetchReport = arg("--pages-fetch-report") ? JSON.parse(fs.readFileSync(arg("--pages-fetch-report"), "utf8")) : null; } catch { /* none */ }
  const who = identifyPublisher(ledger, attestation, fetchReport, { staticPublisher, pagesFetchReport });
  const out = { ...ledger, serving: who };
  if (arg("--out")) fs.writeFileSync(arg("--out"), JSON.stringify(out, null, 2) + "\n");
  const md = summaryMarkdown(ledger, who);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  if (who?.publisher === "unidentified") console.log(`::error::production is served by an unidentified publisher: ${who.reason}`);
}
