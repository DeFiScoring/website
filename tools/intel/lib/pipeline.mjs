// tools/intel/lib/pipeline.mjs: the processor Worker's role, composed from the
// pipeline's contracts (INT-014..INT-020; #1085, #1087, #1088).
//
//   queue message -> intake (signature, receipt, D1 rows) -> staged evidence
//
// The ingest Worker is the exposed one, so nothing it wrote is trusted (T17):
// intake verifies the collector's own signature over the stored bytes again,
// and every fact it records comes from those signed bytes. A taken-over ingest
// Worker can drop or delay work; it cannot make evidence.
//
// Nothing here admits anything: evidence is only ever "staged"; admission is
// the reviewer's (INT-025).
import CI_CONTRACT from "../contracts/ci-records.v1.json" with { type: "json" };
import COLLECTOR from "../contracts/collector-upload.v1.json" with { type: "json" };
import { validateArtifact } from "../ci/schema.mjs";
import { rekey } from "../ci/rekey.mjs";
import { DEFAULT_AUDIENCE, DEFAULT_PATH, SUBMITTERS, UNVERIFIED } from "./ingest.js";
import { fromEnvelope, CI_ALLOW } from "./ci-envelope.js";
import { REGISTRY } from "./ci-registry.mjs";
import { LIMITS as BATCH_LIMITS, validateBatch } from "./validate.js";
import { classifyRecord } from "./redaction.js";
import { CONTRACT_MAX_AGE_S, CONTRACT_MAX_SKEW_S, loadKeyring, verifyRequest } from "./signature.js";
import { QUARANTINE_CONTRACT_VERSION, createQuarantine, defaultQuarantinePolicy, keyFor, provenanceId, r2Objects, sha256Hex, validateProvenance } from "./quarantine.js";
import { createConsumer, PermanentError, TransientError, DEFAULT_CONSUMER_IDENTITY } from "./queue.js";
import { createCas, storeArtifact } from "./cas.mjs";
import { d1Manifest, d1Ledger, d1DeadLetters, d1Audit, prune } from "./d1-stores.mjs";
import { MAX_NOTE_BYTES, RECEIPT_VERSION, receiptKey } from "./r2-intake.mjs";
import { sweepBucket } from "./upkeep.mjs";

export const EVIDENCE_KIND = "ci-artifact";
export const EVIDENCE_SCHEMA = "ci-intel/1";
export const EVIDENCE_MEDIA_TYPE = "application/x-ndjson";
/** Batches of one artifact are joined in memory (a Worker has 128 MiB). The collector sends no larger artifact. */
export const MAX_ASSEMBLED_BYTES = COLLECTOR.ingest.max_artifact_bytes;
/** Open work untouched for this long has lost its message and is sent again. */
export const STRANDED_AFTER_S = 2 * 3600;
export const SWEEP_LIMIT = 20;
/**
 * How long a message waits while the kill switch is on. Resuming takes at most
 * this long; a longer stop ends in the dead-letter queue, and the ledger sends
 * that work again (resendStranded).
 */
export const STOPPED_DELAY_S = 3600;
/**
 * The platform gives 1 + max_retries (3) deliveries, so the ledger must decide
 * within them. Three attempts span about six minutes: long enough for a short
 * storage fault, short of the queue age at which ingest starts to defer.
 */
export const CONSUMER_POLICY = Object.freeze({ max_attempts: 3, base_delay_s: 120, max_delay_s: 600 });

/** Findings shown for one held batch; the total is always given. */
export const MAX_FINDINGS = 200;

const isoOf = (ms) => new Date(ms).toISOString();

const PART = /^(.+)\.([1-9]\d{0,5})of([1-9]\d{0,5})$/;
/** Which part of which collection a batch is, from its (signed) header. series is null for a whole artifact. */
function partOf(h) {
  const m = PART.exec(h.batch_id);
  if (!m || Number(m[3]) < 2) return { series: null, part: 1, total: 1 };
  return {
    part: Number(m[2]), total: Number(m[3]),
    series: JSON.stringify([h.source_repository, h.source_run_id, h.source_run_attempt, h.source_artifact, h.source_commit, h.source_workflow, m[1], Number(m[3]), h.producer, h.created_at]),
  };
}

