// tools/intel/lib/pipeline.mjs: the intel Worker's two roles, composed from the
// pipeline's contracts (INT-013..INT-020; #1081, #1085, #1087, #1088).
//
//   ingestRole(env)     signed batch -> quarantine -> ledger row -> queue message
//   processorRole(env)  queue message -> re-validate -> staged evidence
//
// Each role is given only the bindings it uses (T17): ingest never sees the
// evidence bucket, the processor never sees the queue producer except to
// re-send stranded work. Neither admits anything: evidence is only ever
// "staged"; admission is the reviewer's (INT-025).
//
// Nothing here enables ingestion. Both switches are read on every call and the
// shipped config has both off.
import CI_CONTRACT from "../contracts/ci-records.v1.json" with { type: "json" };
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { validateArtifact } from "../ci/schema.mjs";
import { createIngestHandler } from "./ingest.js";
import { registerCiRecords, fromEnvelope, CI_ALLOW } from "./ci-envelope.js";
import { createRegistry, validateBatch } from "./validate.js";
import { classifyRecord } from "./redaction.js";
import { loadKeyring } from "./signature.js";
import { createQuarantine, r2Objects, defaultQuarantinePolicy } from "./quarantine.js";
import { createConsumer, buildMessage, newMessageId, effectKeyOf, PermanentError, TransientError, DEFAULT_CONSUMER_IDENTITY } from "./queue.js";
import { admitRequest, backpressure } from "./limits.mjs";
import { createCas, storeArtifact } from "./cas.mjs";
import { d1NonceStore, d1CounterStore, d1Manifest, d1Ledger, d1DeadLetters, d1Audit, prune } from "./d1-stores.mjs";

export const REGISTRY = registerCiRecords(createRegistry(), CI_CONTRACT).freeze();
export const EVIDENCE_KIND = "ci-artifact";
export const EVIDENCE_SCHEMA = "ci-intel/1";
export const EVIDENCE_MEDIA_TYPE = "application/x-ndjson";
/** Batches of one artifact are joined in memory; a Worker has 128 MiB. */
export const MAX_ASSEMBLED_BYTES = 16 * 1024 * 1024;
/** Open work untouched for this long has lost its message and is sent again. */
export const STRANDED_AFTER_S = 2 * 3600;
export const SWEEP_LIMIT = 20;
/**
 * How long a message waits while the kill switch is on. Resuming takes at most
 * this long; a longer stop ends in the dead-letter queue, and the ledger sends
 * that work again (resendStranded).
 */
export const STOPPED_DELAY_S = 3600;
/** The platform gives 1 + max_retries (3) deliveries, so the ledger must decide within them. */
export const CONSUMER_POLICY = Object.freeze({ max_attempts: 3 });

const isoOf = (ms) => new Date(ms).toISOString();

// ------------------------------------------------------------------- ingest

/** The queue's own backlog figures as INT-006's metrics; anything unreadable defers. */
export async function queueMetrics(queue, now) {
  try {
    const m = await queue.metrics();
    const depth = m.backlogCount;
    if (depth === 0) return { depth: 0, oldest_age_s: 0 };
    const oldest = Number(m.oldestMessageTimestamp);
    return { depth, oldest_age_s: oldest > 0 ? Math.max(0, (now - oldest) / 1000) : NaN };
  } catch { return null; }
}

export function ingestRole({ INTEL_DB: db, INTEL_PROCESSING: queue }, { now = () => Date.now(), sink } = {}) {
  const ledger = d1Ledger(db);
  return createIngestHandler({
    registry: REGISTRY, allow: CI_ALLOW, now, ...(sink ? { sink } : {}),
    keyring: (env) => loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS)),
    nonces: d1NonceStore(db),
    async admit({ identity, bytes, now: t }) {
      const b = backpressure(LIMITS, await queueMetrics(queue, t));
      if (b.decision !== "accept") return { ok: false, reason: b.decision === "reject" ? "overloaded" : "deferred", retry_after_s: b.retry_after_s };
      const a = await admitRequest(LIMITS, d1CounterStore(db), { identity, bytes, now: isoOf(t) });
      return { ok: a.allow === true, reason: a.reason, retry_after_s: a.retry_after_s };
    },
    // createIngestHandler passes the key id it verified, so the quarantine
    // identity is the signature's, never a value from the request body.
    quarantine: (env) => createQuarantine({
      objects: r2Objects(env.INTEL_QUARANTINE), manifest: d1Manifest(db), now: () => isoOf(now()),
      authorize: (id, action) => id.role === "collector" && defaultQuarantinePolicy(id, action),
    }),
    // The ledger row comes first: if the send fails or the message is lost,
    // the work is still on record and is sent again (resendStranded).
    async enqueue({ digest, provenance_id, key_id, now: t }) {
      const at = isoOf(t);
      const body = buildMessage({ message_id: newMessageId(t), digest, provenance_id, producer: key_id, enqueued_at: at });
      const row = await ledger.register({ effect_key: effectKeyOf(body), body, at });
      if (row.state === "done" || row.state === "dead") return { ok: true, state: row.state };
      await queue.send(row.body);
      return { ok: true, state: "queued" };
    },
  });
}

