// Root-cause ledger for fingerprinted CI failures (INT-038, #1106).
//
// A hypothesis says "failure <fingerprint> is caused by <statement>". It is
// tracked apart from a confirmed cause: the only way to the `confirmed` state
// is a `confirm` entry whose evidence bundle passes every rule below, and the
// rules are re-run whenever the ledger is loaded, so a hand-edited or
// re-hashed ledger that marks an unverified hypothesis confirmed is rejected.
//
//   proposed --begin_test--> under_test --confirm--> confirmed
//      |                        |  \--refute--> refuted
//      \--withdraw / refute-----+--withdraw--> withdrawn
//   confirmed --reopen (recurrence after the repair)--> under_test
//
// Confirmation rules (rc/4). The evidence bundle binds:
//   history       the default branch's first-parent commits, oldest first,
//                 as the caller read them (authenticity is the caller's; see
//                 docs/intel/failure-intelligence.md)
//   repair        the reviewed fix: a merged pull request, its head and merge
//                 commits, its author and its reviews
//   occurrences   every INT-037 occurrence of the fingerprint
//   passes        INT-007 records where the same assertion (or, for a
//                 suite-level failure, the same suite) passed
// and confirm is refused unless
//   - the bundle's basis hashes to the hypothesis fingerprint and every
//     occurrence and pass belongs to that basis;
//   - the fingerprint names one failure: a suite that only says "exit code 1",
//     or whose text was withheld, may fail for another reason each time;
//   - the repair is merged, its merge commit is on the history, and someone
//     other than its author approved its head commit, with no reviewer's
//     latest review requesting changes;
//   - reproduction: the failure was seen on a trusted default-branch run at a
//     commit before the merge commit (untrusted or local runs alone do not
//     count, and runs off the history do not count);
//   - verification: the same assertion passed on a trusted default-branch run
//     at or after the merge commit;
//   - no occurrence at or after the merge commit (no recurrence);
//   - the confirmer is neither the proposer nor the repair's author, under any
//     of their names (identity.mjs: `octo` and `octo[bot]` are one party).
// Suspected locations (INT-034, #1102) can be recorded on a hypothesis, but
// they stay `unresolved` and no rule reads them.
//
// The ledger is append-only and hash-chained. Requests that break a rule are
// appended as `refused` entries with their reason codes; requests that are
// malformed (bad shape, bad time, a credential-shaped statement) are rejected
// without an entry, so nothing unsafe is stored. Pure: no I/O, no clock (the
// caller supplies `at`), no network.
//
// Status: provisional, like the INT-007 records and INT-037 fingerprints it
// builds on.
import { createHash } from "node:crypto";
import { sameActor } from "./identity.mjs";
import { FailureCatalogue, fingerprintOf, basisOf, credentialShapes, identifiesFailure, unsafeText } from "./failure-fingerprint.mjs";

export const CONTRACT_ID = "intel.root-causes.v1";
export const STATUS = "provisional";
export const RULES = "rc/4";
// The rules an entry was judged by, from its `v`. An older entry replays under
// its own rules; new ones are always written under the current rules.
const RULES_BY_VERSION = { 1: "rc/1", 2: "rc/2", 3: "rc/3", 4: RULES };
const ENTRY_VERSION = 4;
export const STATES = Object.freeze(["proposed", "under_test", "confirmed", "refuted", "withdrawn"]);
export const TYPES = Object.freeze(["propose", "begin_test", "confirm", "refute", "withdraw", "reopen", "refused"]);
const FROM = Object.freeze({
  begin_test: ["proposed"],
  confirm: ["under_test"],
  refute: ["proposed", "under_test"],
  withdraw: ["proposed", "under_test"],
  reopen: ["confirmed"],
});
const TO = Object.freeze({ begin_test: "under_test", confirm: "confirmed", refute: "refuted", withdraw: "withdrawn", reopen: "under_test" });

