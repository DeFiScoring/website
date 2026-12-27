// One failure, joined to what is known about it (INT-037 to INT-041:
// #1106, #1107, #1108, #1109).
//
// The failure stores each hold one part of a story and name things
// differently. dossier() joins them for one INT-037 fingerprint, only through
// keys the stores themselves verify:
//
//   fingerprint --INT-038 ledger--> confirmed cause and its reviewed repair
//   confirmed cause --INT-039--> repair pattern: same hypothesis, same confirm
//                                entry, same merge commit
//   repair merge commit --INT-040--> regression fixture whose fixing revision
//                                it is
//   linked fixture id --INT-041--> rejected solution that names the fixture
//
// Nothing is joined on issue numbers, paths, wording or an `fp1:` value (that
// is INT-010's fingerprint, a different hash): such a likeness is no proof, so
// it is not reported as a link. What names this failure but cannot be joined
// is listed in `unresolved` with the reason.
//
// The parts never mix. Unconfirmed hypotheses stay in `hypotheses`; a repair
// pattern counts as guidance only with an independent admission; a fixture
// guards the repair only when a replay reproduced it; a rejected solution is
// never guidance. `gaps` says what is missing. Pure: no I/O, no clock.
//
// Every solution says how far it got in `standing`, and no standing implies the next:
//   proposed    a repair somebody asked to confirm that is not merged
//   attempted   a merged repair whose confirmation was refused, or that the
//               failure came back after. Kept, with the reason
//   rejected    an INT-041 rejected solution
//   verified    the reviewed repair of a cause that is confirmed now
//   qualified   a repair pattern with an independent INT-025 admission
import { RootCauseLedger } from "./root-causes.mjs";
import { barredReviewers, verifyCandidate } from "./repair-patterns.mjs";
import { validateFixture, VERDICTS } from "../regression/fixture.mjs";
import { admissionOf, validateRejected, evaluateRejection, isAdmitted, STATES } from "../memory/negative-knowledge.mjs";
import { admissionsFrom } from "../memory/admissions.mjs";

export const SCHEMA = "intel.failure-dossier.v1";
export const STATUS = "provisional";
export const STANDINGS = Object.freeze(["proposed", "attempted", "rejected", "verified", "qualified"]);
export const GAPS = Object.freeze(["no_confirmed_cause", "no_repair_pattern", "no_admitted_pattern", "no_regression_fixture", "fixture_not_replayed", "fixture_not_reproduced"]);
export const UNRESOLVED = Object.freeze(["pattern_invalid", "cause_not_confirmed_now", "confirmation_differs", "repair_differs", "fixture_invalid", "rejection_invalid", "rejection_retired", "rejection_not_admitted"]);

const HEX64 = /^[0-9a-f]{64}$/;
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** The independent INT-025 admission of this digest, or null; nobody who had a part in the repair may have given it. */
export const patternAdmission = (candidate, admissions) => admissionOf(candidate, admissions, { digest: `sha256:${candidate.digest}`, notReviewers: barredReviewers(candidate) });

/** Repairs that were put forward for one of these hypotheses and are not its confirmed repair now, oldest first. */
function attempts(ledger, all, causes) {
  const ids = new Set(all.map((h) => h.id));
  const key = (r) => [r.repository, r.number, r.merge_commit].join(" ").toLowerCase();
  const verified = new Set(causes.map((c) => key(c.repair)));
  const out = new Map();
  for (const e of ledger.entries()) {
    if (!ids.has(e.hypothesis) || !(e.type === "confirm" || (e.type === "refused" && e.body.attempted === "confirm"))) continue;
    const { repository, number, author, head_sha, merge_commit, merged } = (e.type === "confirm" ? e.body : e.body.request).evidence.repair;
    const repair = { repository, number, author, head_sha, merge_commit };
    if (verified.has(key(repair))) continue;
    const id = `${e.hypothesis} ${key(repair)} ${head_sha}`;
    if (!out.has(id)) out.set(id, { standing: merged ? "attempted" : "proposed", hypothesis: e.hypothesis, repair, failure_came_back: false, codes: [], entries: [] });
    const a = out.get(id);
    // An applied confirmation that is not the current one was reopened by a recurrence.
    const codes = e.type === "confirm" ? ["recurred_after_repair"] : e.body.codes;
    a.codes = [...new Set([...a.codes, ...codes])].sort();
    a.failure_came_back ||= codes.includes("recurred_after_repair");
    a.entries.push(e.hash);
  }
  return [...out.values()];
}

/**
 * dossier({ fingerprint, entries, patterns, fixtures, verdicts, rejected, admission, context })
 *   entries     INT-038 ledger entries; replayed, and refused when they do not replay
 *   patterns    INT-039 candidates
 *   fixtures    INT-040 records
 *   verdicts    { [fixture id]: verdict } from a replay (regression/replay.mjs)
 *   rejected    INT-041 records
 *   admission   { log, head, notice } for admissionsFrom(): the INT-025 log, replayed here; refused when it does not verify
 *   context     evaluateRejection() context of the target revision
 */
