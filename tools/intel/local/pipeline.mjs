// tools/intel/local/pipeline.mjs: the hosted path from a signed batch to
// staged evidence, run on a local workspace (INT-013 #1081, INT-017 #1085).
//
//   const pipe = openPipeline(ws);
//   const { state, evidence_id } = await pipe.deliver(batches);   one artifact's batches
//   pipe.close();
//
// It rebuilds nothing: both Worker modules are called as they are, each with
// its own bindings only. What is made here is what the platform and the owner
// give them: a queue, and a signing key with its place in the verifier's keyring.
//
// The key is made for one run and its private half stays in memory. Its public
// half is written to the workspace BEFORE the first request is signed with it.
// A run that dies after ingest leaves a receipt signed by that key; the next run
// has another key, and could never verify the receipt without the old public one.
// The batch would become a dead letter that no second try can bring back.
//
// The queue is in memory, so a message is lost with its process. What an earlier
// run left in the inbox is therefore finished first, and a batch the processor has
// already settled is not sent again: ingest refuses a batch whose waiting receipt
// names another key.
//
// The Workers use the machine's clock, so this does too. They log one line per
// request to console.log: codes and ids, never content.
import { randomBytes } from "node:crypto";
import ingestWorker from "../worker/ingest.js";
import engineWorker from "../worker/index.js";
import { signIngestRequest } from "../lib/collector.mjs";
import { d1Ledger } from "../lib/d1-stores.mjs";
import { ERROR_STATUS } from "../lib/ingest.js";
import { provenanceId, sha256Hex } from "../lib/quarantine.js";
import { buildMessage, effectKeyOf, newMessageId } from "../lib/queue.js";
import { MAX_NOTE_BYTES, PREFIX } from "../lib/r2-intake.mjs";
import { generateSigningKeyPair } from "../lib/signature.js";
import { openBeside } from "./records.mjs";

/** The platform's 1 + max_retries (tools/intel/infra/wrangler.jsonc). */
export const MAX_DELIVERIES = 4;
/** A message is never waited for longer than this: the longest delay the ledger itself asks for is ten minutes. */
const MAX_DELAY_S = 600;
const DAY = 86400_000, KEY_DAYS = 7;
/** Answers about the batch itself: the same bytes get the same answer again. rejected_by_store is about what the store holds, so it is not one. */
const FINAL = new Set(["batch_too_large", "invalid_batch", "missing_provenance", "customer_data", "credential_in_header", "not_redactable"]);

/** final: this artifact can never be delivered. Otherwise the same delivery may be tried again, after retry_after_s if given. */
export class PipelineError extends Error {
  constructor(code, { final = false, retry_after_s = null } = {}) { super(code); this.name = "PipelineError"; this.code = code; this.final = final; this.retry_after_s = retry_after_s; }
}