// Codes of refusals that are logged (the request was well formed but broke a rule).
export const REFUSAL_CODES = Object.freeze([
  "unknown_hypothesis", "state_not_allowed", "duplicate_hypothesis", "not_proposer",
  "evidence_fingerprint_mismatch", "evidence_inconsistent", "failure_not_identified",
  "repair_not_merged", "repair_merge_not_in_history", "repair_repository_mismatch",
  "repair_unreviewed", "repair_self_approved", "repair_review_stale", "repair_changes_requested",
  "reproduction_missing", "reproduction_untrusted_only",
  "verification_missing", "recurred_after_repair", "occurrence_outside_history",
  "confirmer_not_independent",
  "history_rewritten", "recurrence_missing", "recurrence_omitted", "review_after_confirmation",
]);
// Codes of rejections that are not logged (the request itself is malformed or unsafe).
export const REJECTION_CODES = Object.freeze([
  "malformed", "time_regressed", "statement_unsanitized", "unknown_field",
]);
// Codes `verify` reports for a ledger that does not replay.
export const LEDGER_CODES = Object.freeze([
  "entry_malformed", "seq_gap", "prev_mismatch", "hash_mismatch", "replay_mismatch", "replay_rejected",
]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Milliseconds of a UTC timestamp, or NaN when it is not one or names no real date. Text order is not time order: "00Z" sorts after "00.900Z". */
export const instant = (s) => {
  if (typeof s !== "string" || !ISO.test(s)) return NaN;
  const ms = Date.parse(s);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : NaN;
};
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ACTOR = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const HYP = /^rch_[0-9a-f]{24}$/;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_@+.\/-]{1,300}$/;
const GENESIS = "0".repeat(64);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
// Who may not review or confirm: until rc/3 only the case of a name was ignored.
const sameParty = (version) => (version >= 3 ? sameActor : same);
const isStr = (s, max = 500) => typeof s === "string" && s.length > 0 && s.length <= max;
const TRUSTED = "trusted-default-branch";
const REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"];

/**
 * Evidence store: INT-037 failure occurrences plus INT-007 pass records, from
 * the same artifacts. Invalid artifacts contribute nothing.
 */
export class Observations {
  constructor() { this.catalogue = new FailureCatalogue(); this.passes = new Map(); }

  add(text) {
    const res = this.catalogue.add(text);
    if (!res.ok) return res;
    // `add` above validated the artifact; parse its records for the passes.
    const records = text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
    const byId = new Map(records.map((r) => [r.id, r]));
    const kindOf = (r) => r.schema.split("/")[1];
    let passes = 0;
    for (const r of byId.values()) {
      const k = kindOf(r);
      const passed = (k === "assertion" && r.outcome === "passed") || (k === "test" && r.status === "passed");
      if (!passed || this.passes.has(r.id)) continue;
      const test = k === "test" ? r : byId.get(r.test);
      const job = byId.get(test.job), att = byId.get(job.attempt), run = byId.get(att.run), prv = byId.get(r.provenance);
      this.passes.set(r.id, {
        record: r.id, kind: k, key: r.key, test_key: test.key,
        repository: run.repository, run_id: run.run_id, attempt: att.attempt, commit: run.commit, source_trust: prv.source_trust,
      });
      passes++;
    }
    return { ...res, passes };
  }

  group(fingerprint) { return this.catalogue.group(fingerprint); }

  /** Passes of one key, sorted by record id. */
  passesFor(kind, key) {
    return [...this.passes.values()].filter((p) => p.kind === kind && p.key === key).sort((a, b) => (a.record < b.record ? -1 : 1));
  }
}

/**
 * Builds the evidence bundle for `confirm` from observations. It gathers; it
 * does not judge: the rules run in the ledger, on the bundle as stored.
 */
