/* Reviewer authorization and separation of duties (INT-026, #1094): the role
 * matrix (hand-written truth table plus the full grid), self-approval and
 * separation-of-duties negatives, the INT-004 service layer, grant windows,
 * registry rules, the hash-chained decision audit, and NT-T07-a end to end
 * through the INT-025 admission state machine. Synthetic people only; offline.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/intel-reviewer-authz.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as R from "../tools/intel/lib/reviewer-authz.mjs";
import * as A from "../tools/intel/lib/admission.mjs";
import { canonicalJson } from "../tools/intel/lib/crosswalk.js";
import { sameActor } from "../tools/intel/lib/identity.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const C = read("tools/intel/contracts/reviewer-authz.v1.json");
const IDS = read("tools/intel/contracts/identities.v1.json");
const dg = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const NOW = "2026-12-20T12:00:00Z";
const CRED = { name: "INTEL_REVIEWER_TOKEN", key_id: "rev-2026-12", issued_at: "2026-12-15T00:00:00Z" };
const ENV = "intel-local";
const GRANTOR = "owner-designate";
const grant = (id, roles, over = {}) => ({ id, roles, granted_by: GRANTOR, granted_at: "2026-12-01T00:00:00Z", expires_at: "2027-02-01T00:00:00Z", ...over });
const REG = { version: 1, grants: [
  grant("eng-1", ["engineering-reviewer"]),
  grant("eng-2", ["engineering-reviewer"]),
  grant("fin-1", ["financial-reviewer"]),
  grant("sec-1", ["security-reviewer"]),
  grant("rev-1", ["revocation-reviewer"]),
  grant("multi-1", ["engineering-reviewer", "financial-reviewer"]),
  grant("expired-1", ["engineering-reviewer"], { granted_at: "2026-10-01T00:00:00Z", expires_at: "2026-12-01T00:00:00Z" }),
  grant("future-1", ["engineering-reviewer"], { granted_at: "2026-12-25T00:00:00Z", expires_at: "2027-01-25T00:00:00Z" }),
  grant("revoked-1", ["engineering-reviewer"], { revoked_at: "2026-12-10T00:00:00Z" }),
  { id: "signer-1", roles: [], duties: ["release-signer"], granted_by: GRANTOR, granted_at: "2026-12-01T00:00:00Z", expires_at: "2027-02-01T00:00:00Z" },
] };
const item = (kind = "repair-pattern", data_class = "knowledge-candidate", over = {}) => ({
  item_id: "adm_" + "a".repeat(32), subject: { kind, id: "subj-1", digest: dg("c1"), data_class },
  submitter: { role: "collector", id: "gha-collector-1" }, processors: ["intel-processor"], reviewer_must_not_be: [], ...over,
});
const ask = (id, command, it = item(), over = {}) => R.authorizeDecision(C, REG, {
  command, at: NOW, actor: { role: "reviewer", id }, item: it, digest: it.subject.digest, environment: ENV, credential: CRED, ...over,
}, { identities: IDS, ...(over.opts || {}) });

// ── Contract ─────────────────────────────────────────────────────────────────
check("contract: validates, and the module's version and command list match it", R.validateContract(C).ok && C.contract === R.REVIEWER_AUTHZ_CONTRACT && C.version === R.REVIEWER_AUTHZ_VERSION, R.validateContract(C).errors);
check("contract: reasons, duties and conflicting duties match the module", canonicalJson(C.reasons) === canonicalJson(R.REASONS) && canonicalJson(C.duties) === canonicalJson(R.DUTIES) && canonicalJson(C.conflicting_duties) === canonicalJson(R.CONFLICTING_DUTIES));
check("contract: every role's commands are INT-025 reviewer commands", Object.values(C.roles).every((r) => r.commands.every((c) => A.TRANSITIONS[c]?.roles.includes("reviewer"))));
check("contract: reviewable data classes are exactly INT-025's admissible classes", canonicalJson([...C.data_classes].sort()) === canonicalJson([...A.ADMISSIBLE_CLASSES].sort()));
check("contract: the service grant exists in INT-004 (reviewer holds admission.decide on the admission resource)", IDS.identities.reviewer.grants.includes(C.service.action) && IDS.actions[C.service.action].resource === "admission" && C.service.resource === IDS.resource_prefix + "admission");
check("contract: no other identity holds admission.decide (only reviewers decide)", Object.entries(IDS.identities).every(([k, v]) => k === "reviewer" || !v.grants.includes("admission.decide")));
check("contract: carries no person, token or secret", !/@|token\s*[:=]|sk_live|BEGIN [A-Z ]*PRIVATE KEY/i.test(JSON.stringify(C).replace(/INTEL_REVIEWER_TOKEN/g, "")));
{
  const bad = (mut) => { const c = JSON.parse(JSON.stringify(C)); mut(c); return !R.validateContract(c).ok; };
  check("contract (mutant): a wildcard kind is refused", bad((c) => { c.roles["engineering-reviewer"].kinds.push("*"); }));
  check("contract (mutant): a role that may review restricted data is refused", bad((c) => { c.data_classes.push("restricted"); c.roles["security-reviewer"].data_classes.push("restricted"); }));
  check("contract (mutant): a role with a processor command (promote) is refused", bad((c) => { c.roles["engineering-reviewer"].commands.push("promote"); }));
}

// ── Role matrix: hand-written truth table (independent of the contract) ──────
{
  const T = [
    // reviewer, command, kind, data_class, expected reason
    ["eng-1", "approve", "repair-pattern", "knowledge-candidate", "allowed"],
    ["eng-1", "open_review", "failure-fingerprint", "ci-internal", "allowed"],
    ["eng-1", "reject", "test-mapping", "ci-public", "allowed"],
    ["eng-1", "revoke", "repair-pattern", "knowledge-candidate", "out-of-scope"],
    ["eng-1", "approve", "risk-methodology", "knowledge-candidate", "out-of-scope"],
    ["eng-1", "approve", "security-finding", "ci-internal", "out-of-scope"],
    ["fin-1", "approve", "risk-methodology", "knowledge-candidate", "allowed"],
    ["fin-1", "approve", "finmath-method", "ci-internal", "out-of-scope"],
    ["fin-1", "approve", "repair-pattern", "knowledge-candidate", "out-of-scope"],
    ["sec-1", "approve", "security-finding", "ci-internal", "allowed"],
    ["sec-1", "revoke", "security-finding", "knowledge-candidate", "allowed"],
    ["sec-1", "revoke", "repair-pattern", "knowledge-candidate", "out-of-scope"],
    ["rev-1", "revoke", "chain-accounting-rule", "ci-public", "allowed"],
    ["rev-1", "approve", "repair-pattern", "knowledge-candidate", "out-of-scope"],
    ["rev-1", "open_review", "repair-pattern", "knowledge-candidate", "out-of-scope"],
    ["multi-1", "approve", "finmath-method", "knowledge-candidate", "allowed"],
    ["multi-1", "approve", "regression-fixture", "ci-internal", "allowed"],
    ["eng-1", "approve", "prompt-template", "knowledge-candidate", "unknown-kind"],
    ["eng-1", "approve", "repair-pattern", "restricted", "out-of-scope"],
    ["eng-1", "approve", "repair-pattern", "customer-data", "out-of-scope"],
  ];
  const wrong = T.map(([who, cmd, kind, cls, want]) => ({ who, cmd, kind, cls, want, got: ask(who, cmd, item(kind, cls)).reason })).filter((x) => x.got !== x.want);
  check(`role matrix: ${T.length} hand-written cells (allow and deny) give the expected answer`, wrong.length === 0, wrong);
  const roles = ask("multi-1", "approve", item("finmath-method")).role;
  check("role matrix: an allowed answer names the role that allowed it", roles === "financial-reviewer");
}

// ── Role matrix: the full grid against the contract ──────────────────────────
{
  const mismatches = [];
  let cells = 0;
  const people = { "engineering-reviewer": "eng-1", "financial-reviewer": "fin-1", "security-reviewer": "sec-1", "revocation-reviewer": "rev-1" };
  for (const [role, who] of Object.entries(people)) for (const kind of C.knowledge_kinds) for (const cls of [...C.data_classes, "restricted", "customer-data"]) for (const cmd of R.DECISION_COMMANDS) {
    cells++;
    const s = C.roles[role];
    const want = s.kinds.includes(kind) && s.data_classes.includes(cls) && s.commands.includes(cmd);
    const got = ask(who, cmd, item(kind, cls));
    if (got.allow !== want || (got.allow && got.role !== role)) mismatches.push({ role, kind, cls, cmd, got: got.reason });
  }
  check(`role matrix: all ${cells} role × kind × class × command cells agree with the contract`, mismatches.length === 0, mismatches.slice(0, 5));
}

// ── Separation of duties and self-approval (negative) ────────────────────────
{
  const mine = item("repair-pattern", "knowledge-candidate", { submitter: { role: "reviewer", id: "eng-1" } });
  for (const cmd of R.DECISION_COMMANDS.filter((c) => c !== "revoke")) check(`self-approval: the submitter cannot ${cmd} their own item`, ask("eng-1", cmd, mine).reason === "self-approval");
  check("self-approval: the check ignores case (ENG-1 is eng-1)", ask("eng-1", "approve", item("repair-pattern", "knowledge-candidate", { submitter: { role: "collector", id: "ENG-1" } })).reason === "self-approval");
  check("self-approval: a second name of the same party does not help", ["eng-1@v2", "agent:eng-1", "github:ENG-1"].every((id) => ask("eng-1", "approve", item("repair-pattern", "knowledge-candidate", { submitter: { role: "collector", id } })).reason === "self-approval"));
  const noreply = (local) => [local, "users.noreply.github.com"].join("@"); // the rule is for this one domain; no address is committed
  const roles = ["reviewer", "approver", "submitter", "author", "owner", "operator", "evaluator", "verifier", "processor", "collector", "release", "sync", "steward", "service", "svc", "gitlab"];
  check("self-approval: nor does the name of a role or service in front, or a GitHub noreply address", [...roles.map((r) => `${r}:eng-1`), noreply("12345+eng-1"), noreply("12345+eng-1[bot]")].every((id) => sameActor(id, "eng-1") && !sameActor(id, "eng-2")), roles.filter((r) => !sameActor(`${r}:eng-1`, "eng-1")));
  check("identity: two noreply addresses with one account number in common are still two people", !sameActor(noreply("12345+eng-1"), noreply("12345+eng-2")));
  check("registry: a grant from the same person under a role name is a self-grant, and a second grant under one is refused", !R.validateRegistry(C, { version: 1, grants: [grant("eng-1", ["engineering-reviewer"], { granted_by: "owner:eng-1" })] }).ok && !R.validateRegistry(C, { version: 1, grants: [grant("eng-1", ["engineering-reviewer"]), grant("reviewer:eng-1", [], { duties: ["release-signer"] })] }).ok);
  check("separation: nor for a processor or an excluded person", ask("eng-2", "approve", item("repair-pattern", "knowledge-candidate", { processors: ["eng-2@v3"] })).reason === "separation-of-duties" && ask("eng-2", "approve", item("repair-pattern", "knowledge-candidate", { reviewer_must_not_be: ["agent:eng-2"] })).reason === "separation-of-duties");
  {
    const g = (id, o = {}) => ({ id, roles: ["engineering-reviewer"], granted_by: "owner-designate", granted_at: "2026-12-01T00:00:00Z", expires_at: "2026-12-31T00:00:00Z", ...o });
    const errs = (...grants) => R.validateRegistry(C, { version: 1, grants }).errors.join("; ");
    check("registry: two different people are fine", errs(g("jane"), g("joan")) === "");
    check("registry: one person under two names cannot hold duties that exclude each other", /another name of a person/.test(errs(g("jane"), g("github:jane", { roles: [], duties: ["release-signer"] }))));
    check("registry: a self-grant or a reviewer's grant under a second name is refused", /self-grant/.test(errs(g("jane", { granted_by: "github:jane" }))) && /granted by a reviewer/.test(errs(g("joan"), g("jane", { granted_by: "joan@v2" }))));
  }
  check("separation: a processor of the item cannot decide on it", ask("eng-2", "approve", item("repair-pattern", "knowledge-candidate", { processors: ["intel-processor", "eng-2"] })).reason === "separation-of-duties");
  check("separation: a person in reviewer_must_not_be cannot decide", ask("eng-2", "approve", item("repair-pattern", "knowledge-candidate", { reviewer_must_not_be: ["eng-2"] })).reason === "separation-of-duties");
  check("separation: a release signer cannot review (conflicting-duties, before scope is even looked at)", ask("signer-1", "approve").reason === "conflicting-duties");
  const stacked = { version: 1, grants: [grant("both-1", ["engineering-reviewer"], { duties: ["release-signer"] })] };
  check("separation: a registry giving a reviewer the release-signer duty is invalid", !R.validateRegistry(C, stacked).ok && R.validateRegistry(C, stacked).errors.some((e) => e.includes("conflicting-duties")));
  check("separation: even if such a registry is used, the decision is refused (conflicting-duties)", R.authorizeDecision(C, stacked, { command: "approve", at: NOW, actor: { role: "reviewer", id: "both-1" }, item: item(), environment: ENV, credential: CRED }, { identities: IDS }).reason === "conflicting-duties");
  check("separation: a rights steward may also review (not a conflicting duty)", R.validateRegistry(C, { version: 1, grants: [grant("steward-1", ["engineering-reviewer"], { duties: ["rights-steward"] })] }).ok);
  check("role: an actor in the processor role is not-a-reviewer", R.authorizeDecision(C, REG, { command: "approve", at: NOW, actor: { role: "processor", id: "eng-1" }, item: item(), environment: ENV, credential: CRED }, { identities: IDS }).reason === "not-a-reviewer");
}

// ── Grants (negative) ────────────────────────────────────────────────────────
check("grant: a person not in the registry is unknown-reviewer", ask("stranger-1", "approve").reason === "unknown-reviewer");
check("grant: an expired grant is grant-expired", ask("expired-1", "approve").reason === "grant-expired");
check("grant: a grant that starts later is grant-not-yet-valid", ask("future-1", "approve").reason === "grant-not-yet-valid");
check("grant: a revoked grant is grant-revoked", ask("revoked-1", "approve").reason === "grant-revoked");
check("grant: the same grant was valid before its revocation", ask("revoked-1", "approve", item(), { at: "2026-12-05T00:00:00Z", credential: { ...CRED, issued_at: "2026-12-04T00:00:00Z" } }).allow === true);
{
  const v = (grants) => R.validateRegistry(C, { version: 1, grants });
  check("registry: the synthetic test registry is valid", R.validateRegistry(C, REG).ok, R.validateRegistry(C, REG).errors);
  check("registry: a self-grant is invalid", !v([grant("eng-9", ["engineering-reviewer"], { granted_by: "eng-9" })]).ok);
  check("registry: a grant issued by a reviewer is invalid", !v([grant("eng-8", ["engineering-reviewer"]), grant("eng-9", ["engineering-reviewer"], { granted_by: "eng-8" })]).ok);
  check("registry: a grant longer than max_grant_days is invalid", !v([grant("eng-9", ["engineering-reviewer"], { expires_at: "2027-12-01T00:00:00Z" })]).ok);
  check("registry: an unknown role, an unknown field and a duplicate id are invalid", !v([grant("eng-9", ["god-mode"])]).ok && !v([{ ...grant("eng-9", ["engineering-reviewer"]), token: "x" }]).ok && !v([grant("eng-9", ["engineering-reviewer"]), grant("ENG-9", ["financial-reviewer"])]).ok);
}

// ── Service layer: INT-004 authorize() (negative) ────────────────────────────
check("service: no credential is refused (credential-missing)", (() => { const d = ask("eng-1", "approve", item(), { credential: undefined }); return d.reason === "service-identity-denied" && d.detail === "credential-missing"; })());
check("service: an expired reviewer credential is refused (30-day rotation)", (() => { const d = ask("eng-1", "approve", item(), { credential: { ...CRED, issued_at: "2026-11-01T00:00:00Z" } }); return d.reason === "service-identity-denied" && d.detail === "credential-expired"; })());
check("service: a revoked key id is refused", (() => { const d = ask("eng-1", "approve", item(), { opts: { revocations: { keys: [{ name: "INTEL_REVIEWER_TOKEN", key_id: "rev-2026-12" }] } } }); return d.reason === "service-identity-denied" && d.detail === "key-revoked"; })());
check("service: a production environment is refused", (() => { const d = ask("eng-1", "approve", item(), { environment: "production" }); return d.reason === "service-identity-denied" && d.detail === "production-resource"; })());
check("service: a non-intel environment is refused", ask("eng-1", "approve", item(), { environment: "staging" }).detail === "environment-not-intel");
check("service: without the identities contract nothing is allowed", R.authorizeDecision(C, REG, { command: "approve", at: NOW, actor: { role: "reviewer", id: "eng-1" }, item: item(), environment: ENV, credential: CRED }, {}).reason === "service-identity-denied");
check("malformed: unknown command, bad time, bad actor id and missing item are malformed-request", ["promote"].map((c) => ask("eng-1", c).reason).concat(
  R.authorizeDecision(C, REG, { command: "approve", at: "now", actor: { role: "reviewer", id: "eng-1" }, item: item() }, { identities: IDS }).reason,
  R.authorizeDecision(C, REG, { command: "approve", at: NOW, actor: { role: "reviewer", id: "eng 1" }, item: item() }, { identities: IDS }).reason,
  R.authorizeDecision(C, REG, { command: "approve", at: NOW, actor: { role: "reviewer", id: "eng-1" } }, { identities: IDS }).reason,
).every((r) => r === "malformed-request"));

// ── Audit ────────────────────────────────────────────────────────────────────
{
  const audit = R.createAuthzAudit();
  const gate = R.reviewerGate(C, REG, { identities: IDS, environment: ENV, credentialFor: () => CRED, audit });
  const a = gate({ command: "approve", at: NOW, actor: { role: "reviewer", id: "eng-1" }, item: item(), digest: dg("c1") });
  const b = gate({ command: "approve", at: NOW, actor: { role: "reviewer", id: "fin-1" }, item: item(), digest: dg("c1") });
  const c = gate({ command: "approve", at: NOW, actor: { role: "reviewer", id: "gha-collector-1" }, item: item(), digest: dg("c1") });
  check("audit: allowed and refused decisions are both recorded, in order", a.allow && !b.allow && !c.allow && canonicalJson(audit.log.map((e) => [e.seq, e.actor_id, e.allow, e.reason])) === canonicalJson([[1, "eng-1", true, "allowed"], [2, "fin-1", false, "out-of-scope"], [3, "gha-collector-1", false, "unknown-reviewer"]]));
  check("audit: entries carry item, digest, key id and role, and no credential value", audit.log[0].item_id === "adm_" + "a".repeat(32) && audit.log[0].digest === dg("c1") && audit.log[0].key_id === "rev-2026-12" && audit.log[0].role === "engineering-reviewer" && !JSON.stringify(audit.log).includes("issued_at"));
  check("audit: the chain verifies", R.verifyAuthzAudit(audit.log).ok);
  const t = audit.log.map((e) => ({ ...e })); t[1] = { ...t[1], allow: true, reason: "allowed" };
  check("audit: flipping a refusal to an approval is caught", !R.verifyAuthzAudit(t).ok);
  check("audit: dropping an entry is caught", !R.verifyAuthzAudit([audit.log[0], audit.log[2]]).ok);
  let threw = false; try { R.reviewerGate(C, REG, { identities: IDS }); } catch { threw = true; }
  check("audit: the gate cannot be built without an audit log", threw);
  const a2 = R.createAuthzAudit();
  const boom = R.reviewerGate(C, REG, { identities: IDS, environment: ENV, credentialFor: () => { throw new Error("x"); }, audit: a2 });
  let d = null; try { d = boom({ command: "approve", at: NOW, actor: { role: "reviewer", id: "eng-1" }, item: item() }); } catch { d = null; }
  check("audit: a throwing credential lookup is a recorded refusal, not a crash", d?.allow === false && d.reason === "service-identity-denied" && a2.log.length === 1 && a2.log[0].allow === false);
}

// ── NT-T07-a end to end: INT-025 machine with the INT-026 gate ───────────────
{
  const audit = R.createAuthzAudit();
  const deps = {
    evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit: () => ({ permitted: true }),
    authorizeDecision: R.reviewerGate(C, REG, { identities: IDS, environment: ENV, credentialFor: () => CRED, audit }),
  };
  const adm = A.createAdmission();
  let m = 0; const T = () => `2026-12-20T12:${String(m++).padStart(2, "0")}:00Z`;
  const run = (c) => A.apply(adm, { at: T(), ...c }, deps);
  const EV = [{ kind: "ci-test-result", digest: dg("ev") }];
  const PROC = { role: "processor", id: "intel-processor" };
  const sub = (id, submitter, kind = "repair-pattern") => ({ contract: A.ADMISSION_CONTRACT, subject: { kind, id, digest: dg(id + "-v1"), data_class: "knowledge-candidate" }, initial_state: "quarantine", submitter, evidence: [], reviewer_must_not_be: [] });

  const s1 = run({ command: "submit", actor: PROC, submission: sub("rp-self", { role: "reviewer", id: "eng-1" }) }).entry.item_id;
  run({ command: "promote", item_id: s1, actor: PROC, evidence: EV });
  check("NT-T07-a: self-approval is refused (the submitter cannot open or decide the review)", run({ command: "open_review", item_id: s1, actor: { role: "reviewer", id: "eng-1" } }).reason === "self-approval");
  run({ command: "open_review", item_id: s1, actor: { role: "reviewer", id: "eng-2" } });
  check("NT-T07-a: …nor approve it once another reviewer opened it", run({ command: "approve", item_id: s1, actor: { role: "reviewer", id: "eng-1" }, evidence: EV, digest: dg("rp-self-v1"), rationale: "mine" }).reason === "self-approval");

  const s2 = run({ command: "submit", actor: PROC, submission: sub("rp-proc", { role: "collector", id: "gha-collector-1" }) }).entry.item_id;
  run({ command: "promote", item_id: s2, actor: PROC, evidence: EV });
  run({ command: "open_review", item_id: s2, actor: { role: "reviewer", id: "eng-2" } });
  check("NT-T07-a: an approval by the processor identity is refused (role)", run({ command: "approve", item_id: s2, actor: PROC, evidence: EV, digest: dg("rp-proc-v1"), rationale: "r" }).reason === "role-not-allowed");
  check("NT-T07-a: …and by the processor's principal under the reviewer role", run({ command: "approve", item_id: s2, actor: { role: "reviewer", id: "intel-processor" }, evidence: EV, digest: dg("rp-proc-v1"), rationale: "r" }).reason === "reviewer-not-independent");

  run({ command: "revise", item_id: s2, actor: PROC, digest: dg("rp-proc-v2"), evidence: EV });
  run({ command: "open_review", item_id: s2, actor: { role: "reviewer", id: "eng-2" } });
  check("NT-T07-a: an approval of a superseded digest is refused", run({ command: "approve", item_id: s2, actor: { role: "reviewer", id: "eng-2" }, evidence: EV, digest: dg("rp-proc-v1"), rationale: "r" }).reason === "digest-mismatch");
  check("NT-T07-a: an out-of-scope reviewer is refused by the INT-026 gate", run({ command: "approve", item_id: s2, actor: { role: "reviewer", id: "fin-1" }, evidence: EV, digest: dg("rp-proc-v2"), rationale: "r" }).reason === "reviewer-not-authorized");
  const ok = run({ command: "approve", item_id: s2, actor: { role: "reviewer", id: "eng-2" }, evidence: EV, digest: dg("rp-proc-v2"), rationale: "Reproduced." });
  check("positive: an independent, in-scope reviewer with a live grant approves the current digest", ok.ok && A.admissionRecord(adm, s2).state === "admitted" && adm.log.at(-1).gates.reviewer === "allowed");
  check("positive: only the revocation reviewer (or a security reviewer for security findings) may revoke it", run({ command: "revoke", item_id: s2, actor: { role: "reviewer", id: "eng-1" }, rationale: "r" }).reason === "reviewer-not-authorized" && run({ command: "revoke", item_id: s2, actor: { role: "reviewer", id: "rev-1" }, rationale: "Superseded root cause." }).ok);
  check("audit: both logs verify after the run (admission and reviewer decisions)", A.verifyAudit(adm.log).ok && R.verifyAuthzAudit(audit.log).ok && audit.log.length >= 5);
}

// ── Threat matrix and docs ───────────────────────────────────────────────────
{
  const th = read("tools/intel/contracts/threats.v1.json");
  const nt = th.threats.find((t) => t.id === "T07")?.negative_tests.find((n) => n.id === "NT-T07-a");
  check("threats: NT-T07-a is implemented by this file", nt?.status === "implemented" && nt?.file === "test/intel-reviewer-authz.mjs");
  const doc = fs.readFileSync(path.join(root, "docs/intel/reviewers.md"), "utf8");
  const m = doc.match(/<!-- intel-role-matrix:start -->\n([\s\S]*?)\n<!-- intel-role-matrix:end -->/);
  check("docs: the role matrix in docs/intel/reviewers.md is the one rendered from the contract", m && m[1] === R.roleMatrixMarkdown(C));
  check("docs: every reason code is documented", R.REASONS.every((r) => doc.includes("`" + r + "`")), R.REASONS.filter((r) => !doc.includes("`" + r + "`")));
  check("docs: the exact test command is given", doc.includes("node --no-warnings --import ./test/lib/net-guard.mjs test/intel-reviewer-authz.mjs"));
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/reviewer-authz.mjs"), "utf8");
  check("isolation: reviewer-authz.mjs imports nothing from worker/ and does no I/O", !/from\s+["'][^"']*worker\//.test(src) && !/node:(fs|net|http|child_process)/.test(src) && !/fetch\(/.test(src));
}

// ── The gate refuses an invalid registry (regression) ────────────────────────
{
  const ctx = { command: "approve", at: NOW, actor: { role: "reviewer", id: "eng-1" }, item: item(), digest: dg("c1") };
  const gateFor = (registry, audit = R.createAuthzAudit()) => ({ audit, gate: R.reviewerGate(C, registry, { identities: IDS, environment: ENV, credentialFor: () => CRED, audit }) });
  check("gate: control, a valid registry allows the reviewer", gateFor(REG).gate(ctx).allow === true);
  const bad = {
    "a duplicate id, where the first grant would win": { version: 1, grants: [grant("eng-1", ["engineering-reviewer"]), grant("ENG-1", ["engineering-reviewer"], { revoked_at: "2026-12-10T00:00:00Z" })] },
    "a self-grant": { version: 1, grants: [grant("eng-1", ["engineering-reviewer"], { granted_by: "eng-1" })] },
    "a grant longer than the limit": { version: 1, grants: [grant("eng-1", ["engineering-reviewer"], { expires_at: "2028-01-01T00:00:00Z" })] },
    "an unreadable revoked_at": { version: 1, grants: [grant("eng-1", ["engineering-reviewer"], { revoked_at: "yesterday" })] },
    "no registry": null,
  };
  for (const [name, reg] of Object.entries(bad)) {
    const { gate, audit } = gateFor(reg);
    const d = gate(ctx);
    check(`gate: ${name} refuses every decision, and it is recorded`, !d.allow && d.reason === "registry-invalid" && audit.log.length === 1 && audit.log[0].allow === false && audit.log[0].reason === "registry-invalid" && R.verifyAuthzAudit(audit.log).ok, d);
  }
  const live = JSON.parse(JSON.stringify(REG));
  const { gate } = gateFor(live);
  gate(ctx);
  live.grants[0].revoked_at = "2026-12-19T00:00:00Z";
  check("gate: a grant revoked after the gate was built is refused at once", gate(ctx).reason === "grant-revoked");
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-reviewer-authz checks passed`);
process.exit(nfail ? 1 : 0);
