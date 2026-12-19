// Test-only entry for test/intel-ingest.mjs: the real ingestion handler with
// a synthetic record schema (not an INT-007 schema), and log lines kept in
// memory so the test can read them back. Never deployed.
import { createIngestHandler } from "../../../../workers/intelligence-ingest/handler.js";
import { createRegistry } from "../../../../workers/intelligence-ingest/validate.js";

const registry = createRegistry().register("synthetic_case", 1, {
  type: "object",
  fields: {
    record_type: { type: "string", enum: ["synthetic_case"] },
    schema_version: { type: "integer", min: 1, max: 1 },
    record_id: { type: "string", format: "id" },
    name: { type: "string", maxBytes: 256 },
    outcome: { type: "string", enum: ["passed", "failed", "skipped"] },
    duration_ms: { type: "integer", min: 0 },
    log: { type: "string", optional: true },
    api_key: { type: "string", optional: true },
  },
}).freeze();

const lines = [];
const handler = createIngestHandler({ registry, limits: { maxBatchBytes: 65536 }, sink: (l) => lines.push(l) });

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    if (u.hostname === "test-control.invalid") {
      if (u.pathname === "/logs") return new Response(JSON.stringify(lines));
      if (u.pathname === "/object") {
        const o = await env.INTEL_QUARANTINE.get(u.searchParams.get("key"));
        return new Response(o ? await o.text() : "null");
      }
      if (u.pathname === "/list") return new Response(JSON.stringify((await env.INTEL_QUARANTINE.list()).objects.map((o) => o.key)));
    }
    return handler.fetch(request, env, ctx);
  },
};
