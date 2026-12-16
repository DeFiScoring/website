// Pages run end states (#134, #582): scripts/pages-outcome.mjs.
// Neutral (disabled, skipped-fork, withdrawn, not-configured, superseded,
// verified, published-verified) pass; failures fail; malformed input exits 2.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pagesEndState, NEUTRAL, FAILING, MalformedNeeds } from "../scripts/pages-outcome.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}

const J = (result, outputs = {}) => ({ result, outputs });
const URL_OUT = "https://3f2a9c1b.defiscoring-web.pages.dev";
// Pull request, every job green, preview uploaded and verified.
const pr = (o = {}) => ({
  build: J("success", { revision: "a".repeat(40) }), parity: J("success"),
  intent: J("success", { mode: "requested", branch: "pr-467" }),
  preview: J("success", { state: "uploaded", record: JSON.stringify({ url: URL_OUT }) }),
  "verify-preview": J("success"), ...o,
});
// Push to main, uploaded and verified.
const push = (o = {}) => ({
  build: J("success"), parity: J("success"), current: J("success", { superseded: "" }),
  production: J("success", { superseded: "", upload: "success", record: JSON.stringify({ url: URL_OUT }) }),
  "verify-production": J("success"), ...o,
});
// Push to main through the verify-then-promote lane (#81): the release
// candidate rc-<sha12> uploaded and verified before production.
const promo = (o = {}) => push({
  rc: J("success", { branch: "rc-aaaaaaaaaaaa", upload: "success", digest: "d".repeat(64) }),
  "verify-rc": J("success", { digest: "d".repeat(64), deployment_id: "fake-1" }), ...o,
});
const NEW = "b".repeat(40);
const cases = [
  // pull_request
  ["pull_request", pr(), "verified"],
  ["pull_request", pr({ intent: J("success", { mode: "disabled" }), preview: J("skipped"), "verify-preview": J("skipped") }), "disabled"],
  ["pull_request", pr({ intent: J("success", { mode: "fork" }), preview: J("skipped"), "verify-preview": J("skipped") }), "skipped-fork"],
  ["pull_request", pr({ build: J("skipped"), parity: J("skipped"), intent: J("success", { mode: "withdrawn" }), preview: J("skipped"), "verify-preview": J("skipped") }), "withdrawn"],
  ["pull_request", pr({ preview: J("success", { state: "not-configured" }), "verify-preview": J("skipped") }), "not-configured"],
  ["pull_request", pr({ build: J("failure"), parity: J("skipped"), preview: J("skipped"), "verify-preview": J("skipped") }), "failed-checks"],
  ["pull_request", pr({ parity: J("failure"), preview: J("skipped"), "verify-preview": J("skipped") }), "failed-checks"],
  ["pull_request", pr({ build: J("cancelled") }), "failed-checks"],
  ["pull_request", pr({ intent: J("failure", {}) }), "failed-checks"],
  ["pull_request", pr({ preview: J("failure", { state: "" }), "verify-preview": J("skipped") }), "failed-upload"],
  ["pull_request", pr({ preview: J("cancelled"), "verify-preview": J("skipped") }), "failed-upload"],
  ["pull_request", pr({ "verify-preview": J("failure") }), "failed-verify"],
  ["pull_request", pr({ "verify-preview": J("skipped") }), "uploaded-unverified"],
  ["pull_request", pr({ "verify-preview": J("cancelled") }), "uploaded-unverified"],
  ["pull_request", pr({ preview: J("success", { state: "" }) }), "uploaded-unverified"],
  // push
  ["push", push(), "published-verified"],
  ["push", push({ current: J("success", { superseded: NEW }), production: J("skipped"), "verify-production": J("skipped") }), "superseded"],
  ["push", push({ production: J("success", { superseded: NEW, upload: "skipped" }), "verify-production": J("skipped") }), "superseded"],
  ["push", push({ build: J("failure"), parity: J("skipped"), current: J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "not-published"],
  ["push", push({ parity: J("failure"), current: J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "not-published"],
  ["push", push({ current: J("failure"), production: J("skipped"), "verify-production": J("skipped") }), "not-published"],
  ["push", push({ production: J("failure", { superseded: "", upload: "skipped" }), "verify-production": J("skipped") }), "not-published"],
  ["push", push({ production: J("failure", { superseded: "", upload: "" }), "verify-production": J("skipped") }), "not-published"],
  ["push", push({ production: J("failure", { superseded: "", upload: "failure" }), "verify-production": J("skipped") }), "outcome-uncertain"],
  ["push", push({ production: J("cancelled", { superseded: "", upload: "" }), "verify-production": J("skipped") }), "outcome-uncertain"],
  ["push", push({ "verify-production": J("failure") }), "published-unverified"],
  ["push", push({ "verify-production": J("skipped") }), "published-unverified"],
  ["push", { ...push(), "pages-release-record": J("failure") }, "record-failed"],
  // push, verify-then-promote (#81)
  ["push", promo(), "published-verified"],
  ["push", promo({ current: J("success", { superseded: NEW }), rc: J("skipped"), "verify-rc": J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "superseded"],
  ["push", promo({ production: J("success", { superseded: NEW, upload: "skipped" }), "verify-production": J("skipped") }), "superseded"],
  ["push", promo({ rc: J("failure", { upload: "skipped" }), "verify-rc": J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "candidate-failed"],
  ["push", promo({ rc: J("failure", { upload: "failure" }), "verify-rc": J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "candidate-failed"],
  ["push", promo({ "verify-rc": J("failure"), production: J("skipped"), "verify-production": J("skipped") }), "candidate-failed"],
  ["push", promo({ "verify-rc": J("cancelled"), production: J("skipped"), "verify-production": J("skipped") }), "candidate-failed"],
  ["push", promo({ rc: J("skipped"), "verify-rc": J("skipped"), production: J("skipped"), "verify-production": J("skipped") }), "not-published"],
  ["push", promo({ production: J("failure", { superseded: "", upload: "skipped" }), "verify-production": J("skipped") }), "not-published"],
  ["push", promo({ production: J("failure", { superseded: "", upload: "failure" }), "verify-production": J("skipped") }), "outcome-uncertain"],
  ["push", promo({ "verify-production": J("failure") }), "published-unverified"],
];
for (const [ev, needs, want] of cases) {
  const r = pagesEndState(ev, needs);
  check(`${ev}: ${want}${NEUTRAL.includes(want) ? " (neutral, ok)" : " (failing)"} — ${r.why}`, r.state === want && r.ok === NEUTRAL.includes(want), r);
}
// Without the parity job (after the Jekyll retirement, #79): the same end
// states, and a missing parity entry is not malformed.
const noParity = (o) => { const x = { ...o }; delete x.parity; return x; };
const withoutParity = cases.filter(([, n]) => !(n.parity && n.parity.result === "failure"));
const npWrong = withoutParity.map(([ev, n, want]) => [ev, want, pagesEndState(ev, noParity(n))]).filter(([, want, r]) => r.state !== want);
check(`without a parity job: the same ${withoutParity.length} end states`, npWrong.length === 0, npWrong.slice(0, 3));
check("without a parity job: the disabled summary does not claim parity ran",
  !/parity/.test(pagesEndState("pull_request", noParity(pr({ intent: J("success", { mode: "disabled" }), preview: J("skipped"), "verify-preview": J("skipped") }))).why));
let pm = 0; try { pagesEndState("push", push({ parity: { result: "weird" } })); } catch (x) { if (x instanceof MalformedNeeds) pm++; }
check("a listed parity job with no job result is still malformed", pm === 1);
check("every listed state is reached by a fixture", [...NEUTRAL, ...FAILING].every((s) => cases.some(([, , w]) => w === s)), [...NEUTRAL, ...FAILING].filter((s) => !cases.some(([, , w]) => w === s)));
check("neutral and failing states are disjoint", NEUTRAL.every((s) => !FAILING.includes(s)));
const nc = pagesEndState("pull_request", pr({ preview: J("success", { state: "not-configured" }), "verify-preview": J("skipped") }));
check("not-configured is ok but is not `verified` (not promotable)", nc.ok && nc.state !== "verified" && /not promotable/.test(nc.why), nc);
{
  const cf = pagesEndState("push", promo({ "verify-rc": J("failure"), production: J("skipped"), "verify-production": J("skipped") }));
  check("promote: a candidate that failed verification promotes nothing, names its rc branch and says production is unchanged",
    cf.state === "candidate-failed" && !cf.ok && /rc-aaaaaaaaaaaa/.test(cf.why) && /production is unchanged/.test(cf.why), cf);
  // Even if a broken workflow ran production after a failed candidate, the
  // end state is the candidate's failure, never published-verified.
  const odd = pagesEndState("push", promo({ "verify-rc": J("failure") }));
  check("promote: production green after a failed candidate is still candidate-failed, not published-verified", odd.state === "candidate-failed", odd);
}
check("a superseded production run verifies nothing and is not `published-*`",
  !/published/.test(pagesEndState("push", push({ production: J("success", { superseded: NEW, upload: "skipped" }), "verify-production": J("success") })).state));

let malformed = 0;
for (const [ev, needs] of [["push", null], ["push", []], ["push", "x"], ["push", { build: J("success") }], ["pull_request", pr({ preview: { outputs: {} } })],
  ["pull_request", pr({ preview: J("weird") })], ["push", push({ current: { result: "success", outputs: "x" } })], ["workflow_dispatch", push()],
  ["push", push({ rc: J("success") })], ["push", push({ "verify-rc": J("success") })]]) {
  try { pagesEndState(ev, needs); } catch (e) { if (e instanceof MalformedNeeds) malformed++; }
}
check("malformed needs (null, array, string, missing job, missing/unknown result, bad outputs, unknown event, half a promote lane) throw MalformedNeeds", malformed === 10, malformed);

// ---- CLI
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pages-outcome-"));
function cli(event, needs, extra = []) {
  const out = path.join(TMP, "out"), sum = path.join(TMP, "sum");
  fs.writeFileSync(out, ""); fs.writeFileSync(sum, "");
  const r = spawnSync(process.execPath, ["scripts/pages-outcome.mjs", "--event", event, "--summary", ...extra],
    { env: { PATH: process.env.PATH, NEEDS: typeof needs === "string" ? needs : JSON.stringify(needs), GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum }, encoding: "utf8" });
  return { code: r.status, log: r.stdout + r.stderr, out: fs.readFileSync(out, "utf8"), summary: fs.readFileSync(sum, "utf8") };
}
let r = cli("pull_request", pr());
check("CLI verified: exit 0, state output, one summary line", r.code === 0 && r.out === "state=verified\n" && /^### Pages: \*\*verified\*\*/.test(r.summary), r);
r = cli("push", push({ current: J("success", { superseded: NEW }), production: J("skipped"), "verify-production": J("skipped") }));
check("CLI superseded: exit 0 (green), summary says superseded", r.code === 0 && /\*\*superseded\*\*/.test(r.summary), r);
r = cli("pull_request", pr({ preview: J("success", { state: "not-configured" }), "verify-preview": J("skipped") }));
check("CLI not-configured: exit 0, summary names pages-preview", r.code === 0 && /not-configured/.test(r.out) && /pages-preview/.test(r.summary), r);
r = cli("push", push({ "verify-production": J("failure") }));
check("CLI published-unverified: exit 1 with an ::error", r.code === 1 && /::error title=pages-result::published-unverified/.test(r.log) && r.out === "state=published-unverified\n", r);
r = cli("pull_request", pr({ "verify-preview": J("failure") }));
check("CLI failed-verify: exit 1", r.code === 1, r);
check("CLI never prints job outputs (deployment URLs)", [cli("pull_request", pr()), cli("push", push())].every((x) => !(x.log + x.summary + x.out).includes("pages.dev")));
for (const [what, needs, ev] of [["not JSON", "{\"build\":", "push"], ["empty", "", "push"], ["missing job", { build: J("success") }, "push"], ["unknown event", push(), "schedule"]]) {
  r = cli(ev, needs);
  check(`CLI malformed (${what}): exit 2, no state output`, r.code === 2 && r.out === "", r);
}
// The release record job (#132, #553): listed on a push, it must succeed.
{
  let e = pagesEndState("push", { ...push(), "pages-release-record": J("success") });
  check("push with a successful release record job keeps its end state", e.state === "published-verified" && e.ok, e);
  e = pagesEndState("push", { ...push(), "pages-release-record": J("failure") });
  check("push whose release record job failed → record-failed (failing), naming the end state without it",
    e.state === "record-failed" && !e.ok && FAILING.includes("record-failed") && /published-verified/.test(e.why), e);
  e = pagesEndState("push", { ...push({ current: J("success", { superseded: "c".repeat(40) }), production: J("skipped"), "verify-production": J("skipped") }), "pages-release-record": J("skipped") });
  check("a superseded push whose record job was skipped is record-failed too: every push to main leaves a record", e.state === "record-failed" && !e.ok, e);
  let bad = 0; try { pagesEndState("push", { ...push(), "pages-release-record": { result: "weird" } }); } catch (x) { if (x instanceof MalformedNeeds) bad++; }
  check("a listed record job with no job result is malformed", bad === 1);
  e = pagesEndState("push", push({ current: J("failure") }));
  check("main's head unreadable says so (fails closed), not only not-published", e.state === "not-published" && /could not be read/.test(e.why), e);
}
fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
