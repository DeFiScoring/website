#!/usr/bin/env node
/* Which repair patterns apply to this failure at this revision (INT-042, #1110).
 *
 *   node tools/intel/replay/offer.mjs <request.json> [--repo <dir>]
 *
 * retrieve.mjs ranks earlier repairs by their words. Matching words do not show
 * that a repair fits, so this module ranks nothing: it offers a pattern only
 * when each of these was checked here, and otherwise withholds it with every
 * reason (WITHHELD).
 *
 *   the failure   a validated INT-007 artifact records it at the target commit,
 *                 and its fingerprint names one failure
 *   the pattern   an unedited INT-039 candidate, admitted in the replayed
 *                 INT-025 log, whose end was compared with a head kept elsewhere
 *   the class     the same repository, the same failure kind, and the same test
 *                 assertion (or the same message, for a suite-level failure)
 *   the cause     confirmed in the INT-038 ledger now, by the confirmation the
 *                 pattern cites
 *   the revision  the code the repair changed is still in its state from before
 *                 the repair: git would apply that change to the target commit as
 *                 it is. A repair that is there already is not offered again
 *   the fixture   when the repair has an INT-040 fixture, it is replayed with
 *                 the target as head: it must reproduce, and still fail there
 *
 * Nothing is applied, and an offer is not a verdict: `gaps` and
 * `unchecked_constraints` name what a person still has to judge. Offline. Reads
 * the local clone with git and writes only temporary files outside it.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_ENV, resolveCommit } from "../code/snapshot.mjs";
import { dossier } from "../lib/failure-dossier.mjs";
import { identifiesFailure } from "../lib/failure-fingerprint.mjs";
import { isProsePath, isTestPath, verifyCandidate } from "../lib/repair-patterns.mjs";
import { Observations, RootCauseLedger } from "../lib/root-causes.mjs";
import { parseUnambiguous } from "../lib/unambiguous-json.js";
import { admissionsFrom } from "../memory/admissions.mjs";
import { createMemory } from "../memory/negative-knowledge.mjs";
import { contextAt } from "../memory/status.mjs";
import { replayFixture } from "../regression/replay.mjs";

export const SCHEMA = "intel.repair-offer.v1";
/** Why nothing at all can be offered. */
export const REFUSALS = Object.freeze(["malformed", "revision_unknown", "artifact_invalid", "failure_unknown", "failure_not_at_revision", "failure_not_identified", "ledger_invalid", "admission_log_invalid", "admission_log_cut", "admission_head_missing"]);
/** Why one pattern is not offered. */
export const WITHHELD = Object.freeze(["pattern_invalid", "not_admitted", "repository_differs", "failure_class_differs", "cause_not_confirmed_now", "confirmation_differs", "repair_differs",
  "repair_not_in_history", "changes_differ_from_history", "repair_already_present", "code_differs_from_before_repair", "fixture_not_reproduced", "defect_absent_at_revision"]);

