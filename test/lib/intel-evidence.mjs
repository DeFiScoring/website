// Synthetic evidence rows (INT-019, #1087) for suites whose knowledge cites
// them: an artifact, where it came from, and its staged ei_evidence row.
export function stageEvidence(db, { kind, digest }, { state = "staged", n = 1 } = {}) {
  const hex = digest.replace(/^sha256:/, "");
  db.prepare("INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, schema_id, stored_at) VALUES (?, 'evidence', ?, 1, 'text/plain', NULL, 1)").run(hex, `sha256/${hex}`);
  const p = db.prepare("INSERT INTO ei_provenance (bucket, artifact_digest, repository, commit_sha, workflow_run_id, run_attempt, artifact_name, collector_identity, received_at) VALUES ('evidence', ?, 'synthetic/repo', ?, ?, 1, 'synthetic', 'collector-synthetic-1', 1)").run(hex, "a".repeat(40), n);
  db.prepare("INSERT INTO ei_evidence (id, artifact_digest, provenance_id, kind, state, staged_at, decided_at) VALUES (?, ?, ?, ?, ?, 1, ?)").run(`evd_${hex.slice(0, 32)}`, hex, Number(p.lastInsertRowid), kind, state, state === "staged" ? null : 2);
}