export function buildEvidence({ observations, fingerprint, history, repair }) {
  const g = observations.group(fingerprint);
  if (!g) return null;
  const passKind = g.basis.assertion_key ? "assertion" : "test";
  const passKey = g.basis.assertion_key ?? g.basis.test_key;
  return {
    rules: RULES,
    fingerprint,
    basis: g.basis,
    history: [...history],
    repair: structuredClone(repair),
    occurrences: g.occurrences.map((o) => ({ occurrence: o.occurrence, fingerprint, repository: o.repository, run_id: o.run_id, attempt: o.attempt, commit: o.commit, source_trust: o.source_trust })),
    passes: observations.passesFor(passKind, passKey).map((p) => ({ record: p.record, kind: p.kind, key: p.key, repository: p.repository, run_id: p.run_id, attempt: p.attempt, commit: p.commit, source_trust: p.source_trust })),
  };
}

/** Shape check of a repair (a pull request). Returns null or "malformed". */
function repairShape(r) {
  if (!exactKeys(r, ["repository", "number", "author", "merged", "head_sha", "merge_commit", "reviews"])) return "malformed";
  if (!REPO.test(r.repository) || !Number.isInteger(r.number) || r.number < 1 || !ACTOR.test(r.author)) return "malformed";
  if (typeof r.merged !== "boolean" || !HEX40.test(r.head_sha) || !(r.merge_commit === null || HEX40.test(r.merge_commit))) return "malformed";
  if (!Array.isArray(r.reviews) || r.reviews.length > 200) return "malformed";
  for (const v of r.reviews) {
    if (!exactKeys(v, ["reviewer", "state", "commit_id", "submitted_at"])) return "malformed";
    if (!ACTOR.test(v.reviewer) || !REVIEW_STATES.includes(v.state) || !HEX40.test(v.commit_id) || Number.isNaN(instant(v.submitted_at))) return "malformed";
  }
  return null;
}

/**
 * Review status of a repair, GitHub-style: each reviewer's latest
 * non-comment review counts. Returns { ok, code, approvers }.
 * Exported for INT-039, which applies the same review gate.
 */
export function reviewStatus(repair, version = ENTRY_VERSION) {
  const same = sameParty(version);
  if (repairShape(repair)) return { ok: false, code: "malformed", approvers: [] };
  const latest = new Map();
  const ordered = repair.reviews.map((v, i) => ({ v, i, t: instant(v.submitted_at) })).sort((a, b) => a.t - b.t || a.i - b.i);
  for (const { v } of ordered) if (v.state !== "COMMENTED") latest.set(v.reviewer.toLowerCase(), v);
  const finals = [...latest.values()];
  if (finals.some((v) => v.state === "CHANGES_REQUESTED")) return { ok: false, code: "repair_changes_requested", approvers: [] };
  const approvals = finals.filter((v) => v.state === "APPROVED");
  const approvers = approvals.filter((v) => !same(v.reviewer, repair.author) && v.commit_id === repair.head_sha).map((v) => v.reviewer).sort();
  if (approvers.length) return { ok: true, code: null, approvers };
  if (approvals.some((v) => same(v.reviewer, repair.author))) return { ok: false, code: "repair_self_approved", approvers: [] };
  if (approvals.length) return { ok: false, code: "repair_review_stale", approvers: [] };
  return { ok: false, code: "repair_unreviewed", approvers: [] };
}

function historyShape(h) {
  return Array.isArray(h) && h.length > 0 && h.length <= 100_000 && h.every((c) => HEX40.test(c)) && new Set(h).size === h.length;
}

const OCC_KEYS = ["occurrence", "fingerprint", "repository", "run_id", "attempt", "commit", "source_trust"];
const PASS_KEYS = ["record", "kind", "key", "repository", "run_id", "attempt", "commit", "source_trust"];

