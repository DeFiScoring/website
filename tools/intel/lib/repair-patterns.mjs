// Repair-pattern candidates from confirmed root-cause links (INT-039, #1107).
//
// A repair pattern says: "failures of this shape (suite, assertion, kind,
// normalised message) were repaired by a reviewed change of this scope, and
// the evidence shows the failure before the change and the pass after it."
// It is `knowledge-candidate` data: this module derives it, binds it to a
// content digest and hands it to independent admission (INT-025, #1093). It
// never admits, approves or releases anything; `admitted` is always false.
//
// Inputs:
//   entries   an INT-038 root-cause ledger (JSON array). It is replayed here,
//             so every confirmation rule is re-run; a ledger that does not replay
//             qualifies nothing.
//   links     ids of hypotheses that are confirmed now (a reopened one is not)
//   changes   per link, the repair's changed files, as read from the pull
//             request: { repository, number, head_sha, files: [{ path,
//             status, additions, deletions }] }
//   title, summary, constraints   human text, checked for credential shapes
//
// What cannot qualify a pattern (rules rp/1):
//   - a link that is not confirmed, or whose stored evidence no longer passes
//     rc/4 (re-checked here, not trusted from the ledger state alone);
//   - an unreviewed, self-approved, stale-approved or changes-requested
//     repair (the INT-038 review gate, applied again);
//   - a passing-only claim: no trusted reproduction before the fix, or no
//     trusted pass after it;
//   - a "repair" that changed only the failing test or other test files
//     (passing because the check was edited is not a repair);
//   - changed-file data that does not belong to the linked pull request;
//   - links that do not share one repository and one failure kind.
// Suspected locations (INT-034) are never read.
//
// Pure: no I/O, no clock, no network. Status: provisional.
import { createHash } from "node:crypto";
import { RootCauseLedger, RULES as ROOT_CAUSE_RULES, checkConfirmation, reviewStatus } from "./root-causes.mjs";
import { unsafeText } from "./failure-fingerprint.mjs";
import { ADMISSION_CONTRACT, validateSubmission } from "./admission.mjs";
import { subjectIdFor } from "../memory/negative-knowledge.mjs";

export const CONTRACT_ID = "intel.repair-pattern.v1";
export const SCHEMA = "intel.repair-pattern-candidate/1";
export const STATUS = "provisional";
export const RULES = "rp/1";
export const DATA_CLASS = "knowledge-candidate";
export { ADMISSION_CONTRACT };