// ---------------------------------------------------------------- processor

const refuse = (message, reason = "artifact_rejected") => { throw new PermanentError(message, { reason }); };

/**
 * Turns what ingest left in the bucket into D1 rows, once per batch.
 *
 * The signature is checked at the moment R2 stored the receipt (R2's clock, not
 * the ingest Worker's), so an old request or an expired key is refused here
 * too. A batch from which ingest removed credentials no longer has the signed
 * bytes: it is recorded without a declared digest or a sender, claims no part of
 * a split artifact, and never becomes evidence.
 */
export function createIntake({ bucket, manifest, keyring, now }) {
  return async ({ digest, provenance_id }) => {
    if ((await manifest.listProvenance(digest)).some((p) => p.provenance_id === provenance_id)) return;
    const hex = digest.slice(7);
    const [object, receipt] = await Promise.all([bucket.get(keyFor(hex)), bucket.get(receiptKey(digest))]);
    const incident = (kind) => manifest.recordIncident({ kind, digest, key: keyFor(hex), detail: "found by the processor's intake", recorded_at: isoOf(now()) });
    if (!object) { await incident("missing"); refuse("quarantine: missing", "artifact_missing"); }
    if (!receipt) throw new TransientError("quarantine: no receipt yet");
    if (object.size > BATCH_LIMITS.maxBatchBytes || receipt.size > MAX_NOTE_BYTES) refuse("quarantine: too large to be a batch");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (await sha256Hex(bytes) !== hex) { await incident("tampered"); refuse("quarantine: tampered"); }
    let r;
    try { r = JSON.parse(await receipt.text()); } catch { r = null; }
    if (r?.v !== RECEIPT_VERSION) refuse("receipt: unreadable");
    const at = receipt.uploaded.getTime();
    // Without a signature nothing says who sent it: a claim in the receipt is not recorded as a fact.
    let collector = UNVERIFIED;
    if (r.signed) {
      let kr;
      try { kr = keyring(); } catch { throw new TransientError("the collectors' keys cannot be read"); }
      const v = await verifyRequest({
        method: "POST", path: DEFAULT_PATH, query: r.signed.query, content_type: r.signed.content_type, headers: r.signed.headers, body: bytes,
        audience: DEFAULT_AUDIENCE, keyring: kr, now: Math.floor(at / 1000), skew_s: CONTRACT_MAX_SKEW_S, max_age_s: CONTRACT_MAX_AGE_S,
        nonces: { reserve: async () => true }, // repeats are harmless here: a batch is recorded once
      });
      if (!v.ok) refuse(`receipt: signature ${v.reason}`);
      if (!SUBMITTERS.includes(v.identity)) refuse("receipt: not a collector's signature");
      collector = v.key_id;
    }
    const b = validateBatch(bytes, { registry: REGISTRY });
    if (!b.ok) refuse(`batch: line ${b.error.line} ${b.error.code}`);
    const h = b.header;
    const p = validateProvenance({
      repository: h.source_repository, commit: h.source_commit, workflow: h.source_workflow, run_id: h.source_run_id, run_attempt: h.source_run_attempt,
      artifact: h.source_artifact, collector, ...(r.signed ? { declared_digest: digest } : {}),
    });
    if (!p.ok) refuse(`batch: ${p.detail}`);
    if (await provenanceId(hex, p.value) !== provenance_id) refuse("message: the provenance id is another batch's");
    const part = partOf(h);
    await manifest.recordIntake({
      object: { digest, key: keyFor(hex), size: bytes.byteLength }, provenance: { ...p.value, provenance_id }, signed: r.signed ?? null,
      // Only a signed batch may claim a part, or an invented one could spoil a genuine artifact.
      // A part number out of range is not recorded; that batch alone is refused below.
      part: r.signed && part.series && part.part <= part.total ? part : null, contract_version: QUARANTINE_CONTRACT_VERSION, at,
    });
    // Recorded: upkeep removes the receipt if this fails.
    try { await bucket.delete(receiptKey(digest)); } catch { /* upkeep */ }
  };
}

