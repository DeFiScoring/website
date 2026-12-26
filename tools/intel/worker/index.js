// The processor Worker, `intel-engine` (INT-002, #1070; INT-017, #1085).
//
// This is an internal engineering intelligence system, not a customer-facing
// feature. It has no route on defiscoring.com and no production binding; its
// bindings are exactly tools/intel/contracts/bindings.v1.json.
//
//   queue()        the processor (tools/intel/lib/pipeline.mjs), and
//                  {"kind":"smoke"} messages, marked in quarantine as smoke/<id>
//   POST /review/  a reviewer's paths (tools/intel/lib/review.mjs)
//
// It holds the database and the evidence, so it takes no submissions: those go
// to the ingest Worker, which holds neither (./ingest.js, T17). It ships
// stopped: while the INT-006 kill switch INTEL_INGEST_STATE is "stopped",
// queue messages are put back unread and reviews are refused.
//
// It imports nothing outside tools/intel (threat T15).
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { ENVIRONMENTS } from "../lib/ingest.js";
import { operationAllowed } from "../lib/limits.mjs";
import { createLogger } from "../lib/redaction.js";
import { STOPPED_DELAY_S, processorRole } from "../lib/pipeline.mjs";
import { createReviewHandler } from "../lib/review.mjs";
import { loadKeyring } from "../lib/signature.js";

export const BINDINGS = Object.freeze({
  INTEL_DB: "d1",
  INTEL_QUARANTINE: "r2",
  INTEL_EVIDENCE: "r2",
  INTEL_PROCESSING: "queue-producer",
});
/** Everything this Worker may hold. INTEL_INGEST_ENABLED is the ingest Worker's switch; both configs carry it, off. */
export const PROCESSOR_ENV = Object.freeze([...Object.keys(BINDINGS), "INTEL_ENVIRONMENT", "INTEL_INGEST_ENABLED", "INTEL_INGEST_STATE", "INTEL_COLLECTOR_VERIFY_KEYS", "INTEL_REVIEWER_TOKEN_HASHES", "INTEL_REVIEWER_GRANTS"]);

const log = createLogger((l) => console.log(l));

// The processor refuses to run with a binding it does not know (a production
// one, for example), with a missing one, or in an unnamed environment.
function environmentOk(env) {
  return env != null && Object.keys(env).every((n) => PROCESSOR_ENV.includes(n))
    && ENVIRONMENTS.includes(env.INTEL_ENVIRONMENT) && Object.keys(BINDINGS).every((n) => env[n] != null);
}
const keysReadable = (env) => { try { loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS)); return true; } catch { return false; } };

export default {
  async fetch(request, env) {
    if (!environmentOk(env)) return new Response(JSON.stringify({ error: { code: "misconfigured" } }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    return createReviewHandler({ role: processorRole(env), log }).fetch(request, env);
  },

  async queue(batch, env) {
    if (!environmentOk(env)) {
      for (const msg of batch.messages) msg.retry();
      log("queue.refused", { code: "misconfigured", records: batch.messages.length });
      return;
    }
    // A smoke message only leaves a marker, so provisioning can be checked
    // while everything else is stopped.
    const work = [];
    for (const msg of batch.messages) {
      const body = msg.body;
      if (body && body.kind === "smoke" && typeof body.id === "string" && /^[a-z0-9-]{1,64}$/.test(body.id)) {
        try {
          await env.INTEL_QUARANTINE.put(`smoke/${body.id}`, "", { onlyIf: { etagDoesNotMatch: "*" } });
          msg.ack();
        } catch { msg.retry(); }
      } else work.push(msg);
    }
    // Without the collectors' keys nothing can be verified: wait, as when stopped.
    const refusal = !operationAllowed(LIMITS, env.INTEL_INGEST_STATE, "queue.consume").allow ? "kill_switch" : !keysReadable(env) ? "keyring" : null;
    if (refusal) {
      for (const msg of work) msg.retry({ delaySeconds: STOPPED_DELAY_S });
      if (work.length) log("queue.refused", { code: refusal, records: work.length });
      return;
    }
    const role = processorRole(env);
    const { counts } = await role.processBatch({ messages: work });
    for (const [code, records] of Object.entries(counts)) log("queue.batch", { code, records });
    // Upkeep is best effort: a failure here never affects a settled message,
    // and one step's failure never stops the next.
    const upkeep = async (event, code, fn) => {
      try { const records = await fn(); if (records) log(event, { code, records }); } catch { log("queue.upkeep", { code: "store_error" }); }
    };
    await upkeep("queue.repaired", "dead_letter", role.repairDeadLetters);
    await upkeep("queue.resent", "stranded", role.resendStranded);
    await upkeep("queue.pruned", "quota", role.prune);
    await upkeep("queue.swept", "bucket", async () => {
      const done = await role.sweep();
      for (const [code, records] of Object.entries(done ?? {})) if (records) log("queue.swept", { code, records });
    });
  },
};