export const REFUSAL_CODES = Object.freeze([
  "ledger_invalid", "link_unknown", "link_not_confirmed", "link_unverified",
  "repair_unreviewed", "repair_self_approved", "repair_review_stale", "repair_changes_requested",
  "passing_only", "test_only_repair", "no_code_change", "changes_mismatch", "changes_missing", "scope_mismatch",
]);
export const REJECTION_CODES = Object.freeze(["malformed", "text_unsanitized"]);
export const CANDIDATE_CODES = Object.freeze(["candidate_malformed", "digest_mismatch", "id_mismatch", "admitted_set"]);
export const SUBMISSION_CODES = Object.freeze(["submitter_missing", "submitter_malformed", "exclusions_not_expressible"]);
const prefixed = (hex) => `sha256:${hex}`;

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const HEX40 = /^[0-9a-f]{40}$/;
const HYP = /^rch_[0-9a-f]{24}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_@+.\/-]{1,300}$/;
const FILE_STATUS = ["added", "modified", "removed", "renamed", "copied", "changed"];
// Test files, by this repository's layout (test/, *.test.*, *.spec.*, fixtures).
// Test code and what it compares against, by the usual conventions of the
// common languages. Folders and suffixes are read in any letter case; Java-style
// class names are not, or "Latest.java" would be a test.
const TEST_PATHS = [
  /(?:^|\/)(?:tests?|test-utils|unittests?|cypress|playwright|__tests__|__mocks__|__fixtures__|__snapshots__|fixtures|mocks|testdata|testFixtures|test-d|androidTest|integrationTest)\//i,
  /^(?:(?:apps|packages)\/[^/]+\/)?(?:specs?|e2e)\/|(?:^|\/)features\/(?:support|step_definitions)\//i,
  /(?:^|\/)(?:tests?|setupTests|(?:jest|vitest)\.setup|(?:jest|vitest|playwright|cypress|karma)\.config)\.(?:py|[cm]?[jt]sx?)$/i,
  /[._](?:test|spec|cy|e2e)\.[cm]?[jt]sx?$|\.test-d\.tsx?$|\.test\.sh$/i,
  /_test\.(?:py|go|rb|exs?|cc|cpp|c|rs)$|_spec\.rb$|(?:^|\/)(?:test_[^/]*|conftest)\.py$|\.feature$/i,
  /[a-z0-9]Tests?\.(?:java|kt|cs|swift|scala|php)$/,
  /\.snap$|\.golden(?:\.[^/]+)?$/i,
];
export const isTestPath = (p) => TEST_PATHS.some((re) => re.test(p));
// Files that a program, a build or a package manager reads, whatever folder or
// text-like name they have. A lockfile counts as code too: a dependency change
// there does change what runs.
const READ_BY_PROGRAMS = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|sh|sql|css|scss|toml)$|(?:^|\/)(?:package(?:-lock)?\.json|Makefile|requirements\/[^/]+\.txt|CMakeLists\.txt|robots\.txt|(?:requirements|constraints)[^/]*\.txt)$/i;
// Text and repository housekeeping, which repair nothing by themselves.
const PROSE_PATHS = [
  /^_changelog\/|^docs\/|\.(?:mdx?|txt|rst|adoc)$/i,
  // The usual names, without an extension or as a web page. Data and scripts of that name are read by something.
  /(?:^|\/)(?:readme|licen[cs]e|copying|notice|changelog|authors|contributors|contributing)$|(?:^|\/)(?:readme|licen[cs]e|changelog)\.html$/i,
  /(?:^|\/)(?:NEWS|INSTALL|CITATION\.cff|COPYING\.LESSER|LICEN[CS]E-[A-Z0-9.-]+)$/,
  /(?:^|\/)\.(?:gitignore|gitattributes|gitkeep|mailmap|git-blame-ignore-revs|editorconfig|prettierignore|eslintignore)$/i,
  /(?:^|\/)\.(?:vscode|idea)\/|^\.github\/(?:ISSUE_TEMPLATE\/|FUNDING\.yml$|CODEOWNERS$)/i,
];
export const isProsePath = (p) => !isTestPath(p) && !READ_BY_PROGRAMS.test(p) && PROSE_PATHS.some((re) => re.test(p));
const isCodeFile = (f) => !isTestPath(f.path) && !isProsePath(f.path);
const codeFiles = (files) => files.filter(isCodeFile).map((f) => f.path);
// At least one line of something that runs. A rename, a mode change or prose
// can sit next to a failure that went away for another reason.
const changesCode = (files) => files.some((f) => isCodeFile(f) && f.additions + f.deletions > 0);

function text(s, max) {
  if (typeof s !== "string" || !s.trim() || s.length > max) return "malformed";
  return unsafeText(s).length ? "text_unsanitized" : null;
}

function changesShape(c) {
  if (!exactKeys(c, ["repository", "number", "head_sha", "files"])) return false;
  if (!REPO.test(c.repository) || !Number.isInteger(c.number) || c.number < 1 || !HEX40.test(c.head_sha)) return false;
  if (!Array.isArray(c.files) || c.files.length > 3000) return false;
  const seen = new Set();
  for (const f of c.files) {
    if (!exactKeys(f, ["path", "status", "additions", "deletions"]) || !PATH.test(f.path) || !FILE_STATUS.includes(f.status)) return false;
    if (!Number.isInteger(f.additions) || f.additions < 0 || !Number.isInteger(f.deletions) || f.deletions < 0 || seen.has(f.path)) return false;
    seen.add(f.path);
  }
  return true;
}