function bundleShape(b, version = ENTRY_VERSION) {
  if (!exactKeys(b, ["rules", "fingerprint", "basis", "history", "repair", "occurrences", "passes"])) return "unknown_field";
  if (b.rules !== RULES_BY_VERSION[version] || !HEX64.test(b.fingerprint) || !exactKeys(b.basis, ["test_key", "assertion_key", "kind", "message"])) return "malformed";
  if (!historyShape(b.history) || repairShape(b.repair)) return "malformed";
  if (!Array.isArray(b.occurrences) || !b.occurrences.every((o) => exactKeys(o, OCC_KEYS))) return "malformed";
  if (!Array.isArray(b.passes) || !b.passes.every((p) => exactKeys(p, PASS_KEYS))) return "malformed";
  return null;
}

/**
 * The rc/4 confirmation rules over one bundle. Returns { codes, summary }.
 * `codes` is empty when the bundle confirms the hypothesis.
 */
export function checkConfirmation(hypothesis, bundle, confirmer, version = ENTRY_VERSION) {
  const codes = [];
  const add = (c) => { if (!codes.includes(c)) codes.push(c); };
  const b = bundle;
  // Identity of the failure.
  let basisOk = false;
  try { basisOk = fingerprintOf(b.basis) === b.fingerprint && canon(basisOf(b.basis)) === canon(b.basis); } catch { basisOk = false; }
  if (!basisOk || b.fingerprint !== hypothesis.fingerprint) add("evidence_fingerprint_mismatch");
  if (version >= 4 && basisOk && !identifiesFailure(b.basis)) add("failure_not_identified");
  const passKind = b.basis.assertion_key ? "assertion" : "test";
  const passKey = b.basis.assertion_key ?? b.basis.test_key;
  const ids = new Set();
  for (const o of b.occurrences) { if (o.fingerprint !== b.fingerprint || ids.has(o.occurrence) || !HEX40.test(o.commit)) add("evidence_inconsistent"); ids.add(o.occurrence); }
  for (const p of b.passes) { if (p.kind !== passKind || p.key !== passKey || ids.has(p.record) || !HEX40.test(p.commit)) add("evidence_inconsistent"); ids.add(p.record); }
  // Reviewed repair.
  const r = b.repair;
  if ([...b.occurrences, ...b.passes].some((x) => x.repository !== r.repository)) add("repair_repository_mismatch");
  if (!r.merged || !r.merge_commit) add("repair_not_merged");
  const at = (c) => b.history.indexOf(c);
  const merge = r.merge_commit ? at(r.merge_commit) : -1;
  if (r.merged && r.merge_commit && merge < 0) add("repair_merge_not_in_history");
  const rv = reviewStatus(r, version);
  if (!rv.ok) add(rv.code);
  // Before and after the repair, on the history only.
  const before = merge < 0 ? [] : b.occurrences.filter((o) => { const i = at(o.commit); return i >= 0 && i < merge; });
  const afterFail = merge < 0 ? [] : b.occurrences.filter((o) => at(o.commit) >= merge);
  const afterPass = merge < 0 ? [] : b.passes.filter((p) => at(p.commit) >= merge && p.source_trust === TRUSTED);
  if (merge >= 0) {
    if (!before.length) add("reproduction_missing");
    else if (!before.some((o) => o.source_trust === TRUSTED)) add("reproduction_untrusted_only");
    if (!afterPass.length) add("verification_missing");
    if (afterFail.length) add("recurred_after_repair");
    // Before or after the repair? Unknown, so it cannot be passed over.
    if (version >= 2 && b.occurrences.some((o) => o.source_trust === TRUSTED && at(o.commit) < 0)) add("occurrence_outside_history");
  }
  // Independence.
  if (sameParty(version)(confirmer, hypothesis.proposer) || sameParty(version)(confirmer, r.author)) add("confirmer_not_independent");
  return {
    codes,
    summary: {
      repair: { repository: r.repository, number: r.number, author: r.author, head_sha: r.head_sha, merge_commit: r.merge_commit, approvers: rv.approvers },
      reproduced_at: [...new Set(before.filter((o) => o.source_trust === TRUSTED).map((o) => o.commit))].sort((x, y) => at(x) - at(y)),
      verified_at: [...new Set(afterPass.map((p) => p.commit))].sort((x, y) => at(x) - at(y)),
    },
  };
}

