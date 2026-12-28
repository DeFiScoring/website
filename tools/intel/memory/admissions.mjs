/* The bridge between engineering memory and INT-025 admission (#1107, #1109).
 *
 * Internal engineering-intelligence tooling only. Pure: no I/O, no clock.
 *
 *   observationOf()        what the processor observes, so that INT-022 gives a
 *                          repair pattern or a rejected solution an identity
 *   rejectionSubmission()  a rejected solution, handed to INT-025 in quarantine
 *                          (repair patterns: admissionSubmission())
 *   admissionsFrom()       the admission records the readers here accept, taken
 *                          from the real admission log and never from a caller
 *
 * Nothing here admits anything. A decision is a person's, made with
 * lib/knowledge.mjs.
 */
import { ADMISSION_CONTRACT, admissionRecord, replay } from "../lib/admission.mjs";
import { checkedSubmission } from "../lib/repair-patterns.mjs";
import { contentDigest, subjectIdFor, validateRejected, KNOWLEDGE_STATE } from "./negative-knowledge.mjs";

export const REJECTION_KIND = "rejected-solution";

/** An INT-022 observation of one record. Its identity is subjectIdFor(record), whoever observes it. */
export const observationOf = (record, { agent_id, observed_at }) => {
  const digest = typeof record.digest === "string" ? `sha256:${record.digest}` : contentDigest(record);
  return { kind: "knowledge", agent_id, agent_ref: record.id, source: { system: record.schema, uri: record.id }, source_revision: digest, content_digest: digest, observed_at };
};

/** { ok: true, submission } or { ok: false, codes }. Whoever recorded the rejection may not review it. */
export function rejectionSubmission(record, { submitter } = {}) {
  if (validateRejected(record).length) return { ok: false, codes: ["record_invalid"] };
  if (submitter === undefined || submitter === null) return { ok: false, codes: ["submitter_missing"] };
  return checkedSubmission({ kind: REJECTION_KIND, id: subjectIdFor(record), digest: contentDigest(record), data_class: KNOWLEDGE_STATE }, submitter, [record.provenance.recorded_by]);
}

/**
 * log:    the INT-025 log. It is replayed, so an edited or forged one gives nothing.
 * head:   { length, head } of the log as recorded elsewhere (a release manifest
 *         has it as admission_log). A log cannot show that its end was cut off,
 *         and the end is where a revocation would be. Without it `head_checked` is false.
 * notice: noticeView() of a verified INT-029 notice. What it names counts as revoked.
 */
export function admissionsFrom({ log, head = null, notice = null }) {
  let adm;
  try { adm = replay(log); } catch { return { ok: false, code: "admission_log_invalid" }; }
  if (head !== null && !(Number.isSafeInteger(head.length) && head.length > 0 && log[head.length - 1]?.hash === head.head)) return { ok: false, code: "admission_log_cut" };
  const admissions = [...adm.items.keys()].map((id) => admissionRecord(adm, id)).map((r) => (notice?.digests.has(r.digest) || notice?.ids.has(r.item_id) ? { ...r, state: "revoked" } : r));
  // A notice may name a record by its own id or by its INT-022 identity; the readers match either.
  if (notice) admissions.push(...[...notice.ids].map((id) => ({ id, state: "revoked" })));
  return { ok: true, contract: ADMISSION_CONTRACT, head_checked: head !== null, notice_checked: notice !== null, admissions };
}