/**
 * Derives one repair-pattern candidate. Returns
 *   { ok: true, candidate }
 *   { ok: false, codes: [...] }   a rule refused it (see REFUSAL_CODES)
 *   { ok: false, code }           the request was malformed or unsafe
 */
export function deriveCandidate({ entries, links, changes, title, summary, constraints = [] }) {
  // Request shape first: nothing below runs on a malformed or unsafe request.
  if (!Array.isArray(links) || !links.length || links.length > 50 || !links.every((l) => HYP.test(l)) || new Set(links).size !== links.length) return { ok: false, code: "malformed" };
  if (!isObj(changes) || !Object.values(changes).every((c) => isObj(c))) return { ok: false, code: "malformed" };
  for (const [s, max] of [[title, 200], [summary, 1000]]) { const c = text(s, max); if (c) return { ok: false, code: c }; }
  if (!Array.isArray(constraints) || constraints.length > 20) return { ok: false, code: "malformed" };
  for (const s of constraints) { const c = text(s, 300); if (c) return { ok: false, code: c }; }

  const loaded = RootCauseLedger.load(entries);
  if (!loaded.ok) return { ok: false, codes: ["ledger_invalid"] };
  const ledger = loaded.ledger;
  const codes = new Set();
  const cases = [];
  for (const id of links) {
    const h = ledger.get(id);
    if (!h) { codes.add("link_unknown"); continue; }
    if (h.state !== "confirmed") { codes.add("link_not_confirmed"); continue; }
    const entry = ledger.confirmationEntry(id);
    const ev = entry.body.evidence;
    // Re-run rc/4 on the stored bundle: qualification does not rest on the state field.
    const rc = checkConfirmation(h, ev, entry.actor);
    if (rc.codes.length || h.confirmation.rules !== ROOT_CAUSE_RULES) codes.add("link_unverified");
    const rv = reviewStatus(ev.repair);
    if (!rv.ok) codes.add(rv.code === "malformed" ? "link_unverified" : rv.code);
    if (!rc.summary.reproduced_at.length || !rc.summary.verified_at.length) codes.add("passing_only");
    const ch = changes[id];
    if (ch === undefined) { codes.add("changes_missing"); continue; }
    if (!changesShape(ch)) return { ok: false, code: "malformed" };
    if (ch.repository !== ev.repair.repository || ch.number !== ev.repair.number || ch.head_sha !== ev.repair.head_sha || !ch.files.length) { codes.add("changes_mismatch"); continue; }
    if (ch.files.some((f) => isTestPath(f.path)) && ch.files.every((f) => isTestPath(f.path) || isProsePath(f.path))) codes.add("test_only_repair");
    else if (!changesCode(ch.files)) codes.add("no_code_change");
    cases.push({ h, entry, ev, rc, rv, ch });
  }
  if (cases.length > 1) {
    const repos = new Set(cases.map((c) => c.ev.repair.repository));
    const kinds = new Set(cases.map((c) => c.ev.basis.kind));
    if (repos.size > 1 || kinds.size > 1) codes.add("scope_mismatch");
  }
  if (codes.size) return { ok: false, codes: REFUSAL_CODES.filter((c) => codes.has(c)) };

  cases.sort((a, b) => (a.h.id < b.h.id ? -1 : 1));
  const failures = [...new Map(cases.map((c) => [c.h.fingerprint, {
    fingerprint: c.h.fingerprint, basis: c.ev.basis,
  }])).values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  const codePaths = [...new Set(cases.flatMap((c) => codeFiles(c.ch.files)))].sort();
  const testPaths = [...new Set(cases.flatMap((c) => c.ch.files.filter((f) => isTestPath(f.path)).map((f) => f.path)))].sort();
  const content = {
    schema: SCHEMA,
    rules: RULES,
    data_class: DATA_CLASS,
    title: title.trim(),
    summary: summary.trim(),
    failures,
    cases: cases.map(({ h, entry, ev, rc, rv, ch }) => ({
      hypothesis: h.id,
      cause: h.statement,
      confirmation: { entry: entry.hash, seq: entry.seq, rules: entry.body.evidence.rules, confirmed_by: entry.actor, evidence_digest: sha(canon(ev)) },
      repair: { repository: ev.repair.repository, number: ev.repair.number, author: ev.repair.author, head_sha: ev.repair.head_sha, merge_commit: ev.repair.merge_commit, approvers: rv.approvers },
      before: { commits: rc.summary.reproduced_at, trusted_occurrences: ev.occurrences.filter((o) => rc.summary.reproduced_at.includes(o.commit) && o.source_trust === "trusted-default-branch").length },
      after: { commits: rc.summary.verified_at, trusted_passes: ev.passes.filter((p) => rc.summary.verified_at.includes(p.commit) && p.source_trust === "trusted-default-branch").length },
      changes: ch.files.map((f) => ({ ...f })).sort((a, b) => (a.path < b.path ? -1 : 1)),
    })),
    applicability: {
      repository: cases[0].ev.repair.repository,
      failure_kind: cases[0].ev.basis.kind,
      code_paths: codePaths,
      test_paths: testPaths,
      valid_from: cases.map((c) => c.ev.repair.merge_commit).sort(),
      observed_cases: cases.length,
      constraints: constraints.map((s) => s.trim()),
      scope_note: "observed in this repository at these paths only; not evidence for other repositories, paths or failure kinds",
    },
    provenance: { generator: "tools/intel/lib/repair-patterns.mjs", rules: RULES, root_cause_rules: ROOT_CAUSE_RULES, ledger_head: ledger.head() },
  };
  const digest = sha(canon(content));
  return { ok: true, candidate: { id: `rpc_${digest.slice(0, 24)}`, digest, admitted: false, ...content } };
}

/**
 * Checks a candidate as received (for example by the admission service):
 * shape, `admitted: false`, digest and id. Returns { ok, codes }.
 */
export function verifyCandidate(c) {
  const keys = ["id", "digest", "admitted", "schema", "rules", "data_class", "title", "summary", "failures", "cases", "applicability", "provenance"];
  if (!exactKeys(c, keys) || c.schema !== SCHEMA || c.data_class !== DATA_CLASS) return { ok: false, codes: ["candidate_malformed"] };
  const codes = [];
  if (c.admitted !== false) codes.push("admitted_set");
  const { id, digest, admitted, ...content } = c;
  const d = sha(canon(content));
  if (d !== digest) codes.push("digest_mismatch");
  if (id !== `rpc_${digest.slice(0, 24)}`) codes.push("id_mismatch");
  return { ok: codes.length === 0, codes };
}

/** Everyone who wrote, approved or confirmed the repairs: none of them may admit the pattern. */
export const barredReviewers = (candidate) => [...new Set(candidate.cases.flatMap((x) => [x.repair.author, x.confirmation.confirmed_by, ...x.repair.approvers]))].sort();

/** A quarantine submission that INT-025's own validator accepts, or what stands in its way. */
export function checkedSubmission(subject, submitter, people, evidence = []) {
  const submission = { contract: ADMISSION_CONTRACT, subject, initial_state: "quarantine", submitter: { role: submitter?.role, id: submitter?.id }, evidence, reviewer_must_not_be: people };
  // The same submission without the people it bars tells which of the two is not accepted.
  if (!exactKeys(submitter, ["role", "id"]) || validateSubmission({ ...submission, reviewer_must_not_be: [] })) return { ok: false, codes: ["submitter_malformed"] };
  if (validateSubmission(submission)) return { ok: false, codes: ["exclusions_not_expressible"] };
  return { ok: true, submission };
}

/**
 * The submission handed to INT-025 admission, in the shape its
 * validateSubmission() accepts (intel.admission-state.v1): the
 * subject by digest and by the id INT-022 gives it once the processor has
 * observed it (memory/admissions.mjs observationOf), the evidence digests a reviewer must check, and who may
 * not review it. It starts in `quarantine` and decides nothing.
 *
 * submitter: { role, id }, the identity that supplies the candidate. Admission
 * measures reviewer independence against it, so it is required and never
 * guessed from the candidate.
 *
 * Returns { ok: true, submission } or { ok: false, codes }. A limit of the
 * admission contract is refused, never worked around: dropping an excluded
 * reviewer would let someone review their own repair.
 */
export function admissionSubmission(candidate, { submitter } = {}) {
  const v = verifyCandidate(candidate);
  if (!v.ok) return { ok: false, codes: v.codes };
  if (submitter === undefined || submitter === null) return { ok: false, codes: ["submitter_missing"] };
  // One entry per digest: two links may rest on the same evidence bundle.
  const evidence = new Map();
  for (const x of candidate.cases) {
    for (const [kind, hex] of [["root-cause-confirmation", x.confirmation.entry], ["root-cause-evidence", x.confirmation.evidence_digest]]) {
      const digest = prefixed(hex);
      if (!evidence.has(digest)) evidence.set(digest, { kind, digest });
    }
  }
  return checkedSubmission({ kind: "repair-pattern", id: subjectIdFor(candidate), digest: prefixed(candidate.digest), data_class: DATA_CLASS }, submitter, barredReviewers(candidate), [...evidence.values()]);
}

/** The machine-readable contract (tools/intel/contracts/repair-pattern.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/lib/repair-patterns.mjs describe(); do not edit by hand. INT-039 (#1107).",
    id: CONTRACT_ID,
    status: STATUS,
    schema: SCHEMA,
    rules: RULES,
    data_class: DATA_CLASS,
    input: { root_causes: "intel.root-causes.v1 ledger (replayed)", changes: "pull-request changed files: repository, number, head_sha, files[path, status, additions, deletions]" },
    candidate_fields: ["id", "digest", "admitted", "schema", "rules", "data_class", "title", "summary", "failures", "cases", "applicability", "provenance"],
    digest: "sha256 over canonical JSON of the candidate without id, digest and admitted; id = rpc_ + first 24 hex",
    admitted: "always false here; admission is INT-025's",
    qualification_rules: [
      "the ledger replays (each entry under the rules it was written by)",
      "every link is confirmed now and its stored evidence still passes the current rules (rc/4)",
      "the repair passes the review gate (independent approval on head, no changes requested)",
      "trusted reproduction before the fix and trusted pass after it (no passing-only claim)",
      "the change is not test-only",
      "changed files belong to the linked pull request (repository, number, head commit)",
      "all links share one repository and one failure kind",
    ],
    test_paths: TEST_PATHS.map(String),
    refusal_codes: REFUSAL_CODES,
    rejection_codes: REJECTION_CODES,
    candidate_codes: CANDIDATE_CODES,
    submission_codes: SUBMISSION_CODES,
    admission: {
      contract: ADMISSION_CONTRACT,
      initial_state: "quarantine",
      status: "every submission is checked by INT-025's validateSubmission (tools/intel/lib/admission.mjs)",
      submission_fields: ["contract", "subject", "initial_state", "submitter", "evidence", "reviewer_must_not_be"],
      subject_id: "the INT-022 identity int:knowledge:<32 hex> of (schema, candidate id); INT-025 cannot promote any other id",
      submitter: "{ role, id }, supplied by the caller; never derived from the candidate",
      digests: "sha256:<64 hex>",
      evidence: "one entry per distinct digest",
    },
  };
}