// A review submitted after the confirmation was not there to rely on.
const lateReviews = (repair, at) => (repair.reviews.some((r) => r.state !== "COMMENTED" && Date.parse(r.submitted_at) > Date.parse(at)) ? ["review_after_confirmation"] : []);

function statementCheck(s, replay) {
  if (!isStr(s, 500)) return "malformed";
  if ((replay ? credentialShapes(s) : unsafeText(s)).length) return "statement_unsanitized";
  return null;
}

function suspectsCheck(list) {
  if (!Array.isArray(list) || list.length > 20) return "malformed";
  for (const s of list) {
    if (!exactKeys(s, ["path", "line"]) || !PATH.test(s.path) || !(s.line === null || (Number.isInteger(s.line) && s.line >= 1))) return "malformed";
  }
  return null;
}

const ENTRY_KEYS = ["v", "seq", "prev", "at", "actor", "type", "hypothesis", "body", "hash"];
const hashOf = (e) => sha(canon(Object.fromEntries(ENTRY_KEYS.filter((k) => k !== "hash").map((k) => [k, e[k]]))));

/**
 * The append-only, hash-chained root-cause ledger. Every method returns
 *   { ok: true, entry, hypothesis }                   applied
 *   { ok: false, logged: true, codes, entry }         refused, appended as `refused`
 *   { ok: false, logged: false, code }                rejected, nothing appended
 */
export class RootCauseLedger {
  constructor() { this.log = []; this.hyps = new Map(); this.recurrences = []; }