/** One quarantined batch, checked again from its bytes: header, INT-014 records and their class. */
function openBatch(bytes, prov) {
  const v = validateBatch(bytes, { registry: REGISTRY });
  if (!v.ok) refuse(`batch: line ${v.error.line} ${v.error.code}`);
  const h = v.header;
  const same = h.source_repository === prov.repository && h.source_commit === prov.commit && String(h.source_run_id) === prov.run_id
    && h.source_run_attempt === prov.run_attempt && h.source_workflow === prov.workflow && h.source_artifact === prov.artifact;
  if (!same) refuse("batch: the header differs from the recorded provenance");
  // raw: the records as sent, for validation in memory. clean: what may be
  // stored, with INT-015's redactions (on-chain addresses, for example) applied.
  let held = prov.declared_digest === null ? "altered" : null, changed = false;
  const raw = [], clean = [];
  for (const r of v.records) {
    const c = classifyRecord(r, { allow: CI_ALLOW });
    if (c.disposition === "refuse") refuse("batch: customer data");
    if (c.disposition === "quarantine") { held = "restricted"; break; }
    if (c.disposition !== "accept") changed = true;
    raw.push(fromEnvelope(r, CI_CONTRACT));
    clean.push(c.disposition === "accept" ? raw.at(-1) : fromEnvelope(c.value, CI_CONTRACT));
  }
  return { header: h, held, changed, raw, clean, bytes: bytes.byteLength, ...partOf(h) };
}
const toText = (records) => records.map((r) => JSON.stringify(r) + "\n").join("");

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
 *   held     it stays in quarantine for a reviewer: a credential was found in it
 *            (restricted), ingest removed one, so the bytes are not the signed
 *            ones (altered), or no valid record can carry the redaction. held_by
 *            names the batch at fault, which may be another part of the artifact
 *   waiting  other batches of the same artifact have not arrived; the last one stages it.
 *            If one of them is held as altered, the others stay waiting
 * Anything that can never succeed throws PermanentError and becomes a dead letter.
 */
