// The proposed protection policy for main (#549): the policy file, the
// required-check names against the workflows, and the offline comparison with
// GitHub API responses (fixtures; no network, no setting changed).
// Standalone: node test/branch-policy.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { validatePolicy, checkPolicyShape, compare, readPolicy, ACTIONS_APP_ID } from "../scripts/branch-policy.mjs";
import { readRules } from "../scripts/ci-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600))); }
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const codes = (xs) => xs.map((x) => x.code).sort();

const POLICY = readPolicy(ROOT);
check("policy: docs/branch-policy.json is valid", validatePolicy(POLICY).length === 0, validatePolicy(POLICY));
check("policy: the one required check is CI verdict, from GitHub Actions", POLICY.required_checks.length === 1 && POLICY.required_checks[0].name === "CI verdict" &&
  POLICY.required_checks[0].producer === "github-actions" && POLICY.required_checks[0].integration_id === ACTIONS_APP_ID);
check("policy: its name is the verdict name in .github/ci-verdict.json", POLICY.required_checks[0].name === readRules(ROOT).verdict_name && POLICY.required_checks[0].job === readRules(ROOT).verdict_job);
check("policy: Workers Builds is listed as not required", POLICY.not_required.some((n) => n.name === "Workers Builds: defiscoring"));
check("policy: approvals stay an open owner decision", POLICY.required_approvals.decision === "owner" && POLICY.required_approvals.value === null, POLICY.required_approvals);
check("policy: the owner keeps up-to-date branches off (2026-12-23, replacing 2026-12-16) and the queue off (#549)", POLICY.strict_up_to_date.value === false && POLICY.strict_up_to_date.decision === "owner" &&
  POLICY.strict_up_to_date.decided_on === "2026-12-23" && POLICY.merge_queue.enabled === false, POLICY.strict_up_to_date);
const bad = (mut) => { const p = clone(POLICY); mut(p); return codes(validatePolicy(p)); };
check("policy rejects: a check not pinned to GitHub Actions", bad((p) => { p.required_checks[0].integration_id = 1; }).includes("check-not-pinned-to-actions"));
check("policy rejects: a name both required and not required", bad((p) => { p.not_required.push({ name: "CI verdict", reason: "conflicting entry here" }); }).includes("required-and-not-required"));
check("policy rejects: an undecided value with no owner", bad((p) => { p.required_approvals = { value: null }; }).includes("undecided-without-owner"));
check("policy rejects: no counted workflows for readiness", bad((p) => { p.readiness.counted_workflows = []; }).includes("no-counted-workflows"));

// ── Names against the workflows ──────────────────────────────────────────────
const DIR = path.join(ROOT, ".github/workflows");
const FILES = Object.fromEntries(fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(DIR, f), "utf8")]));
check("shape: every required check is an always() job in its workflow, on pull_request and merge_group, unfiltered",
  checkPolicyShape({ policy: POLICY, files: FILES, load }).length === 0, checkPolicyShape({ policy: POLICY, files: FILES, load }));
const shape = (mutFiles, mutPolicy) => { const f = { ...FILES }; const p = clone(POLICY); mutFiles?.(f); mutPolicy?.(p); return codes(checkPolicyShape({ policy: p, files: f, load })); };
check("shape: a renamed verdict job fails (the required check would never report)", shape((f) => { f["ci.yml"] = f["ci.yml"].replace("name: CI verdict", "name: Verdict"); }).includes("check-name-mismatch"));
check("shape: a verdict without always() fails", shape((f) => { f["ci.yml"] = f["ci.yml"].replace("    if: always()\n", ""); }).includes("check-not-always"));
check("shape: a verdict workflow without merge_group fails", shape((f) => { f["ci.yml"] = f["ci.yml"].replace("  merge_group:\n    types: [checks_requested]\n", ""); }).includes("check-not-on-event"));
check("shape: a branch- or path-filtered pull_request trigger fails", shape((f) => { f["ci.yml"] = f["ci.yml"].replace("  pull_request:\n", "  pull_request:\n    paths: [src/**]\n"); }).includes("check-event-filtered"));
check("shape: a check whose workflow is gone fails", shape((f) => { delete f["ci.yml"]; }).includes("check-workflow-missing"));
check("shape: requiring a job name that is not in the workflow fails", shape(null, (p) => { p.required_checks.push({ name: "Worker integration suite", producer: "github-actions", integration_id: ACTIONS_APP_ID, workflow: "tests.yml", job: "worker-tests" }); }).includes("check-not-on-event"));