  // A recurrence this ledger has recorded cannot be left out of later evidence
  // for the same failure, under this hypothesis or another one.
  #knownRecurrences(fingerprint, evidence, version) {
    const codes = [];
    for (const r of this.recurrences) {
      if (r.fingerprint !== fingerprint || (r.refused && version < 2)) continue;
      if (evidence.history.length < r.history.length || r.history.some((c, i) => evidence.history[i] !== c)) codes.push("history_rewritten");
      if (r.occurrences.some((o) => !evidence.occurrences.some((x) => canon(x) === canon(o)))) codes.push("recurrence_omitted");
    }
    return codes;
  }

  /** Loads and replays a ledger. Returns { ok, ledger, errors: [{ seq, code }] }. */
  static load(entries) {
    const r = RootCauseLedger.#replayAll(entries);
    return r.errors.length ? { ok: false, ledger: null, errors: r.errors } : { ok: true, ledger: r.ledger, errors: [] };
  }

  /** Checks a ledger without keeping it. Returns { ok, errors }. */
  static verify(entries) { const { errors } = RootCauseLedger.#replayAll(entries); return { ok: errors.length === 0, errors }; }

  // Checks the chain and replays every entry through the same code path as a
  // new request; stops at the first error.
  static #replayAll(entries) {
    const errors = [];
    const l = new RootCauseLedger();
    if (!Array.isArray(entries)) return { ledger: l, errors: [{ seq: 0, code: "entry_malformed" }] };
    let prev = GENESIS, version = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i], seq = i + 1;
      const fail = (code) => { errors.push({ seq, code }); };
      if (!exactKeys(e, ENTRY_KEYS) || !Object.hasOwn(RULES_BY_VERSION, e.v) || typeof e.v !== "number" || !TYPES.includes(e.type) || typeof e.hash !== "string") { fail("entry_malformed"); break; }
      if (e.type === "refused" && (!exactKeys(e.body, ["attempted", "codes", "request"]) || !TYPES.includes(e.body.attempted) || e.body.attempted === "refused")) { fail("entry_malformed"); break; }
      if (e.v < version) { fail("entry_malformed"); break; } // no older rules after newer ones
      version = e.v;
      if (e.seq !== seq) { fail("seq_gap"); break; }
      if (e.prev !== prev) { fail("prev_mismatch"); break; }
      if (hashOf(e) !== e.hash) { fail("hash_mismatch"); break; }
      const res = l.#apply(e.type === "refused" ? e.body.attempted : e.type, e, true);
      if (res.code === "replay_mismatch") { fail("replay_mismatch"); break; }
      if (res.ok === false && res.logged === false) { fail("replay_rejected"); break; }
      prev = e.hash;
    }
    return { ledger: l, errors };
  }

  entries() { return structuredClone(this.log); }
  head() { return this.log.length ? this.log[this.log.length - 1].hash : GENESIS; }

  propose({ at, actor, fingerprint, statement, suspects = [] }) {
    return this.#request("propose", { at, actor, hypothesis: null, body: { fingerprint, statement, suspects } });
  }
  beginTest({ at, actor, hypothesis }) { return this.#request("begin_test", { at, actor, hypothesis, body: {} }); }
  confirm({ at, actor, hypothesis, evidence }) { return this.#request("confirm", { at, actor, hypothesis, body: { evidence } }); }
  refute({ at, actor, hypothesis, reason }) { return this.#request("refute", { at, actor, hypothesis, body: { reason } }); }
  withdraw({ at, actor, hypothesis }) { return this.#request("withdraw", { at, actor, hypothesis, body: {} }); }
  reopen({ at, actor, hypothesis, history, occurrences }) { return this.#request("reopen", { at, actor, hypothesis, body: { history, occurrences } }); }

  /** Public view of one hypothesis, or null. */
  get(id) {
    const h = this.hyps.get(id);
    if (!h) return null;
    return structuredClone({
      id: h.id, fingerprint: h.fingerprint, statement: h.statement, proposer: h.proposer, proposed_at: h.proposed_at, state: h.state,
      suspects: h.suspects.map((s) => ({ ...s, status: "unresolved", source: "INT-034" })),
      confirmation: h.confirmation, refusals: h.refusals, entries: h.entries,
    });
  }

  hypotheses() { return [...this.hyps.keys()].sort().map((id) => this.get(id)); }

  /** Currently confirmed causes of a fingerprint (a reopened cause is not). */
  confirmedFor(fingerprint) { return this.hypotheses().filter((h) => h.fingerprint === fingerprint && h.state === "confirmed"); }

  /** The confirm entry behind a currently confirmed hypothesis, with its full evidence; else null. */
  confirmationEntry(id) {
    const h = this.hyps.get(id);
    if (!h || h.state !== "confirmed") return null;
    return structuredClone(this.log[h.confirmation.seq - 1]);
  }

  #request(type, req) {
    const entry = { v: ENTRY_VERSION, seq: this.log.length + 1, prev: this.head(), at: req.at, actor: req.actor, type, hypothesis: req.hypothesis, body: req.body };
    return this.#apply(type, entry, false);
  }

  // One code path for new requests and replay: replay recomputes the entry
  // from its inputs and requires it to be identical.
  #apply(type, given, replay) {
    const reject = (code) => ({ ok: false, logged: false, code });
    const inputs = given.type === "refused" ? { ...given, type, body: given.body.request } : given;
    if (!TYPES.includes(type) || type === "refused") return reject("malformed");
    if (Number.isNaN(instant(inputs.at)) || !isStr(inputs.actor, 50) || !ACTOR.test(inputs.actor)) return reject("malformed");
    const last = this.log[this.log.length - 1];
    if (last && instant(inputs.at) < instant(last.at)) return reject("time_regressed");
    const body = inputs.body;
    const keys = { propose: ["fingerprint", "statement", "suspects"], begin_test: [], confirm: ["evidence"], refute: ["reason"], withdraw: [], reopen: ["history", "occurrences"] }[type];
    if (!exactKeys(body, keys)) return reject(isObj(body) ? "unknown_field" : "malformed");
    if (type === "propose") {
      // A new proposal names no hypothesis; a stored one carries the id it was given (re-derived below).
      if ((!replay && inputs.hypothesis !== null) || !isStr(body.fingerprint, 64) || !HEX64.test(body.fingerprint)) return reject("malformed");
      const sc = statementCheck(body.statement, replay) || suspectsCheck(body.suspects);
      if (sc) return reject(sc);
    } else {
      if (!isStr(inputs.hypothesis, 28) || !HYP.test(inputs.hypothesis)) return reject("malformed");
      if (type === "refute") { const sc = statementCheck(body.reason, replay); if (sc) return reject(sc); }
      if (type === "confirm") { const sc = bundleShape(body.evidence, inputs.v); if (sc) return reject(sc); }
      if (type === "reopen" && (!historyShape(body.history) || !Array.isArray(body.occurrences) || !body.occurrences.every((o) => exactKeys(o, OCC_KEYS)))) return reject("malformed");
    }

    // Rule checks: failures are logged.
    const codes = [];
    let h = null, summary = null, id = inputs.hypothesis;
    if (type === "propose") {
      id = `rch_${sha(canon(["root-cause", inputs.seq, inputs.prev, body.fingerprint, body.statement, inputs.actor])).slice(0, 24)}`;
      const norm = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();
      for (const x of this.hyps.values()) {
        if (x.fingerprint === body.fingerprint && norm(x.statement) === norm(body.statement) && !["refuted", "withdrawn"].includes(x.state)) codes.push("duplicate_hypothesis");
      }
    } else {
      h = this.hyps.get(id);
      if (!h) codes.push("unknown_hypothesis");
      else {
        if (!FROM[type].includes(h.state)) codes.push("state_not_allowed");
        if (type === "withdraw" && !same(inputs.actor, h.proposer)) codes.push("not_proposer");
        if (type === "confirm") { const c = checkConfirmation(h, body.evidence, inputs.actor, inputs.v); codes.push(...c.codes, ...this.#knownRecurrences(h.fingerprint, body.evidence, inputs.v), ...lateReviews(body.evidence.repair, inputs.at)); summary = c.summary; }
        if (type === "reopen" && h.state === "confirmed") {
          const prior = this.log[h.confirmation.seq - 1].body.evidence;
          if (body.history.length < prior.history.length || prior.history.some((c, i) => body.history[i] !== c)) codes.push("history_rewritten");
          else {
            const merge = body.history.indexOf(prior.repair.merge_commit);
            const recur = body.occurrences.filter((o) => o.fingerprint === h.fingerprint && body.history.indexOf(o.commit) >= merge);
            if (!recur.length) codes.push("recurrence_missing");
          }
        }
      }
    }

    let entry;
    if (codes.length) {
      entry = { v: inputs.v, seq: inputs.seq, prev: inputs.prev, at: inputs.at, actor: inputs.actor, type: "refused", hypothesis: type === "propose" ? null : id,
        body: { attempted: type, codes: [...new Set(codes)], request: body } };
    } else {
      entry = { v: inputs.v, seq: inputs.seq, prev: inputs.prev, at: inputs.at, actor: inputs.actor, type, hypothesis: id, body };
    }
    entry.hash = hashOf(entry);
    if (replay && canon(entry) !== canon(given)) return { ok: false, logged: false, code: "replay_mismatch" };

    this.log.push(entry);
    if (codes.length) {
      if (h) { h.refusals++; h.entries.push(entry.seq); }
      // A confirmation refused only for a recurrence still told the ledger about
      // it: the next request may not leave it out. Untrusted runs do not count,
      // or anybody could block a confirmation.
      if (h && type === "confirm" && entry.body.codes.every((c) => c === "recurred_after_repair" || c === "recurrence_omitted")) {
        const { history, occurrences, repair } = body.evidence, merge = history.indexOf(repair.merge_commit);
        const seen = occurrences.filter((o) => o.source_trust === TRUSTED && history.indexOf(o.commit) >= merge);
        if (seen.length) this.recurrences.push({ refused: true, fingerprint: h.fingerprint, history: structuredClone(history), occurrences: structuredClone(seen) });
      }
      return { ok: false, logged: true, codes: entry.body.codes, entry: structuredClone(entry) };
    }
    if (type === "propose") {
      this.hyps.set(id, { id, fingerprint: body.fingerprint, statement: body.statement, proposer: inputs.actor, proposed_at: inputs.at,
        state: "proposed", suspects: structuredClone(body.suspects), confirmation: null, refusals: 0, entries: [entry.seq] });
    } else {
      h.state = TO[type];
      h.entries.push(entry.seq);
      if (type === "confirm") h.confirmation = { seq: entry.seq, hash: entry.hash, by: inputs.actor, at: inputs.at, rules: RULES_BY_VERSION[inputs.v], evidence_digest: sha(canon(body.evidence)), ...summary };
      if (type === "reopen") {
        h.confirmation = null;
        this.recurrences.push({ fingerprint: h.fingerprint, history: structuredClone(body.history), occurrences: body.occurrences.filter((o) => o.fingerprint === h.fingerprint).map((o) => structuredClone(o)) });
      }
    }
    return { ok: true, entry: structuredClone(entry), hypothesis: this.get(id) };
  }
}

/**
 * Sets each INT-037 group's `root_cause` to its currently confirmed causes
 * (hypothesis id, confirm entry hash, repair). Hypotheses that are not
 * confirmed never appear; a group with none keeps `root_cause: null`.
 */
export function annotateGroups(groups, ledger) {
  return groups.map((g) => {
    const c = ledger.confirmedFor(g.fingerprint).map((h) => ({ hypothesis: h.id, entry: h.confirmation.hash, rules: h.confirmation.rules, repair: h.confirmation.repair }));
    return { ...g, root_cause: c.length ? c : null };
  });
}

/** The machine-readable contract (tools/intel/contracts/root-causes.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/lib/root-causes.mjs describe(); do not edit by hand. INT-038 (#1106).",
    id: CONTRACT_ID,
    status: STATUS,
    rules: RULES,
    input: { fingerprints: "intel.failure-fingerprint.v1", records: "intel.ci-records.v1", suspects: "INT-034 (#1102) locations, recorded unresolved, never evidence" },
    states: STATES,
    transitions: Object.fromEntries(Object.entries(FROM).map(([t, from]) => [t, { from, to: TO[t] }])),
    entry: { fields: ENTRY_KEYS, hash: "sha256 over canonical JSON of the entry without `hash`", genesis_prev: GENESIS, types: TYPES },
    hypothesis_id: "rch_ + 24 hex of sha256(root-cause, seq, prev, fingerprint, statement, proposer)",
    evidence_bundle: {
      fields: ["rules", "fingerprint", "basis", "history", "repair", "occurrences", "passes"],
      repair_fields: ["repository", "number", "author", "merged", "head_sha", "merge_commit", "reviews"],
      review_fields: ["reviewer", "state", "commit_id", "submitted_at"],
      occurrence_fields: OCC_KEYS,
      pass_fields: PASS_KEYS,
    },
    confirmation_rules: [
      "basis hashes to the hypothesis fingerprint; every occurrence and pass belongs to that basis",
      "the fingerprint names one failure: not a withheld text, and not a suite-level failure that gives no reason or only an exit code",
      "repair merged; merge commit on the supplied first-parent history",
      "an approval by someone other than the author on the repair's head commit; no reviewer's latest review requests changes",
      "reproduction: an occurrence on a trusted default-branch run at a history commit before the merge commit",
      "verification: a trusted default-branch pass of the same assertion (or suite) at or after the merge commit",
      "no occurrence at or after the merge commit",
      "confirmer is neither the proposer nor the repair author",
    ],
    refusal_codes: REFUSAL_CODES,
    rejection_codes: REJECTION_CODES,
    ledger_codes: LEDGER_CODES,
  };
}