export function openPipeline(ws, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ingest = ingestWorker, engine = engineWorker } = {}) {
  const keys = openBeside(ws, "ingest-keys.sqlite", "CREATE TABLE IF NOT EXISTS keys (key_id TEXT PRIMARY KEY NOT NULL, entry TEXT NOT NULL, not_after INTEGER NOT NULL) STRICT, WITHOUT ROWID;");
  const waiting = [];
  const queue = {
    async send(body) { waiting.push({ body: structuredClone(body), at: Date.now() }); },
    async metrics() { return { backlogCount: waiting.length, backlogBytes: 0, oldestMessageTimestamp: waiting[0]?.at ?? 0 }; },
  };
  // Read for every call, so a key that another process added is known too.
  const shared = () => ({
    INTEL_QUARANTINE: ws.buckets.quarantine, INTEL_PROCESSING: queue,
    INTEL_ENVIRONMENT: "intel-local", INTEL_INGEST_ENABLED: "1", INTEL_INGEST_STATE: "enabled",
    INTEL_COLLECTOR_VERIFY_KEYS: JSON.stringify(Object.fromEntries(keys.prepare("SELECT key_id, entry FROM keys").all().map((k) => [k.key_id, JSON.parse(k.entry)]))),
  });

  const ledger = d1Ledger(ws.db);
  const settled = (e) => e?.state === "done" || e?.state === "dead";
  /** The unit of work the processor would make of a batch, if ingest stores its bytes unchanged. */
  const unitOf = async ({ body, header: h }) => {
    const hex = await sha256Hex(body);
    const provenance_id = await provenanceId(hex, { repository: h.source_repository, commit: h.source_commit, run_id: String(h.source_run_id), run_attempt: h.source_run_attempt, artifact: h.source_artifact });
    return effectKeyOf({ kind: "artifact.ingested", digest: `sha256:${hex}`, provenance_id });
  };

  let signer = null;
  async function signingKey() {
    const now = Date.now();
    if (signer && now < signer.until) return signer;
    // An expired key is dropped only when no receipt is left that it may have signed.
    if (!(await ws.buckets.quarantine.list({ prefix: PREFIX.inbox, limit: 1 })).objects.length) keys.prepare("DELETE FROM keys WHERE not_after <= ?").run(now);
    const pair = await generateSigningKeyPair(), key_id = `local-${randomBytes(8).toString("hex")}`, not_after = now + KEY_DAYS * DAY;
    const entry = { identity: "collector", public_key: pair.public_key, not_before: new Date(now - 60_000).toISOString(), not_after: new Date(not_after).toISOString(), status: "active" };
    keys.prepare("INSERT INTO keys (key_id, entry, not_after) VALUES (?, ?, ?)").run(key_id, JSON.stringify(entry), not_after);
    return (signer = { key_id, privateKey: pair.privateKey, until: not_after - DAY });
  }

  /** Hands every waiting message to the processor until it is settled, or until the platform would give up on it. */
  async function drain() {
    while (waiting.length) {
      const { body, at } = waiting[0];
      for (let attempts = 1, acked = false; !acked && attempts <= MAX_DELIVERIES; attempts++) {
        let delay = 0;
        const message = { id: body.message_id, body, attempts, timestamp: new Date(at), ack() { acked = true; }, retry(o) { delay = o?.delaySeconds ?? 0; } };
        await engine.queue({ queue: "intel-work-queue", messages: [message] }, { ...shared(), INTEL_DB: ws.db, INTEL_EVIDENCE: ws.buckets.evidence });
        if (acked || delay > MAX_DELAY_S) break;
        if (attempts < MAX_DELIVERIES) await sleep(delay * 1000);
      }
      waiting.shift();
    }
  }

  /** Finishes what an earlier run stored but did not see processed. */
  let resumed = false;
  async function resume() {
    if (resumed) return;
    for (let cursor; ;) {
      const page = await ws.buckets.quarantine.list({ prefix: PREFIX.inbox, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) {
        let message;
        // A receipt that cannot be read is upkeep's to report and remove.
        try {
          if (o.size > MAX_NOTE_BYTES) continue;
          const { row } = JSON.parse(await (await ws.buckets.quarantine.get(o.key)).text());
          message = buildMessage({ message_id: newMessageId(), digest: `sha256:${o.key.slice(PREFIX.inbox.length)}`, provenance_id: row.provenance_id, producer: "local-resume", enqueued_at: new Date().toISOString() });
        } catch { continue; }
        if (!settled(await ledger.getEffect(effectKeyOf(message)))) { await queue.send(message); await drain(); }
      }
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    resumed = true;
  }

  return {
    /**
     * One artifact's batches, all of them, in order. Returns how the processor
     * left it: { state: "staged", evidence_id, artifact_digest }, or
     * { state: "held" | "waiting" | "dead", reason }. All of these are settled:
     * delivering the same bytes again changes nothing.
     */
    async deliver(batches) {
      await resume();
      const effects = [];
      for (const b of batches) {
        const known = await ledger.getEffect(await unitOf(b));
        if (settled(known)) { effects.push(known); continue; }
        const { key_id, privateKey } = await signingKey();
        const r = await signIngestRequest({ body: b.body, privateKey, key_id, timestamp: Math.floor(Date.now() / 1000) });
        const res = await ingest.fetch(new Request(`https://ingest.invalid${r.path}`, { method: r.method, headers: r.headers, body: r.body }), shared());
        const answer = await res.json();
        if (res.status !== 200 && res.status !== 202) {
          const code = Object.hasOwn(ERROR_STATUS, answer?.error?.code) ? answer.error.code : "unknown_answer";
          throw new PipelineError(code, { final: FINAL.has(code), retry_after_s: Number(res.headers.get("retry-after")) || null });
        }
        // From the message: where ingest removed a credential, the stored bytes have another digest.
        const stored = effectKeyOf(waiting.at(-1).body);
        await drain();
        const e = await ledger.getEffect(stored);
        if (!settled(e)) throw new PipelineError("unsettled");
        effects.push(e);
      }
      const dead = effects.find((e) => e.state === "dead");
      if (dead) return { state: "dead", reason: dead.dead_reason };
      // The batch that completes a split artifact speaks for all; before it, the others only wait.
      const result = ["held", "staged", "waiting"].map((s) => effects.find((e) => e.result?.state === s)?.result).find(Boolean);
      if (!result) throw new PipelineError("unknown_result");
      if (result.state !== "staged") return { state: result.state, reason: result.reason ?? "incomplete" };
      return { state: "staged", evidence_id: result.evidence_id, artifact_digest: result.artifact_digest };
    },
    close: () => keys.close(),
  };
}