// ---------------------------------------------------------------- processor

const PART = /^(.+)\.([1-9]\d{0,5})of([1-9]\d{0,5})$/;
const refuse = (message) => { throw new PermanentError(message, { reason: "artifact_rejected" }); };

/** One quarantined batch, checked again from its bytes: header, INT-014 records and their class. */
function openBatch(bytes, prov) {
  const v = validateBatch(bytes, { registry: REGISTRY });
  if (!v.ok) refuse(`batch: line ${v.error.line} ${v.error.code}`);
  const h = v.header;
  const same = h.source_repository === prov.repository && h.source_commit === prov.commit && String(h.source_run_id) === prov.run_id
    && h.source_run_attempt === prov.run_attempt && h.source_workflow === prov.workflow && h.source_artifact === prov.artifact;
  if (!same) refuse("batch: the header differs from the recorded provenance");
  let held = false;
  for (const r of v.records) {
    const { disposition } = classifyRecord(r, { allow: CI_ALLOW });
    if (disposition === "refuse") refuse("batch: customer data");
    if (disposition === "quarantine") held = true;
  }
  const m = PART.exec(h.batch_id);
  const lines = v.records.map((r) => JSON.stringify(fromEnvelope(r, CI_CONTRACT)) + "\n").join("");
  return { header: h, held, lines, series: m ? `${m[1]}|${m[3]}|${h.producer}|${h.created_at}` : null, part: m ? Number(m[2]) : 1, of: m ? Number(m[3]) : 1 };
}

/** The same binding the collector makes (CI24-08): records may only speak about the run they came from. */
function checkBinding(text, h) {
  for (const line of text.split("\n")) {
    if (!line) continue;
    const r = JSON.parse(line), kind = r.schema.split("/")[1];
    const ok = kind === "provenance" ? r.repository === h.source_repository && r.commit === h.source_commit && r.run_id === String(h.source_run_id) && r.run_attempt === h.source_run_attempt
      : kind === "run" ? r.repository === h.source_repository && r.commit === h.source_commit && r.run_id === String(h.source_run_id)
      : kind === "attempt" ? r.attempt === h.source_run_attempt : true;
    if (!ok) refuse(`records: a ${kind} record names another run`);
  }
}

/**
 * The queue handler: idempotent for one effect. Its result is stored in the ledger:
 *   staged   the whole artifact is in the evidence bucket with a staged ei_evidence row
 *   held     a credential was found in it; it stays in quarantine for a reviewer
 *   waiting  other batches of the same artifact have not arrived; the last one stages it
 * Anything that can never succeed throws PermanentError and becomes a dead letter.
 */