const HEX64 = /^[0-9a-f]{64}$/;
const PATCH_OPTS = ["--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** One git command against a scratch index, so the clone's own index and tree are never touched. */
function gitIn(repo, index, args, input) {
  return spawnSync("git", ["-C", repo, "-c", "core.quotePath=false", "-c", "apply.ignoreWhitespace=no", "-c", "apply.whitespace=nowarn", ...args], { input, maxBuffer: 256 << 20, env: { ...process.env, ...GIT_ENV, GIT_INDEX_FILE: index } });
}

/**
 * What the repair of one pattern case means at `target`: null when git would
 * apply its code change there as it is, else a WITHHELD reason.
 */
export function repairAt(repo, target, { repair, changes }) {
  let merge, before;
  try { merge = resolveCommit(repo, repair.merge_commit); before = resolveCommit(repo, `${repair.merge_commit}^1`); } catch { return "repair_not_in_history"; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offer-"));
  try {
    const git = (args, input) => gitIn(repo, path.join(dir, "index"), args, input);
    const listed = git(["diff", "--name-only", "-z", "--no-renames", before, merge]);
    if (listed.status !== 0) return "repair_not_in_history";
    // The files were supplied with the pattern. git knows them, and a rename lists the old name too.
    const actual = new Set(listed.stdout.toString("utf8").split("\0").filter(Boolean)), said = new Set(changes.map((f) => f.path));
    const renamed = changes.filter((f) => f.status === "renamed").length;
    if ([...said].some((p) => !actual.has(p)) || [...actual].filter((p) => !said.has(p)).length > renamed) return "changes_differ_from_history";
    const code = [...actual].filter((p) => !isTestPath(p) && !isProsePath(p));
    const patch = git(["diff", ...PATCH_OPTS, before, merge, "--", ...code.map((p) => `:(literal)${p}`)]);
    if (!code.length || patch.status !== 0 || !patch.stdout.length) return "changes_differ_from_history";
    if (git(["read-tree", target]).status !== 0) return "repair_not_in_history";
    const fits = (...how) => git(["apply", "--cached", "--check", ...how, "-"], patch.stdout).status === 0;
    if (fits("--reverse")) return "repair_already_present";
    return fits() ? null : "code_differs_from_before_repair";
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** "same_failure", "same_check" (another message from the same assertion), or null. */
export function classMatch(basis, other) {
  if (basis.kind !== other.kind || basis.test_key !== other.test_key || basis.assertion_key !== other.assertion_key) return null;
  if (basis.message === other.message) return "same_failure";
  return basis.assertion_key !== null ? "same_check" : null;
}

const POOR_FIXTURE = (r) => (r.verdict === "regressed_at_head" ? null : r.verdict === "reproduced" ? "defect_absent_at_revision" : "fixture_not_reproduced");

/**
 * request: {
 *   target        the revision being repaired
 *   fingerprint   the INT-037 fingerprint of the failure
 *   artifacts     [text] INT-007 artifacts; one must record the failure at `target`
 *   entries       INT-038 ledger
 *   patterns      INT-039 candidates
 *   admission     { log, head, notice } for admissionsFrom(); head is required
 *   fixtures, rejected   INT-040 and INT-041 records
 *   now, reversed        for evaluateRejection()
 * }
 */
export function offerRepairs(request, { repo }) {
  const { target, fingerprint, artifacts, entries, patterns = [], admission, fixtures = [], rejected = [], now, reversed = [] } = request ?? {};
  const no = (code) => ({ ok: false, code });
  if (typeof fingerprint !== "string" || !HEX64.test(fingerprint) || ![artifacts, patterns, fixtures, rejected, reversed].every(Array.isArray) || !admission) return no("malformed");
  let commit;
  try { commit = resolveCommit(repo, target); } catch { return no("revision_unknown"); }

  const seen = new Observations();
  for (const a of artifacts) if (typeof a !== "string" || !seen.add(a).ok) return no("artifact_invalid");
  const failure = seen.group(fingerprint);
  if (!failure) return no("failure_unknown");
  const here = failure.occurrences.filter((o) => o.commit === commit);
  if (!here.length) return no("failure_not_at_revision");
  if (!identifiesFailure(failure.basis)) return no("failure_not_identified");

  const adm = admissionsFrom(admission);
  if (!adm.ok) return no(adm.code);
  if (!adm.head_checked) return no("admission_head_missing");
  const loaded = RootCauseLedger.load(entries);
  if (!loaded.ok) return no("ledger_invalid");
  const story = (fp, p) => dossier({ fingerprint: fp, entries, patterns: p, fixtures, admission });

  const replays = new Map();
  const replay = (f) => { if (!replays.has(f.id)) replays.set(f.id, replayFixture(f, { head: commit, repo })); return replays.get(f.id); };
  const offered = [], withheld = [], relevant = new Set();
  // Earlier attempts at this failure, and at a failure it matched.
  const tried = new Map();
  const keepAttempts = (d) => { for (const a of d.attempts) tried.set(a.entries[0], a); return d; };
  keepAttempts(story(fingerprint, []));
  for (const p of patterns) {
    const id = typeof p?.id === "string" ? p.id : null;
    let sound = false;
    try { sound = verifyCandidate(p).ok; } catch { /* not a candidate */ }
    if (!sound) { withheld.push({ id, reasons: ["pattern_invalid"] }); continue; }
    const reasons = new Set();
    if (here.some((o) => o.repository !== p.applicability.repository)) reasons.add("repository_differs");
    const matches = p.failures.map((f) => ({ fingerprint: f.fingerprint, how: classMatch(failure.basis, f.basis) })).filter((m) => m.how);
    const match = matches.find((m) => m.how === "same_failure") ?? matches[0];
    if (!match) { withheld.push({ id, reasons: [...reasons, "failure_class_differs"] }); continue; }

    for (const c of p.applicability.code_paths) relevant.add(c);
    const d = keepAttempts(story(match.fingerprint, [p]));
    const linked = d.repair_patterns[0];
    if (!linked) { withheld.push({ id, reasons: [...reasons, ...d.unresolved.filter((u) => u.kind === "repair_pattern").map((u) => u.reason)] }); continue; }
    if (!linked.admitted) reasons.add("not_admitted");
    const cases = p.cases.filter((c) => linked.hypotheses.includes(c.hypothesis));
    for (const c of cases) { const r = repairAt(repo, commit, c); if (r) reasons.add(r); }
    if (d.unresolved.some((u) => u.kind === "regression_fixture")) reasons.add("fixture_not_reproduced");
    const tested = [];
    // Replaying runs code from the history, so it is the last check and only for a pattern that passed the others.
    if (!reasons.size) for (const f of fixtures.filter((x) => d.regression_fixtures.some((l) => l.id === x.id))) {
      const r = replay(f), poor = POOR_FIXTURE(r);
      tested.push({ id: f.id, slug: f.slug, verdict: r.verdict, reason: r.reason });
      if (poor) reasons.add(poor);
    }
    if (reasons.size) { withheld.push({ id, reasons: WITHHELD.filter((r) => reasons.has(r)) }); continue; }
    offered.push({
      standing: linked.standing, id, digest: p.digest, title: p.title, summary: p.summary, match: match.how, code_paths: p.applicability.code_paths,
      repairs: cases.map((c) => ({ cause: c.cause, ...c.repair })), admission: linked.admission, fixtures: tested,
      gaps: tested.length ? [] : ["no_regression_fixture"], unchecked_constraints: p.applicability.constraints,
    });
  }

  // What must not be tried again: earlier attempts, and rejections about the same code.
  const memory = createMemory();
  for (const r of rejected) if (memory.add(r).channel === "guidance") return no("malformed");
  const ctx = contextAt(rejected, { at: commit, now, reversed, repo, fixtures: Object.fromEntries([...replays].map(([k, r]) => [k, r.verdict])) });
  const refused = relevant.size ? memory.query({ paths: [...relevant] }, { ctx, admissions: adm.admissions }).rejected : [];
  const byId = (a, b) => (String(a.id) < String(b.id) ? -1 : 1);
  return {
    ok: true, schema: SCHEMA, target: commit, fingerprint, seen_in: here.map((o) => ({ run_id: o.run_id, attempt: o.attempt, source_trust: o.source_trust })),
    notice_checked: adm.notice_checked, offered: offered.sort(byId), withheld: withheld.sort(byId),
    rejected: refused.map((e) => ({ standing: "rejected", label: e.label, id: e.id, state: e.state, approach: e.record.approach.summary, reason: e.record.reason.code })),
    attempts: [...tried.values()],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, flag, dir] = process.argv.slice(2);
  if (!file || (flag !== undefined && (flag !== "--repo" || !dir))) { console.error("usage: offer.mjs <request.json> [--repo <dir>]"); process.exit(2); }
  const repo = dir ? path.resolve(dir) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  let request;
  try { request = parseUnambiguous(fs.readFileSync(file, "utf8")); } catch { request = null; }
  const out = offerRepairs(request, { repo });
  console.log(JSON.stringify(out, null, 1));
  process.exitCode = out.ok ? 0 : 1;
}