export function createProcessor({ db, evidence, quarantine, manifest, intake, now = () => Date.now() }) {
  const cas = createCas({ bucket: evidence, bucketName: "evidence" });
  const recorded = (h) => db.prepare("SELECT id, artifact_digest, commit_sha FROM ei_provenance WHERE repository = ? AND workflow_run_id = ? AND run_attempt = ? AND artifact_name = ?")
    .bind(h.source_repository, h.source_run_id, h.source_run_attempt, h.source_artifact).first();

  // All batches of a split artifact, in order. Every one but the last to
  // arrive answers "waiting"; once the whole is staged the others say so too.
  async function assemble(ctx, first) {
    if (first.series === null) return first;
    // The claims come first: a second batch for a part is refused even when the
    // artifact is finished, because its content is not in it.
    const rows = await manifest.listParts(first.series);
    const numbers = new Set(rows.map((r) => r.part));
    if (rows.length > numbers.size) refuse("artifact: two different batches claim one part");
    const known = await manifest.seriesResult(first.series);
    if (known) return { result: known };
    if (numbers.size < first.total) return { result: { state: "waiting", part: first.part, of: first.total } };
    const all = { changed: false, raw: [], clean: [] };
    let size = 0;
    for (const { part, provenance } of rows) {
      let b = first;
      if (provenance.digest !== ctx.digest) {
        const r = await quarantine.read({ identity: ctx.identity, digest: provenance.digest });
        if (!r.ok) throw new TransientError(`quarantine: ${r.reason}`);
        b = openBatch(r.bytes, provenance);
      }
      if (b.held) return { result: { state: "held", reason: b.held, held_by: provenance.digest } };
      if (b.series !== first.series || b.part !== part) refuse("artifact: a batch differs from its recorded part");
      if ((size += b.bytes) > MAX_ASSEMBLED_BYTES * 1.25) refuse("artifact: too large to join");
      all.changed ||= b.changed;
      for (const r of b.raw) all.raw.push(r);
      for (const r of b.clean) all.clean.push(r);
    }
    return all;
  }

  return async (ctx) => {
    await intake(ctx);
    const art = await ctx.readArtifact();
    const prov = art.provenance.find((p) => p.provenance_id === ctx.provenance_id);
    const batch = openBatch(art.bytes, prov);
    if (batch.held) return { state: "held", reason: batch.held, held_by: ctx.digest };
    if (batch.part > batch.total) refuse("artifact: a part number is out of range");
    const a = await assemble(ctx, batch);
    if (a.result) return a.result;

    let text = toText(a.raw);
    const v = validateArtifact(text, { maxErrors: 3 });
    if (!v.ok) refuse(`records: ${v.errors.map((e) => `line ${e.line} ${e.code}`).join(", ")}`);
    if (a.changed) {
      text = toText(rekey(a.clean));
      // A marker that does not fit its field (a path, say) leaves nothing that may be stored.
      if (!validateArtifact(text, { maxErrors: 1 }).ok) return { state: "held", reason: "not_redactable" };
    }
    const h = batch.header;
    checkBinding(text, h);
    const bytes = new TextEncoder().encode(text);

    // One run attempt names an artifact once. Different content under a name
    // that is already recorded is refused. Two of them processed at the same
    // moment can both pass the first check; the loser is refused after the
    // insert and leaves an object that no evidence row names.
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

export function processorRole({ INTEL_DB: db, INTEL_QUARANTINE: bucket, INTEL_EVIDENCE: evidence, INTEL_PROCESSING: queue, INTEL_COLLECTOR_VERIFY_KEYS: keys }, { now = () => Date.now() } = {}) {
  const manifest = d1Manifest(db), ledger = d1Ledger(db), dlq = d1DeadLetters(db);
  const clock = () => isoOf(now());
  const quarantine = createQuarantine({
    objects: r2Objects(bucket, { maxBytes: BATCH_LIMITS.maxBatchBytes }), manifest, now: clock,
    authorize: (id, action) => id.role === "processor" && id.id === DEFAULT_CONSUMER_IDENTITY.id && defaultQuarantinePolicy(id, action),
  });
  const intake = createIntake({ bucket, manifest, keyring: () => loadKeyring(JSON.parse(keys)), now });
  const common = { ledger, dlq, audit: d1Audit(db), quarantine, now: clock, policy: CONSUMER_POLICY, handler: createProcessor({ db, evidence, quarantine, manifest, intake, now }) };
  // No authorizer: the queue path can neither replay nor reconcile.
  const consumer = createConsumer(common);
  return {
    processBatch: consumer.processBatch,
    /** The same consumer for one verified reviewer, who alone may replay and reconcile (review.mjs). */
    forReviewer: (id) => {
      const c = createConsumer({ ...common, producer: queue, authorize: (who) => who.role === "reviewer" && who.id === id });
      return { replay: c.replay, reconcile: c.reconcile };
    },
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
    /** What waits for a person in quarantine. Names and reasons only. */
    listHeld: (limit) => manifest.listHeld(limit),
    /**
     * Why one batch is held: which rule matched, in which field of which record.
     * Never the content: what a rule matched may be a live credential.
     */
    async explainHeld(digest) {
      const r = await quarantine.read({ identity: DEFAULT_CONSUMER_IDENTITY, digest });
      if (!r.ok) return { ok: false, reason: r.reason };
      const v = validateBatch(r.bytes, { registry: REGISTRY });
      if (!v.ok) return { ok: false, reason: "not_a_batch" };
      const findings = [];
      let total = 0;
      for (const [i, rec] of v.records.entries()) {
        for (const f of classifyRecord(rec, { allow: CI_ALLOW }).findings) if (++total <= MAX_FINDINGS) findings.push({ line: i + 2, record_type: rec.record_type, detector: f.detector, class: f.class, action: f.action, path: f.path });
      }
      return { ok: true, digest, records: v.records.length, total, findings };
    },
    repairDeadLetters: () => dlq.repair(),
    prune: () => prune(db, Math.floor(now() / 1000)),
    sweep: () => sweepBucket({ db, bucket, queue, manifest, now: now(), strandedAfterS: STRANDED_AFTER_S }),
  };
}