export function createProcessor({ db, evidence, quarantine, manifest, now = () => Date.now() }) {
  const cas = createCas({ bucket: evidence, bucketName: "evidence" });
  const recorded = (h) => db.prepare("SELECT id, artifact_digest, commit_sha FROM ei_provenance WHERE repository = ? AND workflow_run_id = ? AND run_attempt = ? AND artifact_name = ?")
    .bind(h.source_repository, h.source_run_id, h.source_run_attempt, h.source_artifact).first();

  async function assemble(ctx, first, prov) {
    if (first.of === 1) return { text: first.lines };
    // Batches of one collection arrive together, so the nearest in time are
    // read first and reading stops once every part is found.
    const t = Date.parse(prov.recorded_at), away = (r) => Math.abs(Date.parse(r.recorded_at) - t);
    const rows = (await manifest.listBySource(prov)).sort((a, b) => away(a) - away(b));
    if (new Set(rows.map((r) => r.digest)).size < first.of) return { waiting: true };
    const parts = new Map([[first.part, { digest: ctx.digest, lines: first.lines }]]);
    let size = first.lines.length;
    for (const row of rows) {
      if (parts.size === first.of) break;
      if (row.digest === ctx.digest) continue;
      const r = await quarantine.read({ identity: ctx.identity, digest: row.digest });
      if (!r.ok) throw new TransientError(`quarantine: ${r.reason}`);
      const b = openBatch(r.bytes, row);
      if (b.series !== first.series) continue;
      if (b.held) return { held: true };
      if ((size += b.lines.length) > MAX_ASSEMBLED_BYTES) refuse("artifact: too large to join");
      if (parts.has(b.part) && parts.get(b.part).digest !== row.digest) refuse("artifact: two different batches claim one part");
      parts.set(b.part, { digest: row.digest, lines: b.lines });
    }
    if (parts.size < first.of) return { waiting: true };
    return { text: Array.from({ length: first.of }, (_, i) => parts.get(i + 1)?.lines ?? refuse("artifact: a part number is out of range")).join("") };
  }

  return async (ctx) => {
    const art = await ctx.readArtifact();
    const prov = art.provenance.find((p) => p.provenance_id === ctx.provenance_id);
    const batch = openBatch(art.bytes, prov);
    if (batch.part > batch.of) refuse("artifact: a part number is out of range");
    if (batch.held) return { state: "held", reason: "restricted" };
    const a = await assemble(ctx, batch, prov);
    if (a.held) return { state: "held", reason: "restricted" };
    if (a.waiting) return { state: "waiting", part: batch.part, of: batch.of };

    const v = validateArtifact(a.text, { maxErrors: 3 });
    if (!v.ok) refuse(`records: ${v.errors.map((e) => `line ${e.line} ${e.code}`).join(", ")}`);
    const h = batch.header;
    checkBinding(a.text, h);
    const bytes = new TextEncoder().encode(a.text);

    // One run attempt names an artifact once. Different content under a name
    // that is already recorded is refused before anything is stored.
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
    const agrees = (row) => { if (row && (row.artifact_digest !== digest || row.commit_sha !== h.source_commit)) refuse("provenance: this run attempt already has a different artifact of this name"); };
    agrees(await recorded(h));

    const at = now();
    await storeArtifact({ cas, db, bytes, mediaType: EVIDENCE_MEDIA_TYPE, schemaId: EVIDENCE_SCHEMA, now: () => at });
    await db.prepare(`INSERT INTO ei_provenance (bucket, artifact_digest, repository, commit_sha, workflow_run_id, run_attempt, artifact_name, collector_identity, received_at)
      VALUES ('evidence', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repository, workflow_run_id, run_attempt, artifact_name) DO NOTHING`)
      .bind(digest, h.source_repository, h.source_commit, h.source_run_id, h.source_run_attempt, h.source_artifact, prov.collector, Date.parse(prov.recorded_at)).run();
    const row = await recorded(h);
    agrees(row);
    const evidence_id = "evd_" + digest.slice(0, 32);
    await db.prepare("INSERT INTO ei_evidence (id, artifact_digest, provenance_id, kind, staged_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(evidence_id, digest, row.id, EVIDENCE_KIND, at).run();
    return { state: "staged", evidence_id, artifact_digest: digest, records: v.records };
  };
}

export function processorRole({ INTEL_DB: db, INTEL_QUARANTINE: bucket, INTEL_EVIDENCE: evidence, INTEL_PROCESSING: queue }, { now = () => Date.now() } = {}) {
  const manifest = d1Manifest(db), ledger = d1Ledger(db);
  const clock = () => isoOf(now());
  const quarantine = createQuarantine({
    objects: r2Objects(bucket), manifest, now: clock,
    authorize: (id, action) => id.role === "processor" && id.id === DEFAULT_CONSUMER_IDENTITY.id && defaultQuarantinePolicy(id, action),
  });
  // No authorizer is passed: replay and reconcile are refused here. They need
  // a verified reviewer identity, which this Worker does not have.
  const consumer = createConsumer({
    ledger, dlq: d1DeadLetters(db), audit: d1Audit(db), quarantine, now: clock, policy: CONSUMER_POLICY,
    handler: createProcessor({ db, evidence, quarantine, manifest, now }),
  });
  return {
    processBatch: consumer.processBatch,
    /** Sends lost work again, with its recorded message. Attempts keep counting, so it stays bounded. */
    async resendStranded() {
      const t = now(), at = isoOf(t);
      let sent = 0;
      for (const e of await ledger.listStranded({ before: isoOf(t - STRANDED_AFTER_S * 1000), now: at, limit: SWEEP_LIMIT })) {
        if (!(await ledger.touch({ effect_key: e.effect_key, updated_at: e.updated_at, at }))) continue;
        await queue.send(e.body);
        sent++;
      }
      return sent;
    },
    prune: () => prune(db, Math.floor(now() / 1000)),
  };
}
