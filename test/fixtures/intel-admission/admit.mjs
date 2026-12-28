// One synthetic item taken through the real INT-022, INT-023, INT-025 and INT-026
// code on the real intel migrations (tools/intel/lib/knowledge.mjs). Invented people.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { D1 } from "../../d1.mjs";
import { createKnowledge } from "../../../tools/intel/lib/knowledge.mjs";
import { observationOf } from "../../../tools/intel/memory/admissions.mjs";

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../tools/intel/infra/migrations");
const day = (n) => new Date(Date.now() + n * 86400_000).toISOString();
const PEOPLE = { "reviewer-a": { roles: ["engineering-reviewer"] }, "reviewer-b": { roles: ["revocation-reviewer"] }, "steward-s": { roles: [], duties: ["rights-steward"] } };
const who = (id) => ({ id, key_id: `key-${id}`, issued_at: day(-1) });

/** Puts a cited artifact on record as staged evidence (INT-019), once: admission refuses a digest nobody collected. */
function collect({ db }, { kind, digest }) {
  const hex = digest.replace(/^sha256:/, "");
  if (db.prepare("SELECT 1 FROM ei_evidence WHERE artifact_digest = ? AND kind = ?").get(hex, kind)) return;
  db.prepare("INSERT OR IGNORE INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, schema_id, stored_at) VALUES (?, 'evidence', ?, 1, 'text/plain', NULL, 1)").run(hex, `sha256/${hex}`);
  const p = db.prepare("INSERT INTO ei_provenance (bucket, artifact_digest, repository, commit_sha, workflow_run_id, run_attempt, artifact_name, collector_identity, received_at) VALUES ('evidence', ?, 'synthetic/repo', ?, 1, 1, ?, 'collector-synthetic-1', 1)").run(hex, "a".repeat(40), `synthetic-${kind}`);
  db.prepare("INSERT INTO ei_evidence (id, artifact_digest, provenance_id, kind, state, staged_at) VALUES (?, ?, ?, ?, 'staged', 1)").run(`evd_${createHash("sha256").update(kind + hex).digest("hex").slice(0, 32)}`, hex, Number(p.lastInsertRowid), kind);
}

/** reviewers: more people with a grant to review, such as somebody who must be refused. */
export function admissionSystem(reviewers = []) {
  const grant = (id, g) => ({ id, ...g, granted_by: "owner-designate", granted_at: day(-1), expires_at: day(20) });
  const people = { ...PEOPLE, ...Object.fromEntries(reviewers.map((id) => [id, { roles: ["engineering-reviewer"] }])) };
  const db = new D1(migrations);
  const k = createKnowledge({ db, environment: "intel-local", registry: { version: 1, grants: Object.entries(people).map(([id, g]) => grant(id, g)) } });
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
      // What it was proposed with, and cited again by the approval: admission refuses one that leaves any out.
      const cited = submission.evidence.length ? submission.evidence : evidence;
      for (const e of cited) collect(db, e);
      const steps = [
        ["promote", () => k.submit("intel-processor", { command: "promote", item_id, evidence: cited })],
        ...["storage", "indexing", "rag"].map((use) => [`right ${use}`, () => k.decide(who("steward-s"), right(use))]),
        ["open_review", () => k.decide(who(reviewer), { command: "open_review", item_id })],
        ["approve", () => k.decide(who(reviewer), { command: "approve", item_id, digest: submission.subject.digest, evidence: cited, rationale: "Synthetic review." })],
      ];
      for (const [step, run] of steps) { const r = await run(); if (!r.ok) return { step, reason: r.reason, item_id, seen }; }
      return { item_id, seen };
    },
    revoke: (item_id) => k.decide(who("reviewer-b"), { command: "revoke", item_id, rationale: "Synthetic revocation." }),
    /** What admissionsFrom() takes: the stored log and its head. */
    async admission() { const { log } = (await k.load()).adm; return { log: log.map((e) => ({ ...e })), head: log.length ? { length: log.length, head: log.at(-1).hash } : null }; },
  };
}
