// The expected-failure register (#568): test/known-failures.json.
//
// A suite asks allowance(suite, caseId, observed) when one of its cases fails.
// The answer is one of
//   allowed            the case is registered, unexpired, and the observed
//                      failure matches the registered signature exactly;
//   not-registered     no entry: the failure is a failure;
//   signature-changed  registered, but it now fails differently: a failure;
//   expired            registered, but past its expiry date: a failure.
// A registered case that passes is an unexpected pass, which the suite also
// fails: retire the entry in the same change as a check of the fixed
// behaviour.
//
// validate() is the register's own gate (test/known-failures.mjs runs it in
// npm test): every field present, one case per entry (no wildcard), the issue
// a #n that is not an epic, the reviewer one of the register's `reviewers`
// roles, the suite one of its `suites`, an exact signature (a bound only with
// `bound_reason`), and an expiry that has not passed and is at most
// `max_expiry_days` after the entry was added or last reviewed.
//
// Each suite prints one line the runner summary reads:
//   known-failures {"suite":"job-matrix","allowed":19,"byCause":{...},"oldestDays":0}
import { readFileSync } from "node:fs";

export const REGISTER = new URL("../known-failures.json", import.meta.url);
export const REQUIRED = ["suite", "case", "issue", "signature", "cause", "reviewer", "added", "expires", "note"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;

// KNOWN_FAILURES_FILE points the suites at another register (the meta-test's mutations).
export function load(file = process.env.KNOWN_FAILURES_FILE || REGISTER) {
  return JSON.parse(readFileSync(file, "utf8"));
}

// A signature value is matched exactly (JSON equality), or by a bound written
// as {"lte": n} / {"gte": n} for counts that only matter on one side.
export function matches(signature, observed) {
  if (!signature || typeof signature !== "object" || !observed || typeof observed !== "object") return false;
  for (const [k, want] of Object.entries(signature)) {
    const got = observed[k];
    if (want && typeof want === "object" && !Array.isArray(want) && ("lte" in want || "gte" in want)) {
      if (typeof got !== "number") return false;
      if ("lte" in want && !(got <= want.lte)) return false;
      if ("gte" in want && !(got >= want.gte)) return false;
    } else if (JSON.stringify(got) !== JSON.stringify(want)) return false;
  }
  return true;
}

// Structural problems with the register itself (the meta-test runs this).
export function validate(reg, { now = Date.now() } = {}) {
  const problems = [];
  const seen = new Set();
  const epics = new Set(reg.epics || []);
  for (const e of reg.entries || []) {
    const id = `${e.suite}:${e.case}`;
    for (const f of REQUIRED) if (e[f] === undefined || e[f] === "" || e[f] === null) problems.push({ code: "missing-field", id, message: `${id}: no ${f}` });
    if (/[*?]/.test(String(e.case))) problems.push({ code: "wildcard", id, message: `${id}: a case id names one case, never a pattern` });
    if (seen.has(id)) problems.push({ code: "duplicate", id, message: `${id}: listed twice` });
    seen.add(id);
    if (e.issue && !/^#\d+$/.test(e.issue)) problems.push({ code: "bad-issue", id, message: `${id}: issue "${e.issue}" is not #n` });
    if (Array.isArray(reg.reviewers) && e.reviewer && !reg.reviewers.includes(e.reviewer)) problems.push({ code: "bad-reviewer", id, message: `${id}: reviewer "${e.reviewer}" is not one of the register's reviewers (${reg.reviewers.join(", ")})` });
    if (Array.isArray(reg.suites) && e.suite && !reg.suites.includes(e.suite)) problems.push({ code: "unknown-suite", id, message: `${id}: suite "${e.suite}" does not read the register (${reg.suites.join(", ")})` });
    if (e.signature && typeof e.signature === "object" && !e.bound_reason &&
      Object.values(e.signature).some((v) => v && typeof v === "object" && !Array.isArray(v) && ("lte" in v || "gte" in v))) {
      problems.push({ code: "bound-without-reason", id, message: `${id}: the signature bounds a value instead of naming it; register the exact observed value, or give bound_reason` });
    }
    if (Number.isInteger(reg.max_expiry_days) && e.expires && DATE.test(e.expires)) {
      const from = [e.added, e.reviewed].filter((d) => d && DATE.test(d)).sort().pop();
      if (from && (Date.parse(e.expires) - Date.parse(from)) / DAY > reg.max_expiry_days) problems.push({ code: "expiry-too-far", id, message: `${id}: expires ${e.expires}, more than ${reg.max_expiry_days} days after ${from}` });
    }
    if (epics.has(e.issue) && reg.strict_epics) problems.push({ code: "epic", id, message: `${id}: ${e.issue} is an epic; cite the issue whose acceptance names this case` });
    if (e.signature && (typeof e.signature !== "object" || !Object.keys(e.signature).length)) problems.push({ code: "empty-signature", id, message: `${id}: the signature must name at least one observed field` });
    for (const f of ["added", "expires"]) if (e[f] && !DATE.test(e[f])) problems.push({ code: "bad-date", id, message: `${id}: ${f} "${e[f]}" is not YYYY-MM-DD` });
    if (e.expires && DATE.test(e.expires) && Date.parse(e.expires + "T23:59:59Z") < now) problems.push({ code: "expired", id, message: `${id}: expired on ${e.expires}; renew it with a reviewer's note or fix the case` });
    if (e.added && e.expires && e.added > e.expires) problems.push({ code: "bad-date", id, message: `${id}: expires before it was added` });
  }
  return problems;
}

export function createRegister(suite, { reg = load(), now = Date.now() } = {}) {
  const mine = new Map((reg.entries || []).filter((e) => e.suite === suite).map((e) => [e.case, e]));
  const used = new Map();
  function allowance(caseId, observed) {
    const e = mine.get(caseId);
    if (!e) return { status: "not-registered" };
    const out = { entry: e };
    if (Date.parse(e.expires + "T23:59:59Z") < now) return { ...out, status: "expired", message: `${suite}:${caseId} allowance expired on ${e.expires} (${e.issue})` };
    if (!matches(e.signature, observed)) {
      return { ...out, status: "signature-changed", message: `${suite}:${caseId} fails differently from its registered signature: registered ${JSON.stringify(e.signature)}, observed ${JSON.stringify(observed)}` };
    }
    used.set(caseId, e);
    return { ...out, status: "allowed" };
  }
  // Registered for this suite, but never reached a failing allowance check.
  const unused = () => [...mine.keys()].filter((k) => !used.has(k));
  function summary() {
    const byCause = {};
    let oldest = null;
    for (const e of used.values()) {
      byCause[e.cause] = (byCause[e.cause] || 0) + 1;
      const age = Math.floor((now - Date.parse(e.added + "T00:00:00Z")) / DAY);
      oldest = oldest === null ? age : Math.max(oldest, age);
    }
    return { suite, allowed: used.size, byCause, oldestDays: oldest };
  }
  const line = () => "known-failures " + JSON.stringify(summary());
  return { allowance, unused, summary, line, has: (caseId) => mine.has(caseId), entry: (caseId) => mine.get(caseId) };
}
