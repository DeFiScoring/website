// tools/intel/lib/ingest-role.mjs: the ingest Worker's role (T17, #1070; INT-013, #1081).
//
//   signed batch -> quarantine object + receipt -> queue message
//
// It is given two bindings: the quarantine bucket and the queue's producer.
// There is no database and no evidence bucket here. Its answer is only
// "stored and queued": whether the work was already done is the processor's
// to know, and a repeated message changes nothing there.
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { REGISTRY } from "./ci-registry.mjs";
import { CI_ALLOW } from "./ci-envelope.js";
import { createIngestHandler } from "./ingest.js";
import { loadKeyring } from "./signature.js";
import { createQuarantine, r2Objects, defaultQuarantinePolicy } from "./quarantine.js";
import { buildMessage, newMessageId } from "./queue.js";
import { admitRequest, backpressure } from "./limits.mjs";
import { r2NonceStore, r2CounterStore, r2Receipts } from "./r2-intake.mjs";

const isoOf = (ms) => new Date(ms).toISOString();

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

export function ingestRole({ INTEL_QUARANTINE: bucket, INTEL_PROCESSING: queue }, { now = () => Date.now(), sink } = {}) {
  return createIngestHandler({
    registry: REGISTRY, allow: CI_ALLOW, now, ...(sink ? { sink } : {}),
    keyring: (env) => loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS)),
    nonces: r2NonceStore(bucket),
    async admit({ identity, bytes, now: t }) {
      const b = backpressure(LIMITS, await queueMetrics(queue, t));
      if (b.decision !== "accept") return { ok: false, reason: b.decision === "reject" ? "overloaded" : "deferred", retry_after_s: b.retry_after_s };
      const a = await admitRequest(LIMITS, r2CounterStore(bucket), { identity, bytes, now: isoOf(t) });
      return { ok: a.allow === true, reason: a.reason, retry_after_s: a.retry_after_s };
    },
    // createIngestHandler passes the key id it verified, so the quarantine
    // identity is the signature's, never a value from the request body.
    quarantine: (_env, signed) => createQuarantine({
      objects: r2Objects(bucket), manifest: r2Receipts(bucket, signed), now: () => isoOf(now()),
      authorize: (id, action) => id.role === "collector" && defaultQuarantinePolicy(id, action),
    }),
    // The receipt is already stored: if the send fails, the collector sends
    // again; if the message is lost, upkeep finds the receipt.
    async enqueue({ digest, provenance_id, key_id, now: t }) {
      await queue.send(buildMessage({ message_id: newMessageId(t), digest, provenance_id, producer: key_id, enqueued_at: isoOf(t) }));
      return { ok: true, state: "queued" };
    },
  });
}
