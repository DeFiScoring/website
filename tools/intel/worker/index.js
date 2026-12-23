// Internal intelligence Worker (INT-002, #1070; INT-013, #1081; INT-017, #1085).
//
// This is an internal engineering intelligence system, not a customer-facing
// feature. It has no route on defiscoring.com and no production binding; its
// bindings are exactly tools/intel/contracts/bindings.v1.json.
//
//   GET /healthz   which bindings are present (names and booleans only)
//   POST /ingest   authenticated ingestion (tools/intel/lib/ingest.js)
//   queue()        the processor (tools/intel/lib/pipeline.mjs), and
//                  {"kind":"smoke"} messages, marked in quarantine as smoke/<id>
//
// It ships inert. INTEL_INGEST_ENABLED is "0" and the INT-006 kill switch
// INTEL_INGEST_STATE is "stopped": /ingest answers 503 and queue messages are
// put back unread. There is no route to reach /ingest by. Before it is given
// one, this Worker is split into separate ingest and processor Workers
// (docs/intel/architecture.md, T17).
//
// It imports nothing outside tools/intel (threat T15).
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { ALLOWED_ENV, ENVIRONMENTS, checkEnvironment } from "../lib/ingest.js";
import { operationAllowed } from "../lib/limits.mjs";
import { createLogger } from "../lib/redaction.js";
import { STOPPED_DELAY_S, ingestRole, processorRole } from "../lib/pipeline.mjs";

export const BINDINGS = Object.freeze({
  INTEL_DB: "d1",
  INTEL_QUARANTINE: "r2",
  INTEL_EVIDENCE: "r2",
  INTEL_PROCESSING: "queue-producer",
});

const log = createLogger((l) => console.log(l));
const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export function bindingPresence(env) {
  const out = {};
  for (const name of Object.keys(BINDINGS)) out[name] = env != null && env[name] != null;
  return out;
}

// The processor refuses to run with a binding it does not know (a production
// one, for example), with a missing one, or in an unnamed environment.
function processorEnvironmentOk(env) {
  return env != null && Object.keys(env).every((n) => ALLOWED_ENV.includes(n))
    && ENVIRONMENTS.includes(env.INTEL_ENVIRONMENT) && Object.values(bindingPresence(env)).every(Boolean);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET") {
      const bindings = bindingPresence(env);
      const ok = Object.values(bindings).every(Boolean);
      return json(ok ? 200 : 503, { ok, environment: env?.INTEL_ENVIRONMENT ?? null, bindings });
    }
    if (url.pathname === "/ingest") {
      // The switches come first, so a stopped Worker touches no store.
      const e = checkEnvironment(env);
      if (!e.ok) return json(503, { error: { code: e.code } });
      if (!env.INTEL_DB || !env.INTEL_PROCESSING) return json(503, { error: { code: "misconfigured" } });
      const { INTEL_EVIDENCE: _notForIngest, ...own } = env;
      return ingestRole(own).fetch(request, own);
    }
    return json(404, { ok: false, error: "not_found" });
  },

  async queue(batch, env) {
    if (!processorEnvironmentOk(env)) {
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
    if (!operationAllowed(LIMITS, env.INTEL_INGEST_STATE, "queue.consume").allow) {
      for (const msg of work) msg.retry({ delaySeconds: STOPPED_DELAY_S });
      if (work.length) log("queue.refused", { code: "kill_switch", records: work.length });
      return;
    }
    const role = processorRole(env);
    const { counts } = await role.processBatch({ messages: work });
    for (const [code, records] of Object.entries(counts)) log("queue.batch", { code, records });
    // Upkeep is best effort: a failure here never affects a settled message.
    try {
      const repaired = await role.repairDeadLetters();
      if (repaired) log("queue.repaired", { code: "dead_letter", records: repaired });
      const sent = await role.resendStranded();
      if (sent) log("queue.resent", { code: "stranded", records: sent });
      await role.prune();
    } catch { log("queue.upkeep", { code: "store_error" }); }
  },
};