// ── Comparison with the API ──────────────────────────────────────────────────
// Today's responses (read 2026-12-15): unprotected, no rules, protection 403.
const TODAY = {
  branch: { name: "main", protected: false, protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } } },
  rules: [],
  protection: { message: "Resource not accessible by integration", status: "403" },
};
let got = compare({ policy: POLICY, ...TODAY });
check("compare (today): main-unprotected, no pull-request rule, CI verdict missing, protection unknown",
  ["main-unprotected", "pull-request-not-required", "required-check-missing:CI verdict", "protection-unreadable"].every((c) => codes(got).includes(c)) &&
  got.find((x) => x.code === "protection-unreadable").level === "unknown", got);
const RULESET = [
  { type: "pull_request", parameters: { required_approving_review_count: 0 } },
  { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "CI verdict", integration_id: ACTIONS_APP_ID }] } },
  { type: "non_fast_forward" }, { type: "deletion" },
];
const PROTECTED = { name: "main", protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["CI verdict"], checks: [{ context: "CI verdict", app_id: ACTIONS_APP_ID }] } } };
got = compare({ policy: POLICY, branch: PROTECTED, rules: RULESET });
check("compare: a ruleset with the pull-request rule, CI verdict from Actions, up to date off as agreed, no force push or deletion → no finding", got.length === 0, got);
got = compare({ policy: POLICY, branch: PROTECTED, rules: RULESET, protection: TODAY.protection });
check("compare: an unreadable protection endpoint is unknown, never matching", codes(got).join() === "protection-unreadable" && got[0].level === "unknown", got);
{
  const r = clone(RULESET); r[1].parameters.required_status_checks = [{ context: "Tests / Worker integration suite", integration_id: ACTIONS_APP_ID }];
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: r });
  check("compare: a ruleset missing CI verdict names it", codes(got).join() === "required-check-missing:CI verdict", got);
  r[1].parameters.required_status_checks = [{ context: "CI verdict", integration_id: 99 }];
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: r });
  check("compare: CI verdict from another app is a wrong producer (a same-named status would satisfy it)", codes(got).join() === "required-check-wrong-producer:CI verdict", got);
  r[1].parameters.required_status_checks = [{ context: "CI verdict", integration_id: ACTIONS_APP_ID }, { context: "Workers Builds: defiscoring", integration_id: 5 }];
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: r });
  check("compare: Workers Builds required → attention", codes(got).join() === "not-required-is-required:Workers Builds: defiscoring", got);
  const s = clone(RULESET); s[1].parameters.strict_required_status_checks_policy = true;
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: s });
  check("compare: up to date turned on against the recorded decision → attention", codes(got).join() === "up-to-date-on-but-not-agreed", got);
  s[1].parameters.strict_required_status_checks_policy = false;
  for (const value of [null, true]) {
    got = compare({ policy: { ...POLICY, strict_up_to_date: { value, decision: "owner" } }, branch: { ...PROTECTED, protection: { enabled: false } }, rules: s });
    check(`compare: a policy of ${value} with neither up to date nor a queue → attention`, codes(got).join() === "not-up-to-date-and-no-queue", got);
  }
  got = compare({ policy: { ...POLICY, strict_up_to_date: { value: null, decision: "owner" } }, branch: { ...PROTECTED, protection: { enabled: false } }, rules: s });
  check("compare: …and with the decision still open, the same", codes(got).join() === "not-up-to-date-and-no-queue", got);
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: [...s, { type: "merge_queue" }] });
  check("compare: a merge queue the policy has not agreed → attention", codes(got).join() === "merge-queue-on-but-not-agreed", got);
  got = compare({ policy: POLICY, branch: { ...PROTECTED, protection: { enabled: false } }, rules: RULESET.slice(0, 2) });
  check("compare: force pushes and deletion not blocked → attention", codes(got).join() === "deletion-allowed,force-push-allowed", got);
}
got = compare({ policy: POLICY, branch: { message: "Not Found", status: "404" }, rules: { message: "Forbidden", status: "403" } });
check("compare: both main sources unreadable → unknown only, never a match", codes(got).join() === "branch-unreadable,rules-unreadable" && got.every((x) => x.level === "unknown"), got);

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
