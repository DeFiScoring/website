// Internal intelligence Worker: inert skeleton (INT-002, #1070).
//
// This is an internal engineering intelligence system, not a customer-facing
// feature. It has no route on defiscoring.com and no production binding; its
// bindings are exactly tools/intel/contracts/bindings.v1.json.
//
// What it does today:
//   GET /healthz   which bindings are present (names and booleans only)
//   anything else  404, or 503 for /ingest until INT-013 implements
//                  authenticated ingestion (and INTEL_INGEST_ENABLED is "1")
//   queue()        acknowledges only {"kind":"smoke"} messages, which it marks
//                  in quarantine as smoke/<id>; every other message is retried,
//                  so it ends in the DLQ, until INT-017 implements processing.
//
// It imports nothing: in particular nothing under worker/ (threat T15).

export const BINDINGS = Object.freeze({
  INTEL_DB: "d1",
  INTEL_QUARANTINE: "r2",
  INTEL_EVIDENCE: "r2",
  INTEL_RELEASES: "r2",
  INTEL_PROCESSING: "queue-producer",
});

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz" && request.method === "GET") {
      const bindings = bindingPresence(env);
      const ok = Object.values(bindings).every(Boolean);
      return json(ok ? 200 : 503, { ok, environment: env?.INTEL_ENVIRONMENT ?? null, bindings });
    }
    if (url.pathname === "/ingest") {
      return json(503, { ok: false, error: "ingest_not_implemented", owner: "INT-013" });
    }
    return json(404, { ok: false, error: "not_found" });
  },

  async queue(batch, env) {
    for (const msg of batch.messages) {
      const body = msg.body;
      if (body && body.kind === "smoke" && typeof body.id === "string" && /^[a-z0-9-]{1,64}$/.test(body.id)) {
        await env.INTEL_QUARANTINE.put(`smoke/${body.id}`, "", { onlyIf: { etagDoesNotMatch: "*" } });
        msg.ack();
      } else {
        msg.retry();
      }
    }
  },
};
