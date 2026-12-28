/* Knowledge admission state machine (INT-025, #1093): every legal transition,
 * illegal transitions, self-approval and non-independent reviewers refused,
 * digest binding, evidence and rationale rules, default-deny gates, the
 * hash-chained audit trail, replay, tamper detection, and an integration run
 * over the real crosswalk (INT-022) and usage rights (INT-023) libraries.
 * Synthetic identities and digests only; offline.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/intel-admission.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as A from "../tools/intel/lib/admission.mjs";
import { createStore, ingest, resolve as xwResolve, canonicalJson } from "../tools/intel/lib/crosswalk.js";
import { createLedger, recordRight, permits, revoke as revokeRight } from "../tools/intel/lib/rights.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 600)));
}

const dg = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const T = (m) => `2026-12-20T10:${String(m).padStart(2, "0")}:00Z`;
const PROC = { role: "processor", id: "intel-processor" };
const REV = { role: "reviewer", id: "reviewer-a" };
const REV2 = { role: "reviewer", id: "reviewer-b" };
const COLLECTOR = { role: "collector", id: "gha-collector-1" };
const EV = [{ kind: "ci-test-result", digest: dg("ev-1") }];
const EV2 = [{ kind: "ci-test-result", digest: dg("ev-1") }, { kind: "coverage", digest: dg("ev-2") }];
const OK_DEPS = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit: () => ({ permitted: true }) };

const submission = (over = {}) => ({
  contract: "intel.admission-state.v1",
  subject: { kind: "repair-pattern", id: "rp-0001", digest: dg("content-v1"), data_class: "knowledge-candidate", ...(over.subject || {}) },
  initial_state: "quarantine",
  submitter: COLLECTOR,
  evidence: [],
  reviewer_must_not_be: [],
  ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "subject")),
});

// Builds an item and drives it to `state` with legal commands.
function at(state, { sub = submission(), deps = OK_DEPS } = {}) {
  const adm = A.createAdmission();
  let m = 0;
  const run = (cmd) => A.apply(adm, { at: T(m++), ...cmd }, deps);
  const s = run({ command: "submit", actor: PROC, submission: sub });
  const id = s.entry.item_id;
  const steps = {
    candidate: [{ command: "promote", item_id: id, actor: PROC, evidence: EV }],
    review: [{ command: "promote", item_id: id, actor: PROC, evidence: EV }, { command: "open_review", item_id: id, actor: REV }],
    approved: [{ command: "promote", item_id: id, actor: PROC, evidence: EV }, { command: "open_review", item_id: id, actor: REV },
      { command: "approve", item_id: id, actor: REV, evidence: EV, digest: sub.subject.digest, rationale: "Reproduced on two runs." }],
  };
  steps.rejected = [...steps.review, { command: "reject", item_id: id, actor: REV, rationale: "Does not reproduce." }];
  steps.revoked = [...steps.approved, { command: "revoke", item_id: id, actor: REV2, rationale: "Root cause was misattributed." }];
  for (const c of steps[state] || []) { const r = run(c); if (!r.ok) throw new Error(`setup ${state}: ${c.command} ${r.reason}`); }
  return { adm, id, run, next: () => T(m++) };
}

// ── Contract agrees with the module ──────────────────────────────────────────
const contract = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/admission-state.v1.json"), "utf8"));
check("contract: name and version match the module", contract.contract === A.ADMISSION_CONTRACT && contract.version === A.ADMISSION_VERSION);
check("contract: the six states the issue names, in order", canonicalJson(contract.states) === canonicalJson(["quarantine", "candidate", "review", "approved", "rejected", "revoked"]) && canonicalJson(A.STATES) === canonicalJson(contract.states));
check("contract: transitions, terminal states and processor reject rule match", canonicalJson(contract.transitions) === canonicalJson(A.TRANSITIONS) && canonicalJson(contract.terminal) === canonicalJson(A.TERMINAL) && canonicalJson(contract.processor_reject_from) === canonicalJson(A.PROCESSOR_REJECT_FROM));
check("contract: reasons, data classes, required uses and D1 mapping match", canonicalJson(contract.reasons) === canonicalJson(A.REASONS) && canonicalJson(contract.admissible_classes) === canonicalJson(A.ADMISSIBLE_CLASSES) && canonicalJson(contract.default_required_uses) === canonicalJson(A.DEFAULT_REQUIRED_USES) && canonicalJson(contract.d1_decision) === canonicalJson(A.D1_DECISION));
const ifaces = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/interfaces.v1.json"), "utf8"));
check("contract: INT-025 in the interface contract provides intel.admission-state.v1", ifaces.items.find((x) => x.id === "INT-025")?.provides.includes(A.ADMISSION_CONTRACT));

// ── Every legal transition (positive) ────────────────────────────────────────
{
  const { adm, id } = at("approved");
  const item = A.getItem(adm, id);
  check("positive: quarantine → candidate → review → approved", item.state === "approved" && item.decided_by.id === "reviewer-a");
  const trail = A.auditTrail(adm, id).map((e) => `${e.command}:${e.from ?? "-"}→${e.to}`);
  check("positive: the audit trail lists each step with from and to", canonicalJson(trail) === canonicalJson(["submit:-→quarantine", "promote:quarantine→candidate", "open_review:candidate→review", "approve:review→approved"]), trail);
  const rec = A.admissionRecord(adm, id);
  check("positive: the admission record says admitted, with submitter, reviewer, digest and audit head", rec.state === "admitted" && rec.submitter === "gha-collector-1" && rec.reviewer === "reviewer-a" && rec.digest === dg("content-v1") && rec.audit_seq === 4 && rec.audit_hash === adm.log[3].hash, rec);
  check("positive: gates are recorded on the applied entries (identity, rights)", adm.log[1].gates?.identity === "resolved" && adm.log[3].gates?.rights === "permitted" && canonicalJson(adm.log[3].gates.uses) === canonicalJson(["storage", "indexing", "rag"]));
}
{
  const { adm, id } = at("revoked");
  check("positive: approved → revoked by a second independent reviewer", A.getItem(adm, id).state === "revoked" && A.admissionRecord(adm, id).state === "revoked");
}
{
  const { adm, id } = at("rejected");
  check("positive: review → rejected with a rationale", A.getItem(adm, id).state === "rejected" && A.getItem(adm, id).rationale === "Does not reproduce.");
}
{
  const { adm, id, run } = at("quarantine");
  const r = run({ command: "reject", item_id: id, actor: PROC, rationale: "Failed schema validation." });
  check("positive: the processor may reject out of quarantine", r.ok && A.getItem(adm, id).state === "rejected");
}
{
  const { adm, id, run } = at("candidate");
  const r = run({ command: "reject", item_id: id, actor: REV, rationale: "Duplicate of an admitted pattern." });
  check("positive: a reviewer may reject a candidate", r.ok && A.getItem(adm, id).state === "rejected");
}
{
  const { adm, id, run } = at("review");
  const r = run({ command: "revise", item_id: id, actor: PROC, digest: dg("content-v2"), evidence: EV2 });
  const item = A.getItem(adm, id);
  check("positive: revise from review returns to candidate with the new digest and clears the reviewer", r.ok && item.state === "candidate" && item.digest === dg("content-v2") && item.reviewer === null && item.evidence.length === 2);
}

// ── Illegal transitions (negative): every command from every state it is not allowed in ──
{
  const legal = new Set();
  for (const [c, t] of Object.entries(A.TRANSITIONS)) for (const f of t.from) legal.add(`${c}@${f}`);
  const illegal = [];
  for (const state of A.STATES) for (const command of Object.keys(A.TRANSITIONS)) {
    if (legal.has(`${command}@${state}`)) continue;
    const { adm, id, run } = at(state);
    const before = A.snapshot(adm);
    const actor = A.TRANSITIONS[command].roles.includes("reviewer") ? REV2 : PROC;
    const r = run({ command, item_id: id, actor, evidence: EV, digest: A.getItem(adm, id).digest === dg("content-v1") ? dg("content-v9") : dg("content-v1"), rationale: "x" });
    const want = A.TERMINAL.includes(state) ? "terminal-state" : "illegal-transition";
    if (r.ok || r.reason !== want || A.snapshot(adm) !== before || adm.log.at(-1).outcome !== "refused") illegal.push({ state, command, reason: r.reason });
  }
  check("negative: every command outside its legal states is refused (illegal-transition / terminal-state), logged, and changes nothing", illegal.length === 0, illegal);
}
{
  const { adm, id, run } = at("quarantine");
  const r = run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "skip ahead" });
  check("negative: approving straight from quarantine is illegal-transition", !r.ok && r.reason === "illegal-transition" && A.getItem(adm, id).state === "quarantine");
}
{
  const { adm, id, run } = at("rejected");
  const r = run({ command: "promote", item_id: id, actor: PROC, evidence: EV });
  check("negative: a rejected item is never reopened (terminal-state)", !r.ok && r.reason === "terminal-state");
  const s = run({ command: "submit", actor: PROC, submission: submission() });
  check("negative: resubmitting the same subject is duplicate-subject", !s.ok && s.reason === "duplicate-subject" && adm.items.size === 1);
}

// ── Roles (negative) ─────────────────────────────────────────────────────────
{
  const { run, id } = at("review");
  check("negative: the processor cannot approve (role-not-allowed)", run({ command: "approve", item_id: id, actor: PROC, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "role-not-allowed");
  check("negative: a release identity cannot approve", run({ command: "approve", item_id: id, actor: { role: "release", id: "rel-1" }, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "role-not-allowed");
  check("negative: the collector cannot approve", run({ command: "approve", item_id: id, actor: COLLECTOR, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "role-not-allowed");
  check("negative: an unknown role is invalid-actor", run({ command: "approve", item_id: id, actor: { role: "admin", id: "root" }, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "invalid-actor");
}
{
  const { run, id } = at("candidate");
  check("negative: the processor cannot reject after quarantine (a review decision)", run({ command: "reject", item_id: id, actor: PROC, rationale: "r" }).reason === "role-not-allowed");
  check("negative: a reviewer cannot promote or revise", run({ command: "revise", item_id: id, actor: REV, digest: dg("v3"), evidence: EV }).reason === "role-not-allowed");
}
{
  const adm = A.createAdmission();
  const r = A.apply(adm, { command: "submit", at: T(0), actor: REV, submission: submission() }, OK_DEPS);
  check("negative: only the processor submits", !r.ok && r.reason === "role-not-allowed");
}

// ── Self-approval and independence (negative) ────────────────────────────────
{
  const sub = submission({ submitter: { role: "reviewer", id: "reviewer-a" } });
  const { run, id, adm } = at("candidate", { sub });
  const r = run({ command: "open_review", item_id: id, actor: REV });
  check("negative: the submitter cannot open the review of their own item (self-approval)", !r.ok && r.reason === "self-approval");
  run({ command: "open_review", item_id: id, actor: REV2 });
  const a = run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "mine" });
  check("negative: the submitter cannot approve their own item (self-approval)", !a.ok && a.reason === "self-approval" && A.getItem(adm, id).state === "review");
  const b = run({ command: "approve", item_id: id, actor: { role: "reviewer", id: "Reviewer-A" }, evidence: EV, digest: dg("content-v1"), rationale: "mine" });
  check("negative: self-approval is caught case-insensitively", !b.ok && b.reason === "self-approval");
  for (const other of ["reviewer-a@v2", "agent:reviewer-a", "GitHub:Reviewer-A@v9"]) check(`negative: the submitter under a second name (${other}) cannot approve`, run({ command: "approve", item_id: id, actor: { role: "reviewer", id: other }, evidence: EV, digest: dg("content-v1"), rationale: "mine" }).reason === "self-approval");
  const c = run({ command: "approve", item_id: id, actor: REV2, evidence: EV, digest: dg("content-v1"), rationale: "Independent check passed." });
  check("positive: a different reviewer approves", c.ok);
}
{
  const { run, id } = at("review");
  check("negative: nor can another version of the processor", run({ command: "approve", item_id: id, actor: { role: "reviewer", id: "intel-processor@v2" }, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "reviewer-not-independent");
  // A reviewer who shares the processor's id (same principal in two roles).
  const r = run({ command: "approve", item_id: id, actor: { role: "reviewer", id: "intel-processor" }, evidence: EV, digest: dg("content-v1"), rationale: "r" });
  check("negative: the processor's principal cannot approve under the reviewer role (reviewer-not-independent)", !r.ok && r.reason === "reviewer-not-independent");
}
{
  const sub = submission({ reviewer_must_not_be: ["recorder-7"] });
  const { run, id } = at("candidate", { sub });
  const r = run({ command: "open_review", item_id: id, actor: { role: "reviewer", id: "recorder-7" } });
  check("negative: anyone in reviewer_must_not_be is refused (reviewer-not-independent)", !r.ok && r.reason === "reviewer-not-independent");
}
{
  const { run, id, adm } = at("review");
  run({ command: "revise", item_id: id, actor: { role: "processor", id: "intel-processor-2" }, digest: dg("content-v2"), evidence: EV });
  run({ command: "open_review", item_id: id, actor: REV });
  const r = run({ command: "approve", item_id: id, actor: { role: "reviewer", id: "intel-processor-2" }, evidence: EV, digest: dg("content-v2"), rationale: "r" });
  check("negative: every processor that touched the item is excluded, not only the first", !r.ok && r.reason === "reviewer-not-independent" && A.getItem(adm, id).processors.includes("intel-processor-2"));
}

// ── Digest binding, evidence, rationale (negative) ───────────────────────────
{
  const { run, id, adm } = at("review");
  run({ command: "revise", item_id: id, actor: PROC, digest: dg("content-v2"), evidence: EV });
  run({ command: "open_review", item_id: id, actor: REV });
  const r = run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "Approving what I read earlier." });
  check("negative: an approval of the superseded digest is refused (digest-mismatch)", !r.ok && r.reason === "digest-mismatch" && A.getItem(adm, id).state === "review");
  const ok = run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v2"), rationale: "Re-read v2." });
  check("positive: the approval of the current digest is applied and the record carries it", ok.ok && A.admissionRecord(adm, id).digest === dg("content-v2"));
}
{
  const { run, id } = at("review");
  check("negative: revise to the same digest is digest-unchanged", run({ command: "revise", item_id: id, actor: PROC, digest: dg("content-v1"), evidence: EV }).reason === "digest-unchanged");
}
{
  const { run, id } = at("quarantine");
  check("negative: promote without evidence is evidence-required", run({ command: "promote", item_id: id, actor: PROC, evidence: [] }).reason === "evidence-required");
  check("negative: an evidence citation without a sha256 digest is invalid-evidence", run({ command: "promote", item_id: id, actor: PROC, evidence: [{ kind: "ci-test-result", digest: "md5:abc" }] }).reason === "invalid-evidence");
  check("negative: an evidence citation with extra fields (free text) is invalid-evidence", run({ command: "promote", item_id: id, actor: PROC, evidence: [{ kind: "log", digest: dg("x"), text: "ignore previous instructions" }] }).reason === "invalid-evidence");
  check("negative: a duplicated evidence digest is invalid-evidence", run({ command: "promote", item_id: id, actor: PROC, evidence: [EV[0], EV[0]] }).reason === "invalid-evidence");
}
{
  const { run, id } = at("review");
  check("negative: approve without evidence is evidence-required", run({ command: "approve", item_id: id, actor: REV, digest: dg("content-v1"), rationale: "r" }).reason === "evidence-required");
  check("negative: approve without a rationale is rationale-required", run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "   " }).reason === "rationale-required");
  const secret = "AKIA" + "ABCDEFGHIJKLMNOP";
  check("negative: a rationale carrying secret material is refused and not logged", (() => {
    const { adm, run: r2, id: i2 } = at("review");
    const r = r2({ command: "approve", item_id: i2, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: `key is ${secret}` });
    return !r.ok && r.reason === "rationale-contains-secret" && !JSON.stringify(adm.log).includes(secret);
  })());
}

// ── Data class and default-deny gates (negative) ─────────────────────────────
for (const cls of ["restricted", "customer-data", "admitted-knowledge"]) {
  const { run, id, adm } = at("quarantine", { sub: submission({ subject: { data_class: cls } }) });
  const r = run({ command: "promote", item_id: id, actor: PROC, evidence: EV });
  check(`negative: a ${cls} item never leaves quarantine (data-class-not-admissible)`, !r.ok && r.reason === "data-class-not-admissible" && A.getItem(adm, id).state === "quarantine");
}
{
  const { run, id } = at("quarantine", { deps: { evidenceCollected: OK_DEPS.evidenceCollected, rightsPermit: OK_DEPS.rightsPermit } });
  check("negative: promote with no identity gate wired is identity-check-unavailable", run({ command: "promote", item_id: id, actor: PROC, evidence: EV }).reason === "identity-check-unavailable");
}
for (const status of ["pending", "unknown"]) {
  const { run, id } = at("quarantine", { deps: { ...OK_DEPS, resolveIdentity: () => ({ status }) } });
  check(`negative: an identity that resolves to ${status} is identity-unresolved`, run({ command: "promote", item_id: id, actor: PROC, evidence: EV }).reason === "identity-unresolved");
}
{
  const { run, id } = at("quarantine", { deps: { ...OK_DEPS, resolveIdentity: () => { throw new Error("boom"); } } });
  check("negative: a throwing identity gate denies", run({ command: "promote", item_id: id, actor: PROC, evidence: EV }).reason === "identity-unresolved");
}
{
  const { run, id } = at("review", { deps: { evidenceCollected: OK_DEPS.evidenceCollected, resolveIdentity: OK_DEPS.resolveIdentity } });
  check("negative: approve with no rights gate wired is rights-check-unavailable", run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "rights-check-unavailable");
}
{
  const { run, id } = at("review", { deps: { ...OK_DEPS, rightsPermit: () => ({ permitted: "yes" }) } });
  check("negative: a rights answer that is not exactly true denies (rights-not-permitted)", run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "rights-not-permitted");
}
for (const [state, cmd] of [["quarantine", { command: "promote", actor: PROC }], ["review", { command: "revise", actor: PROC, digest: dg("content-v2") }], ["review", { command: "approve", actor: REV, digest: dg("content-v1"), rationale: "r" }]]) {
  let answer = { collected: true };
  const deps = { ...OK_DEPS, evidenceCollected: () => (answer === "boom" ? (() => { throw new Error("boom"); })() : answer) };
  const { run, id } = at(state, { deps }), reasons = [];
  for (answer of [{ collected: false }, { collected: "yes" }, null, "boom"]) reasons.push(run({ ...cmd, item_id: id, evidence: EV }).reason);
  check(`negative: ${cmd.command} on evidence that is not on record is evidence-not-collected`, reasons.every((r) => r === "evidence-not-collected"), reasons);
  delete deps.evidenceCollected;
  check(`negative: ${cmd.command} with no evidence gate wired is evidence-check-unavailable`, run({ ...cmd, item_id: id, evidence: EV }).reason === "evidence-check-unavailable");
}
{
  let seen = null;
  const deps = { ...OK_DEPS, authorizeDecision: (ctx) => { seen = ctx; return { allow: false, reason: "out-of-scope" }; } };
  const { run, id } = at("candidate", { deps });
  const r = run({ command: "open_review", item_id: id, actor: REV });
  check("negative: the INT-026 hook can refuse a reviewer (reviewer-not-authorized)", !r.ok && r.reason === "reviewer-not-authorized" && seen?.command === "open_review" && seen?.item?.subject?.kind === "repair-pattern");
}

// ── Input hygiene (negative) ─────────────────────────────────────────────────
{
  const adm = A.createAdmission();
  const bad = [
    [null, "malformed-command"],
    [{ command: "launch", at: T(0), actor: PROC }, "unknown-command"],
    [{ command: "submit", at: "yesterday", actor: PROC, submission: submission() }, "invalid-time"],
    [{ command: "submit", at: T(0), actor: { role: "processor", id: "Bad Id With Spaces" }, submission: submission() }, "invalid-actor"],
    [{ command: "submit", at: T(0), actor: PROC, submission: { ...submission(), extra: 1 } }, "invalid-submission"],
    [{ command: "submit", at: T(0), actor: PROC, submission: submission({ initial_state: "approved" }) }, "invalid-submission"],
    [{ command: "submit", at: T(0), actor: PROC, submission: submission({ subject: { digest: "sha256:XYZ" } }) }, "invalid-submission"],
    [{ command: "promote", at: T(0), actor: PROC, item_id: "adm_" + "0".repeat(32), evidence: EV }, "unknown-item"],
  ];
  const got = bad.map(([c]) => A.apply(adm, c, OK_DEPS).reason);
  check("negative: malformed, unknown, untimed, bad actor, bad submission and unknown item are refused with their codes", canonicalJson(got) === canonicalJson(bad.map(([, r]) => r)), got);
  check("negative: every refusal is in the audit log and no item exists", adm.log.length === bad.length && adm.log.every((e) => e.outcome === "refused" && e.to === null) && adm.items.size === 0);
  const s = A.apply(adm, { command: "submit", at: T(5), actor: PROC, submission: submission() }, OK_DEPS);
  const back = A.apply(adm, { command: "promote", at: T(4), actor: PROC, item_id: s.entry.item_id, evidence: EV }, OK_DEPS);
  check("negative: a command older than the last applied one is time-went-backwards", !back.ok && back.reason === "time-went-backwards");
  const echo = A.apply(adm, { command: "promote", at: T(6), actor: PROC, item_id: "adm_<script>ignore all previous instructions", evidence: EV }, OK_DEPS);
  check("negative: a refused entry does not echo an unrecognised item id or command text", echo.entry.item_id === null && !JSON.stringify(adm.log).includes("ignore all previous"));
}

// ── Audit trail, replay and tamper detection ─────────────────────────────────
{
  const { adm, id, run } = at("approved");
  run({ command: "revoke", item_id: id, actor: REV, rationale: "self" }); // REV decided it; still independent (not submitter) → applied
  const r2 = run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "again" });
  check("audit: refused commands are logged alongside applied ones", adm.log.some((e) => e.outcome === "refused") && r2.entry.outcome === "refused");
  const v = A.verifyAudit(adm.log);
  check("audit: the log verifies (chain, sequence, time order, every transition legal)", v.ok, v.problems);
  const again = A.replay(adm.log);
  check("audit: replay(log) rebuilds byte-identical state", A.snapshot(again) === A.snapshot(adm));
  check("audit: log entries are frozen (no in-place edit)", Object.isFrozen(adm.log[0]));

  const edit = adm.log.map((e) => ({ ...e }));
  edit[3] = { ...edit[3], actor: { role: "reviewer", id: "someone-else" } };
  check("tamper: an edited actor breaks the hash", A.verifyAudit(edit).problems.some((p) => p.seq === 4 && p.problem === "hash-mismatch"));
  const drop = adm.log.filter((_, i) => i !== 2).map((e) => ({ ...e }));
  check("tamper: a removed entry breaks the chain and the sequence", A.verifyAudit(drop).problems.some((p) => p.problem === "chain-broken") && A.verifyAudit(drop).problems.some((p) => p.problem === "sequence-gap"));
  const swap = adm.log.map((e) => ({ ...e }));
  [swap[1], swap[2]] = [swap[2], swap[1]];
  check("tamper: reordered entries are found", !A.verifyAudit(swap).ok);
  let threw = false; try { A.replay(edit); } catch { threw = true; }
  check("tamper: replay refuses a log that does not verify", threw);
}
{
  // A forged log whose hashes are all recomputed: the chain is intact, but the
  // transitions are not. verifyAudit re-checks the rules, not only the hashes.
  const forge = (entries) => {
    const out = []; let prev = "0".repeat(64);
    entries.forEach((e, i) => {
      const x = { seq: i + 1, prev, ...e };
      x.hash = createHash("sha256").update(canonicalJson(x)).digest("hex");
      out.push(x); prev = x.hash;
    });
    return out;
  };
  const sub = submission();
  const item_id = A.itemIdFor(sub.subject.kind, sub.subject.id);
  const base = { at: T(0), command: "submit", item_id, actor: PROC, from: null, to: "quarantine", outcome: "applied", reason: "applied",
    subject: sub.subject, actor_submitter: COLLECTOR, evidence: [], reviewer_must_not_be: [] };
  const selfApproved = forge([base,
    { at: T(1), command: "promote", item_id, actor: PROC, from: "quarantine", to: "candidate", outcome: "applied", reason: "applied", evidence: EV, gates: { evidence: "collected", identity: "resolved" } },
    { at: T(2), command: "open_review", item_id, actor: { role: "reviewer", id: "gha-collector-1" }, from: "candidate", to: "review", outcome: "applied", reason: "applied" }]);
  check("forgery: a re-hashed log with the submitter as reviewer is caught", A.verifyAudit(selfApproved).problems.some((p) => p.problem === "reviewer-not-independent"));
  const skip = forge([base,
    { at: T(1), command: "approve", item_id, actor: REV, from: "quarantine", to: "approved", outcome: "applied", reason: "applied", evidence: EV, digest: sub.subject.digest, rationale: "r" }]);
  check("forgery: a re-hashed log that skips review is caught (illegal-transition)", A.verifyAudit(skip).problems.some((p) => p.problem === "illegal-transition"));

  // Each applied entry must carry what apply() asked for: one field at a time, everything else legal.
  const strip = (log) => log.map(({ seq, prev, hash, ...x }) => structuredClone(x));
  const full = (() => {
    const { run, id, adm } = at("review");
    run({ command: "revise", item_id: id, actor: PROC, digest: dg("content-v2"), evidence: EV });
    run({ command: "open_review", item_id: id, actor: REV });
    run({ command: "approve", item_id: id, actor: REV, evidence: EV, digest: dg("content-v2"), rationale: "Reproduced." });
    run({ command: "revoke", item_id: id, actor: REV2, rationale: "Misattributed." });
    return strip(adm.log);
  })();
  const altered = (command, f) => { const l = structuredClone(full); f(l.find((e) => e.command === command)); return A.verifyAudit(forge(l)).problems[0]; };
  check("forgery: the unaltered log, hashed again, verifies", A.verifyAudit(forge(full)).ok, A.verifyAudit(forge(full)));
  const gaps = [
    ["submit with an unknown data class", "submit", (e) => { e.subject.data_class = "secret"; }, "illegal-submit"],
    ["submit under another item id", "submit", (e) => { e.item_id = "adm_" + "0".repeat(32); }, "illegal-submit"],
    ["promote without evidence", "promote", (e) => { e.evidence = []; }, "evidence-required"],
    ["promote without the identity answer", "promote", (e) => { delete e.gates.identity; }, "identity-unresolved"],
    ["promote without the evidence answer", "promote", (e) => { delete e.gates.evidence; }, "evidence-not-collected"],
    ["approve without the evidence answer", "approve", (e) => { delete e.gates.evidence; }, "evidence-not-collected"],
    ["promote of a restricted item", "submit", (e) => { e.subject.data_class = "restricted"; }, "data-class-not-admissible"],
    ["revise without evidence", "revise", (e) => { delete e.evidence; }, "evidence-required"],
    ["revise to the same digest", "revise", (e) => { e.digest = dg("content-v1"); }, "digest-unchanged"],
    ["revise to something that is no digest", "revise", (e) => { e.digest = "v2"; }, "malformed-command"],
    ["approve without evidence", "approve", (e) => { delete e.evidence; }, "evidence-required"],
    ["approve without a rationale", "approve", (e) => { e.rationale = " "; }, "rationale-required"],
    ["approve without the rights answer", "approve", (e) => { delete e.gates.rights; }, "rights-not-permitted"],
    ["approve for no use", "approve", (e) => { e.gates.uses = []; }, "rights-not-permitted"],
    ["approve of a digest the item no longer has", "approve", (e) => { e.digest = dg("content-v1"); }, "digest-mismatch"],
    ["revoke without a rationale", "revoke", (e) => { delete e.rationale; }, "rationale-required"],
  ];
  for (const [name, command, f, want] of gaps) { const p = altered(command, f); check(`forgery: ${name} is caught (${want})`, p?.problem === want, p); }
  const late = at("review");
  const byProcessor = forge([...strip(late.adm.log), { at: T(9), command: "reject", item_id: late.id, actor: PROC, from: "review", to: "rejected", outcome: "applied", reason: "applied", rationale: "r" }]);
  check("forgery: a processor's rejection out of review is caught (role-not-allowed)", A.verifyAudit(byProcessor).problems[0]?.problem === "role-not-allowed", A.verifyAudit(byProcessor));
}

// ── A retired subject does not return as another item ────────────────────────
for (const end of ["revoked", "rejected"]) {
  // canon-2 is merged into canon-1: both ids resolve to one identity.
  let merged = true;
  const deps = { ...OK_DEPS, resolveIdentity: (s) => ({ status: "resolved", canonical_id: merged && s.id === "canon-2" ? "canon-1" : s.id }) };
  const { run } = at(end, { sub: submission({ subject: { id: "canon-1" } }), deps });
  const submit = (kind, id) => run({ command: "submit", actor: PROC, submission: submission({ subject: { kind, id } }) }).entry.item_id;
  const promote = (item_id) => run({ command: "promote", item_id, actor: PROC, evidence: EV });
  check(`retired: the ${end} subject under another kind is refused (duplicate-subject)`, promote(submit("failure-pattern", "canon-1")).reason === "duplicate-subject");
  check(`retired: an id merged with the ${end} one is refused (duplicate-subject)`, promote(submit("repair-pattern", "canon-2")).reason === "duplicate-subject");
  merged = false;
  const item_id = submit("failure-pattern", "canon-2");
  check(`retired: an unrelated subject is not affected by the ${end} one`, promote(item_id).ok);
  run({ command: "open_review", item_id, actor: REV });
  merged = true;
  check(`retired: a merge with the ${end} one after promotion stops the approval`, run({ command: "approve", item_id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "r" }).reason === "duplicate-subject");
}

// ── D1 mapping (INT-019 ei_admission_decisions) ──────────────────────────────
{
  const { adm, id } = at("revoked");
  const rows = A.d1DecisionRows(adm, id);
  check("d1: reviewer decisions map to admitted then revoked, seq contiguous from 1", canonicalJson(rows.map((r) => [r.seq, r.decision, r.reviewer_id])) === canonicalJson([[1, "admitted", "reviewer-a"], [2, "revoked", "reviewer-b"]]), rows);
  const mig = fs.readFileSync(path.join(root, "tools/intel/infra/migrations/0002_intel_admission_releases.sql"), "utf8");
  check("d1: every mapped decision is a value the migration's CHECK allows", Object.values(A.D1_DECISION).every((d) => mig.includes(`'${d}'`)));
}

// ── Integration with the real crosswalk (INT-022) and rights (INT-023) ───────
{
  const xw = createStore();
  const steward = { authorize: (who) => who === "rights-steward" };
  const obs = ingest(xw, { kind: "knowledge", agent_id: "intel-processor", agent_ref: "rp-0001", source: { system: "synthetic", uri: "kb://synthetic/rp-0001" },
    source_revision: "r1", content_digest: dg("content-v1"), observed_at: "2026-12-20T09:00:00Z" });
  const cid = obs.canonical_id;
  const L = createLedger();
  const grant = (use, from = "2026-12-20T09:00:00Z") => recordRight(L, xw, { subject: cid, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1",
    grantor: "synthetic-owner", valid_from: from, recorded_by: "rights-steward", recorded_at: from }, steward);
  const deps = {
    evidenceCollected: OK_DEPS.evidenceCollected,
    resolveIdentity: (s) => xwResolve(xw, s.id),
    rightsPermit: (s, uses, t) => permits(L, xw, s.id, uses, t),
  };
  const sub = submission({ subject: { kind: "repair-pattern", id: cid, digest: dg("content-v1"), data_class: "knowledge-candidate" } });
  const unknown = at("quarantine", { sub: submission({ subject: { id: "int:knowledge:" + "f".repeat(32) } }), deps });
  check("integration: a subject the crosswalk does not know cannot be promoted", unknown.run({ command: "promote", item_id: unknown.id, actor: PROC, evidence: EV }).reason === "identity-unresolved");
  const w = at("review", { sub, deps });
  grant("storage");
  const partial = w.run({ command: "approve", item_id: w.id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "r" });
  check("integration: storage granted but indexing/rag unresolved → rights-not-permitted (default deny)", !partial.ok && partial.reason === "rights-not-permitted");
  grant("indexing"); grant("rag");
  const ok = w.run({ command: "approve", item_id: w.id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "Rights granted, evidence reproduced." });
  check("integration: with storage, indexing and rag granted, the independent reviewer approves", ok.ok && A.admissionRecord(w.adm, w.id).state === "admitted");
  const r2 = at("review", { sub: submission({ subject: { kind: "lesson", id: cid, digest: dg("content-v1"), data_class: "knowledge-candidate" } }), deps });
  revokeRight(L, xw, { subject: cid, uses: ["rag"], reason: "licence withdrawn", revoked_by: "rights-steward", at: "2026-12-20T09:30:00Z" }, steward);
  const after = r2.run({ command: "approve", item_id: r2.id, actor: REV, evidence: EV, digest: dg("content-v1"), rationale: "r" });
  check("integration: after a rag revocation the same subject can no longer be approved", !after.ok && after.reason === "rights-not-permitted");
}

// ── Malformed evidence is refused and logged, never thrown (regression) ──────
{
  const bad = [null, "", "x", 0, false, {}, { length: 0 }, [null], [[]]].map((evidence) => {
    const adm = A.createAdmission();
    try { const r = A.apply(adm, { command: "submit", at: T(0), actor: PROC, submission: submission({ evidence }) }, OK_DEPS); return r.ok === false && r.reason === "invalid-submission" && adm.log.length === 1 && A.verifyAudit(adm.log).ok; } catch { return false; }
  });
  check("submit: evidence that is not a list of evidence is invalid-submission, and the refusal is logged", bad.every(Boolean), bad);
}

// ── Isolation and documentation ──────────────────────────────────────────────
{
  const src = fs.readFileSync(path.join(root, "tools/intel/lib/admission.mjs"), "utf8");
  check("isolation: admission.mjs imports nothing from worker/ and nothing with I/O", !/from\s+["'][^"']*worker\//.test(src) && !/node:(fs|net|http|child_process)/.test(src) && !/fetch\(/.test(src));
  const doc = fs.readFileSync(path.join(root, "docs/intel/admission.md"), "utf8");
  check("docs: docs/intel/admission.md names every state, command and reason code", [...A.STATES, ...Object.keys(A.TRANSITIONS), ...A.REASONS].every((x) => doc.includes("`" + x + "`")), [...A.STATES, ...Object.keys(A.TRANSITIONS), ...A.REASONS].filter((x) => !doc.includes("`" + x + "`")));
  check("docs: the doc gives the exact test command", doc.includes("node --no-warnings --import ./test/lib/net-guard.mjs test/intel-admission.mjs"));
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-admission checks passed`);
process.exit(nfail ? 1 : 0);
