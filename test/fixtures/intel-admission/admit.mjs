// One synthetic item taken through the real INT-022, INT-023, INT-025 and INT-026
// code on the real intel migrations (tools/intel/lib/knowledge.mjs). Invented people.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { D1 } from "../../d1.mjs";
import { apply, createAdmission } from "../../../tools/intel/lib/admission.mjs";
import { createKnowledge } from "../../../tools/intel/lib/knowledge.mjs";
import { observationOf } from "../../../tools/intel/memory/admissions.mjs";

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../tools/intel/infra/migrations");
const day = (n) => new Date(Date.now() + n * 86400_000).toISOString();
const PEOPLE = { "reviewer-a": { roles: ["engineering-reviewer"] }, "reviewer-b": { roles: ["revocation-reviewer"] }, "steward-s": { roles: [], duties: ["rights-steward"] } };
const who = (id) => ({ id, key_id: `key-${id}`, issued_at: day(-1) });

/**
 * The log that the real INT-025 state machine writes for some submissions, with
 * the identity and rights gates open. items: [{ submission, reviewer?, until? }],
 * until: "quarantine" | "candidate" | "review" | "approved" | "rejected" | "revoked".
 * A step the state machine refuses is in the log as refused, and the item stays where it was.
 */
export function admissionLog(items) {
  const adm = createAdmission();
  const open = { resolveIdentity: () => ({ status: "resolved" }), rightsPermit: () => ({ permitted: true }) };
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

/** reviewers: more people with a grant to review, such as somebody who must be refused. */
export function admissionSystem(reviewers = []) {
  const grant = (id, g) => ({ id, ...g, granted_by: "owner-designate", granted_at: day(-1), expires_at: day(20) });
  const people = { ...PEOPLE, ...Object.fromEntries(reviewers.map((id) => [id, { roles: ["engineering-reviewer"] }])) };
  const k = createKnowledge({ db: new D1(migrations), environment: "intel-local", registry: { version: 1, grants: Object.entries(people).map(([id, g]) => grant(id, g)) } });
  const evidence = [{ kind: "ci-artifact", digest: "sha256:" + createHash("sha256").update("synthetic evidence").digest("hex") }];
  return {
    k,
    /** Runs the steps in order. Returns { item_id } or the step that was refused and why. */
    async admit(record, submission, { reviewer = "reviewer-a" } = {}) {
      const seen = await k.observe(observationOf(record, { agent_id: "intel-processor", observed_at: day(-0.5) }));
      const sub = await k.submit("intel-processor", { command: "submit", submission });
      if (!sub.ok) return { step: "submit", reason: sub.reason };
      const item_id = sub.item.item_id, id = submission.subject.id;
      const right = (use) => ({ command: "record_right", subject: id, use, state: "granted", source: "internal_authored", licence_ref: "INTERNAL-SYN-1", grantor: "synthetic-owner", valid_from: day(-0.4) });
      const steps = [
        ["promote", () => k.submit("intel-processor", { command: "promote", item_id, evidence: submission.evidence.length ? submission.evidence : evidence })],
        ...["storage", "indexing", "rag"].map((use) => [`right ${use}`, () => k.decide(who("steward-s"), right(use))]),
        ["open_review", () => k.decide(who(reviewer), { command: "open_review", item_id })],
        ["approve", () => k.decide(who(reviewer), { command: "approve", item_id, digest: submission.subject.digest, evidence, rationale: "Synthetic review." })],
      ];
      for (const [step, run] of steps) { const r = await run(); if (!r.ok) return { step, reason: r.reason, item_id, seen }; }
      return { item_id, seen };
    },
    revoke: (item_id) => k.decide(who("reviewer-b"), { command: "revoke", item_id, rationale: "Synthetic revocation." }),
    /** What admissionsFrom() takes: the stored log and its head. */
    async admission() { const { log } = (await k.load()).adm; return { log: log.map((e) => ({ ...e })), head: log.length ? { length: log.length, head: log.at(-1).hash } : null }; },
  };
}
