// The expected-failure register (#568): test/known-failures.json is complete
// and well formed, and the three suites that read it fail on a changed
// failure, a changed result class and an expired entry.
//   node --no-warnings --import ./test/lib/net-guard.mjs test/known-failures.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load, validate, matches, createRegister, REQUIRED } from "./lib/known-failures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const codes = (p) => p.map((x) => x.code);
const NOW = Date.parse("2026-12-14T12:00:00Z");

// --- the register on this tree ----------------------------------------------------------------
const reg = load();
const problems = validate(reg);
check("test/known-failures.json is well formed: every field, no wildcard, no duplicate, nothing expired", problems.length === 0, problems);
const bySuite = {}, byCause = {};
for (const e of reg.entries) { bySuite[e.suite] = (bySuite[e.suite] || 0) + 1; byCause[e.cause] = (byCause[e.cause] || 0) + 1; }
console.log(`register: ${reg.entries.length} allowances; by suite ${JSON.stringify(bySuite)}; by cause ${JSON.stringify(byCause)}`);
const oldest = reg.entries.length === 0 ? null : Math.max(...reg.entries.map((e) => Math.floor((Date.now() - Date.parse(e.added + "T00:00:00Z")) / 86_400_000)));
const soonest = reg.entries.map((e) => e.expires).sort()[0];
console.log(`register: oldest allowance ${oldest ?? "none"} day(s); first expiry ${soonest ?? "none"}`);
const onEpics = reg.entries.filter((e) => (reg.epics || []).includes(e.issue));
console.log(`register: ${onEpics.length} allowance(s) cite an epic (${[...new Set(onEpics.map((e) => e.issue))].join(", ") || "none"}); strict_epics is ${!!reg.strict_epics}`);
check("only the three suites that read the register have entries", Object.keys(bySuite).every((s) => ["job-matrix", "provider-scenarios", "provider-matrix"].includes(s)), bySuite);
check("every suite named in the register imports the register", Object.keys(bySuite).every((s) => /from "\.\/lib\/known-failures\.mjs"/.test(readFileSync(path.join(root, "test", `${s}.mjs`), "utf8"))));
check("no suite keeps its own allowance table (EXPECTED, FINDINGS, KNOWN_DEFECTS)",
  ["job-matrix", "provider-scenarios", "provider-matrix"].every((s) => !/^const (EXPECTED|FINDINGS|KNOWN_DEFECTS) = \{/m.test(readFileSync(path.join(root, "test", `${s}.mjs`), "utf8"))));

// --- validate(): each rule has a fixture -------------------------------------------------------
const ok = { suite: "s", case: "c", issue: "#143", signature: { a: 1 }, cause: "g", reviewer: "Risk", added: "2026-12-01", expires: "2027-01-01", note: "n" };
const one = (e, extra = {}) => validate({ entries: [e], ...extra }, { now: NOW });
check("fixture: a complete entry is valid", one(ok).length === 0, one(ok));
for (const f of REQUIRED) {
  const e = { ...ok }; delete e[f];
  check(`fixture: an entry without ${f} is rejected`, codes(one(e)).includes("missing-field"), one(e));
}
check("fixture: a wildcard case id is rejected", codes(one({ ...ok, case: "rescore:*:e" })).includes("wildcard"));
check("fixture: the same case twice is rejected", codes(validate({ entries: [ok, ok] }, { now: NOW })).includes("duplicate"));
check("fixture: an entry past its expiry is rejected, naming it", codes(one({ ...ok, expires: "2026-12-13" })).join() === "expired" && /s:c: expired on 2026-12-13/.test(one({ ...ok, expires: "2026-12-13" })[0].message));
check("fixture: an entry expiring today is still valid", one({ ...ok, expires: "2026-12-14" }).length === 0);
check("fixture: an issue that is not #n is rejected", codes(one({ ...ok, issue: "119" })).includes("bad-issue"));
check("fixture: an empty signature is rejected", codes(one({ ...ok, signature: {} })).includes("empty-signature"));
check("fixture: a malformed date is rejected", codes(one({ ...ok, added: "Dec 1" })).includes("bad-date"));
check("fixture: a reviewer outside the register's reviewers is rejected",
  codes(one({ ...ok, reviewer: "someone" }, { reviewers: ["Risk owner"] })).join() === "bad-reviewer" && one({ ...ok, reviewer: "Risk owner" }, { reviewers: ["Risk owner"] }).length === 0);
check("fixture: an entry for a suite that does not read the register is rejected", codes(one(ok, { suites: ["other"] })).join() === "unknown-suite");
check("fixture: a bounded signature needs bound_reason",
  codes(one({ ...ok, signature: { maxCalls: { lte: 63 } } })).join() === "bound-without-reason" && one({ ...ok, signature: { maxCalls: { lte: 63 } }, bound_reason: "r" }).length === 0);
check("fixture: an expiry further than max_expiry_days from added (or reviewed) is rejected",
  codes(one({ ...ok, added: "2026-12-01", expires: "2027-06-01" }, { max_expiry_days: 120 })).join() === "expiry-too-far" &&
  one({ ...ok, added: "2026-06-01", reviewed: "2026-12-01", expires: "2027-03-01" }, { max_expiry_days: 120 }).length === 0);
check("the register is strict: epics fail validation, and every entry's reviewer and suite come from its own lists",
  reg.strict_epics === true && Array.isArray(reg.reviewers) && reg.reviewers.length > 0 && Array.isArray(reg.suites) && Number.isInteger(reg.max_expiry_days));
check("fixture: an epic is reported only when strict_epics is on",
  one({ ...ok, issue: "#106" }, { epics: ["#106"] }).length === 0 && codes(one({ ...ok, issue: "#106" }, { epics: ["#106"], strict_epics: true })).join() === "epic");

// --- allowance(): matching -------------------------------------------------------------------
const r = createRegister("s", { reg: { entries: [ok, { ...ok, case: "b", signature: { maxCalls: { lte: 63 } } }, { ...ok, case: "old", expires: "2026-12-01" }] }, now: NOW });
check("allowance: the registered signature is allowed", r.allowance("c", { a: 1, extra: "ignored" }).status === "allowed");
check("allowance: a different value is signature-changed, with both sides in the message",
  r.allowance("c", { a: 2 }).status === "signature-changed" && /registered \{"a":1\}, observed \{"a":2\}/.test(r.allowance("c", { a: 2 }).message));
check("allowance: a missing field is signature-changed", r.allowance("c", {}).status === "signature-changed");
check("allowance: an {lte} bound allows a count at or under it and rejects one over it",
  r.allowance("b", { maxCalls: 63 }).status === "allowed" && r.allowance("b", { maxCalls: 64 }).status === "signature-changed");
check("allowance: an expired entry is expired even when the signature matches", r.allowance("old", { a: 1 }).status === "expired");
check("allowance: an unregistered case is not-registered", r.allowance("nope", {}).status === "not-registered");
check("summary: allowed cases are counted by cause, with the oldest age",
  JSON.stringify(r.summary()) === JSON.stringify({ suite: "s", allowed: 2, byCause: { g: 2 }, oldestDays: 13 }), r.summary());
check("matches(): arrays and nested values compare exactly", matches({ t: ["a", "b"] }, { t: ["a", "b"] }) && !matches({ t: ["a"] }, { t: ["a", "b"] }));

// --- the suites, against a mutated register ---------------------------------------------------
const tmp = mkdtempSync(path.join(tmpdir(), "known-failures-"));
// The last real provider-scenarios allowances were retired with #119, so the
// mutations below use that suite's own always-failing case, which exists only
// under KNOWN_FAILURES_SELFTEST=1, and register it with the signature it has.
const SELFTEST = { suite: "provider-scenarios", case: "selftest-always-fails", issue: "#568", signature: { kind: "value", marked: false, dated: false, sourced: false },
  cause: "known-failures-selftest", reviewer: "Risk owner", added: "2026-12-10", expires: "2027-03-14", note: "mutation test only; never in the register" };
function runWith(suite, mutate) {
  const copy = JSON.parse(JSON.stringify(reg));
  if (suite === "provider-scenarios") copy.entries.push(structuredClone(SELFTEST));
  mutate(copy.entries);
  const file = path.join(tmp, `${suite}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(copy));
  const p = spawnSync(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", `test/${suite}.mjs`],
    { cwd: root, encoding: "utf8", env: { ...process.env, KNOWN_FAILURES_FILE: file, KNOWN_FAILURES_SELFTEST: "1", DEFI_NET_GUARD: "enforce" }, timeout: 300_000 });
  // Reasons are printed as JSON detail; drop the escaping before matching.
  return { code: p.status, out: ((p.stdout || "") + (p.stderr || "")).replace(/\\"/g, '"') };
}
const find = (es, s, c) => es.find((e) => e.suite === s && e.case === c);

// The job-matrix allowances were retired with #143 (the suite now asserts no
// score row and a deferred tick for a faulted wallet). Registering one again
// for a case that passes is an unexpected pass, and the suite fails, asking
// for the retirement proof.
const relisted = runWith("job-matrix", (es) => { es.push({ suite: "job-matrix", case: "rescore:timeout:b", issue: "#143", signature: { faultedRows: 1 }, cause: "rescore-faulted-wallet-persisted", reviewer: "Risk owner", added: "2026-12-15", expires: "2027-01-15", note: "mutation" }); });
check("mutation: job-matrix fails when an entry is registered for a case that now passes (no row is persisted for the faulted wallet)",
  relisted.code === 1 && /FAIL  rescore × timeout \(b\) no score is persisted[^\n]*registered as an expected failure \(#143\) but now passes; retire the entry with a check of the fixed behaviour/.test(relisted.out), relisted.out.slice(-1500));
// A changed failure form: the registered signature says a per-entry source
// is present; the case fails without one.
const form = runWith("provider-scenarios", (es) => { find(es, "provider-scenarios", "selftest-always-fails").signature.sourced = true; });
check("mutation: provider-scenarios fails when an allowed case fails differently, naming both signatures",
  form.code === 1 && /"id":"selftest-always-fails","allowance":"signature-changed"/.test(form.out) &&
  /registered \{"kind":"value","marked":false,"dated":false,"sourced":true\}, observed \{"kind":"value","marked":false,"dated":false,"sourced":false\}/.test(form.out), form.out.slice(-1500));
// A changed observation (the answer is now marked) changes the
// signature: an allowance never absorbs a different failure. The job-matrix
// allowances were retired with #143 (#683), so this runs on provider-scenarios.
const sig = runWith("provider-scenarios", (es) => { find(es, "provider-scenarios", "selftest-always-fails").signature.marked = true; });
check("mutation: provider-scenarios fails when an allowed case fails differently, naming both signatures",
  sig.code === 1 && /"id":"selftest-always-fails","allowance":"signature-changed"/.test(sig.out) && /registered \{"kind":"value","marked":true,"dated":false,"sourced":false\}/.test(sig.out), sig.out.slice(-1500));
// The provider-matrix error-body allowances were retired when #119 fixed them,
// so the mutation re-registers one of those cases with its old signature: the
// fixed read no longer matches it, and the suite must say so.
const cls = runWith("provider-matrix", (es) => { es.push({ suite: "provider-matrix", case: "getNativeBalance:error-envelope", issue: "#119",
  signature: { result: "zero", tiers: "stops-at-moralis" }, cause: "provider-error-body-read-as-data", reviewer: "test",
  added: "2026-12-09", expires: "2027-03-14", note: "re-registered by the mutation test" }); });
check("mutation: provider-matrix fails when a registered defect returns a different result class",
  cls.code === 1 && /FAIL  known defect still present \(#119, provider-error-body-read-as-data\) — getNativeBalance:error-envelope/.test(cls.out) && /"allowance":"signature-changed"/.test(cls.out), cls.out.slice(-1500));
const exp = runWith("provider-scenarios", (es) => { find(es, "provider-scenarios", "selftest-always-fails").expires = "2026-12-01"; });
check("expiry: provider-scenarios fails on an expired entry, naming it",
  exp.code === 1 && /provider-scenarios:selftest-always-fails allowance expired on 2026-12-01 \(#568\)/.test(exp.out), exp.out.slice(-1500));
const gone = runWith("provider-scenarios", (es) => { es.splice(es.indexOf(find(es, "provider-scenarios", "selftest-always-fails")), 1); });
check("retirement: removing an entry whose case still fails turns it into an ordinary failure (not-registered)",
  gone.code === 1 && /"id":"selftest-always-fails","allowance":"not-registered"/.test(gone.out), gone.out.slice(-1500));
const baseline = runWith("provider-scenarios", () => {});
check("baseline: with its allowance registered and unchanged, the always-failing case is allowed and the suite passes",
  baseline.code === 0 && /XFAIL selftest-always-fails/.test(baseline.out), baseline.out.slice(-1500));
check("register: the two source-tier entries are retired (every price names its tier, #119), and the self-test case is never registered",
  !reg.entries.some((e) => /merged-map-names-tier$|^selftest-/.test(e.case)));
check("register: job-matrix holds no allowances since #143 was fixed (#683)", !reg.entries.some((e) => e.suite === "job-matrix"));
check("register: provider-matrix holds no allowances since the #119 error-body reads were fixed", !reg.entries.some((e) => e.suite === "provider-matrix"));
check("register: the four pagination entries are retired (a truncated list is unavailable, #119 ruling 2026-12-18)",
  !reg.entries.some((e) => ["erc20-alchemy-pagekey", "nft-alchemy-pagekey", "nft-moralis-cursor", "nft-reservoir-continuation"].includes(e.case)));
check("register: batch-slot-dropped is retired (a short batch answer now throws, #119)", !reg.entries.some((e) => e.case === "batch-slot-dropped"));
check("register: three explicitly stale price cases are retired (#119)",
  !reg.entries.some((e) => ["native-price-coingecko-time-dropped", "token-price-defillama-time-dropped", "native-prices-defillama-time-dropped"].includes(e.case)));
const ghostS = runWith("provider-scenarios", (es) => { es.push({ ...find(es, "provider-scenarios", "selftest-always-fails"), case: "no-such-case" }); });
check("mismatch: provider-scenarios fails on an entry naming a case it does not have",
  ghostS.code === 1 && /FAIL  every provider-scenarios entry in test\/known-failures.json names a case that exists[^\n]*no-such-case/.test(ghostS.out), ghostS.out.slice(-1500));
const ghostM = runWith("provider-matrix", (es) => { es.push({ suite: "provider-matrix", case: "noSuchRead:error-envelope", issue: "#119", signature: { result: "error-as-data", tiers: "all" }, cause: "provider-error-body-read-as-data", reviewer: "Risk owner", added: "2026-12-09", expires: "2027-03-14", note: "mutation" }); });
check("mismatch: provider-matrix fails on an entry naming a read it never exercises",
  ghostM.code === 1 && /FAIL  known defect still present[^\n]*noSuchRead:error-envelope[^\n]*never exercised/.test(ghostM.out), ghostM.out.slice(-1500));
const ghostJ = runWith("job-matrix", (es) => { es.push({ suite: "job-matrix", case: "rescore:no-such-kind:a", issue: "#143", signature: { ok: false }, cause: "c", reviewer: "Risk owner", added: "2026-12-15", expires: "2027-01-15", note: "mutation" }); });
check("mismatch: job-matrix fails on an entry naming a case it never reaches",
  ghostJ.code === 1 && /FAIL  every job-matrix entry in test\/known-failures.json was reached[^\n]*rescore:no-such-kind:a/.test(ghostJ.out), ghostJ.out.slice(-1500));
rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
