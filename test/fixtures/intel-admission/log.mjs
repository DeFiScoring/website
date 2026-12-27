// Synthetic INT-025 logs, written by the real state machine. Invented people.
import { apply, createAdmission } from "../../../tools/intel/lib/admission.mjs";

/**
 * The log that the real INT-025 state machine writes for some submissions, with
 * the evidence, identity and rights gates open. items: [{ submission, reviewer?, until? }],
 * until: "quarantine" | "candidate" | "review" | "approved" | "rejected" | "revoked".
 * A step the state machine refuses is in the log as refused, and the item stays where it was.
 */
export function admissionLog(items) {
  const adm = createAdmission();
  const open = { evidenceCollected: () => ({ collected: true }), resolveIdentity: () => ({ status: "resolved" }), rightsPermit: () => ({ permitted: true }) };
  const ev = [{ kind: "ci-artifact", digest: "sha256:" + "e".repeat(64) }], why = "Synthetic decision.";
  let n = 0;
  const run = (cmd) => apply(adm, { at: new Date(Date.UTC(2026, 11, 20) + ++n * 1000).toISOString(), ...cmd }, open);
  for (const { submission, reviewer = "knowledge-reviewer", until = "approved" } of items) {
    const item_id = run({ command: "submit", actor: { role: "processor", id: "intel-processor" }, submission }).entry.item_id;
    const by = { item_id, actor: { role: "reviewer", id: reviewer } };
    const steps = [["candidate", { ...by, command: "promote", actor: { role: "processor", id: "intel-processor" }, evidence: ev }], ["review", { ...by, command: "open_review" }],
      until === "rejected" ? ["rejected", { ...by, command: "reject", rationale: why }] : ["approved", { ...by, command: "approve", digest: submission.subject.digest, evidence: ev, rationale: why }],
      ["revoked", { ...by, command: "revoke", actor: { role: "reviewer", id: "second-reviewer" }, rationale: why }]];
    if (until !== "quarantine") for (const [state, cmd] of steps) { run(cmd); if (state === until) break; }
  }
  const log = adm.log.map((e) => ({ ...e }));
  return { log, head: log.length ? { length: log.length, head: log.at(-1).hash } : null };
}