export function dossier({ fingerprint, entries, patterns = [], fixtures = [], verdicts = {}, rejected = [], admission = { log: [] }, context = {} }) {
  if (typeof fingerprint !== "string" || !HEX64.test(fingerprint)) return { ok: false, code: "malformed" };
  const loaded = RootCauseLedger.load(entries);
  if (!loaded.ok) return { ok: false, code: "ledger_invalid", errors: loaded.errors };
  const admitted = admissionsFrom(admission);
  if (!admitted.ok) return { ok: false, code: admitted.code };
  const { admissions } = admitted;
  const all = loaded.ledger.hypotheses().filter((h) => h.fingerprint === fingerprint);
  const confirmed = new Map(all.filter((h) => h.state === "confirmed").map((h) => [h.id, h]));
  const log = loaded.ledger.entries();
  const unresolved = [];
  const open = (kind, id, reason) => unresolved.push({ kind, id: typeof id === "string" ? id : null, reason });

  const causes = [...confirmed.values()].map((h) => ({
    standing: "verified", hypothesis: h.id, statement: h.statement, status: "confirmed",
    confirmation: { entry: h.confirmation.hash, by: h.confirmation.by, at: h.confirmation.at, rules: h.confirmation.rules },
    repair: h.confirmation.repair, reproduced_at: h.confirmation.reproduced_at, verified_at: h.confirmation.verified_at,
  }));
  const hypotheses = all.filter((h) => h.state !== "confirmed").map((h) => ({ hypothesis: h.id, statement: h.statement, status: h.state, ...(h.state === "refuted" ? { reason: log[h.entries.at(-1) - 1].body.reason } : {}) }));

  const linkedPatterns = [];
  for (const p of patterns) {
    const mentions = Array.isArray(p?.cases) && Array.isArray(p?.failures) && p.failures.some((f) => f?.fingerprint === fingerprint);
    if (!mentions) continue;
    let ok = false;
    try { ok = verifyCandidate(p).ok; } catch { ok = false; }
    if (!ok) { open("repair_pattern", p.id, "pattern_invalid"); continue; }
    // A pattern may cover several failures. Its cases for this one are those
    // whose hypothesis is about this fingerprint.
    const cases = p.cases.filter((c) => all.some((h) => h.id === c.hypothesis));
    const wrong = !cases.length || cases.some((c) => !confirmed.has(c.hypothesis)) ? "cause_not_confirmed_now"
      : cases.some((c) => confirmed.get(c.hypothesis).confirmation.hash !== c.confirmation.entry) ? "confirmation_differs"
      : cases.some((c) => confirmed.get(c.hypothesis).confirmation.repair.merge_commit !== c.repair.merge_commit) ? "repair_differs" : null;
    if (wrong) { open("repair_pattern", p.id, wrong); continue; }
    const by = patternAdmission(p, admissions);
    linkedPatterns.push({ standing: by ? "qualified" : "verified", id: p.id, digest: p.digest, title: p.title, summary: p.summary, hypotheses: cases.map((c) => c.hypothesis), applicability: p.applicability, admitted: by !== null, admission: by && { item_id: by.item_id, reviewer: by.reviewer, decided_at: by.decided_at, audit_seq: by.audit_seq, audit_hash: by.audit_hash } });
  }

  const merges = new Map(causes.map((c) => [c.repair.merge_commit, c.hypothesis]));
  const linkedFixtures = [];
  for (const f of fixtures) {
    const fixing = f?.revisions?.fixing;
    if (typeof fixing !== "string" || !merges.has(fixing)) continue;
    if (validateFixture(f).length) { open("regression_fixture", f.id, "fixture_invalid"); continue; }
    const verdict = own(verdicts, f.id) ?? "not_run";
    linkedFixtures.push({ id: f.id, slug: f.slug, hypothesis: merges.get(fixing), fixing, verdict, guards_repair: verdict === VERDICTS.REPRODUCED });
  }
  const fixtureIds = new Set(linkedFixtures.map((f) => f.id));

  const linkedRejected = [];
  for (const r of rejected) {
    const via = r?.problem?.regression_fixture;
    if (typeof via !== "string" || !fixtureIds.has(via)) continue;
    if (validateRejected(r).length) { open("rejected_solution", r.id, "rejection_invalid"); continue; }
    if (!isAdmitted(r, admissions)) { open("rejected_solution", r.id, "rejection_not_admitted"); continue; }
    const e = evaluateRejection(r, context);
    if (e.state === STATES.INVALIDATED) { open("rejected_solution", r.id, "rejection_retired"); continue; }
    linkedRejected.push({ standing: "rejected", id: r.id, fixture: via, state: e.state, reasons: e.reasons, approach: r.approach.summary, reason: r.reason.code, label: "REJECTED" });
  }

  const gaps = [];
  if (!causes.length) gaps.push("no_confirmed_cause");
  if (!linkedPatterns.length) gaps.push("no_repair_pattern");
  else if (!linkedPatterns.some((p) => p.admitted)) gaps.push("no_admitted_pattern");
  if (!linkedFixtures.length) gaps.push("no_regression_fixture");
  else if (!linkedFixtures.some((f) => f.guards_repair)) gaps.push(linkedFixtures.every((f) => f.verdict === "not_run") ? "fixture_not_replayed" : "fixture_not_reproduced");
  const byId = (a, b) => cmp(a.id, b.id);
  return {
    ok: true, schema: SCHEMA, status: STATUS, fingerprint, ledger_head: loaded.ledger.head(),
    admission: { head_checked: admitted.head_checked, notice_checked: admitted.notice_checked },
    causes, hypotheses, attempts: attempts(loaded.ledger, all, causes),
    repair_patterns: linkedPatterns.sort(byId),
    regression_fixtures: linkedFixtures.sort(byId),
    rejected_solutions: linkedRejected.sort(byId),
    unresolved: unresolved.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.id ?? "", b.id ?? "") || cmp(a.reason, b.reason)),
    gaps,
  };
}
